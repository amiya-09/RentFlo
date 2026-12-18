import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { createUser } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import {
  addLeaseWithRoster,
  createLease,
  flatsOnOneFloor,
  leaseBody,
  newTenant,
} from '../../test/leaseHelpers.js';
import { api, ownerToken, wait, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockLeaseForUpdate } from './leases.locks.js';

// Piece 15: record and withdraw notice, and ?expiringWithinDays, against the real app,
// test Postgres and test Redis.
//
// "Today" is controlled with a fake Date (only Date: setTimeout and the database driver
// run normally). NOW is 01:30 on 10 Dec in India, while UTC is still on 9 Dec, so code that
// used the UTC (or server) date instead of the Owner's would get these tests wrong.

const NOW = '2026-12-09T20:00:00.000Z';
const TODAY = '2026-12-10'; // in Asia/Kolkata

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
vi.mock('./leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
const leaseLockSpy = vi.mocked(lockLeaseForUpdate);

beforeEach(() => {
  fakeMailer.reset();
  leaseLockSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Helpers ──

async function realLeaseLock() {
  return (await vi.importActual<typeof import('./leases.locks.js')>('./leases.locks.js'))
    .lockLeaseForUpdate;
}

// A lease with no roster (notice doesn't touch the roster), inserted directly: there is no
// activate until Phase 4.
function lease(flatId: string, status: LeaseStatus, fixture: LeaseFixture = {}) {
  return addLeaseWithRoster(flatId, status, [], fixture);
}

function notice(owner: string, leaseId: string, moveOutDate: string) {
  return api(owner).post(`/leases/${leaseId}/notice`, { moveOutDate });
}

function withdraw(owner: string, leaseId: string) {
  return api(owner).post(`/leases/${leaseId}/withdraw-notice`, {});
}

function moveOutError(message: string) {
  return { message: 'Validation failed', details: [{ path: ['moveOutDate'], message }] };
}

async function expiring(owner: string, query: string): Promise<string[]> {
  const res = await api(owner).get(`/leases?${query}`);
  expect(res.status, query).toBe(200);
  return res.body.items.map((item: { id: string }) => item.id);
}

// ── Record notice ──

describe('POST /leases/:id/notice', () => {
  it('moves an ACTIVE lease to NOTICE with the last day, audited', async () => {
    const owner = await ownerToken();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const leaseId = await lease(flatId!, 'ACTIVE', { endDate: '2027-06-30' });

    const res = await notice(owner, leaseId, '2027-01-31');
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.lease).toMatchObject({
      status: 'NOTICE',
      endDate: '2027-06-30',
      moveOutDate: '2027-01-31',
      allowedActions: [
        'WITHDRAW_NOTICE',
        'END',
        'RENEW',
        'CHANGE_DEPOSIT',
        'RAISE_CHARGE',
        'GENERATE_RENT',
      ],
    });

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'LEASE_NOTICE_RECORDED' },
    });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'ACTIVE', moveOutDate: null },
      after: { status: 'NOTICE', moveOutDate: '2027-01-31' },
    });
  });

  it("uses India's date when it differs from UTC's: today is allowed, yesterday is not", async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const leaseId = await lease(flatId!, 'ACTIVE', { noticePeriodDays: 0 });

    // 9 Dec is still "today" in UTC, but already yesterday in India.
    const yesterday = await notice(owner, leaseId, '2026-12-09');
    expect(yesterday.status).toBe(400);
    expect(yesterday.body.error).toEqual(
      moveOutError(`Move-out date can't be before today (${TODAY})`),
    );

    const today = await notice(owner, leaseId, TODAY);
    expect(today.status).toBe(200);
    expect(today.body.lease.moveOutDate).toBe(TODAY);
  });

  it("follows the Owner's time zone setting", async () => {
    // 02:00 UTC on the 10th: 07:30 on the 10th in India, 21:00 on the 9th in New York.
    // (Set before the token is signed: moving the clock later would expire it.)
    vi.setSystemTime(new Date('2026-12-10T02:00:00Z'));
    const owner = await ownerToken();
    const [f1, f2] = await flatsOnOneFloor(owner, 2);
    const first = await lease(f1!, 'ACTIVE', { noticePeriodDays: 0 });
    const second = await lease(f2!, 'ACTIVE', { noticePeriodDays: 0 });

    await prisma.appSettings.create({
      data: { id: 1, businessName: 'Test', businessAddress: 'Test', timezone: 'America/New_York' },
    });
    expect((await notice(owner, first, '2026-12-09')).status).toBe(200);

    // Without the setting the default (Asia/Kolkata) applies, where the 9th has passed.
    await prisma.appSettings.deleteMany();
    expect((await notice(owner, second, '2026-12-09')).status).toBe(400);
  });

  it('warns when the notice is shorter than the lease asks for, without blocking', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3, f4] = await flatsOnOneFloor(owner, 4);
    const short = await lease(f1!, 'ACTIVE', { noticePeriodDays: 30 });
    const exact = await lease(f2!, 'ACTIVE', { noticePeriodDays: 30 });
    const none = await lease(f3!, 'ACTIVE', { noticePeriodDays: 0 });
    const oneDay = await lease(f4!, 'ACTIVE', { noticePeriodDays: 1 });

    const res = await notice(owner, short, '2027-01-08');
    expect(res.status).toBe(200);
    expect(res.body.lease.status).toBe('NOTICE');
    expect(res.body.warnings).toEqual([
      {
        code: 'NOTICE_SHORTER_THAN_AGREED',
        message:
          "Move-out on 2027-01-08 is 29 days away; the lease asks for 30 days' notice (2027-01-09 or later).",
      },
    ]);
    // Exactly 30 days away is enough; a notice period of 0 never warns.
    expect((await notice(owner, exact, '2027-01-09')).body.warnings).toEqual([]);
    expect((await notice(owner, none, TODAY)).body.warnings).toEqual([]);
    expect((await notice(owner, oneDay, TODAY)).body.warnings).toEqual([
      {
        code: 'NOTICE_SHORTER_THAN_AGREED',
        message:
          "Move-out on 2026-12-10 is today; the lease asks for 1 day's notice (2026-12-11 or later).",
      },
    ]);
  });

  it('checks the body and the start date, and allows leaving before or after endDate', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3] = await flatsOnOneFloor(owner, 3);
    const holdover = await lease(f1!, 'ACTIVE'); // endDate 2026-11-30, already passed
    const early = await lease(f2!, 'ACTIVE', { endDate: '2027-06-30' });
    const futureStart = await lease(f3!, 'ACTIVE', {
      startDate: '2027-03-01',
      endDate: '2028-01-31',
    });

    const bodies: object[] = [
      {},
      { moveOutDate: '2027-01-31', reason: 'job' },
      { moveOutDate: '2027-02-30' },
      { moveOutDate: '31-01-2027' },
    ];
    for (const body of bodies) {
      const res = await api(owner).post(`/leases/${holdover}/notice`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    const beforeStart = await notice(owner, futureStart, '2027-02-01');
    expect(beforeStart.status).toBe(400);
    expect(beforeStart.body.error).toEqual(
      moveOutError('Move-out date must be on or after the start date (2027-03-01)'),
    );

    // After endDate (a holdover ending) and before it (an early exit) are both normal.
    expect((await notice(owner, holdover, '2027-01-31')).status).toBe(200);
    expect((await notice(owner, early, '2027-02-28')).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_NOTICE_RECORDED' } })).toBe(2);
  });

  it('refuses a lease that is not ACTIVE', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3] = await flatsOnOneFloor(owner, 3);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const draft = (await createLease(owner, leaseBody(f1!, priya))).body.lease.id;
    const cancelled = (await createLease(owner, leaseBody(f1!, priya))).body.lease.id;
    expect((await api(owner).post(`/leases/${cancelled}/cancel`, {})).status).toBe(200);
    const byStatus: [string, string][] = [
      ['DRAFT', draft],
      ['NOTICE', await lease(f2!, 'NOTICE')],
      ['ENDED', await lease(f3!, 'ENDED')],
      ['CANCELLED', cancelled],
    ];
    for (const [status, leaseId] of byStatus) {
      const res = await notice(owner, leaseId, '2027-01-31');
      expect(res.status, status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'INVALID_STATUS',
        message: `This lease is ${status}. Only an ACTIVE lease can be given notice.`,
      });
    }
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_NOTICE_RECORDED' } })).toBe(0);

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const missing = await notice(owner, id, '2027-01-31');
      expect(missing.status, id).toBe(404);
      expect(missing.body.error).toEqual({ code: 'NOT_FOUND', message: 'Lease not found' });
    }
  });
});

