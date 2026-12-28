import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';

// What belongs to one request, for code that doesn't get the request passed to it.
//
// AsyncLocalStorage is Node's "variable per request": everything started inside `run`, however many
// awaits later, sees the same store, and another request running at the same time sees its own.

export interface RequestContext {
  // Something was sent to Postgres that may have been saved: a transaction that may write has
  // started, or a single write has been sent. From then on, a database that stops answering means
  // "we don't know", not "nothing happened" (errorHandler).
  mayHaveSaved: boolean;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const requestContext: RequestHandler = (_req, _res, next) => {
  storage.run({ mayHaveSaved: false }, next);
};

export function noteMayHaveSaved(): void {
  const context = storage.getStore();
  if (context !== undefined) {
    context.mayHaveSaved = true;
  }
}

// Outside a request nobody is waiting for an answer, so nobody asks this.
export function mayHaveSaved(): boolean {
  return storage.getStore()?.mayHaveSaved ?? false;
}
