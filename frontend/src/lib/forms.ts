import type { FieldValues, Path, UseFormSetError } from 'react-hook-form';
import { z } from 'zod';
import { ApiError, NetworkError } from './api';
import { isIsoDate } from './dates';
import { parseRupeesToPaise } from './money';

// Puts a refused request's messages where the person will see them (ARCHITECTURE §8):
// - each `details` entry whose path starts with one of `fields` goes under that input, via
//   React Hook Form's setError. The API's path ["lines", 2, "amountPaise"] becomes RHF's own
//   name "lines.2.amountPaise", because form fields are named exactly like the body's keys;
// - everything else comes back as the text for the banner at the top of the form: details
//   about fields the form doesn't have (so nothing is lost), or the message of a refusal
//   that isn't about fields (409 ARCHIVED, 401 INVALID_CREDENTIALS…). null when every
//   message found its field.
//
// `fields` is typed `(keyof T & string)[]`: `keyof T` is the union of the form's field names,
// and `& string` drops number and symbol keys, so a misspelt field name is a type error.
export function applyApiError<T extends FieldValues>(
  err: unknown,
  setError: UseFormSetError<T>,
  fields: readonly (keyof T & string)[],
): string | null {
  if (err instanceof NetworkError) {
    return err.message;
  }
  if (!(err instanceof ApiError)) {
    return 'Something went wrong. Try again, and reload the page if it keeps happening.';
  }
  if (err.details.length === 0) {
    return err.message;
  }

  const unplaced: string[] = [];
  for (const detail of err.details) {
    const [first] = detail.path;
    if (typeof first === 'string' && (fields as readonly string[]).includes(first)) {
      // The server's path is a plain string to TypeScript; RHF wants one of the form's
      // paths. The check above makes this one true at its first segment, which is what the
      // cast claims (a deeper segment that doesn't exist only shows no message).
      setError(detail.path.join('.') as Path<T>, { type: 'server', message: detail.message });
    } else {
      unplaced.push(detail.message);
    }
  }
  return unplaced.length === 0 ? null : unplaced.join(' ');
}

// The one message to show for a failed action that has no fields of its own: a confirm
// dialog, a "Load more", a page that couldn't load. applyApiError with no fields, so every
// detail joins the text.
export function errorText(err: unknown): string {
  return applyApiError<FieldValues>(err, () => undefined, []) ?? '';
}

// A write that may have happened although it didn't say so: no answer, or a 5xx. The screen says
// "we couldn't tell", never "failed", and whether sending it again is safe.
export function isUnsure(err: unknown): boolean {
  return (
    err instanceof NetworkError ||
    (err instanceof ApiError && err.status >= 500 && !isGatewayTrouble(err) && !isServerBusy(err))
  );
}

// Our server was too busy to begin, and says for certain that nothing was saved. A 5xx, but not an
// unclear one: trying again in a few seconds will do. (When it can't tell, it says OUTCOME_UNKNOWN.)
export function isServerBusy(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'SERVER_BUSY';
}

// Our server answered: Razorpay is rate-limiting us (GATEWAY_BUSY) or didn't answer it
// (GATEWAY_ERROR). A 5xx too, but a clear one: nothing changed, and trying again later will do.
export function isGatewayTrouble(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'GATEWAY_BUSY' || err.code === 'GATEWAY_ERROR');
}

// Why a money record is being corrected. Required, and kept beside the record.
export const reasonSchema = z
  .string()
  .trim()
  .min(1, 'Say why.')
  .max(500, 'At most 500 characters.');

// A money field. The form holds what the person typed ("15,000.50"), so the input shows
// exactly that while they edit; this schema turns it into paise on submit (150050), which is
// what the API takes. The field is still named like the body's key (`rentPaise`), so a
// server error at ["rentPaise"] lands under it with no renaming.
//
// `z.NEVER` after an issue: the transform has nothing to return for bad input, and Zod
// stops there; it's typed `never`, so the schema's output stays `number`.
export function rupeesSchema({ allowZero = false }: { allowZero?: boolean } = {}) {
  return z.string().transform((text, ctx) => paiseOf(text, ctx, allowZero));
}