// ── Withdraw notice ──

describe('POST /leases/:id/withdraw-notice', () => {
  it('moves a NOTICE lease back to ACTIVE, even on the move-out day itself', async () => {
    const owner = await ownerToken();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const leaseId = await lease(flatId!, 'NOTICE', { moveOutDate: TODAY });

    const res = await withdraw(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.lease).toMatchObject({
      status: 'ACTIVE',
      moveOutDate: null,
      allowedActions: [
        'RECORD_NOTICE',
        'END',
        'RENEW',
        'CHANGE_DEPOSIT',
        'RAISE_CHARGE',
        'GENERATE_RENT',
      ],
    });

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'LEASE_NOTICE_WITHDRAWN' },
    });
    expect(audit).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'NOTICE', moveOutDate: TODAY },
      after: { status: 'ACTIVE', moveOutDate: null },
    });
  });

  it('warns when this month`s rent was billed only to the noticed day', async () => {
    const owner = await ownerToken();
    const [f1, f2] = await flatsOnOneFloor(owner, 2);
    const month = { type: 'RENT', periodStart: '2026-12-01' } as const;
    const rent = { monthlyRentPaise: 3_100_000, endDate: '2027-06-30', moveOutDate: '2026-12-20' };
    const short = await lease(f1!, 'NOTICE', rent);
    const billedTo20th = { ...month, periodEnd: '2026-12-20', totalPaise: 2_000_000 };
    await addInvoice(short, 901, billedTo20th);

    const res = await withdraw(owner, short);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([
      {
        code: 'MONTH_BILLED_SHORT',
        message:
          "INV-2026-000901 billed December 2026 only to 20 Dec. Not billed: Rent for 21 to 31 Dec 2026 (11 of 31 days), ₹11,000. If you haven't charged for these days yet, raise a charge.",
      },
    ]);

    // Nothing to say when the month was billed in full before the notice, or was waived. An
    // older short month was already pointed out when that notice was withdrawn.
    const full = await lease(f2!, 'NOTICE', { ...rent, startDate: '2026-11-01' });
    await addInvoice(full, 903, {
      type: 'RENT',
      periodStart: '2026-11-01',
      periodEnd: '2026-11-20',
      totalPaise: 2_066_667,
    });
    const inFull = { ...month, periodEnd: '2026-12-31', totalPaise: 3_100_000 };
    const invoiceId = await addInvoice(full, 902, inFull);
    expect((await withdraw(owner, full)).body.warnings).toEqual([]);
    await prisma.lease.update({
      where: { id: full },
      data: { status: 'NOTICE', moveOutDate: new Date('2026-12-20T00:00:00.000Z') },
    });
    await prisma.invoice.update({
      where: { id: invoiceId },
      data: { status: 'VOID', voidedAt: new Date(), totalPaise: 2_000_000 },
    });
    expect((await withdraw(owner, full)).body.warnings).toEqual([]);
  });

  it('refuses once the move-out date has passed, and on a lease not under notice', async () => {
    const owner = await ownerToken();
    const [f1, f2] = await flatsOnOneFloor(owner, 2);
    // The 9th: still "today" in UTC, but it has passed in India.
    const passed = await lease(f1!, 'NOTICE', { moveOutDate: '2026-12-09' });
    const active = await lease(f2!, 'ACTIVE');

    const late = await withdraw(owner, passed);
    expect(late.status).toBe(409);
    expect(late.body.error).toEqual({
      code: 'MOVE_OUT_PASSED',
      message:
        "The move-out date (2026-12-09) has passed, so the notice can't be withdrawn. If the tenants have left, end the lease. If they stayed on, end it with their actual last day once they leave.",
    });
    expect((await prisma.lease.findUniqueOrThrow({ where: { id: passed } })).status).toBe('NOTICE');

    const notUnderNotice = await withdraw(owner, active);
    expect(notUnderNotice.status).toBe(409);
    expect(notUnderNotice.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is ACTIVE. Only a lease under notice can have its notice withdrawn.',
    });
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_NOTICE_WITHDRAWN' } })).toBe(0);

    for (const id of [randomUUID(), 'not-a-uuid']) {
      expect((await withdraw(owner, id)).status, id).toBe(404);
    }
  });
});

