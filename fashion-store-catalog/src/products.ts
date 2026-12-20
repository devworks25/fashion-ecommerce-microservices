import { randomUUID } from "node:crypto";
import {
  CATEGORIES_TABLE,
  PRODUCTS_TABLE,
  HttpError,
  deleteItem,
  getAll,
  getItem,
  optionalText,
  requireText,
  saveItem,
} from "./db";

interface Variant {
  sku: string; // unique code for one size and color
  size: string;
  color: string;
}

interface Product {
  product_id: string;
  name: string;
  description?: string;
  category_id: string;
  brand?: string;
  price: number;
  compare_at_price?: number; // the old price, shown struck out
  material?: string;
  tags: string[];
  image_urls: string[];
  is_active: boolean;
  variants: Variant[];
  created_at: string;
  updated_at: string;
}

// Adds the fields that can be worked out, so they are never stored twice.
function toResponse(product: Product) {
  return {
    ...product,
    currency: process.env.CURRENCY || "INR",
    sizes: [...new Set(product.variants.map((v) => v.size))],
    colors: [...new Set(product.variants.map((v) => v.color))],
  };
}

function requirePrice(value: unknown, field: string): number {
  if (typeof value !== "number" || !(value > 0)) {
    throw new HttpError(400, `${field} must be a number above 0.`);
  }
  return value;
}

function textList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new HttpError(400, `${field} must be a list of text.`);
  }
  return value;
}

function buildVariant(input: any, productId: string): Variant {
  const size = requireText(input?.size, "variant size");
  const color = requireText(input?.color, "variant color");
  // Make a SKU when none is given, for example "A1B2C3-NAVY-BLUE-M".
  const made = `${productId.slice(0, 6)}-${color}-${size}`;
  const sku = (optionalText(input.sku, "sku") || made).toUpperCase().replace(/[^A-Z0-9]+/g, "-");
  return { sku, size, color };
}

// A SKU must belong to only one variant in the whole store.
async function checkVariants(product: Product): Promise<void> {
  const others = (await getAll<Product>(PRODUCTS_TABLE)).filter((p) => p.product_id !== product.product_id);
  const used = new Set(others.flatMap((p) => p.variants.map((v) => v.sku)));
  const pairs = new Set<string>();

  for (const variant of product.variants) {
    const pair = `${variant.size}/${variant.color}`.toLowerCase();
    if (pairs.has(pair)) throw new HttpError(409, `Variant ${pair} is listed twice.`);
    if (used.has(variant.sku)) throw new HttpError(409, `SKU ${variant.sku} is already used.`);
    pairs.add(pair);
    used.add(variant.sku);
  }
}

// Builds a clean product from the request body, keeping old values that were not sent.
async function buildProduct(body: any, old?: Product): Promise<Product> {
  const data = { ...old, ...body };
  const productId = old?.product_id ?? randomUUID();
  const now = new Date().toISOString();

  const categoryId = requireText(data.category_id, "category_id");
  if (!(await getItem(CATEGORIES_TABLE, { category_id: categoryId }))) {
    throw new HttpError(400, "Category does not exist.");
  }

  const price = requirePrice(data.price, "price");
  const compareAt = data.compare_at_price == null ? undefined : requirePrice(data.compare_at_price, "compare_at_price");
  if (compareAt !== undefined && compareAt < price) {
    throw new HttpError(400, "compare_at_price cannot be lower than price.");
  }

  // Variants are set when the product is created. Later, use the variants route.
  let variants = old?.variants;
  if (!variants) {
    if (!Array.isArray(body.variants) || body.variants.length === 0) {
      throw new HttpError(400, "At least one variant is required.");
    }
    variants = body.variants.map((v: any) => buildVariant(v, productId));
  }

  return {
    product_id: productId,
    name: requireText(data.name, "name"),
    description: optionalText(data.description, "description"),
    category_id: categoryId,
    brand: optionalText(data.brand, "brand"),
    price,
    compare_at_price: compareAt,
    material: optionalText(data.material, "material"),
    tags: textList(data.tags, "tags"),
    image_urls: textList(data.image_urls, "image_urls"),
    is_active: data.is_active !== false,
    variants: variants!,
    created_at: old?.created_at ?? now,
    updated_at: now,
  };
}

async function findProduct(id: string): Promise<Product> {
  const product = await getItem<Product>(PRODUCTS_TABLE, { product_id: id });
  if (!product) throw new HttpError(404, "Product not found.");
  return product;
}

// Reads the whole table and filters here. Simple, and fine for a small catalog.
export async function listProducts(query: Record<string, string | undefined>) {
  const { category_id, size, color, brand, search, min_price, max_price } = query;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  const found = (await getAll<Product>(PRODUCTS_TABLE)).filter((p) => {
    const text = [p.name, p.brand, p.description, p.material, ...p.tags].join(" ").toLowerCase();
    return (
      p.is_active &&
      (!category_id || p.category_id === category_id) &&
      (!size || p.variants.some((v) => same(v.size, size))) &&
      (!color || p.variants.some((v) => same(v.color, color))) &&
      (!brand || same(p.brand ?? "", brand)) &&
      (!search || text.includes(search.toLowerCase())) &&
      (!min_price || p.price >= Number(min_price)) &&
      (!max_price || p.price <= Number(max_price))
    );
  });

  // ?sort_by=price or created_at, ?sort_direction=asc or desc
  const direction = query.sort_direction === "desc" ? -1 : 1;
  found.sort((a, b) =>
    query.sort_by === "created_at"
      ? a.created_at.localeCompare(b.created_at) * direction
      : (a.price - b.price) * direction
  );

  // next_token is simply the position where the next page starts.
  const limit = Math.min(Math.max(Math.floor(Number(query.limit)) || 20, 1), 100);
  const start = Math.max(Math.floor(Number(query.next_token)) || 0, 0);
  const end = start + limit;

  return {
    items: found.slice(start, end).map(toResponse),
    next_token: end < found.length ? String(end) : null,
  };
}

export async function getProduct(id: string) {
  return toResponse(await findProduct(id));
}

export async function createProduct(body: any) {
  const product = await buildProduct(body);
  await checkVariants(product);
  await saveItem(PRODUCTS_TABLE, product);
  return toResponse(product);
}

export async function updateProduct(id: string, body: any) {
  const product = await buildProduct(body, await findProduct(id));
  await saveItem(PRODUCTS_TABLE, product);
  return toResponse(product);
}

export async function addVariant(id: string, body: any) {
  const product = await findProduct(id);
  product.variants.push(buildVariant(body, id));
  product.updated_at = new Date().toISOString();
  await checkVariants(product);
  await saveItem(PRODUCTS_TABLE, product);
  return toResponse(product);
}

export async function deleteProduct(id: string): Promise<void> {
  await findProduct(id);
  await deleteItem(PRODUCTS_TABLE, { product_id: id });
}
