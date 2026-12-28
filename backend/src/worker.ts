import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Queue, Worker, type Job } from 'bullmq';
import { mailEnv } from './config/mailEnv.js';
import { createJobRedis } from './lib/jobRedis.js';
import { prisma } from './lib/prisma.js';
import { withTraceId } from './lib/requestContext.js';
import { errorMessage, safeError } from './lib/safeError.js';
import { tagLogs } from './lib/tagLogs.js';
import { runMonthlyBilling, type BillingRun } from './modules/billing/monthlyBilling.js';
import {
  closeResolvedRequests,
  type AutoCloseRun,
} from './modules/maintenance/maintenance.autoClose.js';
import { runDailyEmails, type DailyRun } from './modules/notifications/notifications.daily.js';
import { sendWaitingEmails, type SendRun } from './modules/notifications/notifications.send.js';
import {
  paymentPollProblem,
  reconcilePending,
  recheckFailed,
  type ReconcileRun,
} from './modules/payments/payments.reconcile.js';
import {
  newRefundPollState,
  reconcileRazorpayRefunds,
  refundPollProblem,
  type RefundPollRun,
} from './modules/refunds/razorpayRefund.reconcile.js';

// The background worker (pieces 23, 34b, 38b, groups E and F): `npm run worker`, a separate process
// from the API. It needs only NODE_ENV, DATABASE_URL and REDIS_URL (config/coreEnv.ts), Razorpay's
// two API keys (config/razorpayEnv.ts) and what sending email needs (config/mailEnv.ts): nothing
// it imports loads the API's env.ts, so it never sees the JWT or webhook secret. The only file
// that imports bullmq (an ESLint rule keeps it that way), so the test suite never opens a queue;
// it calls the job functions directly.
//
// Four queues, each with its own Worker: a slow Razorpay can hold up the payment jobs, and a slow
// email provider the emails, but neither can hold up billing or maintenance.

tagLogs();

const TIME_ZONE = 'Asia/Kolkata';

const BILLING_QUEUE = 'billing';
const BILLING_JOB = 'monthly-billing';
// Hourly at :30 in India, so the day's first run is at 00:30 IST (ARCHITECTURE §4.2). The
// time zone only places the minute: whether to bill is decided inside runMonthlyBilling,
// from the Owner's own time zone and generation day. Hourly, so a restart or downtime is
// caught up within the hour; a run after the month is billed finds nothing to do.
const BILLING_SCHEDULE = { pattern: '30 * * * *', tz: TIME_ZONE };

const PAYMENTS_QUEUE = 'payments';
const RECONCILE_JOB = 'reconcile-pending';
const RECONCILE_SCHEDULE = { pattern: '*/15 * * * *', tz: TIME_ZONE };
const RECHECK_JOB = 'recheck-failed';
// At a quiet hour. A night missed is covered by the next one: it looks back 7 days.
const RECHECK_SCHEDULE = { pattern: '0 3 * * *', tz: TIME_ZONE };
// Refunds through Razorpay (piece 38b): a job of its own, so its failures are counted and
// reported apart from the payments'. Same queue, one job at a time.
const REFUNDS_JOB = 'reconcile-refunds';
const REFUNDS_SCHEDULE = { pattern: '*/15 * * * *', tz: TIME_ZONE };

const EMAIL_QUEUE = 'emails';
const SEND_JOB = 'send-emails';
const SEND_EVERY_MS = 10_000;
// The morning's reminders and alerts. It decides itself whether 09:00 has come in the Owner's time
// zone, and does nothing the second time; every 10 minutes so an outage is caught up soon after.
const DAILY_JOB = 'daily-emails';
const DAILY_SCHEDULE = { pattern: '*/10 * * * *', tz: TIME_ZONE };

const MAINTENANCE_QUEUE = 'maintenance';
const AUTO_CLOSE_JOB = 'close-resolved-requests';
const AUTO_CLOSE_SCHEDULE = { pattern: '0 2 * * *', tz: TIME_ZONE };

const JOB_OPTIONS = {
  attempts: 1, // no BullMQ retry: the next scheduled run is the retry
  removeOnComplete: 100,
  removeOnFail: 500,
};

