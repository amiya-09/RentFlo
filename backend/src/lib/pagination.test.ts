import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  pageQuerySchema,
  pageWhere,
  toPage,
} from './pagination.js';

describe('pageQuerySchema', () => {
  it('defaults the limit and converts it from a query string', () => {
    expect(pageQuerySchema.parse({})).toEqual({ limit: PAGE_LIMIT_DEFAULT });
    expect(pageQuerySchema.parse({ limit: '1' }).limit).toBe(1);
    expect(pageQuerySchema.parse({ limit: String(PAGE_LIMIT_MAX) }).limit).toBe(PAGE_LIMIT_MAX);
  });

  it('rejects a limit outside 1–100, a non-integer and a non-UUID cursor', () => {
    for (const query of [
      { limit: '0' },
      { limit: String(PAGE_LIMIT_MAX + 1) },
      { limit: 'abc' },
      { limit: '2.5' },
      { cursor: 'not-a-uuid' },
    ]) {
      expect(pageQuerySchema.safeParse(query).success).toBe(false);
    }
  });
});

describe('pageWhere', () => {
  it('is empty without a cursor and id > cursor with one', () => {
    const cursor = randomUUID();
    expect(pageWhere(undefined)).toEqual({});
    expect(pageWhere(cursor)).toEqual({ id: { gt: cursor } });
  });

  it('is id < cursor for a newest-first list', () => {
    const cursor = randomUUID();
    expect(pageWhere(undefined, 'desc')).toEqual({});
    expect(pageWhere(cursor, 'desc')).toEqual({ id: { lt: cursor } });
  });
});

describe('toPage', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${i}`, n: i }));

  it('returns every row and no cursor when there is no extra row', () => {
    expect(toPage(rows(2), 2)).toEqual({ items: rows(2), nextCursor: null });
    expect(toPage([], 2)).toEqual({ items: [], nextCursor: null });
  });

  it('drops the extra row and points the cursor at the last returned item', () => {
    const page = toPage(rows(3), 2);
    expect(page.items).toEqual(rows(2));
    expect(page.nextCursor).toBe('id-1');
  });
});
