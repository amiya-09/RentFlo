import { Queue, Worker } from 'bullmq';
import { createJobRedis } from './lib/jobRedis.js';
import { prisma } from './lib/prisma.js';
import { runMonthlyBilling, type BillingRun } from './modules/billing/monthlyBilling.js';

// The background worker (piece 23): `npm run worker`, a separate process from the API.
// It needs only NODE_ENV, DATABASE_URL and REDIS_URL (config/coreEnv.ts): nothing it
// imports loads the API's env.ts. The only file that imports bullmq (an ESLint rule keeps
// it that way), so the test suite never opens a queue; it calls runMonthlyBilling directly.

const QUEUE = 'billing';
const JOB = 'monthly-billing';

// Hourly at :30 in India, so the day's first run is at 00:30 IST (ARCHITECTURE §4.2). The
// time zone only places the minute: whether to bill is decided inside runMonthlyBilling,
// from the Owner's own time zone and generation day. Hourly, so a restart or downtime is
// caught up within the hour; a run after the month is billed finds nothing to do.
const SCHEDULE = { pattern: '30 * * * *', tz: 'Asia/Kolkata' };

const queueConnection = createJobRedis('billing queue');
const workerConnection = createJobRedis('billing worker');
const queue = new Queue(QUEUE, { connection: queueConnection });

// Top-level await (ESM): the schedule is registered before the worker starts. Upserting
// with a fixed id keeps exactly one schedule, however often or in how many processes the
// worker starts.
await queue.upsertJobScheduler(JOB, SCHEDULE, {
  name: JOB,
  opts: {
    attempts: 1, // no BullMQ retry: the next hourly run is the retry
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

// Worker<DataType, ResultType>: the job carries no data, and its result is the run.
const worker = new Worker<undefined, BillingRun>(
  QUEUE,
  async () => {
    const run = await runMonthlyBilling(new Date());
    // Every lease was tried first. Failing the job now puts it in BullMQ's failed set, where
    // it can be seen; the failed leases are billed by the next hourly run.
    if (run.ran && run.failed > 0) {
      throw new Error(`Monthly billing for ${run.month}: ${run.failed} lease(s) failed`);
    }
    return run;
  },
  { connection: workerConnection, concurrency: 1 },
);

worker.on('failed', (_job, err) => {
  console.error('Billing job failed:', err.message);
});
worker.on('error', (err) => {
  console.error('Billing worker error:', err.message);
});

console.log(`Billing worker started (schedule: hourly at :30 ${SCHEDULE.tz})`);

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down the worker...`);

  // Safety net, longer than the API's: a run may be part-way through many leases. A kill
  // mid-run is still safe: each lease is its own transaction, and the next run finishes.
  setTimeout(() => process.exit(1), 60_000).unref();

  try {
    await worker.close(); // waits for a running job to finish
    await queue.close();
    await Promise.all([queueConnection.quit(), workerConnection.quit(), prisma.$disconnect()]);
    process.exit(0);
  } catch (err) {
    console.error('Error during worker shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
