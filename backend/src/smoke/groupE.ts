import { randomUUID } from 'node:crypto';
import { addDays, linkToken, OWNER, smoke, type Person } from './harness.js';
import { BREACHED_PASSWORD } from './outside.js';

// Group E over HTTP: invites, emails, reminders, passwords, email changes and login limits.

const PASSWORD = 'a smoke test password';

await smoke('E', async (s) => {
  const { check, must, person, waitForEmail } = s;
  const owner = person();
  must('the Owner logs in', await owner.logIn('/auth/login', OWNER), 200);
  must('sets the time zone', await owner.patch('/settings', { timezone: s.timezone }), 200);

  // ── A building, two tenants, two leases ──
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
  const { floor } = must(
    'adds a floor',
    await owner.post(`/buildings/${building.id}/floors`, { number: 0 }),
    201,
  );

  async function household(number: string, name: string, email: string, endDate: string) {
    const flat = await owner.post(`/floors/${floor.id}/flats`, { number });
    const flatId = must(`adds flat ${number}`, flat, 201).flat.id;
    const { tenant } = must(`invites ${name}`, await owner.post('/tenants', { name, email }), 201);
    const token = linkToken(await waitForEmail(email, /invited to RentFlo/));
    const tenantUser = person();
    const breached = await tenantUser.logIn('/auth/invite/accept', {
      token,
      password: BREACHED_PASSWORD,
    });
    check(`${name} can't choose a breached password`, breached.status === 400, breached.body);
    must(
      `${name} accepts the invite`,
      await tenantUser.logIn('/auth/invite/accept', { token, password: PASSWORD }),
      200,
    );
    const { lease } = must(
      `drafts a lease for ${name}`,
      await owner.post('/leases', {
        flatId,
        primaryTenantId: tenant.id,
        startDate: s.today,
        endDate,
        monthlyRentPaise: 1_500_000,
        depositPaise: 3_000_000,
      }),
      201,
    );
    must('activates it', await owner.post(`/leases/${lease.id}/activate`), 200);
    const { items } = must(
      'lists its invoices',
      await owner.get(`/invoices?leaseId=${lease.id}`),
      200,
    );
    return { person: tenantUser, email, tenantId: tenant.id, leaseId: lease.id, invoices: items };
  }
  const priya = await household('101', 'Priya', 'priya@example.com', addDays(s.today, 330));
  const meera = await household('102', 'Meera', 'meera@example.com', addDays(s.today, 20));
  const [invoice, second] = priya.invoices;

  // ── Emails about money ──
  const waiting = await s.sql(
    `SELECT count(*)::int AS n FROM "NotificationLog"
     WHERE type = 'INVOICE_ISSUED' AND status = 'QUEUED' AND "nextAttemptAt" > now()`,
  );
  check('new-invoice emails wait for 09:00', waiting[0]!['n'] === 4, waiting);
  await s.sql(`UPDATE "NotificationLog" SET "nextAttemptAt" = now() WHERE status = 'QUEUED'`);
  await waitForEmail(priya.email, /^New invoice/);
  check('and then go out', true);

  must('sends a reminder', await owner.post(`/invoices/${invoice.id}/remind`), 200);
  const again = await owner.post(`/invoices/${invoice.id}/remind`);
  check('but only one a day', again.body.error?.code === 'ALREADY_REMINDED', again.body);

  const { payment } = must(
    'records a payment',
    await owner.post(`/invoices/${invoice.id}/payments`, {
      method: 'CASH',
      amountPaise: invoice.totalPaise,
      paidOn: s.today,
      payerTenantId: priya.tenantId,
      requestId: randomUUID(),
    }),
    201,
  );
  await waitForEmail(priya.email, /We received your payment/);
  check('Priya gets her receipt by email', true);

  // ── The daily job ──
  await s.sql(`UPDATE "Invoice" SET "issueDate" = $2, "dueDate" = $2 WHERE id = $1`, [
    second.id,
    addDays(s.today, -3),
  ]);
  await s.restartWorker();
  await waitForEmail(priya.email, /overdue/i);
  check('an invoice 3 days late is chased', true);
  await waitForEmail(OWNER.email, /^Lease ending on/);
  check("the Owner hears that Meera's lease is ending", true);
  const before = await s.sql(`SELECT count(*)::int AS n FROM "NotificationLog"`);
  await s.restartWorker();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const after = await s.sql(`SELECT count(*)::int AS n FROM "NotificationLog"`);
  check('running it again queues nothing twice', before[0]!['n'] === after[0]!['n'], {
    before,
    after,
  });

  // ── Tenants see only their own ──
  const refusals: [string, Person, string][] = [
    ["Meera can't open Priya's invoice", meera.person, `/me/invoices/${invoice.id}`],
    ["Meera can't open Priya's lease", meera.person, `/me/leases/${priya.leaseId}`],
    ["Meera can't open Priya's receipt", meera.person, `/me/payments/${payment.id}/receipt`],
  ];
  for (const [what, who, path] of refusals) {
    const res = await who.get(path);
    check(what, res.status === 404, res.body);
  }
  const receipt = await priya.person.get(`/me/payments/${payment.id}/receipt`);
  check('Priya can open her own receipt', receipt.status === 200);
  for (const path of ['/tenants', '/invoices', '/dashboard']) {
    check(`a tenant can't open the Owner's ${path}`, (await meera.person.get(path)).status === 403);
  }
  const mine = await meera.person.patch('/me/profile', { phone: '9876543210' });
  check('Meera changes her own phone', mine.body.profile?.phone === '+919876543210', mine.body);
  const notHers = await meera.person.patch('/me/profile', { email: 'x@example.com' });
  check('but not her email', notHers.status === 400);

  // ── A forgotten password ──
  const known = await person().post('/auth/password/forgot', { email: priya.email });
  const unknown = await person().post('/auth/password/forgot', { email: 'nobody@example.com' });
  check(
    'forgot answers the same for a known and an unknown email',
    known.status === 200 && JSON.stringify(known.body) === JSON.stringify(unknown.body),
    [known, unknown],
  );
  const resetToken = linkToken(await waitForEmail(priya.email, /new RentFlo password/));
  const breached = await person().post('/auth/password/reset', {
    token: resetToken,
    password: BREACHED_PASSWORD,
  });
  check('a breached password is refused', breached.status === 400);
  const newPassword = 'another smoke password';
  must(
    'Priya resets her password',
    await person().post('/auth/password/reset', { token: resetToken, password: newPassword }),
    204,
  );
  check('her old session is over', (await priya.person.logIn('/auth/refresh')).status === 401);
  const reused = await person().post('/auth/password/reset', {
    token: resetToken,
    password: PASSWORD,
  });
  check('the link works once', reused.body.error?.code === 'INVALID_RESET_LINK', reused.body);
  const logIn = (email: string, password: string, who = person()) =>
    who.logIn('/auth/login', { email, password });
  check('the old password is refused', (await logIn(priya.email, PASSWORD)).status === 401);
  must('the new one works', await logIn(priya.email, newPassword, priya.person), 200);
  must(
    'she changes it herself',
    await priya.person.patch('/auth/me/password', {
      currentPassword: newPassword,
      newPassword: PASSWORD,
    }),
    204,
  );
  check('and stays logged in', (await priya.person.logIn('/auth/refresh')).status === 200);

  // ── A new email address ──
  const newEmail = 'priya.new@example.com';
  const taken = await owner.post(`/tenants/${priya.tenantId}/email`, { email: meera.email });
  check(
    "the Owner learns whose Meera's address is",
    taken.body.error?.tenant?.id === meera.tenantId,
  );
  const asked = await owner.post(`/tenants/${priya.tenantId}/email`, { email: newEmail });
  check('the change waits for Priya', asked.body.result === 'AWAITING_CONFIRMATION', asked.body);
  const confirmToken = linkToken(await waitForEmail(newEmail, /Confirm your email/));
  check('until then the old address logs in', (await logIn(priya.email, PASSWORD)).status === 200);
  const confirm = (password: string) =>
    person().post('/auth/email/confirm', { token: confirmToken, password });
  const guessed = await confirm('a wrong guess');
  check('the link alone is not enough', guessed.body.error?.code === 'WRONG_PASSWORD');
  must('she confirms with her password', await confirm(PASSWORD), 204);
  check('now the new address logs in', (await logIn(newEmail, PASSWORD)).status === 200);
  check('and the old one does not', (await logIn(priya.email, PASSWORD)).status === 401);
  const notice = await waitForEmail(priya.email, /no longer used/);
  check("the old address isn't told the new one", !JSON.stringify(notice).includes(newEmail));

  // ── Wrong passwords ──
  const stranger = person();
  const statuses: number[] = [];
  for (let i = 0; i < 11; i += 1) {
    statuses.push((await logIn(OWNER.email, 'a wrong guess', stranger)).status);
  }
  check('the 11th wrong password is refused', statuses.at(-1) === 429, statuses);
  const ownerAgain = await logIn(OWNER.email, OWNER.password);
  check("a stranger's guesses don't lock the Owner out", ownerAgain.status === 200);

  const links = await s.sql(
    `SELECT count(*)::int AS n FROM "NotificationLog" n
     WHERE n::text LIKE '%' || $1 || '%' OR n::text LIKE '%' || $2 || '%'`,
    [resetToken, confirmToken],
  );
  check('no one-time link is stored', links[0]!['n'] === 0);
});
