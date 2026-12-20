import { GetCommand, QueryCommand, TransactWriteCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { CART_TABLE, HttpError, db, requireQuantity, requireText } from "./db";

// Only what was chosen is stored. Name, price and stock are read fresh each time.
interface Line {
  customer_id: string;
  sku: string;
  product_id: string;
  quantity: number;
  added_at: string;
}

// SKUs are trimmed and nonempty, so a space cannot be a product line.
// Keep this row even after clearing to prevent stale writes to a recreated cart.
const VERSION_KEY = " ";

async function readVersion(customerId: string): Promise<number> {
  const result = await db.send(new GetCommand({
    TableName: CART_TABLE,
    Key: { customer_id: customerId, sku: VERSION_KEY },
    ConsistentRead: true,
  }));
  return result.Item?.version ?? 0;
}

async function readCart(customerId: string) {
  // A Query can span a concurrent transaction. Bracket it with a version
  // check so checkout never receives lines from two different revisions.
  for (let attempt = 0; attempt < 4; attempt++) {
    const version = await readVersion(customerId);
    const result = await db.send(new QueryCommand({
      TableName: CART_TABLE,
      KeyConditionExpression: "customer_id = :id",
      ExpressionAttributeValues: { ":id": customerId },
      ConsistentRead: true,
    }));
    const rows = result.Items ?? [];
    if (await readVersion(customerId) !== version) continue;
    return { version, lines: rows.filter((row) => row.sku !== VERSION_KEY) as Line[] };
  }
  throw conflict();
}

type Changes = NonNullable<TransactWriteCommandInput["TransactItems"]>;
const conflict = () => new HttpError(409, "Cart changed. Refresh and retry.");

async function commit(customerId: string, version: number, changes: Changes) {
  try {
    await db.send(new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: CART_TABLE,
            Item: { customer_id: customerId, sku: VERSION_KEY, version: version + 1 },
            ConditionExpression: version ? "#v = :expected" : "attribute_not_exists(sku)",
            ExpressionAttributeNames: version ? { "#v": "version" } : undefined,
            ExpressionAttributeValues: version ? { ":expected": version } : undefined,
          },
        },
        ...changes,
      ],
    }));
  } catch (error: any) {
    if (error.name === "TransactionCanceledException" &&
        error.CancellationReasons?.some((r: any) => ["ConditionalCheckFailed", "TransactionConflict"].includes(r.Code))) {
      throw conflict();
    }
    throw error;
  }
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
  const { lines, version } = await readCart(customerId);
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
    version,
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

  const { max_cart_lines } = await getRules();
  // Only additive changes can be safely rebased onto a newer cart.
  for (let attempt = 0; ; attempt++) {
    const { lines, version } = await readCart(customerId);
    const old = lines.find((line) => line.sku === sku);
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
    try {
      await commit(customerId, version, [{ Put: { TableName: CART_TABLE, Item: line } }]);
      break;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409 || attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  return getCart(customerId);
}

export async function updateItem(customerId: string, sku: string, body: any) {
  const quantity = requireQuantity(body.quantity);
  const { lines, version } = await readCart(customerId);
  const line = lines.find((l) => l.sku === sku);
  if (!line) throw new HttpError(404, `SKU ${sku} is not in your cart.`);
  if (quantity > line.quantity) await checkStock(sku, quantity);

  await commit(customerId, version, [{ Put: { TableName: CART_TABLE, Item: { ...line, quantity } } }]);
  return getCart(customerId);
}

function deletion(customerId: string, sku: string) {
  return { Delete: { TableName: CART_TABLE, Key: { customer_id: customerId, sku } } };
}

export async function removeItem(customerId: string, sku: string) {
  const { lines, version } = await readCart(customerId);
  if (!lines.some((line) => line.sku === sku)) throw new HttpError(404, "SKU is not in your cart.");
  await commit(customerId, version, [deletion(customerId, sku)]);
  return getCart(customerId);
}

export async function clearCart(customerId: string, expectedVersion?: string) {
  const { lines, version } = await readCart(customerId);
  if (expectedVersion !== undefined && expectedVersion !== String(version)) throw conflict();
  if (lines.length) await commit(customerId, version, lines.map((line) => deletion(customerId, line.sku)));
  return getCart(customerId);
}