// The same for an amount that may be left blank: "" becomes null ("none").
export function optionalRupeesSchema({ allowZero = false }: { allowZero?: boolean } = {}) {
  return z
    .string()
    .transform((text, ctx) => (text.trim() === '' ? null : paiseOf(text, ctx, allowZero)));
}

function paiseOf(text: string, ctx: z.RefinementCtx, allowZero: boolean): number {
  const parsed = parseRupeesToPaise(text);
  if (!parsed.ok) {
    ctx.addIssue({ code: 'custom', message: parsed.message });
    return z.NEVER;
  }
  if (!allowZero && parsed.paise === 0) {
    ctx.addIssue({ code: 'custom', message: 'Enter an amount above ₹0.' });
    return z.NEVER;
  }
  return parsed.paise;
}

// An email address. The server also lowercases it, so "Asha@…" and "asha@…" are one login.
export function emailSchema(emptyMessage: string) {
  return z
    .string()
    .trim()
    .min(1, { error: emptyMessage, abort: true })
    .max(254, 'That email address is too long.')
    .pipe(z.email('Enter a valid email address.'));
}

// A new password, typed twice. Length only, as the backend: rules such as "one digit, one symbol"
// push people to predictable passwords. Not trimmed: a space is a character like any other.
export const newPasswordSchema = z
  .object({
    password: z.string().min(12, 'Use at least 12 characters.').max(128, 'At most 128 characters.'),
    repeat: z.string(),
  })
  .refine((values) => values.repeat === values.password, {
    path: ['repeat'],
    error: "The two passwords don't match.",
  });

export type NewPassword = z.infer<typeof newPasswordSchema>;

// Text that may be left blank: trimmed, and "" becomes null.
export function optionalTextSchema(max: number) {
  return z
    .string()
    .trim()
    .max(max, `At most ${max} characters.`)
    .transform((text) => (text === '' ? null : text));
}

// A whole number typed in a text field that may be left blank (null). Commas are allowed, as
// in "1,200".
export function optionalWholeNumberSchema(min: number, max: number) {
  return z
    .string()
    .transform((text, ctx) => (text.trim() === '' ? null : wholeNumberOf(text, ctx, min, max)));
}

// The same for one that must be given.
export function wholeNumberSchema(min: number, max: number) {
  return z.string().transform((text, ctx) => wholeNumberOf(text, ctx, min, max));
}

function wholeNumberOf(text: string, ctx: z.RefinementCtx, min: number, max: number): number {
  const digits = text.replace(/[\s,]/g, '');
  const value = /^\d{1,9}$/.test(digits) ? Number(digits) : NaN;
  if (!(value >= min && value <= max)) {
    const message = `Enter a whole number from ${min} to ${max.toLocaleString('en-IN')}.`;
    ctx.addIssue({ code: 'custom', message });
    return z.NEVER;
  }
  return value;
}

// What a PATCH sends: only the fields the person changed, as the schema left them (a blank
// optional field is null, which is how PATCH says "clear it"). Sending the rest too would
// write back this page's copy of them, undoing a change saved meanwhile in another tab.
export function pickChanged<T extends object, K extends keyof T>(
  values: T,
  changed: readonly K[],
): Partial<T> {
  const changes: Partial<T> = {};
  for (const field of changed) {
    changes[field] = values[field];
  }
  return changes;
}

// What a POST sends: blank optional fields (null) are left out.
export function withoutNulls<T extends object>(values: T): { [K in keyof T]?: NonNullable<T[K]> } {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as {
    [K in keyof T]?: NonNullable<T[K]>;
  };
}

// A calendar day, "YYYY-MM-DD", as a date input gives it (an empty string when blank).
// `abort: true` stops at a blank: "Enter a date." is the whole story, not one of two
// messages.
export function isoDateSchema(emptyMessage = 'Enter a date.') {
  return z
    .string()
    .min(1, { error: emptyMessage, abort: true })
    .refine(isIsoDate, 'Enter a real date, like 23 Dec 2026.');
}
