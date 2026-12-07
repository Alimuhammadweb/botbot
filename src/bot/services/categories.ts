/** Site categories: fetch, cache (shared in PostgreSQL, not per-process) and pagination. Names are never hard-coded. */
import { CATEGORY_PAGE_SIZE } from "../constants";
import { kvGet, kvSet } from "../db/updates";
import { Category, type SiteClient } from "@/services/website-api";

const KEY = "site:categories";

interface Stored {
  id: number;
  key: string;
  order: number;
  names: Record<string, unknown>;
  slugs: Record<string, unknown>;
}

const fromStored = (items: Stored[]) => items.map((s) => new Category(s.id, s.key, s.order, s.names, s.slugs));

export async function getCategories(site: SiteClient, cacheMs: number, force = false): Promise<Category[]> {
  if (!force) {
    const cached = await kvGet<Stored[]>(KEY);
    if (cached && Array.isArray(cached.value) && Date.now() - cached.updatedAt.getTime() < cacheMs) {
      return fromStored(cached.value);
    }
  }
  const categories = await site.fetchCategories(); // throws ApiError
  await kvSet(
    KEY,
    categories.map((c): Stored => ({ id: c.id, key: c.key, order: c.order, names: c.names, slugs: c.slugs })),
  );
  return categories;
}

/** key -> display name from the cache (no network; stale entries are fine for labels). */
export async function categoryNames(): Promise<Record<string, string>> {
  const cached = await kvGet<Stored[]>(KEY);
  const map: Record<string, string> = {};
  if (cached && Array.isArray(cached.value)) {
    for (const c of fromStored(cached.value)) map[c.key] = c.name("uz");
  }
  return map;
}

export function paginate(categories: Category[], page: number, size = CATEGORY_PAGE_SIZE): [Category[], number, number] {
  const pages = Math.max(1, Math.ceil(categories.length / size));
  const p = Math.min(Math.max(page, 0), pages - 1);
  return [categories.slice(p * size, (p + 1) * size), p, pages];
}
