import { useCallback, useState } from 'react';

// The `requestId` a money write carries (payments, deposit deductions, refunds), which makes
// sending it twice harmless: the API records one row per id. The same id with the same body
// gets the first answer back; with a different body, a 400 at `requestId`, which tells the
// Owner the first attempt was recorded after all (ARCHITECTURE §5 Payments, Refunds).
//
// Made once, when the form opens, and kept across every retry of that entry: a double
// click, or "try again" after no answer, sends the same id. Kept after a refusal too:
// nothing was recorded under it, so the corrected entry can use it. `renew()` only after a
// success, when the same form stays open for the next entry, a new payment with a new id.
// crypto.randomUUID needs a secure context: https, or localhost in development.
export function useRequestId(): [string, () => void] {
  const [id, setId] = useState(() => crypto.randomUUID());
  const renew = useCallback(() => setId(crypto.randomUUID()), []);
  return [id, renew];
}
