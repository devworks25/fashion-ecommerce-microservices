import { randomInt } from "node:crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetCommand, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { SHIPMENTS_TABLE, HttpError, db, requireText } from "./db";

const lambda = new LambdaClient({});

// Which status may follow which.
const NEXT: Record<string, string[]> = {
  LABEL_CREATED: ["IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"],
  IN_TRANSIT: ["OUT_FOR_DELIVERY", "DELIVERED", "FAILED_DELIVERY"],
  OUT_FOR_DELIVERY: ["DELIVERED", "FAILED_DELIVERY"],
  FAILED_DELIVERY: ["OUT_FOR_DELIVERY", "RETURNED"],
  DELIVERED: [],
  RETURNED: [],
};

async function fetchJson(path: string, token?: string): Promise<any> {
  const response = await fetch(`${process.env.API_URL}${path}`, {
    headers: token ? { authorization: token } : {},
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new HttpError(503, "The store is busy. Please try again.");
  return response.json();
}

const getRules = () => fetchJson("/api/v1/store-config");

// Calls the order Lambda directly.
async function callOrder(payload: object): Promise<any> {
  const result = await lambda.send(
    new InvokeCommand({ FunctionName: process.env.ORDER_FUNCTION_NAME, Payload: Buffer.from(JSON.stringify(payload)) })
  );
  if (result.FunctionError) throw new Error(`Order service failed: ${result.FunctionError}`);
  const data = JSON.parse(Buffer.from(result.Payload!).toString());
  if (data.error) throw new HttpError(data.error.status, data.error.message);
  return data.order;
}

// Working days skip Sundays.
function deliveryDate(days: number): string {
  const date = new Date();
  while (days > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() !== 0) days -= 1;
  }
  return date.toISOString().slice(0, 10);
}

export async function quote(subtotal: number) {
  if (!Number.isFinite(subtotal) || subtotal < 0) throw new HttpError(400, "subtotal must be 0 or more.");
  const rules = await getRules();

  const option = (method: string, name: string, fee: number, days: number) => ({
    method,
    name,
    fee,
    currency: rules.currency,
    is_free: fee === 0,
    estimated_days: days,
    estimated_delivery_date: deliveryDate(days),
  });
  const standardFee = subtotal >= rules.free_shipping_threshold ? 0 : rules.shipping_fee;

  return {
    subtotal,
    currency: rules.currency,
    free_shipping_threshold: rules.free_shipping_threshold,
    options: [
      option("STANDARD", "Standard Delivery", standardFee, rules.standard_delivery_days),
      option("EXPRESS", "Express Delivery", rules.express_shipping_fee, rules.express_delivery_days),
    ],
  };
}

export async function quoteCart(token: string) {
  const cart = await fetchJson("/api/v1/cart", token);
  return quote(cart.subtotal);
}

async function allShipments(): Promise<any[]> {
  const items: any[] = [];
  let startKey: Record<string, any> | undefined;
  do {
    const result = await db.send(new ScanCommand({ TableName: SHIPMENTS_TABLE, ExclusiveStartKey: startKey }));
    items.push(...(result.Items ?? []));
    startKey = result.LastEvaluatedKey;
  } while (startKey);
  return items;
}

async function findShipment(shipmentId: string): Promise<any> {
  const result = await db.send(
    new GetCommand({ TableName: SHIPMENTS_TABLE, Key: { shipment_id: shipmentId }, ConsistentRead: true })
  );
  return result.Item;
}

export async function getShipment(shipmentId: string) {
  const shipment = await findShipment(shipmentId);
  if (!shipment) throw new HttpError(404, "Shipment not found.");
  return shipment;
}

// An order has one shipment, so the shipment id is made from the order id.
const shipmentIdFor = (orderId: string) => `SHP-${orderId}`;

export async function createShipment(body: any) {
  const orderId = requireText(body.order_id, "order_id");
  const shipmentId = shipmentIdFor(orderId);
  if (await findShipment(shipmentId)) throw new HttpError(409, "This order already has a shipment.");

  const tracking = body.tracking_number
    ? requireText(body.tracking_number, "tracking_number").toUpperCase()
    : `FS${randomInt(10 ** 10).toString().padStart(10, "0")}`;
  if ((await allShipments()).some((s) => s.tracking_number === tracking)) {
    throw new HttpError(409, "That tracking number is already used.");
  }

  // Mark the order SHIPPED first, so the customer cannot cancel it while we continue.
  const order = await callOrder({
    action: "setStatus",
    order_id: orderId,
    from: ["CONFIRMED"],
    to: "SHIPPED",
    extra: { shipment_id: shipmentId, tracking_number: tracking },
  });

  const rules = await getRules();
  const now = new Date().toISOString();
  const shipment = {
    shipment_id: shipmentId,
    order_id: orderId,
    customer_id: order.customer_id,
    carrier: body.carrier ? String(body.carrier) : rules.default_carrier,
    tracking_number: tracking,
    shipping_method: order.shipping_method,
    shipment_status: "LABEL_CREATED",
    estimated_delivery_date: order.estimated_delivery_date,
    shipping_address: order.shipping_address,
    events: [{ status: "LABEL_CREATED", location: body.location, occurred_at: now }],
    created_at: now,
    updated_at: now,
  };
  await db.send(
    new PutCommand({
      TableName: SHIPMENTS_TABLE,
      Item: shipment,
      ConditionExpression: "attribute_not_exists(shipment_id)",
    })
  );
  return shipment;
}

export async function addEvent(shipmentId: string, body: any) {
  const shipment = await getShipment(shipmentId);
  const previous = shipment.shipment_status;
  const status = requireText(body.status, "status");
  if (!NEXT[previous]?.includes(status)) {
    throw new HttpError(409, `A shipment cannot go from ${previous} to ${status}.`);
  }

  // Update the order first. If saving below fails, sending the same event again works.
  if (status === "DELIVERED" || status === "RETURNED") {
    await callOrder({ action: "setStatus", order_id: shipment.order_id, from: ["SHIPPED"], to: status });
  }

  const now = new Date().toISOString();
  shipment.shipment_status = status;
  shipment.updated_at = now;
  if (status === "DELIVERED") shipment.delivered_at = now;
  shipment.events.push({ status, location: body.location, description: body.description, occurred_at: now });

  await db.send(
    new PutCommand({
      TableName: SHIPMENTS_TABLE,
      Item: shipment,
      ConditionExpression: "shipment_status = :previous",
      ExpressionAttributeValues: { ":previous": previous },
    })
  );
  return shipment;
}

export async function listShipments(status?: string) {
  const items = (await allShipments())
    .filter((s) => !status || s.shipment_status === status)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { items };
}

export async function getMyShipment(customerId: string, orderId: string) {
  const shipment = await findShipment(shipmentIdFor(orderId));
  if (!shipment || shipment.customer_id !== customerId) throw new HttpError(404, "No shipment for this order.");
  return shipment;
}

// Public tracking shows no personal details, only the destination city.
export async function track(trackingNumber: string) {
  const shipment = (await allShipments()).find((s) => s.tracking_number === trackingNumber.toUpperCase());
  if (!shipment) throw new HttpError(404, "Tracking number not found.");
  const { tracking_number, carrier, shipping_method, shipment_status, estimated_delivery_date, events } = shipment;
  return {
    tracking_number,
    carrier,
    shipping_method,
    shipment_status,
    estimated_delivery_date,
    delivered_at: shipment.delivered_at,
    destination_city: shipment.shipping_address?.city,
    events,
  };
}
