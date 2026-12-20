import { GetCommand, PutCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { INVENTORY_TABLE, HttpError, db, requireNumber, requireText } from "./db";

interface Stock {
  sku: string;
  product_id: string;
  quantity_available: number;
  updated_at: string;
}

function toResponse(stock: Stock) {
  return { ...stock, in_stock: stock.quantity_available > 0 };
}

async function findStock(sku: string): Promise<Stock | undefined> {
  // "ORDER#..." rows remember reservations. They are not products.
  if (sku.startsWith("ORDER#")) return undefined;

  // ConsistentRead: stock must include the latest change.
  const result = await db.send(new GetCommand({ TableName: INVENTORY_TABLE, Key: { sku }, ConsistentRead: true }));
  return result.Item as Stock | undefined;
}

export async function getStock(sku: string) {
  const stock = await findStock(sku);
  if (!stock) throw new HttpError(404, `SKU ${sku} was not found.`);
  return toResponse(stock);
}

export async function getProductStock(productId: string) {
  const items: Stock[] = [];
  let startKey: Record<string, any> | undefined;

  // Reads the whole table and filters. Simple, and fine for a small store.
  do {
    const result = await db.send(
      new ScanCommand({
        TableName: INVENTORY_TABLE,
        FilterExpression: "product_id = :id",
        ExpressionAttributeValues: { ":id": productId },
        ExclusiveStartKey: startKey,
      })
    );
    items.push(...((result.Items ?? []) as Stock[]));
    startKey = result.LastEvaluatedKey;
  } while (startKey);

  items.sort((a, b) => a.sku.localeCompare(b.sku));
  return items.map(toResponse);
}

export async function checkStock(body: any) {
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
    throw new HttpError(400, "items must be a list of 1 to 100 entries.");
  }

  // The same SKU may be listed twice, so add the quantities together first.
  const wanted = new Map<string, number>();
  for (const item of body.items) {
    const sku = requireText(item?.sku, "sku");
    const quantity = requireNumber(item.quantity, "quantity", 1, 100);
    wanted.set(sku, (wanted.get(sku) ?? 0) + quantity);
  }

  const items = await Promise.all(
    [...wanted].map(async ([sku, requested]) => {
      const available = (await findStock(sku))?.quantity_available ?? 0;
      return { sku, requested, available, is_available: available >= requested };
    })
  );

  return { all_available: items.every((item) => item.is_available), items };
}

// Adds units. DynamoDB does the adding, so two restocks at once are both counted.
export async function restock(sku: string, body: any) {
  const quantity = requireNumber(body.quantity, "quantity", 1, 100000);

  try {
    const result = await db.send(
      new UpdateCommand({
        TableName: INVENTORY_TABLE,
        Key: { sku },
        UpdateExpression: "ADD quantity_available :quantity SET updated_at = :now",
        ConditionExpression: "attribute_exists(sku)",
        ExpressionAttributeValues: { ":quantity": quantity, ":now": new Date().toISOString() },
        ReturnValues: "ALL_NEW",
      })
    );
    return toResponse(result.Attributes as Stock);
  } catch (error: any) {
    if (error.name === "ConditionalCheckFailedException") {
      throw new HttpError(404, `SKU ${sku} was not found.`);
    }
    throw error;
  }
}

// Sets the exact stock. For a new SKU this also creates it, so product_id is needed once.
export async function setStock(sku: string, body: any) {
  const quantity = requireNumber(body.quantity, "quantity", 0, 100000);
  if (sku.startsWith("ORDER#")) throw new HttpError(400, "That SKU is not allowed.");
  const existing = await findStock(sku);

  const stock: Stock = {
    sku,
    product_id: existing?.product_id ?? requireText(body.product_id, "product_id"),
    quantity_available: quantity,
    updated_at: new Date().toISOString(),
  };
  await db.send(new PutCommand({ TableName: INVENTORY_TABLE, Item: stock }));
  return toResponse(stock);
}

async function findMarker(marker: string): Promise<any> {
  const result = await db.send(
    new GetCommand({ TableName: INVENTORY_TABLE, Key: { sku: marker }, ConsistentRead: true })
  );
  return result.Item;
}

type Items = { sku: string; quantity: number }[];

// Takes stock for one order: every item or none. Safe to repeat for the same order.
export async function reserveStock(orderId: string, items: Items, attempt = 1): Promise<{ ok: boolean }> {
  const marker = `ORDER#${orderId}`;
  const existing = await findMarker(marker);
  // A released order can never take stock again.
  if (existing) return { ok: !existing.released };

  const now = new Date().toISOString();
  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: INVENTORY_TABLE,
              Item: { sku: marker, released: false, updated_at: now },
              ConditionExpression: "attribute_not_exists(sku)",
            },
          },
          ...items.map((item) => ({
            Update: {
              TableName: INVENTORY_TABLE,
              Key: { sku: item.sku },
              UpdateExpression: "SET quantity_available = quantity_available - :quantity, updated_at = :now",
              ConditionExpression: "quantity_available >= :quantity",
              ExpressionAttributeValues: { ":quantity": item.quantity, ":now": now },
            },
          })),
        ],
      })
    );
    return { ok: true };
  } catch (error: any) {
    if (error.name !== "TransactionCanceledException") throw error;
    // Another order touching the same item at the same moment is not "out of stock": try again.
    if (error.CancellationReasons?.some((r: any) => r.Code === "TransactionConflict")) {
      if (attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 100));
      return reserveStock(orderId, items, attempt + 1);
    }
    // Either stock ran out, or a second copy of this request got there first.
    const saved = await findMarker(marker);
    return { ok: Boolean(saved) && !saved.released };
  }
}

// Puts an order's stock back, once.
export async function releaseStock(orderId: string, items: Items): Promise<{ ok: boolean }> {
  const marker = `ORDER#${orderId}`;
  const existing = await findMarker(marker);
  if (existing?.released) return { ok: true };

  const now = new Date().toISOString();
  const released = { sku: marker, released: true, updated_at: now };

  if (!existing) {
    // Nothing was taken. Record the release so a late reservation is refused.
    await db.send(
      new PutCommand({ TableName: INVENTORY_TABLE, Item: released, ConditionExpression: "attribute_not_exists(sku)" })
    );
    return { ok: true };
  }

  await db.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: INVENTORY_TABLE,
            Item: released,
            ConditionExpression: "released = :no",
            ExpressionAttributeValues: { ":no": false },
          },
        },
        ...items.map((item) => ({
          Update: {
            TableName: INVENTORY_TABLE,
            Key: { sku: item.sku },
            UpdateExpression: "ADD quantity_available :quantity SET updated_at = :now",
            ExpressionAttributeValues: { ":quantity": item.quantity, ":now": now },
          },
        })),
      ],
    })
  );
  return { ok: true };
}
