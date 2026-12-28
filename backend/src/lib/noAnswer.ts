import { Prisma } from '../../generated/prisma/client.js';
import { isRecord } from './validation.js';

// Is this error our own Postgres or Redis not answering, rather than refusing something or a bug
// (piece 79)? It says nothing about whether anything was saved: see errorHandler for that.
//
// Every shape below was seen by making it happen (src/frozen), not taken from documentation.

// Prisma's codes: can't reach the database, timed out, connection closed, no free connection, and
// P2028: a transaction that couldn't start in time, or ran out of time.
const PRISMA_CODES = ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2037'];

// What Prisma's adapter calls the same things when they happen to a COMMIT, which it doesn't
// translate into a code.
const ADAPTER_KINDS = ['SocketTimeout', 'ConnectionClosed', 'DatabaseNotReachable'];

// Postgres's own words while it stops or starts.
const POSTGRES_CODES = ['57P01', '57P02', '57P03'];

// Node's, for a connection that failed or broke.
const NODE_CODES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
];

// And those of the two libraries underneath, which only have a message.
const MESSAGES = [
  'Connection terminated', // pg: "… unexpectedly", "… due to connection timeout"
  'timeout exceeded when trying to connect', // pg: no free connection in the pool
  'Client has encountered a connection error', // pg
  'Command timed out', // ioredis
  'Connection is closed', // ioredis
  'Socket timeout', // ioredis
];

export function isNoAnswer(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const code = 'code' in err ? err.code : undefined;
  const adapter = adapterCause(err);
  return (
    (err instanceof Prisma.PrismaClientKnownRequestError && PRISMA_CODES.includes(err.code)) ||
    ADAPTER_KINDS.includes(String(adapter['kind'])) ||
    POSTGRES_CODES.includes(String(adapter['originalCode'])) ||
    NODE_CODES.includes(String(code)) ||
    err.name === 'MaxRetriesPerRequestError' || // ioredis: lost the connection and couldn't get it back
    MESSAGES.some((message) => err.message.startsWith(message))
  );
}

// The adapter's description of the error: on the error itself, or inside Prisma's.
function adapterCause(err: Error): Record<string, unknown> {
  const wrapped =
    err instanceof Prisma.PrismaClientKnownRequestError ? err.meta?.['driverAdapterError'] : err;
  const cause = wrapped instanceof Error || isRecord(wrapped) ? wrapped.cause : undefined;
  return isRecord(cause) ? cause : {};
}
