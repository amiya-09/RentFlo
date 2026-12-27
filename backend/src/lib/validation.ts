import { z } from 'zod';
import { notFound } from './AppError.js';

// Shared field rules, so login and tenant creation normalise emails the same way.

// Trim and lowercase before checking the format, so "  Owner@Example.COM " matches the
// row stored as "owner@example.com" (emails are stored lowercased; the unique index on
// User.email is therefore case-insensitive in practice). 254 is the longest valid address.
export const emailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

// A password being *set* (accepting an invite; later, reset and change). Length only, per
// NIST SP 800-63B: composition rules ("a digit and a symbol") push people to predictable
// patterns. Not trimmed: spaces are valid characters. 128 caps the scrypt work per request.
// (Checking a password at login allows 1–128: the minimum applies only when setting one.)
export const newPasswordSchema = z.string().min(12).max(128);

// Indian mobile numbers only, stored in E.164 form (+91 and 10 digits): the form SMS and
// WhatsApp APIs expect. Accepts "98765 43210", "098765-43210", "+91 98765 43210",
// "919876543210". A mobile number starts with 6, 7, 8 or 9.
export const indianMobileSchema = z
  .string()
  .transform((value) => value.replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^(?:\+91|91|0)?[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number'))
  .transform((digits) => `+91${digits.slice(-10)}`);

// Route params for /:id routes. Every id is a UUID (ARCHITECTURE §1).
export const idParamsSchema = z.object({ id: z.uuid() });

// An id in a request body. Lowercased, because Postgres gives uuids back in lowercase and some
// services compare the two.
export const idSchema = z.uuid().transform((id) => id.toLowerCase());

// The `:id` from req.params, or a 404 naming the entity. A malformed id can't match any
// row, so it's a 404 like an unknown one, and it never reaches Postgres, where a `::uuid`
// cast would fail with a 500.
export function parseIdParam(params: unknown, what: string): string {
  const parsed = idParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw notFound(what);
  }
  return parsed.data.id;
}

// A true/false query-string flag (`?archived=true`). Exactly "true", "false", "1" or "0";
// anything else is a 400. Two traps avoided:
// - z.coerce.boolean() runs Boolean("false"), which is true (any non-empty string is).
// - z.stringbool()'s defaults also accept yes/no, on/off, y/n and enabled/disabled in any
//   case; a narrow list keeps the API contract small and documented.
// This one has no default: a filter where "absent" means "don't filter" (`?overdue` left out
// lists overdue and not overdue alike) adds .optional().
export const queryFlagValueSchema = z.stringbool({
  truthy: ['true', '1'],
  falsy: ['false', '0'],
  case: 'sensitive',
});

// The usual form: absent means false (`?archived` left out lists live records).
export const queryFlagSchema = queryFlagValueSchema.default(false);

// Why a money record was corrected (a credit note, a void, a reversal). Required: it's shown
// beside the record and kept in the audit log.
export const reasonSchema = z.string().trim().min(1).max(500);

// Money (ARCHITECTURE §1): integer paise, sent as a JSON number. The frontend converts
// rupees. z.number() doesn't coerce, so "150000" (a string) is a 400, and .int() rejects
// 1500.5. The upper bound is Postgres's `integer` maximum: above it Postgres would fail
// with "integer out of range", which we'd answer as a 500; Zod makes it a clean 400.
export const INT32_MAX = 2_147_483_647;

// Rent and other charges: at least 1 paisa (Lease_money requires rent > 0).
export const positivePaiseSchema = z.number().int().min(1).max(INT32_MAX);

// Deposits and similar amounts where 0 means "none".
export const nonNegativePaiseSchema = z.number().int().min(0).max(INT32_MAX);

// A user-defined type guard: the return type `value is Record<string, unknown>` tells
// TypeScript that when this returns true, `value` is an object whose properties we may
// read (as `unknown`). It lets us walk data of unknown shape without `any`.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
