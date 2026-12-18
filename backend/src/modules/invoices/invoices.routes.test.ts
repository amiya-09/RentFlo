import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { allocateNumber } from '../../lib/counter.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { INT32_MAX } from '../../lib/validation.js';
import { createUser } from '../../test/authHelpers.js';
import { addInvoice, invoiceNumber } from '../../test/invoiceHelpers.js';
import {
  addLeaseWithRoster,
  fieldError,
  flatsOnOneFloor,
  newTenant,
} from '../../test/leaseHelpers.js';
import {
  api,
  newBuilding,
  newFlat,
  newFloor,
  ownerToken,
  wait,
} from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { assertNoArchivedMember } from '../leases/leases.members.js';
import { turnOffAccess } from '../tenants/tenantLogin.service.js';

// Piece 20: CHARGE invoices, gapless numbering through the API, the invoice reads and the
// lease page's invoices, against the real app, test Postgres and test Redis.
//
// "Today" is a fake Date (only Date: timers and the database driver run normally). NOW is
// 12:00 on 10 Dec in India. Invoices in other statuses are inserted directly
// (invoiceHelpers), since payments and void come in pieces 24-25.

const NOW = '2026-12-10T06:30:00.000Z';

// Three real functions wrapped in vi.fn, so the race tests can pause a request right after
// one of them: a charge after its archived-member check (it holds the Lease lock and has
// read the roster), a charge after taking its number (it holds the Counter row), and a
// tenant archive after turning off access (its guard has read, it hasn't committed).
vi.mock('../leases/leases.members.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/leases.members.js')>();
  return { ...actual, assertNoArchivedMember: vi.fn(actual.assertNoArchivedMember) };
});
vi.mock('../../lib/counter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/counter.js')>();
  return { ...actual, allocateNumber: vi.fn(actual.allocateNumber) };
});
vi.mock('../tenants/tenantLogin.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tenants/tenantLogin.service.js')>();
  return { ...actual, turnOffAccess: vi.fn(actual.turnOffAccess) };
});
const membersSpy = vi.mocked(assertNoArchivedMember);
const counterSpy = vi.mocked(allocateNumber);
const accessSpy = vi.mocked(turnOffAccess);

