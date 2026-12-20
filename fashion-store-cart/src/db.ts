// DynamoDB connection, plus the error type and input checks.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export const CART_TABLE = process.env.CART_TABLE!;

// Created once, outside the handler, so warm Lambdas reuse the connection.
export const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// Throw this to answer with a specific status code and message.
export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, `${field} is required.`);
  }
  return value.trim();
}

export function requireQuantity(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10) {
    throw new HttpError(400, "quantity must be a whole number from 1 to 10.");
  }
  return value;
}
