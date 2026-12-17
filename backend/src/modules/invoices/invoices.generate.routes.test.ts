import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { allocateNumber } from '../../lib/counter.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { addInvoice, invoiceNumber } from '../../test/invoiceHelpers.js';
import {
  addLeaseWithRoster,
  fieldError,
  flatsOnOneFloor,
  newTenant,
} from '../../test/leaseHelpers.js';
import { api, ownerToken, wait, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';

// Piece 21: POST /invoices/generate (one month's RENT invoice) and GET /invoices?month=,
// against the real app, test Postgres and Redis db 1. The maths itself is unit-tested in
// invoices.rent.test.ts; these check the endpoint's rules, idempotency and the race.
//
// "Today" is a fake Date (only Date). NOW is 12:00 on 10 Dec 2026 in India.

const NOW = '2026-12-10T06:30:00.000Z';

// The real allocateNumber wrapped in vi.fn, so the race test can pause a generate after it
// has checked "no invoice yet" and taken its number, just before it inserts.
vi.mock('../../lib/counter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/counter.js')>();
  return { ...actual, allocateNumber: vi.fn(actual.allocateNumber) };
});
const counterSpy = vi.mocked(allocateNumber);

beforeEach(() => {
  counterSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Helpers ──

const RENT = 1_500_000; // leaseFixtureData's default monthlyRentPaise

function generate(token: string, leaseId: string, month: string) {
  return api(token).post('/invoices/generate', { leaseId, month });
}

async function tenantToken(): Promise<string> {
  const user = await createUser({ email: 'portal@example.com', role: 'TENANT' });
  return signAccessToken({ userId: user.id, role: 'TENANT' });
}

// The Owner, n flats, and Priya. `lease(i, status, fixture)` puts a lease of hers on flat i.
async function setup(flatCount = 1) {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, flatCount);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const lease = (i: number, status: LeaseStatus, fixture: LeaseFixture = {}) =>
    addLeaseWithRoster(flats[i]!, status, [{ tenantId: priya, role: 'PRIMARY' }], fixture);
  return { owner, flats, priya, lease };
}

function counterRows() {
  return prisma.counter.findMany({ orderBy: { key: 'asc' } });
}

function issueAudits() {
  return prisma.auditLog.findMany({ where: { action: 'INVOICE_ISSUED' }, orderBy: { id: 'asc' } });
}

// A 400 about the month field.
function monthError(message: string) {
  return { message: 'Validation failed', details: [{ path: ['month'], message }] };
}

// ── POST /invoices/generate ──

describe('POST /invoices/generate', () => {
  it('issues the month`s rent: a full month is one line, due by D9, audited with its period', async () => {
    const { owner, flats, priya, lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');

    const res = await generate(owner, leaseId, '2026-12');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      invoice: {
        id: expect.any(String),
        number: 'INV-2026-000001',
        type: 'RENT',
        status: 'ISSUED',
        overdue: false,
        issueDate: '2026-12-10',
        dueDate: '2026-12-14', // max(5 Dec, 10 Dec + 4): a late issue still gets four days
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
        totalPaise: RENT,
        paidPaise: 0,
        balancePaise: RENT,
        lease: { id: leaseId, status: 'ACTIVE' },
        flat: { id: flats[0], number: '101' },
        floor: { id: expect.any(String), number: 1, label: null },
        building: { id: expect.any(String), name: 'Sunrise Apartments' },
        billTo: { id: priya, name: 'Priya Sharma' },
        lines: [
          {
            id: expect.any(String),
            kind: 'RENT',
            description: 'Rent — December 2026',
            amountPaise: RENT,
          },
        ],
        creditNotes: [],
        creditedPaise: 0,
        creditablePaise: RENT,
        payments: [],
        pendingPaise: 0,
        availablePaise: RENT,
        members: [{ id: priya, name: 'Priya Sharma', role: 'PRIMARY' }],
        deposit: null,
        allowedActions: ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE', 'VOID'],
        daysBilled: 31,
        daysInMonth: 31,
        voidedAt: null,
        voidReason: null,
        closedAt: null,
        createdAt: expect.any(String),
      },
      created: true,
      warnings: [],
    });

    const audits = await issueAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toEqual({
      number: 'INV-2026-000001',
      leaseId,
      type: 'RENT',
      totalPaise: RENT,
      issueDate: '2026-12-10',
      dueDate: '2026-12-14',
      period: { start: '2026-12-01', end: '2026-12-31', daysBilled: 31, daysInMonth: 31 },
      lines: [{ kind: 'RENT', description: 'Rent — December 2026', amountPaise: RENT }],
      creditApplied: [],
      creditSweep: null,
    });
  });

  it('is idempotent: asking again returns the same invoice, with no new number or audit', async () => {
    const { owner, lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');
    const first = await generate(owner, leaseId, '2026-12');
    expect(first.status).toBe(201);

    const again = await generate(owner, leaseId, '2026-12');
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ invoice: first.body.invoice, created: false, warnings: [] });
    expect(await prisma.invoice.count()).toBe(1);
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 1 }]);
    expect(await issueAudits()).toHaveLength(1);
  });

  it('prorates move-in and move-out months, bills a holdover in full and an ENDED lease`s last month', async () => {
    const { owner, lease } = await setup(4);
    const movedIn = await lease(0, 'ACTIVE', { startDate: '2026-11-12' });
    const leaving = await lease(1, 'NOTICE', { moveOutDate: '2026-12-20', endDate: '2027-06-30' });
    // Its agreed term ended in November 2025: a holdover is still billed every month.
    const holdover = await lease(2, 'ACTIVE', { startDate: '2025-01-01', endDate: '2025-11-30' });
    const ended = await lease(3, 'ENDED', { moveOutDate: '2026-12-08' });

    // November, generated on 10 Dec: 12-30 Nov is 19 of 30 days.
    const november = await generate(owner, movedIn, '2026-11');
    expect(november.status).toBe(201);
    expect(november.body.invoice).toMatchObject({
      periodStart: '2026-11-12',
      periodEnd: '2026-11-30',
      daysBilled: 19,
      daysInMonth: 30,
      totalPaise: 950_000,
      dueDate: '2026-12-14',
      lines: [
        { kind: 'RENT', amountPaise: RENT, description: 'Rent — November 2026' },
        {
          kind: 'PRORATION_ADJUSTMENT',
          amountPaise: -550_000,
          description: 'Move-in 12 Nov: 19 of 30 days billed',
        },
      ],
    });

    // 1-20 Dec: 1,500,000 × 20 ÷ 31 = 967,741.9…
    const notice = await generate(owner, leaving, '2026-12');
    expect(notice.body.invoice).toMatchObject({
      periodEnd: '2026-12-20',
      daysBilled: 20,
      totalPaise: 967_742,
      lease: { status: 'NOTICE' },
    });

    const held = await generate(owner, holdover, '2026-12');
    expect(held.body.invoice).toMatchObject({ daysBilled: 31, totalPaise: RENT });

    // 1-8 Dec: 1,500,000 × 8 ÷ 31 = 387,096.7…
    const last = await generate(owner, ended, '2026-12');
    expect(last.status).toBe(201);
    expect(last.body.invoice).toMatchObject({
      periodEnd: '2026-12-08',
      daysBilled: 8,
      totalPaise: 387_097,
      lease: { status: 'ENDED' },
    });
  });

  it('dates rent by D9: the month`s due day when issued on time, else issue date + offset', async () => {
    const { owner, lease } = await setup(2);
    const first = await lease(0, 'ACTIVE');
    const second = await lease(1, 'ACTIVE');

    // Issued on 1 Dec: due on the 5th (the defaults 1 and 5).
    vi.setSystemTime(new Date('2026-12-01T06:30:00.000Z'));
    const onTime = await generate(await tokenNow(), first, '2026-12');
    expect(onTime.body.invoice).toMatchObject({ issueDate: '2026-12-01', dueDate: '2026-12-05' });

    // Generation day 3, due day 10: 1 Dec + 7 is the 8th, but the month's due day (10th) is later.
    await prisma.appSettings.create({
      data: {
        businessName: 'Sharma Properties',
        businessAddress: '12 MG Road, Jaipur 302001',
        invoiceGenerationDay: 3,
        invoiceDueDay: 10,
      },
    });
    const early = await generate(owner, second, '2026-12');
    expect(early.body.invoice).toMatchObject({ issueDate: '2026-12-01', dueDate: '2026-12-10' });
  });

  it('returns a voided month as it is, with a warning that the month was waived (D10)', async () => {
    const { owner, lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');
    await addInvoice(leaseId, 4, {
      type: 'RENT',
      status: 'VOID',
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
    });

    const res = await generate(owner, leaseId, '2026-12');
    expect(res.status).toBe(200);
    expect(res.body.created).toBe(false);
    expect(res.body.invoice).toMatchObject({ number: invoiceNumber(4), status: 'VOID' });
    expect(res.body.warnings).toEqual([
      {
        code: 'RENT_MONTH_WAIVED',
        message:
          "INV-2026-000004 for December 2026 was voided, which waives the month. Rent can't be billed for it again; raise a charge if it's owed after all.",
      },
    ]);
    expect(await prisma.invoice.count()).toBe(1);
    expect(await counterRows()).toEqual([]);
  });

  it('refuses months with nothing to bill, on the month field, spending no number', async () => {
    const { owner, lease } = await setup(3);
    const active = await lease(0, 'ACTIVE');
    const notYet = await lease(1, 'ACTIVE', { startDate: '2027-01-15', endDate: '2027-12-14' });
    const gone = await lease(2, 'ENDED', { moveOutDate: '2026-11-10' });

    const future = await generate(owner, active, '2027-01');
    expect(future.status).toBe(400);
    expect(future.body.error).toEqual(
      monthError(
        "Rent for January 2027 can't be generated before that month starts. The monthly job bills it then.",
      ),
    );
    const before = await generate(owner, notYet, '2026-12');
    expect(before.status).toBe(400);
    expect(before.body.error).toEqual(
      monthError('This lease starts on 2027-01-15, after December 2026.'),
    );
    const after = await generate(owner, gone, '2026-12');
    expect(after.status).toBe(400);
    expect(after.body.error).toEqual(
      monthError("This lease's move-out date is 2026-11-10, before December 2026."),
    );
    for (const month of ['2026-13', '2026-1', '26-12', '2026-12-01', '1999-12', 202612]) {
      const res = await api(owner).post('/invoices/generate', { leaseId: active, month });
      expect(res.status, String(month)).toBe(400);
      expect(res.body.error.details[0].path).toEqual(['month']);
    }
    expect(await prisma.invoice.count()).toBe(0);
    expect(await counterRows()).toEqual([]);
  });

  it('refuses leases that can`t be billed, on the leaseId field, and non-Owners', async () => {
    const { owner, flats, lease } = await setup(3);
    const draft = await generate(owner, await lease(0, 'DRAFT'), '2026-12');
    expect(draft.status).toBe(409);
    expect(draft.body.error).toEqual(
      fieldError(
        'INVALID_STATUS',
        'This lease is DRAFT. Rent can be generated for an ACTIVE, NOTICE or ENDED lease.',
        ['leaseId'],
      ),
    );
    const cancelled = await generate(owner, await lease(1, 'CANCELLED'), '2026-12');
    expect(cancelled.status).toBe(409);
    const unknown = await generate(owner, randomUUID(), '2026-12');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toEqual(fieldError('NOT_FOUND', 'Lease not found', ['leaseId']));

    // An ENDED lease whose tenant has been archived: no money may be added (piece 20's rule).
    // Rahul, not Priya: her DRAFT above would block archiving her.
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const ended = await addLeaseWithRoster(flats[2]!, 'ENDED', [
      { tenantId: rahul, role: 'PRIMARY' },
    ]);
    expect((await api(owner).post(`/tenants/${rahul}/archive`, {})).status).toBe(200);
    const archived = await generate(owner, ended, '2026-11');
    expect(archived.status).toBe(409);
    expect(archived.body.error).toEqual(
      fieldError(
        'ARCHIVED',
        'Rahul Verma is archived. Unarchive them before adding money to this lease.',
        ['leaseId'],
      ),
    );
    expect(await prisma.invoice.count()).toBe(0);

    const extra = await api(owner).post('/invoices/generate', {
      leaseId: ended,
      month: '2026-11',
      dueDate: '2026-11-05',
    });
    expect(extra.status).toBe(400);
    expect((await generate(await tenantToken(), ended, '2026-11')).status).toBe(403);
    const anonymous = await request(app)
      .post('/api/v1/invoices/generate')
      .send({ leaseId: ended, month: '2026-11' });
    expect(anonymous.status).toBe(401);
  });
});

