// The two store rule routes.
import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { HttpError } from "./db";
import { getRules, updateRules } from "./rules";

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

export async function handler(event: any): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    switch (event.routeKey) {
      case "GET /api/v1/store-config":
        return reply(200, await getRules());
      case "PATCH /api/v1/store-config":
        return reply(200, await updateRules(getUserId(event), readBody(event)));
      default:
        return reply(404, { message: "Route not found." });
    }
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { message: error.message });

    console.error(error); // shows up in CloudWatch logs
    return reply(500, { message: "Something went wrong." });
  }
}
