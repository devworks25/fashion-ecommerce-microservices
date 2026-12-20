// One Lambda for every cart route. API Gateway tells us which route matched.
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { addItem, clearCart, getCart, removeItem, updateItem } from "./cart";
import { HttpError } from "./db";

function reply(status: number, data: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  };
}

// API Gateway has already checked the token. We only read who the user is.
function getCustomerId(event: APIGatewayProxyEventV2WithJWTAuthorizer): string {
  const claims = event.requestContext.authorizer?.jwt?.claims;
  // Okta puts the user id in "uid". Other providers use "sub".
  const id = claims?.uid ?? claims?.sub;
  if (!id) throw new HttpError(401, "No user. Attach the API Gateway authorizer to this route.");
  return String(id);
}

function readBody(event: APIGatewayProxyEventV2WithJWTAuthorizer): any {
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

async function route(event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyStructuredResultV2> {
  const customerId = getCustomerId(event);
  const sku = event.pathParameters?.sku ?? "";

  // These must match the route keys in API Gateway exactly.
  switch (event.routeKey) {
    case "GET /api/v1/cart":
      return reply(200, await getCart(customerId));
    case "DELETE /api/v1/cart":
      return reply(200, await clearCart(customerId, event.headers["x-cart-version"]));
    case "POST /api/v1/cart/items":
      return reply(200, await addItem(customerId, readBody(event)));
    case "PATCH /api/v1/cart/items/{sku}":
      return reply(200, await updateItem(customerId, sku, readBody(event)));
    case "DELETE /api/v1/cart/items/{sku}":
      return reply(200, await removeItem(customerId, sku));
    default:
      return reply(404, { message: "Route not found." });
  }
}

export async function handler(
  event: APIGatewayProxyEventV2WithJWTAuthorizer
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    return await route(event);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { message: error.message });

    console.error(error); // shows up in CloudWatch logs
    return reply(500, { message: "Something went wrong." });
  }
}
