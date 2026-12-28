import { Socket } from 'node:net';
import pg from 'pg';
import { noteMayHaveSaved } from './requestContext.js';
import { DB_CONNECT_MS, DB_QUERY_MS } from './timeLimits.js';

// The connections Prisma uses (lib/prisma.ts), with a limit on how long one may stay silent
// (piece 79).
//
// Not Postgres's own statement_timeout: that one is kept by Postgres, so a frozen Postgres never
// gets round to it. And not the pg library's query_timeout: it gives up on the query but keeps the
// connection, while Postgres may still be working on that query. The next one would then wait
// behind it, or run inside a transaction nobody finished. Closing the connection is clean: Postgres
// rolls back whatever that connection had open.

// Shaped like the operating system's own "timed out", which is how Prisma recognises it.
class QueryTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  readonly syscall = 'read';
  readonly errno = -60;

  constructor() {
    super(`Postgres didn't answer a query within ${DB_QUERY_MS} ms`);
    this.name = 'QueryTimeoutError';
  }
}

// Everything except what is known to change nothing. "Known" is the safe way round: a statement
// this doesn't recognise counts as one that may have saved something.
const CHANGES_NOTHING = /^\s*(SELECT|BEGIN|SET TRANSACTION|COMMIT|ROLLBACK)\b/i;

// pg's query() has nine signatures. Prisma's adapter uses one, an object in and a promise out, so
// only that one gets a limit here.
type Query = (this: pg.Client, config: pg.QueryConfig) => Promise<pg.QueryResult>;

class LimitedClient extends pg.Client {
  private readonly socket: Socket;

  constructor(config?: pg.ClientConfig) {
    const socket = new Socket();
    super({ ...config, stream: () => socket });
    this.socket = socket;
    this.query = ((config: pg.QueryConfig) => this.limited(config)) as never;
    // A closed connection fails its query and also emits 'error'. The query's failure is the one
    // that gets handled; without a listener, Node would end the whole process over the other.
    this.on('error', () => undefined);
  }

  private async limited(config: pg.QueryConfig): Promise<pg.QueryResult> {
    if (!CHANGES_NOTHING.test(config.text)) {
      noteMayHaveSaved();
    }
    const send = pg.Client.prototype.query as unknown as Query;
    const timer = setTimeout(() => this.socket.destroy(new QueryTimeoutError()), DB_QUERY_MS);
    try {
      return await send.call(this, config);
    } finally {
      clearTimeout(timer);
    }
  }
}

class LimitedPool extends pg.Pool {
  // One query on whichever connection is free. pg's own version sends the query from the callback
  // of whoever gave the connection back, which is another request; this one goes on in the request
  // that asked, so noteMayHaveSaved() reaches the right one.
  async one(config: pg.QueryConfig): Promise<pg.QueryResult> {
    const client = await this.connect();
    try {
      const result = await client.query(config);
      client.release();
      return result;
    } catch (err) {
      client.release(err instanceof Error ? err : true); // closed, not reused, as pg does
      throw err;
    }
  }
}

export function createPool(connectionString: string): pg.Pool {
  const pool = new LimitedPool({
    connectionString,
    connectionTimeoutMillis: DB_CONNECT_MS,
    Client: LimitedClient,
  });
  pool.query = ((config: pg.QueryConfig) => pool.one(config)) as never;
  return pool;
}