beforeEach(() => {
  membersSpy.mockClear();
  counterSpy.mockClear();
  accessSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Helpers ──

// A fresh token for the Owner created by ownerToken(), for tests that move the clock by
// more than a token's 15 minutes.
async function ownerTokenNow(): Promise<string> {
  const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

async function tenantToken(): Promise<string> {
  const user = await createUser({ email: 'portal@example.com', role: 'TENANT' });
  return signAccessToken({ userId: user.id, role: 'TENANT' });
}

const LINES = [
  { kind: 'OTHER', description: 'Plumber visit', amountPaise: 150_000 },
  { kind: 'UTILITY', description: 'Electricity: November', amountPaise: 90_050 },
];

function postCharge(token: string, leaseId: string, lines: object[] = LINES) {
  return api(token).post('/invoices', { leaseId, lines });
}

// A flat with a lease of Priya's (PRIMARY) in `status`, inserted directly.
async function setup(status: LeaseStatus = 'ACTIVE') {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(flatId!, status, [{ tenantId: priya, role: 'PRIMARY' }]);
  return { owner, flatId: flatId!, priya, leaseId };
}

function invoiceCount() {
  return prisma.invoice.count();
}

function counterRows() {
  return prisma.counter.findMany({ orderBy: { key: 'asc' } });
}

function issueAudits() {
  return prisma.auditLog.findMany({ where: { action: 'INVOICE_ISSUED' }, orderBy: { id: 'asc' } });
}

function numbersOf(res: request.Response): string[] {
  return (res.body.items as { number: string }[]).map((invoice) => invoice.number);
}

// ── POST /invoices ──

describe('POST /invoices (CHARGE)', () => {
  it('issues a charge: numbered, totalled, dated in the Owner`s day, audited', async () => {
    const { owner, flatId, priya, leaseId } = await setup('ACTIVE');

    const res = await postCharge(owner, leaseId);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      invoice: {
        id: expect.any(String),
        number: 'INV-2026-000001',
        type: 'CHARGE',
        status: 'ISSUED',
        overdue: false,
        issueDate: '2026-12-10',
        dueDate: '2026-12-14', // + (5 − 1) days, the defaults
        periodStart: null,
        periodEnd: null,
        totalPaise: 240_050,
        paidPaise: 0,
        balancePaise: 240_050,
        lease: { id: leaseId, status: 'ACTIVE' },
        flat: { id: flatId, number: '101' },
        floor: { id: expect.any(String), number: 1, label: null },
        building: { id: expect.any(String), name: 'Sunrise Apartments' },
        billTo: { id: priya, name: 'Priya Sharma' },
        lines: [
          {
            id: expect.any(String),
            kind: 'OTHER',
            description: 'Plumber visit',
            amountPaise: 150_000,
          },
          {
            id: expect.any(String),
            kind: 'UTILITY',
            description: 'Electricity: November',
            amountPaise: 90_050,
          },
        ],
        creditNotes: [],
        creditedPaise: 0,
        creditablePaise: 240_050,
        payments: [],
        pendingPaise: 0,
        availablePaise: 240_050,
        members: [{ id: priya, name: 'Priya Sharma', role: 'PRIMARY' }],
        deposit: null,
        allowedActions: ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE', 'VOID'],
        daysBilled: null,
        daysInMonth: null,
        voidedAt: null,
        voidReason: null,
        closedAt: null,
        createdAt: expect.any(String),
      },
    });

    const id = res.body.invoice.id as string;
    const lines = await prisma.invoiceLine.findMany({
      where: { invoiceId: id },
      orderBy: { sortOrder: 'asc' },
    });
    expect(lines.map((l) => [l.sortOrder, l.kind, l.amountPaise])).toEqual([
      [0, 'OTHER', 150_000],
      [1, 'UTILITY', 90_050],
    ]);
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 1 }]);

    const owners = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const audits = await issueAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'OWNER',
      actorUserId: owners.id,
      entityType: 'INVOICE',
      entityId: id,
      before: null,
      ip: expect.any(String),
    });
    // Exact: toMatchObject would let extra keys through.
    expect(audits[0]?.after).toEqual({
      number: 'INV-2026-000001',
      leaseId,
      type: 'CHARGE',
      totalPaise: 240_050,
      issueDate: '2026-12-10',
      dueDate: '2026-12-14',
      period: null,
      lines: [
        { kind: 'OTHER', description: 'Plumber visit', amountPaise: 150_000 },
        { kind: 'UTILITY', description: 'Electricity: November', amountPaise: 90_050 },
      ],
      creditApplied: [], // no credit on this lease (credit.apply.test.ts)
      creditSweep: null,
    });

    // The next one counts on.
    const second = await postCharge(owner, leaseId, [LINES[0]!]);
    expect(second.body.invoice.number).toBe('INV-2026-000002');
  });

  it('follows the settings: the due offset, and the Owner`s day for the date and the year', async () => {
    const { leaseId } = await setup('ACTIVE');
    await prisma.appSettings.create({
      data: {
        businessName: 'Sharma Properties',
        businessAddress: '12 MG Road, Jaipur 302001',
        invoiceGenerationDay: 3,
        invoiceDueDay: 10,
      },
    });

    // 23:30 on 31 Dec in India: still 2026.
    vi.setSystemTime(new Date('2026-12-31T18:00:00.000Z'));
    const lastOfYear = await postCharge(await ownerTokenNow(), leaseId);
    expect(lastOfYear.status).toBe(201);
    expect(lastOfYear.body.invoice).toMatchObject({
      number: 'INV-2026-000001',
      issueDate: '2026-12-31',
      dueDate: '2027-01-07', // + (10 − 3) days
    });

    // 00:30 on 1 Jan in India, while UTC is still on 31 Dec: the new year's first number.
    vi.setSystemTime(new Date('2026-12-31T19:00:00.000Z'));
    const firstOfYear = await postCharge(await ownerTokenNow(), leaseId);
    expect(firstOfYear.status).toBe(201);
    expect(firstOfYear.body.invoice).toMatchObject({
      number: 'INV-2027-000001',
      issueDate: '2027-01-01',
      dueDate: '2027-01-08',
    });
    expect(await counterRows()).toEqual([
      { key: 'INVOICE:2026', value: 1 },
      { key: 'INVOICE:2027', value: 1 },
    ]);
  });

  it('charges NOTICE and ENDED leases; refuses DRAFT, CANCELLED and unknown leases, spending no number', async () => {
    const owner = await ownerToken();
    const flats = await flatsOnOneFloor(owner, 4);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const member = [{ tenantId: priya, role: 'PRIMARY' as const }];
    const lease = (i: number, status: LeaseStatus) => addLeaseWithRoster(flats[i]!, status, member);

    const draft = await postCharge(owner, await lease(0, 'DRAFT'));
    expect(draft.status).toBe(409);
    expect(draft.body.error).toEqual(
      fieldError(
        'INVALID_STATUS',
        'This lease is DRAFT. A charge can be raised on an ACTIVE, NOTICE or ENDED lease.',
        ['leaseId'],
      ),
    );
    const cancelled = await postCharge(owner, await lease(1, 'CANCELLED'));
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error.message).toBe(
      'This lease is CANCELLED. A charge can be raised on an ACTIVE, NOTICE or ENDED lease.',
    );
    const unknown = await postCharge(owner, randomUUID());
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toEqual(fieldError('NOT_FOUND', 'Lease not found', ['leaseId']));
    expect(await invoiceCount()).toBe(0);
    expect(await issueAudits()).toEqual([]);
    expect(await counterRows()).toEqual([]); // no number taken

    const notice = await postCharge(owner, await lease(2, 'NOTICE'));
    expect(notice.status).toBe(201);
    expect(notice.body.invoice.number).toBe('INV-2026-000001');
    const ended = await postCharge(owner, await lease(3, 'ENDED'));
    expect(ended.status).toBe(201);
    expect(ended.body.invoice).toMatchObject({
      number: 'INV-2026-000002',
      lease: { status: 'ENDED' },
    });
  });

  it('refuses money on a lease with an archived member, naming them (ARCHIVED)', async () => {
    const { owner, flatId, priya } = await setup('ENDED');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const shared = await addLeaseWithRoster(flatId, 'ENDED', [
      { tenantId: priya, role: 'PRIMARY' },
      { tenantId: rahul, role: 'CO_TENANT' },
    ]);
    expect((await api(owner).post(`/tenants/${rahul}/archive`, {})).status).toBe(200);

    const one = await postCharge(owner, shared);
    expect(one.status).toBe(409);
    expect(one.body.error).toEqual(
      fieldError(
        'ARCHIVED',
        'Rahul Verma is archived. Unarchive them before adding money to this lease.',
        ['leaseId'],
      ),
    );

    expect((await api(owner).post(`/tenants/${priya}/archive`, {})).status).toBe(200);
    const two = await postCharge(owner, shared);
    expect(two.status).toBe(409);
    expect(two.body.error.message).toBe(
      'Priya Sharma and Rahul Verma are archived. Unarchive them before adding money to this lease.',
    );
    expect(await invoiceCount()).toBe(0);
    expect(await counterRows()).toEqual([]);
  });

  it('rejects bad bodies (400) and non-Owners', async () => {
    const { owner, leaseId } = await setup('ACTIVE');
    const line = LINES[0]!;
    const bad: [object, (string | number)[]][] = [
      [{}, ['leaseId']],
      [{ leaseId, lines: [line], dueDate: '2026-12-20' }, []], // strict: unknown key
      [{ leaseId, lines: [] }, ['lines']],
      [{ leaseId, lines: Array.from({ length: 21 }, () => line) }, ['lines']],
      [{ leaseId: 'not-a-uuid', lines: [line] }, ['leaseId']],
      [{ leaseId, lines: [{ ...line, kind: 'RENT' }] }, ['lines', 0, 'kind']],
      [{ leaseId, lines: [{ ...line, kind: 'DEPOSIT' }] }, ['lines', 0, 'kind']],
      [{ leaseId, lines: [{ ...line, kind: 'PRORATION_ADJUSTMENT' }] }, ['lines', 0, 'kind']],
      [{ leaseId, lines: [line, { ...line, amountPaise: 0 }] }, ['lines', 1, 'amountPaise']],
      [{ leaseId, lines: [{ ...line, amountPaise: -100 }] }, ['lines', 0, 'amountPaise']],
      [{ leaseId, lines: [{ ...line, amountPaise: 1.5 }] }, ['lines', 0, 'amountPaise']],
      [{ leaseId, lines: [{ ...line, amountPaise: '100' }] }, ['lines', 0, 'amountPaise']],
      [{ leaseId, lines: [{ ...line, amountPaise: INT32_MAX + 1 }] }, ['lines', 0, 'amountPaise']],
      [{ leaseId, lines: [{ ...line, description: '   ' }] }, ['lines', 0, 'description']],
      [{ leaseId, lines: [{ ...line, note: 'x' }] }, ['lines', 0]],
    ];
    for (const [body, path] of bad) {
      const res = await api(owner).post('/invoices', body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.body.error.details[0].path).toEqual(path);
    }

    // Each line fits, but together they don't fit one invoice.
    const tooMuch = await postCharge(owner, leaseId, [
      { ...line, amountPaise: INT32_MAX },
      { ...line, amountPaise: 1 },
    ]);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error.details).toEqual([
      {
        path: ['lines'],
        message: `The lines add up to more than one invoice can hold (${INT32_MAX} paise)`,
      },
    ]);
    expect(await invoiceCount()).toBe(0);

    expect((await postCharge(await tenantToken(), leaseId)).status).toBe(403);
    const anonymous = await request(app)
      .post('/api/v1/invoices')
      .send({ leaseId, lines: [line] });
    expect(anonymous.status).toBe(401);
  });
});

