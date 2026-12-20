import { DeleteCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { CART_TABLE, HttpError, db, requireQuantity, requireText } from "./db";

// Only what was chosen is stored. Name, price and stock are read fresh each time.
interface Line {
  customer_id: string;
  sku: string;
  product_id: string;
  quantity: number;
  added_at: string;
}

async function findLines(customerId: string): Promise<Line[]> {
  const result = await db.send(
    new QueryCommand({
      TableName: CART_TABLE,
      KeyConditionExpression: "customer_id = :id",
      ExpressionAttributeValues: { ":id": customerId },
      ConsistentRead: true,
    })
  );
  return (result.Items ?? []) as Line[];
}

// Calls another service. A 404 means "it does not exist"; other failures are errors.
async function fetchJson(url: string): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new HttpError(503, "The store is busy. Please try again.");
  return response.json();
}

function getProduct(productId: string) {
  return fetchJson(`${process.env.API_URL}/api/v1/products/${encodeURIComponent(productId)}`);
}

async function getAvailable(sku: string): Promise<number> {
  const stock = await fetchJson(`${process.env.API_URL}/api/v1/inventory/${encodeURIComponent(sku)}`);
  return stock?.quantity_available ?? 0;
}

async function checkStock(sku: string, quantity: number): Promise<void> {
  const available = await getAvailable(sku);
  if (available < quantity) throw new HttpError(409, `Only ${available} unit(s) of ${sku} are in stock.`);
}

const getRules = () => fetchJson(`${process.env.API_URL}/api/v1/store-config`);

const money = (amount: number) => Math.round(amount * 100) / 100;

export async function getCart(customerId: string) {
  const lines = await findLines(customerId);
  lines.sort((a, b) => a.added_at.localeCompare(b.added_at));

  const items = await Promise.all(
    lines.map(async (line) => {
      const [product, available] = await Promise.all([getProduct(line.product_id), getAvailable(line.sku)]);
      const variant = product?.is_active ? product.variants.find((v: any) => v.sku === line.sku) : undefined;
      const unitPrice = variant ? product.price : 0;

      return {
        sku: line.sku,
        product_id: line.product_id,
        name: product?.name ?? "No longer sold",
        size: variant?.size,
        color: variant?.color,
        image_url: product?.image_urls?.[0],
        unit_price: unitPrice,
        quantity: line.quantity,
        line_total: money(unitPrice * line.quantity),
        is_available: Boolean(variant) && available >= line.quantity,
        available_quantity: available,
      };
    })
  );

  const sellable = items.filter((item) => item.is_available);
  return {
    customer_id: customerId,
    items,
    item_count: sellable.reduce((sum, item) => sum + item.quantity, 0),
    subtotal: money(sellable.reduce((sum, item) => sum + item.line_total, 0)),
    currency: (await getRules()).currency,
    can_checkout: items.length > 0 && sellable.length === items.length,
  };
}

export async function addItem(customerId: string, body: any) {
  const productId = requireText(body.product_id, "product_id");
  const sku = requireText(body.sku, "sku");
  const quantity = requireQuantity(body.quantity);

  const product = await getProduct(productId);
  if (!product?.is_active || !product.variants.some((v: any) => v.sku === sku)) {
    throw new HttpError(404, "That product or SKU is not available.");
  }

  const lines = await findLines(customerId);
  const old = lines.find((line) => line.sku === sku);
  const { max_cart_lines } = await getRules();
  if (!old && lines.length >= max_cart_lines) {
    throw new HttpError(400, `A cart can hold up to ${max_cart_lines} different items.`);
  }

  // Adding the same SKU again increases its quantity.
  const total = requireQuantity((old?.quantity ?? 0) + quantity);
  await checkStock(sku, total);

  const line: Line = {
    customer_id: customerId,
    sku,
    product_id: productId,
    quantity: total,
    added_at: old?.added_at ?? new Date().toISOString(),
  };
  await db.send(new PutCommand({ TableName: CART_TABLE, Item: line }));
  return getCart(customerId);
}

export async function updateItem(customerId: string, sku: string, body: any) {
  const quantity = requireQuantity(body.quantity);
  const line = (await findLines(customerId)).find((l) => l.sku === sku);
  if (!line) throw new HttpError(404, `SKU ${sku} is not in your cart.`);
  if (quantity > line.quantity) await checkStock(sku, quantity);

  await db.send(new PutCommand({ TableName: CART_TABLE, Item: { ...line, quantity } }));
  return getCart(customerId);
}

async function deleteLine(customerId: string, sku: string): Promise<void> {
  await db.send(new DeleteCommand({ TableName: CART_TABLE, Key: { customer_id: customerId, sku } }));
}

export async function removeItem(customerId: string, sku: string) {
  if (!(await findLines(customerId)).some((line) => line.sku === sku)) {
    throw new HttpError(404, `SKU ${sku} is not in your cart.`);
  }
  await deleteLine(customerId, sku);
  return getCart(customerId);
}

export async function clearCart(customerId: string) {
  for (const line of await findLines(customerId)) {
    await deleteLine(customerId, line.sku);
  }
  return getCart(customerId);
}
