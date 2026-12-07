import { Prisma } from '../../generated/prisma/client.js';

// A user-defined type guard: the return type `value is Record<string, unknown>` tells
// TypeScript that when this returns true, `value` is an object whose properties we may
// read (as `unknown`). It lets us walk an untyped error payload without `any`.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// If `err` is a unique-constraint violation (Prisma P2002), the name of the index that was
// violated, e.g. "User_email_key"; otherwise undefined.
//
// With a driver adapter (Prisma 7 + pg) the index name is not in the classic
// `meta.target`; it arrives as meta.driverAdapterError.cause.constraint.index. Checked
// against a real duplicate insert, and the tenants tests would fail if it moved.
export function uniqueViolationIndex(err: unknown): string | undefined {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
    return undefined;
  }
  const adapterError = err.meta?.['driverAdapterError'];
  const cause = isRecord(adapterError) ? adapterError['cause'] : undefined;
  const constraint = isRecord(cause) ? cause['constraint'] : undefined;
  const index = isRecord(constraint) ? constraint['index'] : undefined;
  return typeof index === 'string' ? index : undefined;
}
