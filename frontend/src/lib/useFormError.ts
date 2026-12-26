import { useRef, useState } from 'react';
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
// One at a time: while a request is out, another submit does nothing. The button is disabled then
// too, but only from the next render on. `once: true` is for a form that leaves its page when it
// has worked: after a success nothing more is sent, so the second click of a double click can't
// slip in between the answer and the next page.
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
  const shut = useRef(false); // a ref, not state: true at once, not at the next render

  function clear() {
    setSubmitError(null);
    setBanner(null);
  }

  async function submit(
    send: () => Promise<unknown>,
    { once = false }: { once?: boolean } = {},
  ): Promise<void> {
    if (shut.current) {
      return;
    }
    shut.current = true;
    clear();
    try {
      await send();
      shut.current = once;
    } catch (err) {
      shut.current = false;
      setSubmitError(err);
      if (placeRefusal?.(err) !== true) {
        setBanner(applyApiError(err, setError, fields));
      }
    }
  }

  return { banner, error, waitSeconds, submit, clear };
}
