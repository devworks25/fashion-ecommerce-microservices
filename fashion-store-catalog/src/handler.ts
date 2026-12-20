// One Lambda for every catalog route. API Gateway tells us which route matched.
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import {
  createCategory,
  deleteCategory,
  getCategory,
  getCategoryBySlug,
  listCategories,
  updateCategory,
} from "./categories";
import { HttpError } from "./db";
import {
  addVariant,
  createProduct,
  deleteProduct,
  getProduct,
  listProducts,
  updateProduct,
} from "./products";

function reply(status: number, data?: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: status,
    headers: { "content-type": "application/json" },
    body: data === undefined ? "" : JSON.stringify(data),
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
  const { category_id = "", product_id = "", slug = "" } = event.pathParameters ?? {};

  // These must match the route keys in API Gateway exactly.
  switch (event.routeKey) {
    case "GET /api/v1/categories":
      return reply(200, await listCategories());
    case "POST /api/v1/categories":
      return reply(201, await createCategory(readBody(event)));
    case "GET /api/v1/categories/slug/{slug}":
      return reply(200, await getCategoryBySlug(slug));
    case "GET /api/v1/categories/{category_id}":
      return reply(200, await getCategory(category_id));
    case "PATCH /api/v1/categories/{category_id}":
      return reply(200, await updateCategory(category_id, readBody(event)));
    case "DELETE /api/v1/categories/{category_id}":
      await deleteCategory(category_id);
      return reply(204);

    case "GET /api/v1/products":
      return reply(200, await listProducts(event.queryStringParameters ?? {}));
    case "POST /api/v1/products":
      return reply(201, await createProduct(readBody(event)));
    case "GET /api/v1/products/{product_id}":
      return reply(200, await getProduct(product_id));
    case "PATCH /api/v1/products/{product_id}":
      return reply(200, await updateProduct(product_id, readBody(event)));
    case "DELETE /api/v1/products/{product_id}":
      await deleteProduct(product_id);
      return reply(204);
    case "POST /api/v1/products/{product_id}/variants":
      return reply(201, await addVariant(product_id, readBody(event)));

    default:
      return reply(404, { message: "Route not found." });
  }
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    return await route(event);
  } catch (error) {
    if (error instanceof HttpError) return reply(error.status, { message: error.message });

    console.error(error); // shows up in CloudWatch logs
    return reply(500, { message: "Something went wrong." });
  }
}
