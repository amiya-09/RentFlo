import { z } from 'zod';

// Cursor (keyset) pagination for every list endpoint (ARCHITECTURE §1).
// Request:  ?limit=50&cursor=<id of the last item on the previous page>
// Response: { items, nextCursor }   (nextCursor is null on the last page)
//
// Rows are ordered by id. Ids are UUIDv7, which sort by creation time (to the
// millisecond), so a list reads oldest first. Unlike OFFSET, a cursor page doesn't shift
// when rows are added while someone is paging, and Postgres seeks straight to the cursor
// in the primary-key index instead of counting past the skipped rows.

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 100;

// Query-string values arrive as strings, so `limit` is converted to a number first.
export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(PAGE_LIMIT_MAX).default(PAGE_LIMIT_DEFAULT),
  cursor: z.uuid().optional(),
});

export type PageQuery = z.infer<typeof pageQuerySchema>;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// Which way a list runs. Oldest first ('asc') is the default; a list chooses newest first
// ('desc') when its readers want the latest rows on page one (invoices: this month's bills).
// It's a per-list choice, documented with the list (ARCHITECTURE §1 Pagination).
export type PageOrder = 'asc' | 'desc';

// The `where` part for "after the cursor": `id > cursor` oldest first, `id < cursor` newest
// first (the list's orderBy must match). A plain condition rather than Prisma's own
// `cursor:` option: Prisma's needs the cursor row to still exist (hard delete can remove
// it), and a plain condition merges cleanly with each list's filters.
export function pageWhere(
  cursor: string | undefined,
  order: PageOrder = 'asc',
): { id?: { gt: string } | { lt: string } } {
  if (cursor === undefined) {
    return {};
  }
  return { id: order === 'asc' ? { gt: cursor } : { lt: cursor } };
}

// Callers fetch `limit + 1` rows ordered by id ascending. The extra row only tells us
// another page exists; it isn't returned.
//
// A generic constraint: `T extends { id: string }` means "any row type, as long as it has
// a string id". The helper can read `id` to build the cursor, and the caller still gets
// back items of its own type (Building, Tenant, ...), not a vaguer one.
export function toPage<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  if (rows.length <= limit) {
    return { items: rows, nextCursor: null };
  }
  const items = rows.slice(0, limit);
  return { items, nextCursor: items[items.length - 1]?.id ?? null };
}