// ── GET /invoices/:id ──

describe('GET /invoices/:id', () => {
  it('returns the detail the POST returned; 404 for unknown and malformed ids', async () => {
    const { owner, leaseId } = await setup('ACTIVE');
    const created = await postCharge(owner, leaseId);

    const res = await api(owner).get(`/invoices/${created.body.invoice.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ invoice: created.body.invoice });

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const missing = await api(owner).get(`/invoices/${id}`);
      expect(missing.status).toBe(404);
      expect(missing.body.error).toEqual({ code: 'NOT_FOUND', message: 'Invoice not found' });
    }
    const asTenant = await api(await tenantToken()).get(`/invoices/${created.body.invoice.id}`);
    expect(asTenant.status).toBe(403);
  });
});

// ── GET /invoices ──

describe('GET /invoices', () => {
  // Sunrise 101: Priya (primary) and Rahul (co-tenant), invoices 1-4. Lakeview 201: Asha,
  // invoices 5-6.
  async function twoBuildings() {
    const owner = await ownerToken();
    const [sunriseFlat] = await flatsOnOneFloor(owner, 1);
    const lakeview = await newBuilding(owner, { name: 'Lakeview Towers' });
    const lakeviewFloor = await newFloor(owner, lakeview, { number: 2 });
    const lakeviewFlat = await newFlat(owner, lakeviewFloor, { number: '201' });
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const asha = await newTenant(owner, 'Asha Rao', 'asha@example.com');
    const shared = await addLeaseWithRoster(sunriseFlat!, 'ACTIVE', [
      { tenantId: priya, role: 'PRIMARY' },
      { tenantId: rahul, role: 'CO_TENANT' },
    ]);
    const ashas = await addLeaseWithRoster(lakeviewFlat, 'ENDED', [
      { tenantId: asha, role: 'PRIMARY' },
    ]);
    await addInvoice(shared, 1, { status: 'PAID' });
    await addInvoice(shared, 2, { status: 'ISSUED', type: 'RENT' });
    await addInvoice(shared, 3, { status: 'PARTIALLY_PAID' });
    await addInvoice(shared, 4, { status: 'VOID' });
    await addInvoice(ashas, 5, { status: 'ISSUED' });
    await addInvoice(ashas, 6, { status: 'PAID', type: 'DEPOSIT' });
    return { owner, lakeview, shared, ashas, priya, rahul, asha };
  }

  it('filters by status, type, lease, building and any roster member', async () => {
    const { owner, lakeview, shared, rahul, asha } = await twoBuildings();
    const list = async (query: string) => {
      const res = await api(owner).get(`/invoices?${query}`);
      expect(res.status, query).toBe(200);
      return numbersOf(res);
    };
    const n = (...ns: number[]) => ns.map((x) => invoiceNumber(x));

    expect(await list('')).toEqual(n(6, 5, 4, 3, 2, 1)); // newest first
    expect(await list('status=ISSUED')).toEqual(n(5, 2));
    expect(await list('type=RENT')).toEqual(n(2));
    expect(await list('type=DEPOSIT')).toEqual(n(6));
    expect(await list(`leaseId=${shared}`)).toEqual(n(4, 3, 2, 1));
    expect(await list(`buildingId=${lakeview}`)).toEqual(n(6, 5));
    // Rahul is a co-tenant: the shared lease's invoices are his too (joint liability).
    expect(await list(`tenantId=${rahul}`)).toEqual(n(4, 3, 2, 1));
    expect(await list(`tenantId=${asha}&status=ISSUED`)).toEqual(n(5));

    const row = (await api(owner).get(`/invoices?leaseId=${shared}&status=VOID`)).body.items[0];
    expect(row).toMatchObject({
      number: invoiceNumber(4),
      balancePaise: 0, // void: nothing owed
      lease: { id: shared, status: 'ACTIVE' },
      billTo: { name: 'Priya Sharma' },
      flat: { number: '101' },
      building: { name: 'Sunrise Apartments' },
    });

    for (const query of [
      'status=OVERDUE',
      'type=OTHER',
      'overdue=yes',
      'leaseId=nope',
      'tenantId=1',
      'buildingId=x',
      'limit=0',
    ]) {
      expect((await api(owner).get(`/invoices?${query}`)).status, query).toBe(400);
    }
  });

  it('pages newest first with a cursor', async () => {
    const { owner, leaseId } = await setup('ACTIVE');
    for (let n = 1; n <= 5; n += 1) {
      await addInvoice(leaseId, n);
    }
    // Newest first is by id (UUIDv7, creation order), read back from the database.
    const ids = (await prisma.invoice.findMany({ select: { id: true } }))
      .map((invoice) => invoice.id)
      .sort()
      .reverse();

    const seen: string[] = [];
    let cursor: string | null = null;
    const pages: number[] = [];
    do {
      const query: string = cursor === null ? 'limit=2' : `limit=2&cursor=${cursor}`;
      const res = await api(owner).get(`/invoices?${query}`);
      expect(res.status).toBe(200);
      seen.push(...(res.body.items as { id: string }[]).map((invoice) => invoice.id));
      pages.push(res.body.items.length);
      cursor = res.body.nextCursor;
    } while (cursor !== null);
    expect(pages).toEqual([2, 2, 1]);
    expect(seen).toEqual(ids);
  });

  it('works out overdue in the Owner`s time zone, for the field and the filter', async () => {
    const { leaseId } = await setup('ACTIVE');
    await addInvoice(leaseId, 1, { status: 'ISSUED', dueDate: '2026-12-10' });
    await addInvoice(leaseId, 2, { status: 'PARTIALLY_PAID', dueDate: '2026-12-09' });
    await addInvoice(leaseId, 3, { status: 'PAID', dueDate: '2026-12-01' });
    await addInvoice(leaseId, 4, { status: 'VOID', dueDate: '2026-12-01' });
    const overdueOf = async (token: string) => {
      const res = await api(token).get('/invoices');
      return Object.fromEntries(
        (res.body.items as { number: string; overdue: boolean }[]).map((i) => [
          i.number,
          i.overdue,
        ]),
      );
    };

    // 22:30 on 10 Dec in India: due today isn't overdue yet; due yesterday is.
    vi.setSystemTime(new Date('2026-12-10T17:00:00.000Z'));
    const evening = await ownerTokenNow();
    expect(await overdueOf(evening)).toEqual({
      [invoiceNumber(1)]: false,
      [invoiceNumber(2)]: true,
      [invoiceNumber(3)]: false, // paid
      [invoiceNumber(4)]: false, // void
    });

    // 00:30 on 11 Dec in India, still 10 Dec in UTC: now invoice 1 is overdue too.
    vi.setSystemTime(new Date('2026-12-10T19:00:00.000Z'));
    const midnight = await ownerTokenNow();
    expect(await overdueOf(midnight)).toEqual({
      [invoiceNumber(1)]: true,
      [invoiceNumber(2)]: true,
      [invoiceNumber(3)]: false,
      [invoiceNumber(4)]: false,
    });
    expect(numbersOf(await api(midnight).get('/invoices?overdue=true'))).toEqual([
      invoiceNumber(2),
      invoiceNumber(1),
    ]);
    expect(numbersOf(await api(midnight).get('/invoices?overdue=false'))).toEqual([
      invoiceNumber(4),
      invoiceNumber(3),
    ]);
    const one = await api(midnight).get(
      `/invoices/${(await prisma.invoice.findUniqueOrThrow({ where: { number: invoiceNumber(1) } })).id}`,
    );
    expect(one.body.invoice.overdue).toBe(true);
  });
});

// ── On the lease page ──

describe('GET /leases/:id (invoices)', () => {
  it('shows the latest 12 invoices, newest first, and a summary of all of them', async () => {
    const { owner, flatId, priya, leaseId } = await setup('ACTIVE');
    for (let n = 1; n <= 10; n += 1) {
      await addInvoice(leaseId, n, { status: 'PAID' });
    }
    await addInvoice(leaseId, 11, {
      status: 'PARTIALLY_PAID',
      totalPaise: 100_000,
      paidPaise: 40_000,
      dueDate: '2026-11-05',
    });
    await addInvoice(leaseId, 12, { status: 'VOID' });
    await addInvoice(leaseId, 13, { status: 'ISSUED', totalPaise: 200_000, dueDate: '2026-12-05' });
    await addInvoice(leaseId, 14, { status: 'ISSUED', totalPaise: 300_000, dueDate: '2026-12-14' });

    const res = await api(owner).get(`/leases/${leaseId}`);
    expect(res.status).toBe(200);
    const { invoices, invoiceSummary } = res.body.lease;
    expect(invoices.map((i: { number: string }) => i.number)).toEqual(
      [14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((n) => invoiceNumber(n)),
    );
    expect(invoices[1]).toMatchObject({ number: invoiceNumber(13), overdue: true });
    expect(invoiceSummary).toEqual({
      count: 14,
      unpaidCount: 3, // 11, 13, 14
      overdueCount: 2, // 11 and 13 (14 is due on the 14th)
      outstandingPaise: 60_000 + 200_000 + 300_000,
    });

    // A draft has no invoices yet.
    const draftId = await addLeaseWithRoster(flatId, 'DRAFT', [
      { tenantId: priya, role: 'PRIMARY' },
    ]);
    const draft = (await api(owner).get(`/leases/${draftId}`)).body.lease;
    expect(draft.invoices).toEqual([]);
    expect(draft.invoiceSummary).toEqual({
      count: 0,
      unpaidCount: 0,
      overdueCount: 0,
      outstandingPaise: 0,
    });
  });
});

// ── Races (each run 10× on the real code and 10× on its mutant while building piece 20) ──

describe('races', () => {
  it('rule 4, order A: a charge holding the Lease makes tenant archive wait, then refuse', async () => {
    const { owner, priya, leaseId } = await setup('ENDED');
    const real = await vi.importActual<typeof import('../leases/leases.members.js')>(
      '../leases/leases.members.js',
    );
    // Paused after its roster check: it has read "nobody archived" and holds the Lease lock.
    const checked = pauseAfter(membersSpy, real.assertNoArchivedMember);

    const charge = track(postCharge(owner, leaseId));
    await checked;
    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await wait(200);
    // Waiting on the Lease FOR SHARE, before its guard reads.
    expect(archive.isDone()).toBe(false);

    const [charged, archived] = [await charge.promise, await archive.promise];
    expect([charged.status, archived.status]).toEqual([201, 409]);
    expect(archived.body.error.code).toBe('ARCHIVE_BLOCKED');
    expect(archived.body.error.message).toContain(`unpaid invoices: ${invoiceNumber(1)}`);
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    expect(tenant.archivedAt).toBeNull();
  });

  it('rule 4, order B: an archive past its guard makes a charge wait, then refuse (ARCHIVED)', async () => {
    const { owner, priya, leaseId } = await setup('ENDED');
    const real = await vi.importActual<typeof import('../tenants/tenantLogin.service.js')>(
      '../tenants/tenantLogin.service.js',
    );
    // Paused after its guard has read and Priya is marked archived, before the commit.
    const pastGuard = pauseAfter(accessSpy, real.turnOffAccess);

    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await pastGuard;
    const charge = track(postCharge(owner, leaseId));
    await wait(200);
    // Waiting on the Lease FOR UPDATE, which the archive holds FOR SHARE.
    expect(charge.isDone()).toBe(false);

    const [archived, charged] = [await archive.promise, await charge.promise];
    expect([archived.status, charged.status]).toEqual([200, 409]);
    expect(charged.body.error).toEqual(
      fieldError(
        'ARCHIVED',
        'Priya Sharma is archived. Unarchive them before adding money to this lease.',
        ['leaseId'],
      ),
    );
    expect(await invoiceCount()).toBe(0);
    expect(await counterRows()).toEqual([]); // the refusal took no number
  });

  it('R-num: two charges at once on different leases get consecutive numbers', async () => {
    const owner = await ownerToken();
    const [f1, f2] = await flatsOnOneFloor(owner, 2);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const asha = await newTenant(owner, 'Asha Rao', 'asha@example.com');
    const first = await addLeaseWithRoster(f1!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }]);
    const second = await addLeaseWithRoster(f2!, 'ACTIVE', [{ tenantId: asha, role: 'PRIMARY' }]);
    const real =
      await vi.importActual<typeof import('../../lib/counter.js')>('../../lib/counter.js');
    // Paused holding the Counter row, after taking number 1.
    const numbered = pauseAfter(counterSpy, real.allocateNumber);

    const a = track(postCharge(owner, first));
    await numbered;
    const b = track(postCharge(owner, second));
    await wait(200);
    // Another lease, so no Lease lock in common: it waits on the Counter row.
    expect(b.isDone()).toBe(false);

    const [resA, resB] = [await a.promise, await b.promise];
    expect([resA.status, resB.status]).toEqual([201, 201]);
    expect([resA.body.invoice.number, resB.body.invoice.number]).toEqual([
      'INV-2026-000001',
      'INV-2026-000002',
    ]);
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 2 }]);
  });
});
