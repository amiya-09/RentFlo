import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

// Group R over HTTP: what the app does while Postgres, Redis or Razorpay don't answer, and one id
// from a request to the email it caused. The real API and worker, with their real time limits.
//
// This one freezes its Postgres, so it must have one of its own: never the shared one that the
// other smoke runs make their database in, which is also the dev one's.
const run = promisify(execFile);
const container = `rentflo-smoke-r-${randomBytes(4).toString('hex')}`;
const settings = ['-e', 'POSTGRES_USER=rentflo', '-e', 'POSTGRES_PASSWORD=rentflo'];
const image = ['-p', '127.0.0.1::5432', 'postgres:17'];
await run('docker', ['run', '-d', '--rm', '--name', container, ...settings, ...image]);
const stopPostgres = () => run('docker', ['stop', '-t', '1', container]);
process.once('SIGINT', () => void stopPostgres());
const freezePostgres = (frozen: boolean) =>
  run('docker', [frozen ? 'pause' : 'unpause', container]);

try {
  const { stdout } = await run('docker', ['port', container, '5432/tcp']);
  const port = stdout.trim().split(':').at(-1);
  // The harness reads this when it's loaded, so it's loaded only now.
  process.env['SMOKE_POSTGRES_URL'] = `postgresql://rentflo:rentflo@localhost:${port}/rentflo`;
  const { smoke, until } = await import('./harness.js');
  await until('Postgres to start', async () => {
    // Over the network: while it sets itself up, it answers only inside its container.
    const ask = ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'rentflo'];
    return run('docker', ask).catch(() => undefined);
  });
  await smoke('R', script);
} finally {
  await stopPostgres();
}

async function timed<T>(work: Promise<T>): Promise<[T, number]> {
  const started = performance.now();
  return [await work, Math.round(performance.now() - started)];
}

