import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetCommand, PutCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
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

// The only place an order's status changes. "from" lists the statuses it may have now.
export async function setStatus(orderId: string, from: string[], to: string, extra: Record<string, string> = {}) {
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
