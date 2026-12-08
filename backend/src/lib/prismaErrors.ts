import { Prisma } from '../../generated/prisma/client.js';

// A user-defined type guard: the return type `value is Record<string, unknown>` tells
// TypeScript that when this returns true, `value` is an object whose properties we may
// read (as `unknown`). It lets us walk an untyped error payload without `any`.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// The name of the constraint a Prisma error with this `code` violated, or undefined if
// `err` is something else.
//
// With a driver adapter (Prisma 7 + pg) the name is not in the classic `meta.target`; it
// arrives as meta.driverAdapterError.cause.constraint.index, for unique violations (P2002)
// and foreign-key violations (P2003) alike. Both checked against real failures, and the
// tests that map them to 409s would fail if it moved.
function violatedConstraint(err: unknown, code: 'P2002' | 'P2003'): string | undefined {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== code) {
    return undefined;
  }
  const adapterError = err.meta?.['driverAdapterError'];
  const cause = isRecord(adapterError) ? adapterError['cause'] : undefined;
  const constraint = isRecord(cause) ? cause['constraint'] : undefined;
  const index = isRecord(constraint) ? constraint['index'] : undefined;
  return typeof index === 'string' ? index : undefined;
}

// If `err` is a unique-constraint violation (Prisma P2002), the name of the index that was
// violated, e.g. "User_email_key"; otherwise undefined.
export function uniqueViolationIndex(err: unknown): string | undefined {
  return violatedConstraint(err, 'P2002');
}

// If `err` is a foreign-key violation (Prisma P2003), the name of the constraint, e.g.
// "Lease_flatId_fkey" when deleting a flat that a lease refers to; otherwise undefined.
export function foreignKeyViolation(err: unknown): string | undefined {
  return violatedConstraint(err, 'P2003');
}