async function script(s: import('./harness.js').Smoke): Promise<void> {
  const { addDays, linkToken, OWNER, until } = await import('./harness.js');
  const { check, must, person } = s;
  const PASSWORD = 'a smoke test password';
  const EMAIL = 'priya@example.com';
  const owner = person();
  must('the Owner logs in', await owner.logIn('/auth/login', OWNER), 200);

  // ── A flat with somebody in it, and their unpaid deposit and rent ──
  const { building } = must(
    'adds a building',
    await owner.post('/buildings', {
      name: 'Sunrise',
      addressLine1: '12 MG Road',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411001',
    }),
    201,
  );
  const floors = await owner.post(`/buildings/${building.id}/floors`, { number: 0 });
  const flats = await owner.post(`/floors/${floors.body.floor.id}/flats`, { number: '101' });
  const { tenant } = must(
    'invites Priya',
    await owner.post('/tenants', { name: 'Priya Sharma', email: EMAIL, phone: '9876543210' }),
    201,
  );
  const invite = await s.waitForEmail(EMAIL, /invited to RentFlo/);
  const priya = person();
  const accept = { token: linkToken(invite), password: PASSWORD };
  must('Priya accepts', await priya.logIn('/auth/invite/accept', accept), 200);
  const { lease } = must(
    'drafts a lease',
    await owner.post('/leases', {
      flatId: must('adds a flat', flats, 201).flat.id,
      primaryTenantId: tenant.id,
      startDate: s.today,
      endDate: addDays(s.today, 330),
      monthlyRentPaise: 1_500_000,
      depositPaise: 3_000_000,
    }),
    201,
  );
  must('activates it', await owner.post(`/leases/${lease.id}/activate`), 200);
  const invoices = await owner.get(`/invoices?leaseId=${lease.id}`);
  const invoice = must('lists the invoices', invoices, 200).items[0];
  const cash = (requestId: string) =>
    owner.post(`/invoices/${invoice.id}/payments`, {
      method: 'CASH',
      amountPaise: 10_000,
      paidOn: s.today,
      payerTenantId: tenant.id,
      requestId,
    });
  const paymentsOf = async (requestId: string) =>
    (await s.sql(`SELECT id FROM "Payment" WHERE "requestId" = $1`, [requestId])).length;

  // ── One id ──
  const paid = await cash(randomUUID());
  must('records a payment', paid, 201);
  const traceId = paid.headers.get('x-request-id') ?? 'none';
  const receipt = await s.waitForEmail(EMAIL, /We received your payment/);
  check('the receipt carries the id of the request that caused it', receipt.traceId === traceId);
  const line = `[${traceId}] POST /api/v1/invoices/:id/payments 201`;
  check("the API's log has it, with the route and not the address", s.logs().server.includes(line));
  await until('the worker to log the email', () =>
    s.logs().worker.includes(`[${traceId}] Email sent`) ? true : undefined,
  );
  check("and the worker's log has it too", true);

  // ── Razorpay stops answering ──
  const RAZORPAY = 'api.razorpay.com';
  const pay = () => priya.post(`/me/invoices/${invoice.id}/pay`, { amountPaise: 50_000 });
  s.silence(RAZORPAY, true);
  const slow = await Promise.all(Array.from({ length: 5 }, () => timed(pay())));
  check(
    'five tries at once wait 10 seconds each: 502, not charged',
    slow.every(([res, ms]) => res.status === 502 && ms > 9_000 && ms < 13_000),
    slow.map(([res, ms]) => [res.status, ms]),
  );
  const [quick, quickMs] = await timed(pay());
  check(
    'after that the answer comes at once: 503, and when to try again',
    quick.status === 503 && quickMs < 1_000 && Number(quick.headers.get('retry-after')) > 0,
    { status: quick.status, quickMs, body: quick.body },
  );
  const online = await s.sql(`SELECT id FROM "Payment" WHERE method = 'RAZORPAY'`);
  check('no payment was made or marked as failed', online.length === 0, online);
  s.silence(RAZORPAY, false);
  const back = await until('checkout to work again', async () => {
    const res = await pay();
    return res.status === 503 ? undefined : res;
  });
  must('half a minute later paying works again by itself', back, 201);

  // ── Redis freezes ──
  await s.freezeRedis(true);
  const during = randomUUID();
  const [[write, writeMs], [login, loginMs], [refused]] = await Promise.all([
    timed(cash(during)),
    timed(person().logIn('/auth/login', OWNER)),
    timed(priya.logIn('/auth/refresh')),
  ]);
  check('with Redis frozen a payment is still recorded', write.status === 201 && writeMs < 5_000, {
    writeMs,
    body: write.body,
  });
  check(
    'logging in is refused, soon, with "try again"',
    login.status === 503 && loginMs < 4_000 && login.body.error?.code === 'SERVER_BUSY',
    { loginMs, body: login.body },
  );
  check('so is a refresh', refused.status === 503, refused.body);
  await s.freezeRedis(false);
  await new Promise((resolve) => setTimeout(resolve, 11_000)); // past the "two tabs" window
  const refreshed = await priya.logIn('/auth/refresh');
  check("but it didn't cost Priya her session", refreshed.status === 200, refreshed.body);
  check('and logging in works again', (await person().logIn('/auth/login', OWNER)).status === 200);

  // ── Postgres freezes ──
  await freezePostgres(true);
  const requestId = randomUUID();
  const [[read, readMs], [lost]] = await Promise.all([
    timed(owner.get('/buildings')),
    timed(cash(requestId)),
  ]);
  check(
    'with Postgres frozen a read gives up after 10 seconds at most',
    read.status === 503 && readMs < 12_000 && read.body.error?.code === 'SERVER_BUSY',
    { readMs, body: read.body },
  );
  const codes = ['SERVER_BUSY', 'OUTCOME_UNKNOWN'];
  check('and a payment says so too', codes.includes(lost.body.error?.code), lost.body);
  await freezePostgres(false);
  const retried = await until('Postgres to answer again', async () => {
    const res = await cash(requestId);
    return res.status < 500 ? res : undefined;
  });
  check(
    'sent again, there is one payment',
    retried.status < 300 && (await paymentsOf(requestId)) === 1,
    retried.body,
  );
  const sum = await s.sql(
    `SELECT i."paidPaise", (SELECT sum("appliedPaise")::int FROM "Payment" p
       WHERE p."invoiceId" = i.id AND p.status = 'SUCCEEDED') AS applied
     FROM "Invoice" i WHERE i.id = $1`,
    [invoice.id],
  );
  check('and the invoice adds up', sum[0]?.['paidPaise'] === sum[0]?.['applied'], sum);
  const known = s.emails.length;
  await until('the worker to go on', () => (s.emails.length > known ? true : undefined));
  check('the worker goes on sending emails by itself', true);

  // ── Limits, and what is in the logs ──
  const report = () => owner.get('/reports/tenants?format=xlsx');
  const statuses: number[] = [];
  for (let i = 0; i < 11; i += 1) statuses.push((await report()).status);
  check(
    '10 reports a minute, then 429',
    statuses.filter((status) => status === 200).length === 10 && statuses[10] === 429,
    statuses,
  );
  const { server, worker } = s.logs();
  const personal = /priya|sharma|9876543210|@example\.com|MG Road/i;
  check('no names, addresses or numbers in the logs', !personal.test(server + worker), {
    line: (server + worker).split('\n').find((text) => personal.test(text)),
  });
}