// A fresh Owner token after the clock moved more than a token's 15 minutes.
async function tokenNow(): Promise<string> {
  const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

// ── GET /invoices?month= ──

describe('GET /invoices?month=', () => {
  it('filters by billing period, so only RENT invoices match', async () => {
    const { owner, lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');
    const november = (await generate(owner, leaseId, '2026-11')).body.invoice.number;
    const december = (await generate(owner, leaseId, '2026-12')).body.invoice.number;
    // A charge issued in December has no billing period.
    const charge = await api(owner).post('/invoices', {
      leaseId,
      lines: [{ kind: 'OTHER', description: 'Plumber visit', amountPaise: 150_000 }],
    });
    expect(charge.status).toBe(201);

    const numbers = async (query: string) => {
      const res = await api(owner).get(`/invoices?${query}`);
      expect(res.status, query).toBe(200);
      return (res.body.items as { number: string }[]).map((invoice) => invoice.number);
    };
    expect(await numbers('month=2026-12')).toEqual([december]);
    expect(await numbers('month=2026-11')).toEqual([november]);
    expect(await numbers('month=2026-12&type=CHARGE')).toEqual([]);
    expect(await numbers('month=2026-10')).toEqual([]);
    for (const query of ['month=2026-13', 'month=2026-12-01', 'month=dec']) {
      expect((await api(owner).get(`/invoices?${query}`)).status, query).toBe(400);
    }
  });
});

// ── Race (run 10× on the real code and 10× on its mutant while building piece 21) ──

describe('races', () => {
  it('R-gen: two generates of one month at once make one invoice; the second returns it', async () => {
    const { owner, lease } = await setup();
    const leaseId = await lease(0, 'ACTIVE');
    const real =
      await vi.importActual<typeof import('../../lib/counter.js')>('../../lib/counter.js');
    // Paused after it found no invoice and took number 1, just before it inserts.
    const numbered = pauseAfter(counterSpy, real.allocateNumber);

    const first = track(generate(owner, leaseId, '2026-12'));
    await numbered;
    const second = track(generate(owner, leaseId, '2026-12'));
    await wait(200);
    // Waiting on the Lease lock, before its own "is there an invoice?" check.
    expect(second.isDone()).toBe(false);

    const [a, b] = [await first.promise, await second.promise];
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.invoice.id).toBe(a.body.invoice.id);
    expect(b.body.created).toBe(false);
    expect(await prisma.invoice.count()).toBe(1);
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 1 }]);
  });
});
