import type { FieldValues, Path, UseFormSetError } from 'react-hook-form';
import { ApiError, NetworkError } from './api';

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
