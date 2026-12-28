import { useState } from 'react';
import { ApiError } from './api';
import { isUnsure } from './forms';
import { refusedRequestId } from './requestIdRefusal';
import { useRequestId } from './useRequestId';

// A money write that happens once, however often it has to be sent (raising a charge, issuing a
// credit note). It carries a request id (useRequestId), and after an unknown answer, no answer or
// a 5xx, it remembers exactly what was sent:
//
// - `locked` is true, and the form shows its details but doesn't let them be changed;
// - sending again sends the same details with the same id, whatever the form holds. If the first
//   try was saved, the API answers with that record; if not, it's saved now. Never two;
// - `notThere()`, when the Owner has looked and says it isn't there: the details can be changed,
//   and it's a new request with a new id.
//
// It also unlocks when the API refuses it for a reason of its own (400, 404, 409): that answer is
// a clear one. Not after "too many tries", "log in again" or "busy", which are about the asking
// and say nothing about the first try.
export function useSentOnce<TBody, TResult>(
  key: string,
  write: (body: TBody, requestId: string) => Promise<TResult>,
) {
  const [requestId, release, renew] = useRequestId(key);
  const [unanswered, setUnanswered] = useState<TBody | null>(null);

  async function send(typed: TBody): Promise<TResult> {
    const body = unanswered ?? typed;
    try {
      const result = await write(body, requestId);
      release(); // saved: the next one is another one
      return result;
    } catch (err) {
      if (isUnsure(err)) {
        setUnanswered(body);
      } else if (isClearRefusal(err)) {
        setUnanswered(null);
      }
      if (refusedRequestId(err)) {
        release(); // proves that an earlier try was saved
      }
      throw err;
    }
  }

  function notThere() {
    setUnanswered(null);
    renew();
  }

  return { send, locked: unanswered !== null, notThere };
}

function isClearRefusal(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status !== 401 && // the session: nobody has looked at the request itself
    err.status !== 429 &&
    err.status < 500
  );
}