// ── Expiring ──

describe('GET /leases?expiringWithinDays', () => {
  it('matches live leases whose last day is in [today, today + N], today in India', async () => {
    const owner = await ownerToken();
    const flats = await flatsOnOneFloor(owner, 8);
    const at = (i: number) => flats[i]!;
    const endsToday = await lease(at(0), 'ACTIVE', { endDate: TODAY });
    const endsIn30 = await lease(at(1), 'ACTIVE', { endDate: '2027-01-09' });
    await lease(at(2), 'ACTIVE', { endDate: '2027-01-10' }); // 31 days: out
    await lease(at(3), 'ACTIVE', { endDate: '2026-12-09' }); // ended yesterday (holdover): out
    const leavesIn10 = await lease(at(4), 'NOTICE', {
      endDate: '2027-06-30',
      moveOutDate: '2026-12-20', // NOTICE: the move-out date counts, not the end date
    });
    await lease(at(5), 'NOTICE', { endDate: '2026-12-15', moveOutDate: '2027-02-01' }); // out
    await lease(at(6), 'DRAFT', { endDate: '2026-12-20' }); // not live: out
    await lease(at(7), 'ENDED', { endDate: '2026-12-15' }); // not live: out

    expect(await expiring(owner, 'expiringWithinDays=30')).toEqual([
      endsToday,
      endsIn30,
      leavesIn10,
    ]);
    expect(await expiring(owner, 'expiringWithinDays=10')).toEqual([endsToday, leavesIn10]);
    expect(await expiring(owner, 'expiringWithinDays=0')).toEqual([endsToday]);
  });

  it('combines with the other filters and the cursor, and parses N strictly', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3] = await flatsOnOneFloor(owner, 3);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const primary = (tenantId: string) => [{ tenantId, role: 'PRIMARY' as const }];
    const a = await addLeaseWithRoster(f1!, 'ACTIVE', primary(priya), { endDate: '2026-12-20' });
    const b = await addLeaseWithRoster(f2!, 'NOTICE', primary(rahul), {
      moveOutDate: '2026-12-20',
    });
    const c = await addLeaseWithRoster(f3!, 'ACTIVE', primary(priya), { endDate: '2026-12-25' });

    const within = 'expiringWithinDays=30';
    expect(await expiring(owner, within)).toEqual([a, b, c]);
    expect(await expiring(owner, `${within}&status=NOTICE`)).toEqual([b]);
    expect(await expiring(owner, `${within}&status=DRAFT`)).toEqual([]);
    expect(await expiring(owner, `${within}&flatId=${f1}`)).toEqual([a]);
    expect(await expiring(owner, `${within}&tenantId=${priya}`)).toEqual([a, c]);
    expect(await expiring(owner, `${within}&tenantId=${priya}&limit=1`)).toEqual([a]);
    expect(await expiring(owner, `${within}&tenantId=${priya}&cursor=${a}`)).toEqual([c]);
    expect(await expiring(owner, 'expiringWithinDays=365')).toEqual([a, b, c]);

    for (const bad of ['abc', '-1', '1.5', '366', '', '1e2']) {
      const res = await api(owner).get(`/leases?expiringWithinDays=${bad}`);
      expect(res.status, `"${bad}"`).toBe(400);
    }
  });
});

