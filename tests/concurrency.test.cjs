// Run after building cart, checkout, shipping and order. No AWS calls.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");

Object.assign(process.env, {
  CART_TABLE: "cart", ORDERS_TABLE: "orders", SHIPMENTS_TABLE: "shipments",
  API_URL: "https://store.invalid", AWS_REGION: "us-east-1",
});

function service(name) {
  const load = createRequire(require.resolve(`../fashion-store-${name}/dist/index.js`));
  return {
    handler: load("./index.js").handler,
    db: () => load("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient.prototype,
    lambda: () => load("@aws-sdk/client-lambda").LambdaClient.prototype,
  };
}

const cart = service("cart");
const shipping = service("shipping");
const order = service("order");
const checkout = service("checkout");
const requestContext = { authorizer: { jwt: { claims: { sub: "customer" } } } };

function conflict() {
  return Object.assign(new Error("concurrent write"), {
    name: "TransactionCanceledException", CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
  });
}

function mockCart(t, limit = 40) {
  const rows = new Map();
  t.mock.method(global, "fetch", async (url) => {
    if (url.includes("/products/")) return Response.json({ is_active: true, price: 10, variants: [{ sku: "a" }, { sku: "b" }] });
    if (url.includes("/inventory/")) return Response.json({ quantity_available: 10 });
    return Response.json({ max_cart_lines: limit, currency: "INR" });
  });
  t.mock.method(cart.db(), "send", async ({ input }) => {
    if (input.Key) return { Item: rows.get(input.Key.sku) };
    if (input.KeyConditionExpression) return { Items: [...rows.values()] };
    const [guard, ...writes] = input.TransactItems;
    const current = rows.get(guard.Put.Item.sku);
    if (current) {
      if (guard.Put.ConditionExpression === "attribute_not_exists(sku)") throw conflict();
      assert.equal(guard.Put.ConditionExpression, "#v = :expected");
      if (guard.Put.ExpressionAttributeValues[":expected"] !== current.version) throw conflict();
    } else {
      assert.equal(guard.Put.ConditionExpression, "attribute_not_exists(sku)");
    }
    rows.set(guard.Put.Item.sku, guard.Put.Item);
    for (const { Put, Delete } of writes) {
      if (Put) rows.set(Put.Item.sku, Put.Item);
      else rows.delete(Delete.Key.sku);
    }
    return {};
  });
}

function change(route, sku = "a", quantity = 1, headers = {}) {
  return cart.handler({
    requestContext, headers, routeKey: route, pathParameters: { sku },
    body: JSON.stringify({ product_id: "p", sku, quantity }),
  });
}
const add = (sku) => change("POST /api/v1/cart/items", sku);
const read = async () => JSON.parse((await change("GET /api/v1/cart")).body);

test("concurrent additions to one SKU both count", async (t) => {
  mockCart(t);
  const results = await Promise.all([add("a"), add("a")]);
  assert.deepEqual(results.map(r => r.statusCode), [200, 200]);
  assert.equal((await read()).item_count, 2);
});

test("concurrent additions cannot exceed the line limit", async (t) => {
  mockCart(t, 1);
  const results = await Promise.all([add("a"), add("b")]);
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 400]);
  assert.equal((await read()).items.length, 1);
});

test("a stale quantity edit cannot recreate a deleted line", async (t) => {
  mockCart(t);
  await add("a");
  const [patch, remove] = await Promise.all([
    change("PATCH /api/v1/cart/items/{sku}", "a", 2),
    change("DELETE /api/v1/cart/items/{sku}"),
  ]);
  assert.equal(remove.statusCode, 200);
  assert.equal(patch.statusCode, 409);
  assert.equal((await read()).items.length, 0);
});

test("checkout cannot clear a changed cart, even after clearing and refilling", async (t) => {
  mockCart(t);
  await add("a");
  const version = (await read()).version;
  await change("DELETE /api/v1/cart");
  await add("b");
  const result = await change("DELETE /api/v1/cart", "a", 1, { "x-cart-version": String(version) });
  assert.equal(result.statusCode, 409);
  assert.equal((await read()).items[0].sku, "b");
});

test("resumed checkout clears only the original version, including version zero", async (t) => {
  let headers;
  t.mock.method(global, "fetch", async (_, options) => {
    headers = options.headers;
    return Response.json({});
  });
  t.mock.method(checkout.lambda(), "send", async ({ input }) => {
    const { action } = JSON.parse(input.Payload);
    const data = action === "reserve" ? { ok: true } :
      { order: { order_status: action === "get" ? "PENDING" : "CONFIRMED", items: [], cart_version: 0 } };
    return { Payload: Buffer.from(JSON.stringify(data)) };
  });
  const result = await checkout.handler({
    requestContext, routeKey: "POST /api/v1/orders/checkout", headers: { "idempotency-key": "retry" },
  });
  assert.equal(result.statusCode, 201);
  assert.equal(headers["x-cart-version"], "0");
});

function ship(t, existing, write) {
  t.mock.method(global, "fetch", async () => Response.json({ default_carrier: "carrier" }));
  t.mock.method(shipping.db(), "send", async () => ({}));
  t.mock.method(shipping.lambda(), "send", async ({ input }) => {
    const result = await order.handler(JSON.parse(input.Payload));
    return { Payload: Buffer.from(JSON.stringify(result)) };
  });
  t.mock.method(order.db(), "send", async ({ input }) => {
    if (input.Key) return { Item: { order_id: "1", customer_id: "customer", ...existing } };
    return write(input.TransactItems);
  });
  return shipping.handler({
    routeKey: "POST /api/v1/shipping/shipments", body: JSON.stringify({ order_id: "1", tracking_number: "new" }),
  });
}

test("order and label share one conditional write", async (t) => {
  const result = await ship(t, { order_status: "CONFIRMED" }, ([{ Update }, { Put }]) => {
    assert.equal(Update.TableName, "orders");
    assert.equal(Update.ConditionExpression, "order_status = :confirmed");
    assert.equal(Update.ExpressionAttributeValues[":confirmed"], "CONFIRMED");
    assert.equal(Update.ExpressionAttributeValues[":tracking"], Put.Item.tracking_number);
    assert.equal(Put.TableName, "shipments");
    assert.equal(Put.ConditionExpression, "attribute_not_exists(shipment_id)");
  });
  assert.equal(result.statusCode, 201);
  assert.equal(JSON.parse(result.body).tracking_number, "NEW");
});

test("cancellation or duplicate shipment rejects the transaction", async (t) => {
  const result = await ship(t, { order_status: "CONFIRMED" }, () => { throw conflict(); });
  assert.equal(result.statusCode, 409);
});

test("repairing an old incomplete shipment preserves its tracking number", async (t) => {
  const result = await ship(t, { order_status: "SHIPPED", shipment_id: "SHP-1", tracking_number: "OLD" },
    ([{ Update }]) => assert.match(Update.ConditionExpression, /tracking_number = :tracking/));
  assert.equal(result.statusCode, 201);
  assert.equal(JSON.parse(result.body).tracking_number, "OLD");
});
