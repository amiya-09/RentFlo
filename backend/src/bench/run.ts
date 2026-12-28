import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { cpus, totalmem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { addDays, firstDayOfMonth, toDateOnly } from '../lib/dates.js';
import { CLOUDINARY } from '../smoke/cloudinary.js';
import { APP_URL, freePort, OWNER, Person, until, type Answer } from '../smoke/harness.js';
import { startOutside } from '../smoke/outside.js';
import { checkLedgers, fill, SIZES } from './fill.js';
import type { Counted } from './preload.js';

// How fast is the API with years of data (piece 78)?
//
//   npm run bench          size A: 200 flats, 5 years
//   npm run bench -- B     size B: a fifth of that. A query count that differs is one that grows
//   npm run bench -- A webhooks     only the routes with that in their name
//   npm run bench -- A beside       only what a report does to somebody else's click
//
// Everything runs on this machine, in containers of its own that are thrown away: Postgres and
// Redis with the images' default settings, and the real API as one process. Other companies are
// played by the smoke scripts' fake server, which answers at once, so their time isn't counted.
// It never reads .env.
//
// Each route is called up to 100 times one after another, then as often with 10 at once. The
// times are the caller's: they include HTTP on this machine, but no network.

const run = promisify(execFile);
const CALLS = 100;
const AT_ONCE = 10;
const LONGEST_MS = 10_000; // a slow route stops being called after this, but not before...
const FEWEST_CALLS = 40;

// What we call slow: the p95 of the calls made one after another.
const LIMIT_MS = { page: 150, heavy: 300, report: 2000 } as const;
const LOCK_LIMIT_MS = 50;

interface Route {
  name: string;
  limit: keyof typeof LIMIT_MS;
  call: (i: number) => Promise<Answer>;
  status?: number; // 200 unless said
  before?: (i: number) => Promise<unknown>; // before every call, and not timed
}

interface Result {
  name: string;
  slow: string[];
  cells: (string | number)[];
}

const percentile = (times: number[], share: number) =>
  [...times].sort((a, b) => a - b)[Math.ceil(times.length * share) - 1]!;

const countedOf = (answer: Answer) => JSON.parse(answer.headers.get('x-bench') ?? '{}') as Counted;

async function measure(route: Route): Promise<Result> {
  const alone: number[] = [];
  const together: number[] = [];
  let failed = 0;
  const counts: Counted[] = [];
  const timed = async (i: number, times: number[]) => {
    const started = performance.now();
    const answer = await route.call(i);
    times.push(performance.now() - started);
    if (answer.status !== (route.status ?? 200)) {
      const refusal = `${answer.status}: ${JSON.stringify(answer.body).slice(0, 300)}`;
      // One at a time nothing may fail. Under load that is a finding, so it's counted.
      if (times !== together) throw new Error(`${route.name} answered ${refusal}`);
      failed += 1;
      if (failed === 1) console.error(`${route.name}, ${AT_ONCE} at once, answered ${refusal}`);
    }
    return countedOf(answer);
  };

  await route.before?.(0);
  await timed(0, []); // the first call opens connections and compiles code: not counted
  const started = performance.now();
  for (let i = 1; i <= CALLS; i += 1) {
    if (i > FEWEST_CALLS && performance.now() - started > LONGEST_MS) break;
    await route.before?.(i);
    counts.push(await timed(i, alone));
  }

  let next = CALLS + 1;
  const last = CALLS + alone.length;
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      while (next <= last) {
        const i = next;
        next += 1;
        await route.before?.(i);
        await timed(i, together);
      }
    }),
  );

  const queries = counts.map((c) => c.queries);
  const p95 = percentile(alone, 0.95);
  const lockP95 = percentile(
    counts.map((c) => c.longestLockMs),
    0.95,
  );
  const [fewest, most] = [Math.min(...queries), Math.max(...queries)];
  const slow: string[] = [];
  if (p95 > LIMIT_MS[route.limit]) slow.push(`over ${LIMIT_MS[route.limit]} ms`);
  if (lockP95 > LOCK_LIMIT_MS) slow.push(`lock over ${LOCK_LIMIT_MS} ms`);
  if (failed > 0) slow.push(`${failed} of ${together.length} failed with ${AT_ONCE} at once`);
  return {
    name: route.name,
    slow,
    cells: [
      alone.length,
      percentile(alone, 0.5).toFixed(1),
      p95.toFixed(1),
      percentile(together, 0.5).toFixed(1),
      percentile(together, 0.95).toFixed(1),
      fewest === most ? fewest : `${fewest}–${most}`,
      Math.max(...counts.map((c) => c.slowestQueryMs)).toFixed(1),
      lockP95 === 0 ? '–' : lockP95.toFixed(1),
    ],
  };
}

