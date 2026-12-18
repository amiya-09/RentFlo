import { prisma } from '../lib/prisma.js';

// Which sign each ledger type may have, according to the database itself. The sign CHECK's
// text is read from the catalog and evaluated over every (type, ±1) pair, so a migration that
// changes it, or a type added to the enum but not to the CHECK, shows up here.
//
// The condition, the constraint name and the enum name all come from our own code and the
// database catalog, never from a request, so building the query from them is safe.
export async function allowedSigns(
  constraint: string,
  enumType: string,
): Promise<{ type: string; sign: number }[]> {
  const [row] = await prisma.$queryRaw<{ definition: string }[]>`
    SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = ${constraint}`;
  if (row === undefined) {
    throw new Error(`No constraint named ${constraint}`);
  }
  const condition = row.definition.replace(/^CHECK /, '');
  return prisma.$queryRawUnsafe<{ type: string; sign: number }[]>(`
    SELECT type::text AS type, "amountPaise" AS sign FROM (
      SELECT t AS type, s AS "amountPaise"
      FROM unnest(enum_range(NULL::"${enumType}")) AS t
      CROSS JOIN (VALUES (1), (-1)) AS v(s)
    ) AS probe
    WHERE ${condition}
    ORDER BY 1`);
}

// A sign table as allowedSigns returns it, sorted the same way.
export function signRows(table: Record<string, 1 | -1>): { type: string; sign: number }[] {
  return Object.entries(table)
    .map(([type, sign]) => ({ type, sign }))
    .sort((a, b) => a.type.localeCompare(b.type));
}
