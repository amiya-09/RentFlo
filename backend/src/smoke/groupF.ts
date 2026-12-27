import { randomUUID } from 'node:crypto';
import { addDays, linkToken, OWNER, smoke } from './harness.js';

// Group F over HTTP: maintenance requests from both sides, expenses and announcements. Priya and
// Meera live in Sunrise, Ravi in Moonlight.

const PASSWORD = 'a smoke test password';

await smoke('F', async (s) => {
  const { check, must, person, waitForEmail } = s;
  const owner = person();
  must('the Owner logs in', await owner.logIn('/auth/login', OWNER), 200);
  must('sets the time zone', await owner.patch('/settings', { timezone: s.timezone }), 200);

  async function addBuilding(name: string) {
    const address = { addressLine1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' };
    const { building } = must(
      `adds ${name}`,
      await owner.post('/buildings', { name, ...address }),
      201,
    );
    const { floor } = must(
      'adds a floor',
      await owner.post(`/buildings/${building.id}/floors`, { number: 1 }),
      201,
    );
    return { id: building.id as string, floorId: floor.id as string };
  }
  async function household(floorId: string, number: string, name: string) {
    const email = `${name.toLowerCase()}@example.com`;
    const flat = await owner.post(`/floors/${floorId}/flats`, { number });
    const flatId = must(`adds flat ${number}`, flat, 201).flat.id as string;
    const { tenant } = must(`invites ${name}`, await owner.post('/tenants', { name, email }), 201);
    const token = linkToken(await waitForEmail(email, /invited to RentFlo/));
    const user = person();
    const accepted = await user.logIn('/auth/invite/accept', { token, password: PASSWORD });
    must(`${name} accepts the invite`, accepted, 200);
    const drafted = await owner.post('/leases', {
      flatId,
      primaryTenantId: tenant.id,
      startDate: s.today,
      endDate: addDays(s.today, 330),
      monthlyRentPaise: 1_500_000,
      depositPaise: 3_000_000,
    });
    const leaseId = must(`drafts a lease for ${name}`, drafted, 201).lease.id as string;
    must('activates it', await owner.post(`/leases/${leaseId}/activate`), 200);
    return { user, email, flatId, leaseId };
  }
  const sunrise = await addBuilding('Sunrise');
  const moonlight = await addBuilding('Moonlight');
  const priya = await household(sunrise.floorId, '101', 'Priya');
  const meera = await household(sunrise.floorId, '102', 'Meera');
  const ravi = await household(moonlight.floorId, '1', 'Ravi');

  // ── A request, from raised to closed ──
  const form = {
    requestId: randomUUID(),
    leaseId: priya.leaseId,
    title: 'Leaking tap',
    description: 'It drips all night.',
    category: 'PLUMBING',
    priority: 'URGENT',
  };
  const { request } = must(
    'Priya raises a request',
    await priya.user.post('/me/maintenance', form),
    201,
  );
  const twice = await priya.user.post('/me/maintenance', form);
  check(
    'sent twice, it is still one request',
    twice.status === 200 && twice.body.request.id === request.id,
    twice.body,
  );
  await waitForEmail(OWNER.email, /^Urgent: Request #\d+ raised: Leaking tap/);
  check('the Owner hears about it', true);
  const queue = await owner.get('/maintenance?open=true');
  check('it is on their list', queue.body.items?.[0]?.id === request.id, queue.body);
  const visit = { vendorName: 'Suresh Plumbing', vendorPhone: '98765 43210' };
  must('they send a plumber', await owner.post(`/maintenance/${request.id}/start`, visit), 200);
  const coming = await waitForEmail(priya.email, /in progress: Leaking tap/);
  check('Priya hears who is coming', coming.text.includes('Suresh Plumbing'), coming);
  const mine = `/me/maintenance/${request.id}`;
  must('Priya comments', await priya.user.post(`${mine}/comments`, { note: 'After 18:00.' }), 201);
  const tooLate = await priya.user.post(`${mine}/cancel`);
  check('she can no longer withdraw it', tooLate.status === 409, tooLate.body);
  const resolve = () => owner.post(`/maintenance/${request.id}/resolve`, { note: 'New washer.' });
  must('the Owner resolves it', await resolve(), 200);
  await waitForEmail(priya.email, /resolved: Leaking tap/);
  must('she reopens it', await priya.user.post(`${mine}/reopen`, { reason: 'Still drips.' }), 200);
  await waitForEmail(OWNER.email, /reopened: Leaking tap/);
  check('the Owner hears that too', true);
  must('they resolve it again', await resolve(), 200);
  const closed = must('she confirms it', await priya.user.post(`${mine}/confirm`), 200);
  check('now it is closed', closed.request.status === 'CLOSED', closed);

  // ── Another household's request ──
  for (const [name, stranger] of [
    ['Meera, next door,', meera.user],
    ['Ravi', ravi.user],
  ] as const) {
    const answers = [
      await stranger.get(mine),
      await stranger.post(`${mine}/cancel`),
      await stranger.post(`${mine}/confirm`),
      await stranger.post(`${mine}/reopen`, { reason: 'Mine now' }),
      await stranger.post(`${mine}/comments`, { note: 'Hello' }),
    ].map((answer) => answer.status);
    check(
      `${name} is refused Priya's request`,
      answers.every((status) => status === 404),
      answers,
    );
    const list = await stranger.get('/me/maintenance');
    check('and it is not on their list', list.body.items?.length === 0, list.body);
  }
  const onHerLease = await meera.user.post('/me/maintenance', { ...form, requestId: randomUUID() });
  check("Meera can't raise one on Priya's lease", onHerLease.status === 404, onHerLease.body);

  // ── Closing after 7 days ──
  const lift = must(
    'the Owner raises one for the lift',
    await owner.post('/maintenance', {
      requestId: randomUUID(),
      buildingId: sunrise.id,
      title: 'Lift service',
      description: 'Yearly.',
      category: 'OTHER',
    }),
    201,
  ).request;
  must('resolves it', await owner.post(`/maintenance/${lift.id}/resolve`, { note: 'Done.' }), 200);
  await s.sql(
    `UPDATE "MaintenanceRequest" SET "resolvedAt" = now() - interval '7 days' WHERE id = $1`,
    [lift.id],
  );
  await s.restartWorker();
  let status = '';
  for (let i = 0; i < 50 && status !== 'CLOSED'; i += 1) {
    await new Promise((resolveAfter) => setTimeout(resolveAfter, 200));
    status = (await owner.get(`/maintenance/${lift.id}`)).body.request.status;
  }
  check('7 days later the worker closes it', status === 'CLOSED', status);

  // ── What it cost ──
  const bill = {
    requestId: randomUUID(),
    category: 'REPAIRS',
    amountPaise: 85_000,
    incurredOn: s.today,
    description: 'Washer and labour',
    paymentMethod: 'UPI',
    maintenanceRequestId: request.id,
  };
  const { expense } = must('records what it cost', await owner.post('/expenses', bill), 201);
  check(
    'in the flat and building of the request',
    expense.flat?.id === priya.flatId && expense.building?.id === sunrise.id,
    expense,
  );
  check('once, sent twice', (await owner.post('/expenses', bill)).status === 200);
  const tomorrow = { ...bill, requestId: randomUUID(), incurredOn: addDays(s.today, 1) };
  check('not for tomorrow', (await owner.post('/expenses', tomorrow)).status === 400);
  must(
    'corrects the amount',
    await owner.patch(`/expenses/${expense.id}`, { amountPaise: 80_000 }),
    200,
  );
  const cost = (await owner.get(`/maintenance/${request.id}`)).body.request.expensesTotalPaise;
  check('the request shows its cost', cost === 80_000, cost);
  const seen = await priya.user.get(mine);
  check('Priya is not shown it', !JSON.stringify(seen.body).includes('xpense'), seen.body);
  must('voids it', await owner.post(`/expenses/${expense.id}/void`, { reason: 'Refunded' }), 200);
  const left = (await owner.get('/expenses')).body.items;
  check('and it leaves the list', left.length === 0, left);
  check("a tenant can't open the expenses", (await priya.user.get('/expenses')).status === 403);

  // ── Announcements ──
  const draft = async (title: string, buildingId: string | null) =>
    must(
      `drafts "${title}"`,
      await owner.post('/announcements', { title, body: 'From 10:00 to 12:00.', buildingId }),
      201,
    ).announcement.id as string;
  const board = async (who: typeof priya) =>
    (await who.user.get('/me/announcements')).body.items.map(
      (item: { title: string }) => item.title,
    );
  const water = await draft('Water off', sunrise.id);
  check('a draft is not on the board', (await board(priya)).length === 0);
  const published = must('publishes it', await owner.post(`/announcements/${water}/publish`), 200);
  check('to the two who live in Sunrise', published.emailed === 2, published);
  await waitForEmail(priya.email, /^Water off$/);
  await waitForEmail(meera.email, /^Water off$/);
  const everyone = await draft('Happy new year', null);
  must('publishes it', await owner.post(`/announcements/${everyone}/publish`), 200);
  await waitForEmail(ravi.email, /^Happy new year$/);
  const boards = { priya: await board(priya), ravi: await board(ravi) };
  check(
    "Ravi sees the one for everybody, and not Sunrise's",
    boards.priya.join() === 'Happy new year,Water off' && boards.ravi.join() === 'Happy new year',
    boards,
  );
  const wrong = s.emails.filter(
    (email) => email.to === ravi.email && email.subject === 'Water off',
  );
  check('nor was it emailed to Ravi', wrong.length === 0, wrong);
  const sent = s.emails.length;
  must(
    'corrects the text',
    await owner.patch(`/announcements/${water}`, { body: 'From 14:00.' }),
    200,
  );
  must('takes it down', await owner.post(`/announcements/${water}/archive`), 200);
  check('it is off the board', (await board(priya)).join() === 'Happy new year');
  const waiting = await s.sql(
    `SELECT count(*)::int AS n FROM "NotificationLog" WHERE type = 'ANNOUNCEMENT'`,
  );
  check('and emailed nobody again', waiting[0]!['n'] === 5 && s.emails.length === sent, waiting);
  const asTenant = await ravi.user.post('/announcements', {
    title: 'Hi',
    body: 'x',
    buildingId: null,
  });
  check("a tenant can't write one", asTenant.status === 403);
});