// What one report does to everybody else (piece 84). A report is started, and a moment later one
// person clicks. The moments are spread evenly over the time the report takes, so this is what a
// click at any time meets, not only an unlucky one.
const CLICKS = 60;

async function clickBeside(click: Route, report: Route | null): Promise<string> {
  const reportMs: number[] = [];
  const blocks: number[] = [];
  const one = async () => {
    const started = performance.now();
    const answer = await report!.call(0);
    if (answer.status !== 200) throw new Error(`${report!.name} answered ${answer.status}`);
    reportMs.push(performance.now() - started);
    blocks.push(countedOf(answer).longestBlockMs);
  };
  for (let i = 0; report !== null && i < 5; i += 1) {
    await report.before?.(0);
    await one();
  }
  const usual = report === null ? 0 : percentile(reportMs, 0.5);

  const times: number[] = [];
  const locks: number[] = [];
  for (let i = 0; i < CLICKS; i += 1) {
    await report?.before?.(0);
    const making = report === null ? null : one();
    await sleep((usual * i) / CLICKS);
    const started = performance.now();
    const answer = await click.call(i);
    times.push(performance.now() - started);
    if (answer.status !== (click.status ?? 200)) {
      throw new Error(`${click.name} answered ${answer.status}`);
    }
    locks.push(countedOf(answer).longestLockMs);
    await making;
  }
  const lock = percentile(locks, 0.95);
  return [
    `| ${click.name}`,
    report === null ? 'nothing' : `${report.name} (${usual.toFixed(0)} ms)`,
    percentile(times, 0.5).toFixed(1),
    percentile(times, 0.95).toFixed(1),
    Math.max(...times).toFixed(1),
    lock === 0 ? '–' : lock.toFixed(1),
    `${report === null ? '–' : Math.max(...blocks).toFixed(1)} |`,
  ].join(' | ');
}

const [sizeName = 'A', only = ''] = process.argv.slice(2);
if (sizeName !== 'A' && sizeName !== 'B') {
  throw new Error('Choose size A or B');
}

const cleanups: (() => unknown)[] = [];
const cleanUp = async () => {
  for (const undo of cleanups.splice(0).reverse()) {
    try {
      await undo();
    } catch (err) {
      console.error('Clean-up:', err instanceof Error ? err.message : err);
    }
  }
};
process.once('SIGINT', () => void cleanUp().then(() => process.exit(130)));

