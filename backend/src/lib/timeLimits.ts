// How long this process waits for its own database and its own Redis (piece 79). Without these, a
// request waits for ever when one of them stops answering without closing the connection: a machine
// that froze, a network that swallows packets.
//
// They are limits for "something is broken", not for speed: the slowest query and command measured
// with five years of data stay far below them (npm run bench).
//
// In a file of their own so the tests with a frozen Postgres can use shorter ones.

// To get a connection: waiting for a free one in the pool, and opening a new one.
export const DB_CONNECT_MS = 5_000;

// For ONE query, not for a request or a job. So nothing that takes long because it does a lot is
// cut off: billing is one short transaction per lease, and a report is many short queries.
export const DB_QUERY_MS = 10_000;

// For one Redis command. They take well under a millisecond.
export const REDIS_COMMAND_MS = 2_000;

// Redis has said nothing at all for this long, with commands waiting: give the connection up and
// open a new one. Otherwise a connection that died silently would fail every command for as long
// as the operating system keeps hoping, which can be 15 minutes.
export const REDIS_SILENCE_MS = 5_000;
