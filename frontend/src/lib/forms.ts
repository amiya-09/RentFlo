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

// A money field. The form holds what the person typed ("15,000.50"), so the input shows
// exactly that while they edit; this schema turns it into paise on submit (150050), which is
// what the API takes. The field is still named like the body's key (`rentPaise`), so a
// server error at ["rentPaise"] lands under it with no renaming.
//
// `z.NEVER` after an issue: the transform has nothing to return for bad input, and Zod
// stops there; it's typed `never`, so the schema's output stays `number`.
export function rupeesSchema({ allowZero = false }: { allowZero?: boolean } = {}) {
  return z.string().transform((text, ctx) => {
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
  });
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
