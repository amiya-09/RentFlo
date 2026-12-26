import { useState } from 'react';
import type { FieldValues, UseFormSetError } from 'react-hook-form';
import { applyApiError } from './forms';
import { useRetryAfter } from './useRetryAfter';

// What every form does around its request, in one place: clear the last refusal, send, and
// put a new refusal where it belongs (under its fields, or in `banner`), with `waitSeconds`
// counting a Retry-After down for the button.
//
//   const { banner, waitSeconds, submit } = useFormError(form.setError, FIELDS);
//   const onSubmit = form.handleSubmit((values) => submit(() => save(values)));
//
// `clear` drops the refusal once what caused it is gone (a payment in progress, now finished).
//
// `placeRefusal` is for a refusal the form shows its own way, such as FLAT_NUMBER_TAKEN under
// the number: it returns true if it did, and the banner then stays empty.
export function useFormError<T extends FieldValues>(
  setError: UseFormSetError<T>,
  fields: readonly (keyof T & string)[],
  placeRefusal?: (err: unknown) => boolean,
) {
  const [error, setSubmitError] = useState<unknown>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const waitSeconds = useRetryAfter(error);

  function clear() {
    setSubmitError(null);
    setBanner(null);
  }

  async function submit(send: () => Promise<unknown>): Promise<void> {
    clear();
    try {
      await send();
    } catch (err) {
      setSubmitError(err);
      if (placeRefusal?.(err) !== true) {
        setBanner(applyApiError(err, setError, fields));
      }
    }
  }

  return { banner, error, waitSeconds, submit, clear };
}
