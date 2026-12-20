// Loads the sample data in data.json into DynamoDB, using your AWS CLI login.
//   node seed/seed.mjs            write to AWS
//   node seed/seed.mjs --dry-run  only show what would be written
// Tables that already hold data are left alone.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const region = process.env.AWS_REGION || "us-east-1";
const dryRun = process.argv.includes("--dry-run");
const data = JSON.parse(readFileSync(new URL("./data.json", import.meta.url)));
const now = new Date().toISOString();

// The same rows the Lambdas would save.
const rows = { categories: [], products: [], inventory: [], customers: [] };
const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

for (const category of data.categories) {
  const category_id = randomUUID();
  rows.categories.push({ category_id, ...category, created_at: now, updated_at: now });

  for (const { sizes, colors, stock, ...product } of data.products[category.slug] ?? []) {
    const product_id = randomUUID();
    const variants = colors.flatMap((color) =>
      sizes.map((size) => ({
        sku: `${product_id.slice(0, 6)}-${color}-${size}`.toUpperCase().replace(/[^A-Z0-9]+/g, "-"),
        size,
        color,
      }))
    );
    for (const { sku } of variants) {
      rows.inventory.push({ sku, product_id, quantity_available: stock, updated_at: now });
    }
    rows.products.push({
      product_id,
      category_id,
      ...product,
      description: `${product.name} by ${product.brand}, made from ${product.material.toLowerCase()}.`,
      image_urls: [1, 2].map((n) => `https://images.example.com/fashion/${slugify(product.name)}-${n}.jpg`),
      is_active: true,
      variants,
      created_at: now,
      updated_at: now,
    });
  }
}

// These customers are not Okta users, so nobody can log in as them.
for (const { customer_id, address, ...customer } of data.customers) {
  rows.customers.push({
    customer_id,
    ...customer,
    addresses: [{ address_id: randomUUID(), ...address, is_default: true }],
    created_at: now,
    updated_at: now,
  });
}

function aws(...args) {
  const out = execFileSync("aws", ["dynamodb", ...args, "--region", region, "--output", "json"], { encoding: "utf8" });
  return JSON.parse(out || "{}");
}

// Turns a plain value into the DynamoDB format.
function toAttr(value) {
  if (typeof value === "string") return { S: value };
  if (typeof value === "number") return { N: String(value) };
  if (typeof value === "boolean") return { BOOL: value };
  if (Array.isArray(value)) return { L: value.map(toAttr) };
  return { M: toItem(value) };
}
function toItem(object) {
  return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, toAttr(value)]));
}

const hasData = (name) => aws("scan", "--table-name", `${name}-staging`, "--select", "COUNT").Count > 0;

function write(name) {
  const table = `${name}-staging`;
  // DynamoDB takes at most 25 rows in one call.
  for (let i = 0; i < rows[name].length; i += 25) {
    let pending = { [table]: rows[name].slice(i, i + 25).map((row) => ({ PutRequest: { Item: toItem(row) } })) };
    for (let attempt = 1; Object.keys(pending).length > 0; attempt++) {
      if (attempt > 5) throw new Error(`${table}: some rows were not written`);
      pending = aws("batch-write-item", "--request-items", JSON.stringify(pending)).UnprocessedItems ?? {};
    }
  }
  console.log(`${table}: ${rows[name].length} rows written`);
}

// Products and stock point at category ids, so these three are loaded together or not at all.
const groups = [["categories", "products", "inventory"], ["customers"]];

for (const group of groups) {
  if (dryRun) {
    for (const name of group) console.log(`${name}-staging: would write ${rows[name].length} rows`);
  } else if (group.some(hasData)) {
    console.log(`Skipped ${group.join(", ")}: there is data already.`);
  } else {
    group.forEach(write);
  }
}
