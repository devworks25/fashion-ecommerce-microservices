import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { STORE_CONFIG_TABLE, HttpError, db } from "./db";

// Used until an admin saves their own rules.
const DEFAULTS = {
  currency: "INR",
  shipping_fee: 99,
  express_shipping_fee: 199,
  free_shipping_threshold: 1999,
  standard_delivery_days: 5,
  express_delivery_days: 2,
  default_carrier: "Store Logistics",
  max_cart_lines: 40,
};

export async function getRules(): Promise<any> {
  const result = await db.send(
    new GetCommand({ TableName: STORE_CONFIG_TABLE, Key: { config_id: "store_rules" }, ConsistentRead: true })
  );
  const { config_id, ...saved } = result.Item ?? {};
  return { ...DEFAULTS, version: 0, ...saved };
}

function check(rules: typeof DEFAULTS): void {
  const fail = (message: string) => {
    throw new HttpError(400, message);
  };
  const whole = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;

  if (!/^[A-Z]{3}$/.test(rules.currency)) fail("currency must be a 3 letter code.");
  for (const field of ["shipping_fee", "express_shipping_fee", "free_shipping_threshold"] as const) {
    if (typeof rules[field] !== "number" || rules[field] < 0) fail(`${field} must be 0 or more.`);
  }
  for (const field of ["standard_delivery_days", "express_delivery_days"] as const) {
    if (!whole(rules[field], 1, 30)) fail(`${field} must be from 1 to 30.`);
  }
  if (rules.express_delivery_days > rules.standard_delivery_days) fail("Express cannot be slower than standard.");
  if (typeof rules.default_carrier !== "string" || rules.default_carrier.length < 2) fail("default_carrier is too short.");
  if (!whole(rules.max_cart_lines, 1, 49)) fail("max_cart_lines must be from 1 to 49.");
}

export async function updateRules(userId: string, body: any) {
  const current = await getRules();
  if (body.expected_version !== undefined && body.expected_version !== current.version) {
    throw new HttpError(409, `Store rules are at version ${current.version}. Read them again and retry.`);
  }

  // Only known fields are copied, so nothing unexpected gets saved.
  const rules: any = {};
  for (const field of Object.keys(DEFAULTS)) rules[field] = body[field] ?? current[field];
  check(rules);

  const item = {
    ...rules,
    config_id: "store_rules",
    version: current.version + 1,
    updated_at: new Date().toISOString(),
    updated_by: userId,
  };
  try {
    await db.send(
      new PutCommand({
        TableName: STORE_CONFIG_TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(config_id) OR version = :version",
        ExpressionAttributeValues: { ":version": current.version },
      })
    );
  } catch (error: any) {
    if (error.name === "ConditionalCheckFailedException") {
      throw new HttpError(409, "Store rules were changed by someone else. Please retry.");
    }
    throw error;
  }
  return getRules();
}