const connections = {
  billingQueue: createJobRedis('billing queue'),
  billingWorker: createJobRedis('billing worker'),
  paymentsQueue: createJobRedis('payments queue'),
  paymentsWorker: createJobRedis('payments worker'),
  emailQueue: createJobRedis('email queue'),
  emailWorker: createJobRedis('email worker'),
  maintenanceQueue: createJobRedis('maintenance queue'),
  maintenanceWorker: createJobRedis('maintenance worker'),
};
const billingQueue = new Queue(BILLING_QUEUE, { connection: connections.billingQueue });
const paymentsQueue = new Queue(PAYMENTS_QUEUE, { connection: connections.paymentsQueue });
const emailQueue = new Queue(EMAIL_QUEUE, { connection: connections.emailQueue });
const maintenanceQueue = new Queue(MAINTENANCE_QUEUE, { connection: connections.maintenanceQueue });

// Top-level await (ESM): the schedules are registered before the workers start. Upserting
// with a fixed id keeps exactly one of each, however often or in how many processes the
// worker starts.
await billingQueue.upsertJobScheduler(BILLING_JOB, BILLING_SCHEDULE, {
  name: BILLING_JOB,
  opts: JOB_OPTIONS,
});
await paymentsQueue.upsertJobScheduler(RECONCILE_JOB, RECONCILE_SCHEDULE, {
  name: RECONCILE_JOB,
  opts: JOB_OPTIONS,
});
await paymentsQueue.upsertJobScheduler(RECHECK_JOB, RECHECK_SCHEDULE, {
  name: RECHECK_JOB,
  opts: JOB_OPTIONS,
});
await paymentsQueue.upsertJobScheduler(REFUNDS_JOB, REFUNDS_SCHEDULE, {
  name: REFUNDS_JOB,
  opts: JOB_OPTIONS,
});

await emailQueue.upsertJobScheduler(
  SEND_JOB,
  { every: SEND_EVERY_MS },
  { name: SEND_JOB, opts: JOB_OPTIONS },
);
await emailQueue.upsertJobScheduler(DAILY_JOB, DAILY_SCHEDULE, {
  name: DAILY_JOB,
  opts: JOB_OPTIONS,
});
// Once now as well, so a worker started at 09:03 after an outage doesn't wait until 09:10.
await emailQueue.add(DAILY_JOB, undefined, JOB_OPTIONS);

await maintenanceQueue.upsertJobScheduler(AUTO_CLOSE_JOB, AUTO_CLOSE_SCHEDULE, {
  name: AUTO_CLOSE_JOB,
  opts: JOB_OPTIONS,
});
// And once now, for a worker that was down at 02:00.
await maintenanceQueue.add(AUTO_CLOSE_JOB, undefined, JOB_OPTIONS);

// Every run gets a trace id of its own (piece 80), as every request does: its log lines carry it, and
// so do the emails it queues. A failure is logged here, where the id is known, and not again below.
const reported = new WeakSet<object>();

function traced<T>(work: (job: Job) => Promise<T>): (job: Job) => Promise<T> {
  return (job) =>
    withTraceId(randomUUID(), async () => {
      try {
        return await work(job);
      } catch (err) {
        console.error(`${job.name} failed:`, errorMessage(err));
        if (err instanceof Error) reported.add(err);
        throw err;
      }
    });
}

// Worker<DataType, ResultType>: the job carries no data, and its result is the run.
const billingWorker = new Worker<undefined, BillingRun>(
  BILLING_QUEUE,
  traced(async () => {
    const run = await runMonthlyBilling(new Date());
    // Every lease was tried first. Failing the job now puts it in BullMQ's failed set, where
    // it can be seen; the failed leases are billed by the next hourly run.
    if (run.ran && run.failed > 0) {
      throw new Error(`Monthly billing for ${run.month}: ${run.failed} lease(s) failed`);
    }
    return run;
  }),
  { connection: connections.billingWorker, concurrency: 1 },
);

// The refund poll's backoff after Razorpay's 429s (piece 38d), kept between runs. In memory: a
// restart forgets it, which costs one call at most.
const refundPollState = newRefundPollState();

