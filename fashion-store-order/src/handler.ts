// Order routes, plus private calls from the checkout and shipping Lambdas.
import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { HttpError } from "./db";
import { createOrder, findOrder, getMyOrder, listMyOrders, setStatus, shipOrder } from "./orders";

function reply(status: number, data: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  };
}

function readBody(event: any): any {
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

// API Gateway has already checked the token. We only read who the user is.
function getUserId(event: any): string {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  // Okta puts the user id in "uid". Other providers use "sub".
  const id = claims?.uid ?? claims?.sub;
  if (!id) throw new HttpError(401, "No user. Attach the API Gateway authorizer to this route.");
  return String(id);
}

// Direct Lambda calls. Errors are returned as data, so the caller can read them.
async function internal(event: any) {
  try {
    if (event.action === "get") return { order: (await findOrder(event.order_id)) ?? null };
    if (event.action === "create") return { order: await createOrder(event.order) };
    if (event.action === "ship") return { shipment: await shipOrder(event) };
    if (event.action === "setStatus") {
      return { order: await setStatus(event.order_id, event.from, event.to, event.extra) };
    }
    throw new HttpError(400, "Unknown action.");
  } catch (error) {
    if (error instanceof HttpError) return { error: { status: error.status, message: error.message } };
    throw error;
  }
}

async function route(event: any): Promise<APIGatewayProxyStructuredResultV2> {
  const orderId = event.pathParameters?.order_id ?? "";

  switch (event.routeKey) {
    case "GET /api/v1/orders":
      return reply(200, await listMyOrders(getUserId(event), event.queryStringParameters?.status));
    case "GET /api/v1/orders/{order_id}":
      return reply(200, await getMyOrder(getUserId(event), orderId));
    case "POST /api/v1/orders/{order_id}/cancel":
      await getMyOrder(getUserId(event), orderId);
      return reply(200, await setStatus(orderId, ["PENDING", "CONFIRMED"], "CANCELLED"));

    // Admin routes: protected by the authorizer in API Gateway.
    case "GET /api/v1/orders/admin/{order_id}": {
      const order = await findOrder(orderId);
      return order ? reply(200, order) : reply(404, { message: "Order not found." });
    }
    case "PATCH /api/v1/orders/admin/{order_id}/status":
      // Confirming by hand would skip taking stock, and shipping sets the later statuses.
      if (readBody(event).status !== "CANCELLED") throw new HttpError(409, "An admin can only set CANCELLED.");
      return reply(200, await setStatus(orderId, ["PENDING", "CONFIRMED"], "CANCELLED"));
    default:
      return reply(404, { message: "Route not found." });
  }
}

export async function handler(event: any): Promise<any> {
  // API Gateway requests always have a routeKey, so nobody outside can reach these.
  if (!event.routeKey && event.action) return internal(event);

  try {
    return await route(event);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { message: error.message });

    console.error(error); // shows up in CloudWatch logs
    return reply(500, { message: "Something went wrong." });
  }
}
