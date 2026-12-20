// Small helpers for DynamoDB, plus the error type and input checks used by both files.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";

export const CATEGORIES_TABLE = process.env.CATEGORIES_TABLE!;
export const PRODUCTS_TABLE = process.env.PRODUCTS_TABLE!;

// Created once, outside the handler, so warm Lambdas reuse the connection.
// removeUndefinedValues lets us save objects whose optional fields are empty.
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

export async function getItem<T>(table: string, key: Record<string, string>): Promise<T | undefined> {
  const result = await db.send(new GetCommand({ TableName: table, Key: key }));
  return result.Item as T | undefined;
}

export async function getAll<T>(table: string): Promise<T[]> {
  const items: T[] = [];
  let startKey: Record<string, any> | undefined;

  // One scan returns at most 1 MB, so keep reading until there is no more.
  do {
    const result = await db.send(new ScanCommand({ TableName: table, ExclusiveStartKey: startKey }));
    items.push(...((result.Items ?? []) as T[]));
    startKey = result.LastEvaluatedKey;
  } while (startKey);

  return items;
}

export async function saveItem(table: string, item: object): Promise<void> {
  await db.send(new PutCommand({ TableName: table, Item: item as Record<string, any> }));
}

export async function deleteItem(table: string, key: Record<string, string>): Promise<void> {
  await db.send(new DeleteCommand({ TableName: table, Key: key }));
}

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

export function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${field} must be text.`);
  return value;
}
