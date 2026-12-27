import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { addDays, linkToken, OWNER, smoke, type Answer } from './harness.js';

// Group H over HTTP: the Owner's figures, the reports, the two logs, and the open items. Priya
// rents flat 101 at ₹15,000 a month with a deposit of ₹30,000; flat 102 stands empty.

const PASSWORD = 'a smoke test password';

await smoke('H', async (s) => {
  const { check, must, person, waitForEmail } = s;
  const owner = person();
  must('the Owner logs in', await owner.logIn('/auth/login', OWNER), 200);
  must('sets the time zone', await owner.patch('/settings', { timezone: s.timezone }), 200);
  const month = s.today.slice(0, 7);
  const first = `${month}-01`;

  const summary = async () => must('reads the summary', await owner.get('/analytics/summary'), 200);
  // Cash in, less what was paid back = earned + what is now held for tenants.
  const checkReconciles = async (when: string) => {
    const { cash, income, heldChange } = await summary();
    const left = cash.receivedPaise - cash.refundedPaise;
    const right = income.totalPaise + heldChange.creditPaise + heldChange.depositsPaise;
    check(`${when}: cash and income reconcile`, left === right, { cash, income, heldChange });
  };

  const empty = await summary();
  check('nothing yet: no income', empty.income.totalPaise === 0 && empty.month === month, empty);

  // ── A home and its tenant ──
  const address = { addressLine1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' };
  const building = await owner.post('/buildings', { name: 'Sunrise', ...address });
  const buildingId = must('adds a building', building, 201).building.id as string;
  const floor = await owner.post(`/buildings/${buildingId}/floors`, { number: 1 });
  const floorId = must('adds a floor', floor, 201).floor.id as string;
  const flat = async (number: string) =>
    must(`adds flat ${number}`, await owner.post(`/floors/${floorId}/flats`, { number }), 201).flat
      .id as string;
  const [flatId, emptyFlatId] = [await flat('101'), await flat('102')];
  const invited = await owner.post('/tenants', { name: 'Priya', email: 'priya@example.com' });
  const priyaId = must('invites Priya', invited, 201).tenant.id as string;
  const token = linkToken(await waitForEmail('priya@example.com', /invited to RentFlo/));
  const priya = person();
  const accepted = await priya.logIn('/auth/invite/accept', { token, password: PASSWORD });
  must('she accepts', accepted, 200);
  const draft = (id: string, startDate: string) =>
    owner.post('/leases', {
      flatId: id,
      primaryTenantId: priyaId,
      startDate,
      endDate: addDays(startDate, 330),
      monthlyRentPaise: 1_500_000,
      depositPaise: 3_000_000,
    });
  const leaseId = must('drafts a lease', await draft(flatId, first), 201).lease.id as string;
  must('activates it', await owner.post(`/leases/${leaseId}/activate`), 200);

  // ── Request ids ──
  const charge = {
    requestId: randomUUID(),
    leaseId,
    lines: [{ kind: 'OTHER', description: '=1+1', amountPaise: 80_000 }],
  };
  const [one, two] = await Promise.all([
    owner.post('/invoices', charge),
    owner.post('/invoices', charge),
  ]);
  check(
    'a charge sent twice at once is one charge',
    [one.status, two.status].sort().join() === '200,201' &&
      one.body.invoice?.id === two.body.invoice?.id,
    [one.body, two.body],
  );
  const other = await owner.post('/invoices', {
    ...charge,
    lines: [{ ...charge.lines[0], amountPaise: 90_000 }],
  });
  check(
    'the same id with another amount is refused at the field',
    other.status === 400 && other.body.error.details[0].path[0] === 'requestId',
    other.body,
  );

  // ── Money, and what the figures make of it ──
  const invoices = (await owner.get(`/invoices?leaseId=${leaseId}`)).body.items as {
    id: string;
    type: string;
  }[];
  const invoiceOf = (type: string) => invoices.find((invoice) => invoice.type === type)!.id;
  const pay = async (invoiceId: string, amountPaise: number) =>
    must(
      `records ₹${amountPaise / 100}`,
      await owner.post(`/invoices/${invoiceId}/payments`, {
        requestId: randomUUID(),
        method: 'CASH',
        amountPaise,
        paidOn: s.today,
        payerTenantId: priyaId,
      }),
      201,
    );
  const note = { requestId: randomUUID(), amountPaise: 500_000, reason: 'No water' };
  const notePath = `/invoices/${invoiceOf('RENT')}/credit-notes`;
  must('credits ₹5,000 of the unpaid rent', await owner.post(notePath, note), 201);
  const again = await owner.post(notePath, note);
  check('sent again, it is the same credit note', again.status === 200, again.body);
  check('which earned nothing yet', (await summary()).income.totalPaise === 0);
  await pay(invoiceOf('RENT'), 1_000_000);
  const paid = await summary();
  check(
    'rent 15,000, credited 5,000, paid 10,000: income 10,000',
    paid.income.totalPaise === 1_000_000,
    paid,
  );
  await checkReconciles('after the rent');
  await pay(invoiceOf('DEPOSIT'), 3_000_000);
  await pay(invoiceOf('CHARGE'), 100_000); // ₹200 too much
  const { cash, income } = await summary();
  check(
    'the deposit is cash, not income',
    cash.depositsPaise === 3_000_000 && income.totalPaise === 1_080_000,
    { cash, income },
  );
  check('what was too much is held as credit', cash.creditPaise === 20_000, cash);
  await checkReconciles('after the deposit');
  const spent = await owner.post('/expenses', {
    requestId: randomUUID(),
    category: 'REPAIRS',
    amountPaise: 85_050,
    incurredOn: s.today,
    description: '@SUM(1+1)',
    paymentMethod: 'UPI',
  });
  must('records an expense', spent, 201);
  const net = await summary();
  check(
    'it is in the next answer, not five minutes later',
    net.netPaise === 1_080_000 - 85_050,
    net,
  );
  const trend = await owner.get('/analytics/collections-trend?months=2');
  check('the trend agrees', trend.body.months?.[1]?.incomePaise === income.totalPaise, trend.body);
  const breakdown = await owner.get('/analytics/expenses-breakdown');
  check('so do the expenses by category', breakdown.body.totalPaise === 85_050, breakdown.body);
  const occupancy = await owner.get('/analytics/occupancy');
  const days = occupancy.body.total;
  // 102 was entered today, so it could be let for one day; 101 has been let since the 1st.
  check(
    'one flat let, one empty',
    days?.daysLet === Number(s.today.slice(8)) && days.daysAvailable === days.daysLet + 1,
    occupancy.body,
  );

  // ── Reports ──
  for (const type of ['monthly-collections', 'income', 'expenses', 'occupancy', 'tenants']) {
    const pdf = await owner.get(`/reports/${type}?format=pdf`);
    check(`${type} as a PDF`, pdf.status === 200 && pdf.body.subarray(0, 5).toString() === '%PDF-');
  }
  const readExcel = async (type: string): Promise<ExcelJS.Workbook> => {
    const file = await owner.get(`/reports/${type}?format=xlsx`);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(must(`${type} as an Excel file`, file, 200));
    return workbook;
  };
  const incomeSheet = (await readExcel('income')).getWorksheet('Income')!;
  const total = incomeSheet.lastRow!.getCell(incomeSheet.columnCount).value;
  check(
    'its total is the figure on the screen, in rupees',
    total === income.totalPaise / 100,
    total,
  );
  const expense = (await readExcel('expenses')).getWorksheet('Expenses')!.getRow(2);
  check(
    'a date is a date, an amount a number, and @SUM(1+1) stays text',
    expense.getCell(1).type === ExcelJS.ValueType.Date &&
      expense.getCell(8).value === 850.5 &&
      expense.getCell(3).type === ExcelJS.ValueType.String &&
      expense.getCell(3).value === '@SUM(1+1)',
    expense.values,
  );

  // ── Leaving, and leaving on another day ──
  const lastDay = addDays(s.today, 40);
  must(
    'records a notice',
    await owner.post(`/leases/${leaseId}/notice`, { moveOutDate: lastDay }),
    200,
  );
  const sooner = addDays(s.today, 10);
  const moved = await owner.post(`/leases/${leaseId}/move-out-date`, { moveOutDate: sooner });
  must('moves the last day', moved, 200);
  check(
    'still under notice, with advice',
    moved.body.lease.moveOutDate === sooner &&
      moved.body.warnings[0]?.code === 'NOTICE_SHORTER_THAN_AGREED',
    moved.body.warnings,
  );
  const second = must('drafts another lease', await draft(emptyFlatId, s.today), 201).lease.id;
  const cancelled = await owner.post(`/leases/${second}/cancel`, { reason: 'Found another flat' });
  check(
    'cancels it with a reason',
    cancelled.body.lease?.cancelReason === 'Found another flat',
    cancelled.body,
  );

  // ── A message from Razorpay that needs a look ──
  await s.sql(
    `INSERT INTO "WebhookEvent" (id, provider, "eventId", "eventType", payload, error)
     VALUES ($1, 'RAZORPAY', 'evt_smoke', 'refund.created', '{"refund":{"id":"rfnd_smoke"}}', 'Not made in the app')`,
    [randomUUID()],
  );
  const problems = async () => (await owner.get('/dashboard')).body.counts?.webhookProblems;
  check('the dashboard counts it', (await problems()) === 1);
  const [event] = (await owner.get('/webhook-events?open=true')).body.items;
  check('the list shows it', event?.razorpay.refundId === 'rfnd_smoke', event);
  const settled = { note: 'I refunded this in the dashboard' };
  must(
    'the Owner deals with it',
    await owner.post(`/webhook-events/${event.id}/resolve`, settled),
    200,
  );
  check('and it is no longer counted', (await problems()) === 0);

  // ── The logs ──
  const history = await owner.get(`/audit-logs?entityType=LEASE&entityId=${leaseId}`);
  check(
    "the lease's history, newest first",
    history.body.items?.[0]?.action === 'LEASE_NOTICE_RECORDED' &&
      history.body.items[0].before.moveOutDate === lastDay &&
      history.body.items[0].entity.label === '101, Sunrise',
    history.body,
  );
  await waitForEmail('priya@example.com', /receipt|received/i);
  // The worker marks an email as sent just after Resend has taken it, so ask a few times.
  const readEmails = () => owner.get(`/notification-logs?invoiceId=${invoiceOf('RENT')}`);
  const isSent = ({ body }: Answer): boolean =>
    body.items?.some((item: { status: string }) => item.status === 'SENT') ?? false;
  let emails = await readEmails();
  for (let tries = 0; !isSent(emails) && tries < 20; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    emails = await readEmails();
  }
  check('which emails went out about the rent', isSent(emails), emails.body);
  const everything = JSON.stringify([
    (await owner.get('/audit-logs?limit=100')).body,
    (await owner.get('/notification-logs?limit=100')).body,
  ]);
  check('no invite token in either', !everything.includes(token) && !everything.includes('#token'));

  // ── Not for tenants ──
  const refused: Answer[] = [];
  for (const path of [
    '/analytics/summary',
    '/analytics/collections-trend',
    '/analytics/occupancy',
    '/analytics/expenses-breakdown',
    '/reports/income?format=pdf',
    '/reports/tenants?format=xlsx',
    '/audit-logs',
    '/notification-logs',
    '/webhook-events',
  ]) {
    refused.push(await priya.get(path));
  }
  refused.push(await priya.post(`/leases/${leaseId}/move-out-date`, { moveOutDate: lastDay }));
  refused.push(await priya.post(`/webhook-events/${event.id}/resolve`, settled));
  check(
    'Priya is refused all of it',
    refused.every(({ status }) => status === 403),
    refused.map(({ status }) => status),
  );
});
