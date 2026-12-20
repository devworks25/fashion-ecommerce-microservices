import { randomUUID } from "node:crypto";
import { GetCommand, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { CUSTOMERS_TABLE, HttpError, db, requireText } from "./db";

const MAX_ADDRESSES = 10;

interface Address {
  address_id: string;
  label: string;
  full_name: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postal_code: string;
  country: string;
  is_default: boolean;
}

interface Customer {
  customer_id: string;
  email: string;
  first_name: string;
  last_name: string;
  phone?: string;
  preferred_size?: string;
  addresses: Address[];
  created_at: string;
  updated_at: string;
}

const optional = (value: unknown) => (value ? String(value) : undefined);

export async function getCustomer(id: string): Promise<Customer> {
  const result = await db.send(new GetCommand({ TableName: CUSTOMERS_TABLE, Key: { customer_id: id } }));
  if (!result.Item) throw new HttpError(404, "Customer profile was not found.");
  return result.Item as Customer;
}

// Saves only if nobody else changed the profile since we read it.
async function save(customer: Customer): Promise<Customer> {
  const previous = customer.updated_at;
  customer.updated_at = new Date().toISOString();
  try {
    await db.send(
      new PutCommand({
        TableName: CUSTOMERS_TABLE,
        Item: customer,
        ConditionExpression: "attribute_not_exists(customer_id) OR updated_at = :previous",
        ExpressionAttributeValues: { ":previous": previous },
      })
    );
  } catch (error: any) {
    if (error.name === "ConditionalCheckFailedException") {
      throw new HttpError(409, "Your profile was changed by another request. Please try again.");
    }
    throw error;
  }
  return customer;
}

async function emailIsUsed(email: string): Promise<boolean> {
  let startKey: Record<string, any> | undefined;
  do {
    const result = await db.send(
      new ScanCommand({
        TableName: CUSTOMERS_TABLE,
        FilterExpression: "email = :email",
        ExpressionAttributeValues: { ":email": email },
        ExclusiveStartKey: startKey,
      })
    );
    if (result.Items?.length) return true;
    startKey = result.LastEvaluatedKey;
  } while (startKey);
  return false;
}

export async function createCustomer(id: string, tokenEmail: string | undefined, body: any) {
  const email = requireText(body.email || tokenEmail, "email").toLowerCase();
  if (await emailIsUsed(email)) throw new HttpError(409, "A profile with this email already exists.");

  const now = new Date().toISOString();
  return save({
    customer_id: id,
    email,
    first_name: requireText(body.first_name, "first_name"),
    last_name: requireText(body.last_name, "last_name"),
    phone: optional(body.phone),
    preferred_size: optional(body.preferred_size),
    addresses: [],
    created_at: now,
    updated_at: now,
  });
}

export async function updateCustomer(id: string, body: any) {
  const customer = await getCustomer(id);
  if (body.first_name !== undefined) customer.first_name = requireText(body.first_name, "first_name");
  if (body.last_name !== undefined) customer.last_name = requireText(body.last_name, "last_name");
  if (body.phone !== undefined) customer.phone = optional(body.phone);
  if (body.preferred_size !== undefined) customer.preferred_size = optional(body.preferred_size);
  return save(customer);
}

// Builds a clean address, keeping old values that were not sent.
function buildAddress(body: any, old?: Address): Address {
  const data = { ...old, ...body };
  return {
    address_id: old?.address_id ?? randomUUID(),
    label: String(data.label || "Home"),
    full_name: requireText(data.full_name, "full_name"),
    phone: requireText(data.phone, "phone"),
    line1: requireText(data.line1, "line1"),
    line2: optional(data.line2),
    city: requireText(data.city, "city"),
    state: requireText(data.state, "state"),
    postal_code: requireText(data.postal_code, "postal_code"),
    country: String(data.country || "IN"),
    is_default: data.is_default === true,
  };
}

// Exactly one address is the default: the chosen one, or else the first.
function fixDefault(addresses: Address[], chosenId?: string): void {
  const id = chosenId ?? addresses.find((a) => a.is_default)?.address_id ?? addresses[0]?.address_id;
  for (const address of addresses) address.is_default = address.address_id === id;
}

export async function addAddress(id: string, body: any) {
  const customer = await getCustomer(id);
  if (customer.addresses.length >= MAX_ADDRESSES) {
    throw new HttpError(400, `You can save up to ${MAX_ADDRESSES} addresses.`);
  }
  const address = buildAddress(body);
  customer.addresses.push(address);
  fixDefault(customer.addresses, address.is_default ? address.address_id : undefined);
  return save(customer);
}

export async function updateAddress(id: string, addressId: string, body: any) {
  const customer = await getCustomer(id);
  const index = customer.addresses.findIndex((a) => a.address_id === addressId);
  if (index < 0) throw new HttpError(404, "Address not found.");

  customer.addresses[index] = buildAddress(body, customer.addresses[index]);
  fixDefault(customer.addresses, body.is_default === true ? addressId : undefined);
  return save(customer);
}

export async function deleteAddress(id: string, addressId: string) {
  const customer = await getCustomer(id);
  const remaining = customer.addresses.filter((a) => a.address_id !== addressId);
  if (remaining.length === customer.addresses.length) throw new HttpError(404, "Address not found.");

  customer.addresses = remaining;
  fixDefault(customer.addresses);
  return save(customer);
}