const paymentsWorker = new Worker<undefined, ReconcileRun | RefundPollRun>(
  PAYMENTS_QUEUE,
  traced(async (job) => {
    // As for billing: everything was tried, and the next run tries again. Only an unexpected
    // error fails the job; Razorpay not answering or rate-limiting us doesn't (piece 38d).
    if (job.name === REFUNDS_JOB) {
      const run = await reconcileRazorpayRefunds(new Date(), refundPollState);
      const problem = refundPollProblem(run);
      if (problem !== null) {
        throw new Error(problem);
      }
      return run;
    }
    const run =
      job.name === RECHECK_JOB
        ? await recheckFailed(new Date())
        : await reconcilePending(new Date());
    const problem = paymentPollProblem(run);
    if (problem !== null) {
      throw new Error(problem);
    }
    return run;
  }),
  { connection: connections.paymentsWorker, concurrency: 1 },
);

// An email that didn't go out doesn't fail the job: its row says when it's tried again.
const emailWorker = new Worker<undefined, SendRun | DailyRun>(
  EMAIL_QUEUE,
  traced<SendRun | DailyRun>((job) =>
    job.name === DAILY_JOB ? runDailyEmails(new Date()) : sendWaitingEmails(new Date()),
  ),
  { connection: connections.emailWorker, concurrency: 1 },
);

const maintenanceWorker = new Worker<undefined, AutoCloseRun>(
  MAINTENANCE_QUEUE,
  traced(async () => {
    const run = await closeResolvedRequests(new Date());
    // As for billing: every request was tried, and those that failed are tried again tomorrow.
    if (run.failed > 0) {
      throw new Error(`${run.failed} resolved request(s) couldn't be closed`);
    }
    return run;
  }),
  { connection: connections.maintenanceWorker, concurrency: 1 },
);

// The worker answers no requests, so nothing could ask it how it is. Instead it touches a file
// after every finished job, and the container's health check (deploy/compose.yml) looks at how
// old that is. The email job finishes every 10 seconds, and needs Redis and Postgres to do so.
const ALIVE_FILE = join(tmpdir(), 'rentflo-worker-alive');

function noteAlive(): void {
  try {
    writeFileSync(ALIVE_FILE, '');
  } catch (err) {
    // A full disk mustn't stop the worker; the health check reports it.
    console.error("Couldn't note that the worker is alive:", err);
  }
}

for (const [name, worker] of [
  ['Billing', billingWorker],
  ['Payments', paymentsWorker],
  ['Email', emailWorker],
  ['Maintenance', maintenanceWorker],
] as const) {
  // Named after the job, not the queue: the payments queue runs the refund poll too.
  // Here only what never got to run, or was cut off: a worker that died in the middle of a job.
  worker.on('failed', (job, err) => {
    if (reported.has(err)) return;
    console.error(`${job?.name ?? `${name} job`} failed:`, errorMessage(err));
  });
  worker.on('error', (err) => {
    console.error(`${name} worker error:`, errorMessage(err));
  });
  worker.on('completed', noteAlive);
}

console.log(
  `Worker started (billing hourly at :30, payments and refunds every 15 minutes, failed payments daily at 03:00, resolved requests closed daily at 02:00, ${TIME_ZONE}; emails ${mailEnv.sendsForReal ? 'sent through Resend' : 'printed here'})`,
);

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down the worker...`);

  // Safety net, longer than the API's: a run may be part-way through many leases or payments. A
  // kill mid-run is still safe: each is its own transaction, and the next run finishes.
  setTimeout(() => process.exit(1), 60_000).unref();

  try {
    // Waits for running jobs.
    await Promise.all(
      [billingWorker, paymentsWorker, emailWorker, maintenanceWorker].map((w) => w.close()),
    );
    await Promise.all(
      [billingQueue, paymentsQueue, emailQueue, maintenanceQueue].map((q) => q.close()),
    );
    await Promise.all([...Object.values(connections).map((c) => c.quit()), prisma.$disconnect()]);
    process.exit(0);
  } catch (err) {
    console.error('Error during worker shutdown:', safeError(err));
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
