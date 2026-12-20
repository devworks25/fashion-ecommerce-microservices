// One Lambda for every inventory route. API Gateway tells us which route matched.
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { HttpError } from "./db";
import { checkStock, getProductStock, getStock, releaseStock, reserveStock, restock, setStock } from "./inventory";

function reply(status: number, data: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  };
}

function readBody(event: APIGatewayProxyEventV2): any {
  if (!event.body) return {};
  const text = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString() : event.body;

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "The body is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "The body must be a JSON object.");
  }
  return body;
}

async function route(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const { sku = "", product_id = "" } = event.pathParameters ?? {};

  // These must match the route keys in API Gateway exactly.
  switch (event.routeKey) {
    case "GET /api/v1/inventory/{sku}":
      return reply(200, await getStock(sku));
    case "GET /api/v1/inventory/product/{product_id}":
      return reply(200, await getProductStock(product_id));
    case "POST /api/v1/inventory/check":
      return reply(200, await checkStock(readBody(event)));
    case "POST /api/v1/inventory/{sku}/restock":
      return reply(200, await restock(sku, readBody(event)));
    case "PUT /api/v1/inventory/{sku}":
      return reply(200, await setStock(sku, readBody(event)));
    default:
      return reply(404, { message: "Route not found." });
  }
}

export async function handler(event: any): Promise<any> {
  // Direct calls from the checkout and order Lambdas. API Gateway requests always have a routeKey,
  // so nobody on the internet can reach this.
  if (!event.routeKey && event.action === "reserve") return reserveStock(event.order_id, event.items);
  if (!event.routeKey && event.action === "release") return releaseStock(event.order_id, event.items);

  try {
    return await route(event);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { message: error.message });

    console.error(error); // shows up in CloudWatch logs
    return reply(500, { message: "Something went wrong." });
  }
}
