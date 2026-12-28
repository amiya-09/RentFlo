import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

// What belongs to one request or one run of a background job, for code that doesn't get the request passed to it.
//
// AsyncLocalStorage is Node's "variable per request": everything started inside `run`, however many
// awaits later, sees the same store, and another request running at the same time sees its own.

export interface RequestContext {
  // Finds everything that one request or run did (piece 80): in front of its log lines
  // (tagLogs.ts), on the emails it queued, and in the answer's X-Request-Id header, so somebody
  // who reports a problem can quote it. Called trace id in the code, because `requestId` is already
  // the id a form sends to protect against a double click.
  traceId: string | null;
  // Something was sent to Postgres that may have been saved: a transaction that may write has
  // started, or a single write has been sent. From then on, a database that stops answering means
  // "we don't know", not "nothing happened" (errorHandler).
  mayHaveSaved: boolean;
}

const storage = new AsyncLocalStorage<RequestContext>();

// Always an id of our own. One that comes with the request is ignored and not even logged: anybody
// could send somebody else's, or a line of their own for our log.
export const requestContext: RequestHandler = (_req, res, next) => {
  const traceId = randomUUID();
  res.set('X-Request-Id', traceId);
  storage.run({ traceId, mayHaveSaved: false }, next);
};

// The same for work that isn't a request: a run of a job, or an email queued by an earlier request
// (whose id may be null: it was queued before ids existed).
export function withTraceId<T>(traceId: string | null, work: () => Promise<T>): Promise<T> {
  return storage.run({ traceId, mayHaveSaved: false }, work);
}

export function currentTraceId(): string | null {
  return storage.getStore()?.traceId ?? null;
}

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
