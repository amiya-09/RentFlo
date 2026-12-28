import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import pg from 'pg';

// Loaded into the API before its own code, only by the speed script (piece 78): counts each
// request's queries and times how long its transactions hold a lock, and says so in three headers.
// It wraps the `pg` library, so the app is measured as it is, with no change of its own.
//
// A lock is timed from the moment its statement is sent until COMMIT (or ROLLBACK) is answered.
// That's a little longer than it's really held, so the numbers are never too kind.

export interface Counted {
  queries: number;
  slowestQueryMs: number;
  longestLockMs: number;
}

const nothing = (): Counted => ({ queries: 0, slowestQueryMs: 0, longestLockMs: 0 });
const requests = new AsyncLocalStorage<Counted>();
const outsideRequests = nothing();

const TAKES_LOCK = /^\s*(INSERT|UPDATE|DELETE)\b|\bFOR (UPDATE|SHARE|KEY SHARE|NO KEY UPDATE)\b/i;
const ENDS = /^\s*(COMMIT|ROLLBACK)\s*$/i;
const lockedSince = new WeakMap<object, number>(); // per connection, inside a transaction
const inTransaction = new WeakSet<object>();

// pg's query() takes text or an object, and answers a callback or a promise.
type Query = (this: object, ...args: unknown[]) => unknown;
const prototype = pg.Client.prototype as unknown as { query: Query };
const realQuery = prototype.query;

prototype.query = function (...args) {
  const [first] = args;
  const text = typeof first === 'string' ? first : ((first as { text?: string })?.text ?? '');
  const counted = requests.getStore() ?? outsideRequests;
  const sent = performance.now();
  counted.queries += 1;
  if (/^\s*BEGIN/i.test(text)) inTransaction.add(this);
  if (inTransaction.has(this) && TAKES_LOCK.test(text) && !lockedSince.has(this)) {
    lockedSince.set(this, sent);
  }

  const answered = () => {
    const now = performance.now();
    counted.slowestQueryMs = Math.max(counted.slowestQueryMs, now - sent);
    if (ENDS.test(text)) {
      const since = lockedSince.get(this);
      if (since !== undefined) counted.longestLockMs = Math.max(counted.longestLockMs, now - since);
      lockedSince.delete(this);
      inTransaction.delete(this);
    }
  };
  const last = args.at(-1);
  if (typeof last === 'function') {
    args[args.length - 1] = (...answer: unknown[]) => {
      answered();
      (last as (...answer: unknown[]) => void)(...answer);
    };
    return realQuery.apply(this, args);
  }
  const result = realQuery.apply(this, args) as Promise<unknown>;
  result.then(answered, answered);
  return result;
};

const realEmit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event: string, ...args: unknown[]) {
  if (event !== 'request') {
    return realEmit.call(this, event, ...args);
  }
  const res = args[1] as http.ServerResponse;
  const counted = nothing();
  const realWriteHead = res.writeHead;
  res.writeHead = function (this: http.ServerResponse, ...head: unknown[]) {
    res.setHeader('x-bench', JSON.stringify(counted));
    return (realWriteHead as (...head: unknown[]) => http.ServerResponse).apply(this, head);
  } as typeof res.writeHead;
  return requests.run(counted, () => realEmit.call(this, event, ...args));
};

// For a script that isn't the API (billing.ts): everything it did, once it's done.
process.on('exit', () => {
  if (process.env['BENCH_PRINT_COUNTS'] === '1') {
    console.log(`bench ${JSON.stringify(outsideRequests)}`);
  }
});
