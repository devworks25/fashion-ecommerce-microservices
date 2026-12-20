// One Lambda for every shipping route.
import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { HttpError } from "./db";
import {
  addEvent, createShipment, getMyShipment, getShipment, listShipments, quote, quoteCart, track,
} from "./shipping";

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

async function route(event: any): Promise<APIGatewayProxyStructuredResultV2> {
  const { shipment_id = "", order_id = "", tracking_number = "" } = event.pathParameters ?? {};
  const query = event.queryStringParameters ?? {};

  switch (event.routeKey) {
    case "GET /api/v1/shipping/quote":
      return reply(200, await quote(Number(query.subtotal ?? NaN)));
    case "GET /api/v1/shipping/track/{tracking_number}":
      return reply(200, await track(tracking_number));

    case "GET /api/v1/shipping/quote/cart":
      getUserId(event);
      return reply(200, await quoteCart(event.headers.authorization));
    case "GET /api/v1/shipping/orders/{order_id}":
      return reply(200, await getMyShipment(getUserId(event), order_id));

    // Admin routes: protected by the authorizer in API Gateway.
    case "POST /api/v1/shipping/shipments":
      return reply(201, await createShipment(readBody(event)));
    case "GET /api/v1/shipping/shipments":
      return reply(200, await listShipments(query.status));
    case "GET /api/v1/shipping/shipments/{shipment_id}":
      return reply(200, await getShipment(shipment_id));
    case "POST /api/v1/shipping/shipments/{shipment_id}/events":
      return reply(200, await addEvent(shipment_id, readBody(event)));
    default:
      return reply(404, { message: "Route not found." });
  }
}

export async function handler(event: any): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    return await route(event);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { message: error.message });

    console.error(error); // shows up in CloudWatch logs
    return reply(500, { message: "Something went wrong." });
  }
}
