// One Lambda for every customer route.
import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { addAddress, createCustomer, deleteAddress, getCustomer, updateAddress, updateCustomer } from "./customers";
import { HttpError } from "./db";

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
  const { customer_id = "", address_id = "" } = event.pathParameters ?? {};

  // Admin route: looks up someone else, so the id comes from the path.
  if (event.routeKey === "GET /api/v1/customers/{customer_id}") return reply(200, await getCustomer(customer_id));

  const userId = getUserId(event);
  const claims = event.requestContext.authorizer.jwt.claims;
  const tokenEmail = claims.email ?? (String(claims.sub).includes("@") ? claims.sub : undefined);

  switch (event.routeKey) {
    case "POST /api/v1/customers/me":
      return reply(201, await createCustomer(userId, tokenEmail, readBody(event)));
    case "GET /api/v1/customers/me":
      return reply(200, await getCustomer(userId));
    case "PATCH /api/v1/customers/me":
      return reply(200, await updateCustomer(userId, readBody(event)));
    case "GET /api/v1/customers/me/addresses":
      return reply(200, (await getCustomer(userId)).addresses);
    case "POST /api/v1/customers/me/addresses":
      return reply(201, await addAddress(userId, readBody(event)));
    case "PATCH /api/v1/customers/me/addresses/{address_id}":
      return reply(200, await updateAddress(userId, address_id, readBody(event)));
    case "DELETE /api/v1/customers/me/addresses/{address_id}":
      return reply(200, await deleteAddress(userId, address_id));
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
