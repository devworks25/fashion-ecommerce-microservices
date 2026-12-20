import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetCommand, PutCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ORDERS_TABLE, HttpError, db } from "./db";

const lambda = new LambdaClient({});

export async function findOrder(orderId: string): Promise<any> {
  const result = await db.send(
    new GetCommand({ TableName: ORDERS_TABLE, Key: { order_id: orderId }, ConsistentRead: true })
  );
  return result.Item;
}

// Saves a new order. If it already exists, the saved one is returned unchanged.
export async function createOrder(order: any) {
  try {
    await db.send(
      new PutCommand({ TableName: ORDERS_TABLE, Item: order, ConditionExpression: "attribute_not_exists(order_id)" })
    );
    return order;
  } catch (error: any) {
    if (error.name !== "ConditionalCheckFailedException") throw error;
    return findOrder(order.order_id);
  }
}

// Puts an order's stock back. The inventory service ignores a repeat.
async function releaseStock(order: any): Promise<void> {
  const items = order.items.map((i: any) => ({ sku: i.sku, quantity: i.quantity }));
  const result = await lambda.send(
    new InvokeCommand({
      FunctionName: process.env.INVENTORY_FUNCTION_NAME,
      Payload: Buffer.from(JSON.stringify({ action: "release", order_id: order.order_id, items })),
    })
  );
  if (result.FunctionError) throw new Error(`Inventory failed: ${result.FunctionError}`);
}

// Only the order service can change order status. Commit the label in the same
// transaction so a failed write or a concurrent cancellation cannot split them.
export async function shipOrder(input: {
  order_id: string;
  shipment_id: string;
  tracking_number: string;
  carrier: string;
  location?: string;
}) {
  const order = await findOrder(input.order_id);
  if (!order) throw new HttpError(404, "Order not found.");
  // Older deployments could stop after updating the order. Reuse its label on retry.
  const repair = order.order_status === "SHIPPED" && order.shipment_id === input.shipment_id && order.tracking_number;
  if (!repair && order.order_status !== "CONFIRMED") throw new HttpError(409, "Order cannot be shipped.");

  const now = new Date().toISOString();
  const shipment = {
    shipment_id: input.shipment_id,
    order_id: order.order_id,
    customer_id: order.customer_id,
    carrier: input.carrier,
    tracking_number: repair ? order.tracking_number : input.tracking_number,
    shipping_method: order.shipping_method,
    shipment_status: "LABEL_CREATED",
    estimated_delivery_date: order.estimated_delivery_date,
    shipping_address: order.shipping_address,
    events: [{ status: "LABEL_CREATED", location: input.location, occurred_at: now }],
    created_at: now,
    updated_at: now,
  };
  try {
    await db.send(new TransactWriteCommand({
      TransactItems: [
        {
          Update: {
            TableName: ORDERS_TABLE,
            Key: { order_id: order.order_id },
            UpdateExpression: "SET order_status = :shipped, shipment_id = :id, tracking_number = :tracking, updated_at = :now",
            ConditionExpression: repair
              ? "order_status = :shipped AND shipment_id = :id AND tracking_number = :tracking"
              : "order_status = :confirmed",
            ExpressionAttributeValues: {
              ":shipped": "SHIPPED", ":id": shipment.shipment_id, ":tracking": shipment.tracking_number,
              ":now": now, ...(repair ? {} : { ":confirmed": "CONFIRMED" }),
            },
          },
        },
        {
          Put: {
            TableName: process.env.SHIPMENTS_TABLE!,
            Item: shipment,
            ConditionExpression: "attribute_not_exists(shipment_id)",
          },
        },
      ],
    }));
  } catch (error: any) {
    if (error.name === "TransactionCanceledException" &&
        error.CancellationReasons?.some((r: any) => ["ConditionalCheckFailed", "TransactionConflict"].includes(r.Code))) {
      throw new HttpError(409, "Order or shipment changed. Refresh and retry.");
    }
    throw error;
  }
  return shipment;
}

export async function setStatus(orderId: string, from: string[], to: string, extra: Record<string, string> = {}) {
  if (to === "SHIPPED") throw new HttpError(409, "Create a shipment to ship an order.");
  let order = await findOrder(orderId);
  if (!order) throw new HttpError(404, "Order not found.");

  // Already there means an earlier request did it, so finish the job below.
  if (order.order_status !== to) {
    const fields: Record<string, string> = { ...extra, order_status: to, updated_at: new Date().toISOString() };
    const names = Object.keys(fields);
    try {
      const result = await db.send(
        new UpdateCommand({
          TableName: ORDERS_TABLE,
          Key: { order_id: orderId },
          UpdateExpression: "SET " + names.map((n) => `${n} = :${n}`).join(", "),
          ConditionExpression: `order_status IN (${from.map((_, i) => `:from${i}`).join(", ")})`,
          ExpressionAttributeValues: Object.fromEntries([
            ...names.map((n) => [`:${n}`, fields[n]]),
            ...from.map((status, i) => [`:from${i}`, status]),
          ]),
          ReturnValues: "ALL_NEW",
        })
      );
      order = result.Attributes;
    } catch (error: any) {
      if (error.name !== "ConditionalCheckFailedException") throw error;
      throw new HttpError(409, `An order that is ${order.order_status} cannot become ${to}.`);
    }
  }

  if (to === "CANCELLED" || to === "RETURNED") await releaseStock(order);
  return order;
}

export async function getMyOrder(customerId: string, orderId: string) {
  const order = await findOrder(orderId);
  // Someone else's order looks the same as a missing one.
  if (!order || order.customer_id !== customerId) throw new HttpError(404, "Order not found.");
  return order;
}

export async function listMyOrders(customerId: string, status?: string) {
  const orders: any[] = [];
  let startKey: Record<string, any> | undefined;

  // Reads the whole table and filters. Simple, and fine for a small store.
  do {
    const result = await db.send(
      new ScanCommand({
        TableName: ORDERS_TABLE,
        FilterExpression: "customer_id = :id",
        ExpressionAttributeValues: { ":id": customerId },
        ExclusiveStartKey: startKey,
      })
    );
    orders.push(...(result.Items ?? []));
    startKey = result.LastEvaluatedKey;
  } while (startKey);

  const items = orders
    .filter((o) => !status || o.order_status === status)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  return { items };
}
