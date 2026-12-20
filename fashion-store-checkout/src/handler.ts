// The checkout route. API Gateway has already checked the token.
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { checkout } from "./checkout";
import { HttpError } from "./errors";

function reply(status: number, data: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  };
}

// We only read who the user is from what API Gateway verified.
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

export async function handler(
  event: APIGatewayProxyEventV2WithJWTAuthorizer
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    if (event.routeKey !== "POST /api/v1/orders/checkout") return reply(404, { message: "Route not found." });

    const order = await checkout(
      getCustomerId(event),
      event.headers.authorization ?? "",
      event.headers["idempotency-key"],
      readBody(event)
    );
    return reply(201, order);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { message: error.message });

    console.error(error); // shows up in CloudWatch logs
    return reply(500, { message: "Something went wrong." });
  }
}
