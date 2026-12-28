import { useCallback, useState } from 'react';
import { getSessionUserId } from './session';

// The `requestId` a money write carries (payments, deposit deductions, refunds), which makes
// sending it twice harmless: the API records one row per id. The same id with the same body
// gets the first answer back; with a different body, a 400 at `requestId`, which tells the
// Owner the first attempt was recorded after all (ARCHITECTURE §5 Payments, Refunds).
//
// `key` says what is being recorded ("payment:<invoice id>"). The id belongs to the key and to the
// person logged in, not to the open form, and is kept in the tab's sessionStorage until the write
// is known to have been recorded. So a double click, "try again" after no answer, and also closing the form or
// reloading the page and typing the payment again, all send the same id. After a refusal too:
// nothing was recorded under it, so the corrected entry can use it.
//
// `release()`, once it's recorded: after a success, or a 400 at `requestId`, which proves an
// earlier success. The next form opened for the key gets a new id. The open one keeps its own,
// so nothing sent from it can be a second payment.
// `renew()` gives the open form itself a new id: only for "I've looked, it isn't there"
// (useSentOnce).
// crypto.randomUUID needs a secure context: https, or localhost in development.
export function useRequestId(key: string): [id: string, release: () => void, renew: () => void] {
  const [id, setId] = useState(() => idFor(key));
  const release = useCallback(() => sessionStorage.removeItem(storageKey(key)), [key]);
  const renew = useCallback(() => {
    release();
    setId(idFor(key));
  }, [key, release]);
  return [id, release, renew];
}

const storageKey = (key: string) => `rentflo:request-id:${getSessionUserId() ?? ''}:${key}`;

function idFor(key: string): string {
  const id = sessionStorage.getItem(storageKey(key)) ?? crypto.randomUUID();
  sessionStorage.setItem(storageKey(key), id);
  return id;
}