// ── Races ──

describe('races', () => {
  it('R8: a second notice waits for the first, then is refused', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const leaseId = await lease(flatId!, 'ACTIVE', { noticePeriodDays: 0 });
    const locked = pauseAfter(leaseLockSpy, await realLeaseLock());

    const first = track(notice(owner, leaseId, '2026-12-20'));
    await locked;
    const second = track(notice(owner, leaseId, '2026-12-31'));
    await wait(200);
    expect(second.isDone()).toBe(false);

    expect((await first.promise).status).toBe(200);
    const res = await second.promise;
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is NOTICE. Only an ACTIVE lease can be given notice.',
    });
    const stored = await api(owner).get(`/leases/${leaseId}`);
    expect(stored.body.lease.moveOutDate).toBe('2026-12-20');
    expect(await prisma.auditLog.count({ where: { action: 'LEASE_NOTICE_RECORDED' } })).toBe(1);
  });

  it('R9: a notice that waits on the lock across midnight uses the new day', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const leaseId = await lease(flatId!, 'ACTIVE', { noticePeriodDays: 0 });
    vi.setSystemTime(new Date('2026-12-09T18:29:59.000Z')); // 23:59:59 on the 9th in India
    const locked = pauseAfter(leaseLockSpy, await realLeaseLock());

    const res = track(notice(owner, leaseId, '2026-12-09')); // "today" when it was sent
    await locked;
    vi.setSystemTime(new Date('2026-12-09T18:30:01.000Z')); // 00:00:01 on the 10th

    const answer = await res.promise;
    expect(answer.status).toBe(400);
    expect(answer.body.error).toEqual(
      moveOutError("Move-out date can't be before today (2026-12-10)"),
    );
  });
});

// ── Access ──

describe('access', () => {
  it('needs an Owner token on both routes', async () => {
    const tenantUser = await createUser({ role: 'TENANT' });
    const tenantToken = await signAccessToken({ userId: tenantUser.id, role: 'TENANT' });
    const id = randomUUID();
    for (const path of [`/leases/${id}/notice`, `/leases/${id}/withdraw-notice`]) {
      const anonymous = await request(app).post(`/api/v1${path}`).send({});
      expect(anonymous.status, path).toBe(401);
      expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

      const asTenant = await request(app)
        .post(`/api/v1${path}`)
        .set('Authorization', `Bearer ${tenantToken}`)
        .send({});
      expect(asTenant.status, path).toBe(403);
      expect(asTenant.body.error.code).toBe('FORBIDDEN');
    }
  });
});