try {
  const name = `rentflo-bench-${randomBytes(4).toString('hex')}`;
  const container = async (what: string, port: number, ...args: string[]) => {
    await run('docker', [
      ...['run', '-d', '--rm', '--name', `${name}-${what}`, '-p', `127.0.0.1::${port}`],
      ...args,
    ]);
    cleanups.push(() => run('docker', ['stop', '-t', '1', `${name}-${what}`]));
    const { stdout } = await run('docker', ['port', `${name}-${what}`, `${port}/tcp`]);
    return stdout.trim().split(':').at(-1)!;
  };
  const password = randomBytes(12).toString('hex');
  const [postgresPort, redisPort] = await Promise.all([
    container('postgres', 5432, '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:17'),
    container('redis', 6379, 'redis:7'),
  ]);
  // A name that says what it is: fill() writes tens of thousands of made-up rows into it.
  const databaseUrl = `postgresql://postgres:${password}@127.0.0.1:${postgresPort}/rentflo_bench`;
  const psql = ['exec', `${name}-postgres`, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-c'];
  await until('Postgres', () =>
    run('docker', [...psql, 'CREATE DATABASE rentflo_bench']).then(
      () => true,
      () => undefined,
    ),
  );

  const outside = await startOutside();
  cleanups.push(() => outside.close());
  const port = await freePort();
  const webhookSecret = randomBytes(32).toString('hex');
  const env = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    DOTENV_CONFIG_PATH: '/dev/null',
    NODE_ENV: 'development',
    PORT: String(port),
    DATABASE_URL: databaseUrl,
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    SMOKE_OUTSIDE_URL: outside.url,
    TRUST_PROXY: '1',
    APP_URL,
    CORS_ORIGIN: APP_URL,
    JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
    RAZORPAY_KEY_ID: 'rzp_test_bench',
    RAZORPAY_KEY_SECRET: 'bench-not-a-secret',
    RAZORPAY_WEBHOOK_SECRET: webhookSecret,
    SEND_REAL_EMAILS: 'false',
    RESEND_API_KEY: '',
    EMAIL_FROM: '',
    ...CLOUDINARY,
    OWNER_EMAIL: OWNER.email,
    OWNER_NAME: 'Bench Owner',
    OWNER_PASSWORD: OWNER.password,
    BUSINESS_NAME: 'Bench Properties',
    BUSINESS_ADDRESS: '1 Test Road, Pune',
  };
  await run('npx', ['--no-install', 'prisma', 'migrate', 'deploy'], { env });
  await run(process.execPath, ['--import', 'tsx', 'prisma/seed.ts'], { env });

  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  cleanups.push(() => db.end());
  await fill(db, SIZES[sizeName], new Date());
  await checkLedgers(db);

  const measured = ['--import', 'tsx', '--import', './src/smoke/preload.ts'];
  const api = spawn(
    process.execPath,
    [...measured, '--import', './src/bench/preload.ts', 'src/server.ts'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  const keep = (chunk: Buffer) => (log = (log + chunk.toString()).slice(-5000));
  api.stdout.on('data', keep);
  api.stderr.on('data', keep);
  cleanups.push(() => {
    const exited = new Promise((resolve) => api.once('exit', resolve));
    api.kill('SIGTERM');
    return exited;
  });
  await until('the API to start', () => {
    if (api.exitCode !== null) throw new Error(`The API stopped:\n${log}`);
    return log.includes('API listening') ? true : undefined;
  });

  // ── Who and what the calls are about ──
  const first = async (text: string, values: unknown[] = []) => {
    const { rows } = await db.query<Record<string, string>>(text, values);
    if (rows[0] === undefined) throw new Error(`Nothing for: ${text}`);
    return rows[0];
  };
  const all = async (text: string) => (await db.query<Record<string, string>>(text)).rows;
  const baseUrl = `http://127.0.0.1:${port}`;
  const owner = new Person(baseUrl);
  // Tokens last 15 minutes and a run may take longer, so it logs in again now and then. All
  // limits are forgotten each time: the limiters run, and are measured, but refuse nothing.
  const redis = ['exec', `${name}-redis`, 'redis-cli'];
  const forget = (pattern: string) =>
    run('docker', [
      ...redis,
      'EVAL',
      "for _, k in ipairs(redis.call('KEYS', ARGV[1])) do redis.call('DEL', k) end",
      '0',
      pattern,
    ]);
  const forgetLimits = () => forget('*:rl:*');
  const lease = await first(`
    SELECT l.id, m."tenantId", u.email, u.id AS "userId" FROM "Lease" l
    JOIN "LeaseTenant" m ON m."leaseId" = l.id AND m.role = 'PRIMARY'
    JOIN "Tenant" t ON t.id = m."tenantId" JOIN "User" u ON u.id = t."userId"
    WHERE l.status = 'ACTIVE' AND l."startDate" < now() - interval '6 months' ORDER BY l.id LIMIT 1`);
  const paid = await first(
    `
    SELECT p.id, p."invoiceId" FROM "Payment" p JOIN "Invoice" i ON i.id = p."invoiceId"
    WHERE i."leaseId" = $1 AND p."receiptNumber" IS NOT NULL AND i.type = 'RENT' LIMIT 1`,
    [lease['id']],
  );
  const flat = await first('SELECT id FROM "Flat" ORDER BY id LIMIT 1');
  const middle = await first(`
    SELECT id FROM "Invoice" ORDER BY id OFFSET (SELECT count(*) / 2 FROM "Invoice") LIMIT 1`);
  // The seed's Owner has a password; tenants get the same hash, so they can log in.
  await db.query(
    `UPDATE "User" SET "passwordHash" = (SELECT "passwordHash" FROM "User" WHERE role = 'OWNER')
     WHERE "passwordHash" IS NULL`,
  );
  const logIn = async (person: Person, email: string) => {
    const answer = await person.logIn('/auth/login', { email, password: OWNER.password });
    if (answer.status !== 200) throw new Error(`${email} can't log in: ${answer.status}`);
    return person;
  };
  await logIn(owner, OWNER.email);
  // What the write calls pay: a charge of ₹5,000 to every live lease, ₹1 at a time, each by the
  // lease's own tenant.
  const owing = await all(`
    SELECT l.id AS "leaseId", m."tenantId", u.id AS "userId", u.email FROM "Lease" l
    JOIN "LeaseTenant" m ON m."leaseId" = l.id AND m.role = 'PRIMARY'
    JOIN "Tenant" t ON t.id = m."tenantId" JOIN "User" u ON u.id = t."userId"
    WHERE l.status IN ('ACTIVE', 'NOTICE') ORDER BY l.id`);
  const charge = (leaseId: string, amountPaise: number) =>
    owner.post('/invoices', {
      requestId: randomUUID(),
      leaseId,
      lines: [{ kind: 'OTHER', description: 'Bench', amountPaise }],
    });
  const tenants = new Map<string, Person>();
  const tenant = await logIn(new Person(baseUrl), lease['email']!);
  for (const one of owing) {
    const answer = await charge(one['leaseId']!, 500_000);
    if (answer.status !== 201) throw new Error(`A charge was refused: ${answer.status}`);
    one['id'] = answer.body.invoice.id;
    tenants.set(one['userId']!, await logIn(new Person(baseUrl), one['email']!));
  }
  const owed = (i: number) => owing[i % owing.length]!;

  const today = new Date(`${toDateOnly(new Date())}T00:00:00Z`);
  const year = `from=${toDateOnly(addDays(today, -364))}&to=${toDateOnly(today)}`;
  const uncached = () => forget('analytics:*');
  const read = (path: string, limit: Route['limit'] = 'page', who = owner): Route => ({
    name: `GET ${path.replace(/[0-9a-f-]{36}/g, ':id').replace(year, 'a year')}`,
    limit,
    call: () => who.get(path),
  });
  const reports = ['pdf', 'xlsx'].flatMap((format) => [
    ...['monthly-collections', 'income', 'expenses', 'occupancy'].map((type) =>
      read(`/reports/${type}?format=${format}&${year}`, 'report'),
    ),
    read(`/reports/tenants?format=${format}`, 'report'),
  ]);

  // A tenant pays ₹1 online, and Razorpay's message says it arrived. A tenant has one open order
  // per invoice, so an invoice's earlier one is paid before the next is made.
  const openOrders = new Map<string, string>(); // by invoice
  const checkout = async (i: number): Promise<Answer> => {
    const { id, userId } = owed(i);
    const answer = await tenants.get(userId!)!.post(`/me/invoices/${id}/pay`, {
      amountPaise: 100,
      confirmNeedsCheck: false,
    });
    if (answer.status === 201) openOrders.set(id!, answer.body.orderId);
    return answer;
  };
  const webhook = async (i: number): Promise<Answer> => {
    const id = owed(i)['id']!;
    const orderId = openOrders.get(id);
    if (orderId === undefined) throw new Error('No open order to pay');
    openOrders.delete(id);
    const entity = {
      ...{ id: `pay_${orderId}`, entity: 'payment', order_id: orderId, amount: 100 },
      ...{ currency: 'INR', status: 'captured', captured: true, method: 'upi' },
      created_at: Math.floor(Date.now() / 1000),
    };
    const event = { entity: 'event', event: 'payment.captured', payload: { payment: { entity } } };
    const body = JSON.stringify(event);
    const res = await fetch(`${baseUrl}/api/v1/webhooks/razorpay`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-razorpay-event-id': `evt_${orderId}`,
        'x-razorpay-signature': createHmac('sha256', webhookSecret).update(body).digest('hex'),
      },
      body,
    });
    return { status: res.status, body: await res.text(), headers: res.headers };
  };
  const payOpenOrder = async (i: number) => {
    if (openOrders.has(owed(i)['id']!)) await webhook(i);
  };

  const routes: Route[] = [
    { ...read('/dashboard', 'heavy') },
    { ...read('/analytics/summary', 'heavy'), before: uncached },
    { ...read('/analytics/summary', 'heavy'), name: 'GET /analytics/summary (cached)' },
    { ...read('/analytics/collections-trend?months=12', 'heavy'), before: uncached },
    { ...read(`/analytics/occupancy?${year}`, 'heavy'), before: uncached },
    { ...read(`/analytics/expenses-breakdown?${year}`, 'heavy'), before: uncached },
    read('/buildings'),
    read('/flats'),
    read(`/flats/${flat['id']}`),
    read('/tenants'),
    read('/tenants?search=sharma'),
    read(`/tenants/${lease['tenantId']}`),
    read('/leases'),
    read('/leases?rentUnbilled=true'),
    read(`/leases/${lease['id']}`),
    read('/invoices'),
    read(`/invoices?cursor=${middle['id']}`),
    read('/invoices?overdue=true'),
    read(`/invoices?tenantId=${lease['tenantId']}`),
    read(`/invoices/${paid['invoiceId']}`),
    read('/payments'),
    read(`/payments?${year}`),
    read('/payments?lateCapture=true'),
    read('/deposits'),
    read('/maintenance'),
    read('/expenses'),
    read('/documents'),
    read('/audit-logs'),
    read('/notification-logs'),
    read('/webhook-events'),
    read('/me/leases', 'page', tenant),
    read('/me/invoices', 'page', tenant),
    read('/me/payments', 'page', tenant),
    read('/me/announcements', 'page', tenant),
    { ...read(`/invoices/${paid['invoiceId']}/pdf`, 'heavy'), before: forgetLimits },
    { ...read(`/payments/${paid['id']}/receipt`, 'heavy'), before: forgetLimits },
    { ...read(`/leases/${lease['id']}/agreement`, 'heavy'), before: forgetLimits },
    ...reports.map((report) => ({ ...report, before: forgetLimits })),
    {
      name: 'POST /auth/login',
      limit: 'page',
      before: forgetLimits,
      call: () => new Person(baseUrl).logIn('/auth/login', OWNER),
    },
    {
      name: 'POST /invoices/:id/payments (₹1)',
      limit: 'page',
      status: 201,
      call: (i) =>
        owner.post(`/invoices/${owed(i)['id']}/payments`, {
          method: 'CASH',
          amountPaise: 100,
          paidOn: toDateOnly(today),
          payerTenantId: owed(i)['tenantId'],
          requestId: randomUUID(),
        }),
    },
    {
      name: 'POST /me/invoices/:id/pay (₹1)',
      limit: 'page',
      status: 201,
      before: async (i) => {
        await forgetLimits();
        await payOpenOrder(i);
      },
      call: checkout,
    },
    {
      name: 'POST /webhooks/razorpay (captured)',
      limit: 'page',
      before: async (i) => {
        await forgetLimits();
        await payOpenOrder(i);
        await checkout(i);
      },
      call: webhook,
    },
    {
      name: 'POST /invoices (a charge)',
      limit: 'page',
      status: 201,
      call: (i) => charge(owed(i)['leaseId']!, 10_000),
    },
    {
      name: 'POST /expenses',
      limit: 'page',
      status: 201,
      call: () =>
        owner.post('/expenses', {
          category: 'REPAIRS',
          amountPaise: 10_000,
          incurredOn: toDateOnly(today),
          description: 'Bench',
          paymentMethod: 'CASH',
          requestId: randomUUID(),
        }),
    },
  ];

  const results: Result[] = [];
  for (const route of routes.filter((one) => one.name.includes(only))) {
    await forgetLimits();
    await logIn(owner, OWNER.email);
    results.push(await measure(route));
    console.error(`${route.name}: ${results.at(-1)!.cells.join(' | ')}`);
  }

  const beside: string[] = [];
  if (only === '' || only === 'beside') {
    const named = (name: string) => routes.find((route) => route.name.startsWith(name))!;
    const yearly = 'GET /reports/monthly-collections?format=';
    for (const click of [named('GET /dashboard'), named('POST /invoices/:id/payments')]) {
      for (const report of [null, named(`${yearly}pdf`), named(`${yearly}xlsx`)]) {
        await logIn(owner, OWNER.email);
        beside.push(await clickBeside(click, report));
        console.error(beside.at(-1));
      }
    }
  }

  const billing = await run(
    process.execPath,
    [...measured, '--import', './src/bench/preload.ts', 'src/bench/billing.ts'],
    { env: { ...env, BENCH_PRINT_COUNTS: '1' } },
  );
  await checkLedgers(db);

  // ── The report ──
  const count = async (table: string) =>
    `${Number((await first(`SELECT count(*) AS n FROM "${table}"`))['n']).toLocaleString('en-IN')} ${table}`;
  const { stdout: docker } = await run('docker', [
    ...['info', '--format', '{{.ServerVersion}}, {{.NCPU}} CPUs, {{.MemTotal}} bytes'],
  ]);
  const settings = await all(`
    SELECT name, current_setting(name) AS value FROM pg_settings
    WHERE name IN ('server_version', 'shared_buffers', 'work_mem', 'max_connections', 'fsync', 'synchronous_commit')`);
  const counted: string[] = [];
  const tables = ['Flat', 'Lease', 'User', 'Invoice', 'Payment', 'NotificationLog', 'AuditLog'];
  const more = ['WebhookEvent', 'MaintenanceRequest', 'Expense', 'Document'];
  for (const table of [...tables, ...more]) counted.push(await count(table));
  const heads = ['Route', 'calls', 'p50', 'p95', 'p50 (10 at once)', 'p95 (10 at once)'];
  heads.push('queries', 'slowest query', 'lock p95', 'too slow?');
  console.log(`
Speed, size ${sizeName}, ${toDateOnly(new Date())} (times in ms)

- Machine: ${cpus()[0]?.model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB. Node ${process.version}, one API process.
- Docker ${docker.trim()}. Postgres and Redis run in it, with their images' default settings, and keep their data on Docker's own disk: ${settings.map((s) => `${s['name']} ${s['value']}`).join(', ')}.
- Data: ${counted.join(', ')} (after the run's own writes).
- Slow: a p95 over ${LIMIT_MS.page} ms (${LIMIT_MS.heavy} for dashboard, analytics and PDFs, ${LIMIT_MS.report} for reports), or a lock held over ${LOCK_LIMIT_MS} ms.

| ${heads.join(' | ')} |
|${heads.map(() => '---').join('|')}|
${results.map((r) => `| ${r.name} | ${r.cells.join(' | ')} | ${r.slow.join(', ')} |`).join('\n')}

One click while a report is being made (${CLICKS} of each):

| Click | Meanwhile | p50 | p95 | longest | lock p95 | the report's longest block |
|---|---|---|---|---|---|---|
${beside.join('\n')}

Billing every live lease for ${toDateOnly(firstDayOfMonth(addDays(today, 31))).slice(0, 7)}: ${billing.stdout.trim().replace(/\s+/g, ' ')}`);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await cleanUp();
}
