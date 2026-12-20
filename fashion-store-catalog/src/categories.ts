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

export interface Category {
  category_id: string;
  name: string;
  slug: string; // used in web addresses, for example "women"
  description?: string;
  parent_id?: string; // set for sub categories
  image_url?: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

function makeSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Checks the rules that need to look at other categories.
async function checkCategory(category: Category): Promise<void> {
  if (!category.slug) throw new HttpError(400, "slug cannot be empty.");

  const all = await getAll<Category>(CATEGORIES_TABLE);
  const others = all.filter((c) => c.category_id !== category.category_id);

  if (others.some((c) => c.slug === category.slug)) {
    throw new HttpError(409, `The slug '${category.slug}' is already used.`);
  }
  if (category.parent_id && !others.some((c) => c.category_id === category.parent_id)) {
    throw new HttpError(400, "Parent category does not exist.");
  }
}

// Builds a clean category from the request body, keeping old values that were not sent.
function buildCategory(body: any, old?: Category): Category {
  const data = { ...old, ...body };
  const name = requireText(data.name, "name");
  const now = new Date().toISOString();

  return {
    category_id: old?.category_id ?? randomUUID(),
    name,
    slug: makeSlug(optionalText(data.slug, "slug") ?? name),
    description: optionalText(data.description, "description"),
    parent_id: optionalText(data.parent_id, "parent_id"),
    image_url: optionalText(data.image_url, "image_url"),
    sort_order: Number(data.sort_order ?? 0) || 0,
    created_at: old?.created_at ?? now,
    updated_at: now,
  };
}

export async function listCategories() {
  const items = await getAll<Category>(CATEGORIES_TABLE);
  items.sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
  return { items };
}

export async function getCategory(id: string): Promise<Category> {
  const category = await getItem<Category>(CATEGORIES_TABLE, { category_id: id });
  if (!category) throw new HttpError(404, "Category not found.");
  return category;
}

export async function getCategoryBySlug(slug: string): Promise<Category> {
  const all = await getAll<Category>(CATEGORIES_TABLE);
  const category = all.find((c) => c.slug === slug);
  if (!category) throw new HttpError(404, "Category not found.");
  return category;
}

export async function createCategory(body: any): Promise<Category> {
  const category = buildCategory(body);
  await checkCategory(category);
  await saveItem(CATEGORIES_TABLE, category);
  return category;
}

export async function updateCategory(id: string, body: any): Promise<Category> {
  const category = buildCategory(body, await getCategory(id));
  if (category.parent_id === id) throw new HttpError(400, "A category cannot be its own parent.");
  await checkCategory(category);
  await saveItem(CATEGORIES_TABLE, category);
  return category;
}

export async function deleteCategory(id: string): Promise<void> {
  await getCategory(id);

  // Deleting a category in use would leave products pointing at nothing.
  const products = await getAll<{ category_id: string }>(PRODUCTS_TABLE);
  if (products.some((p) => p.category_id === id)) {
    throw new HttpError(409, "This category still has products.");
  }
  await deleteItem(CATEGORIES_TABLE, { category_id: id });
}
