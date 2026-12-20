import { createHash } from "node:crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { HttpError, requireText } from "./errors";

const lambda = new LambdaClient({});
const money = (amount: number) => Math.round(amount * 100) / 100;

// Calls another service through API Gateway, as the same customer.
async function callApi(method: "GET" | "DELETE", path: string, token: string, version?: number): Promise<any> {
  const response = await fetch(`${process.env.API_URL}${path}`, {
    method,
    headers: { authorization: token, ...(version === undefined ? {} : { "x-cart-version": String(version) }) },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new HttpError(503, "The store is busy. Please try again.");
  return response.json();
}

// Uses the address in the request, a saved one by id, or the default saved one.
async function findAddress(token: string, body: any) {
  let input = body.shipping_address;
  if (!input) {
    const saved = (await callApi("GET", "/api/v1/customers/me/addresses", token)) ?? [];
    input = body.address_id
      ? saved.find((a: any) => a.address_id === body.address_id)
      : (saved.find((a: any) => a.is_default) ?? saved[0]);
  }
  if (!input) throw new HttpError(400, "Send a shipping_address, or save one in your profile.");

  return {
    full_name: requireText(input.full_name, "full_name"),
    phone: requireText(input.phone, "phone"),
    line1: requireText(input.line1, "line1"),
    line2: input.line2 ? String(input.line2) : undefined,
    city: requireText(input.city, "city"),
    state: requireText(input.state, "state"),
    postal_code: requireText(input.postal_code, "postal_code"),
    country: input.country ? String(input.country) : "IN",
  };
}

// Invokes the inventory Lambda directly, so there is no public route that removes stock.
async function reserveStock(orderId: string, items: { sku: string; quantity: number }[]): Promise<boolean> {
  const result = await lambda.send(
    new InvokeCommand({
      FunctionName: process.env.INVENTORY_FUNCTION_NAME,
      Payload: Buffer.from(
        JSON.stringify({
          action: "reserve",
          order_id: orderId,
          items: items.map(({ sku, quantity }) => ({ sku, quantity })),
        })
      ),
    })
  );
  if (result.FunctionError) throw new Error(`Inventory failed: ${result.FunctionError}`);
  return JSON.parse(Buffer.from(result.Payload!).toString()).ok === true;
}

// Calls the order Lambda directly. Only it may write orders.
async function callOrder(payload: object): Promise<any> {
  const result = await lambda.send(
    new InvokeCommand({ FunctionName: process.env.ORDER_FUNCTION_NAME, Payload: Buffer.from(JSON.stringify(payload)) })
  );
  if (result.FunctionError) throw new Error(`Order service failed: ${result.FunctionError}`);
  const data = JSON.parse(Buffer.from(result.Payload!).toString());
  if (data.error) throw new HttpError(data.error.status, data.error.message);
  return data.order;
}

async function createPendingOrder(orderId: string, customerId: string, token: string, body: any) {
  const address = await findAddress(token, body);
  const method = body.shipping_method ?? "STANDARD";
  if (method !== "STANDARD" && method !== "EXPRESS") {
    throw new HttpError(400, "shipping_method must be STANDARD or EXPRESS.");
  }

  const cart = await callApi("GET", "/api/v1/cart", token);
  if (cart.items.length === 0) throw new HttpError(400, "Your cart is empty.");
  if (!cart.can_checkout) throw new HttpError(409, "Some items are not available. Please review your cart.");

  const quote = await callApi("GET", `/api/v1/shipping/quote?subtotal=${cart.subtotal}`, token);
  const option = quote.options.find((o: any) => o.method === method);
  const fee = option.fee;
  const now = new Date().toISOString();
  const order = {
    order_id: orderId,
    customer_id: customerId,
    order_status: "PENDING",
    items: cart.items.map((item: any) => ({
      product_id: item.product_id,
      sku: item.sku,
      name: item.name,
      size: item.size,
      color: item.color,
      unit_price: item.unit_price,
      quantity: item.quantity,
      line_total: item.line_total,
    })),
    cart_version: cart.version,
    item_count: cart.item_count,
    subtotal: cart.subtotal,
    shipping_fee: fee,
    total: money(cart.subtotal + fee),
    currency: cart.currency,
    shipping_method: method,
    estimated_delivery_date: option.estimated_delivery_date,
    shipping_address: address,
    notes: body.notes ? String(body.notes).slice(0, 500) : undefined,
    created_at: now,
    updated_at: now,
  };
  return callOrder({ action: "create", order });
}

export async function checkout(customerId: string, token: string, key: string | undefined, body: any) {
  if (!key) throw new HttpError(400, "Send an Idempotency-Key header, a new one for each new order.");

  // The same customer and key always give the same order id, so a retry cannot order twice.
  const hash = createHash("sha256").update(`${customerId}|${key}`).digest("hex");
  const orderId = `ORD-${hash.slice(0, 16).toUpperCase()}`;

  let order = await callOrder({ action: "get", order_id: orderId });
  if (order?.order_status === "FAILED") {
    throw new HttpError(409, "That attempt failed. Use a new Idempotency-Key.");
  }
  // Anything past PENDING was already placed, so give back the saved order.
  if (order && order.order_status !== "PENDING") return order;
  // A PENDING order means an earlier attempt stopped half way. Carry on with it.
  order ??= await createPendingOrder(orderId, customerId, token, body);

  const reserved = await reserveStock(orderId, order.items);
  order = await callOrder({
    action: "setStatus",
    order_id: orderId,
    from: ["PENDING"],
    to: reserved ? "CONFIRMED" : "FAILED",
  });
  if (!reserved) throw new HttpError(409, "Some items are out of stock.");

  // The order is already placed, so a failure here must not fail the request.
  try {
    if (order.cart_version !== undefined) await callApi("DELETE", "/api/v1/cart", token, order.cart_version);
  } catch (error) {
    console.error("Order placed but the cart was not cleared", orderId, error);
  }
  return order;
}
