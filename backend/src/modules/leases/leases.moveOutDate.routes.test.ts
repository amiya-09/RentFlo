import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { freshOwner } from '../../test/analyticsHelpers.js';
import { addInvoice } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { primary, tokenOf } from '../../test/portalHelpers.js';
import { api, ownerToken, type LeaseFixture } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockLeaseForUpdate } from './leases.locks.js';

// POST /leases/:id/move-out-date, and the reason on POST /leases/:id/cancel (group H).
// NOW is 00:30 on 10 Dec 2026 in India, still 9 Dec in UTC.

vi.mock('./leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
const { lockLeaseForUpdate: realLock } =
  await vi.importActual<typeof import('./leases.locks.js')>('./leases.locks.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T00:30:00+05:30'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function lease(status: LeaseStatus = 'NOTICE', fixture: LeaseFixture = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const id = await addLeaseWithRoster(flatId!, status, [primary(priya)], {
    endDate: '2027-11-30',
    monthlyRentPaise: 3_100_000, // ₹1,000 a day in December
    noticePeriodDays: 10,
    ...(status === 'NOTICE' && { moveOutDate: '2026-12-25' }),
    ...fixture,
  });
  return { id, priya };
}

async function move(id: string, moveOutDate: string) {
  return api(await freshOwner()).post(`/leases/${id}/move-out-date`, { moveOutDate });
}

const codes = (res: { body: { warnings: { code: string }[] } }) =>
  res.body.warnings.map(({ code }) => code);

describe('POST /leases/:id/move-out-date', () => {
  it('moves the day, keeps the notice, and says so in the audit log', async () => {
    const { id } = await lease();
    const res = await move(id, '2027-01-15');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.lease).toMatchObject({ status: 'NOTICE', moveOutDate: '2027-01-15' });
    expect(res.body.warnings).toEqual([]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: id } });
    expect(audit).toMatchObject({
      action: 'LEASE_NOTICE_RECORDED',
      before: { status: 'NOTICE', moveOutDate: '2026-12-25' },
      after: { status: 'NOTICE', moveOutDate: '2027-01-15' },
    });
  });

  it('earlier than agreed: allowed, with the same advice as a new notice', async () => {
    const { id } = await lease();
    const short = await move(id, '2026-12-19'); // 9 days; the lease asks for 10
    expect(codes(short)).toEqual(['NOTICE_SHORTER_THAN_AGREED']);
    // Later again: more notice than before, so nothing to say.
    expect(codes(await move(id, '2026-12-20'))).toEqual([]);
    expect(codes(await move(id, '2026-12-10'))).toEqual(['NOTICE_SHORTER_THAN_AGREED']); // today
  });

  it('later than what December was billed to: says which days aren’t', async () => {
    const { id } = await lease();
    await addInvoice(id, 901, {
      type: 'RENT',
      totalPaise: 2_500_000,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-25',
    });
    const res = await move(id, '2026-12-28');
    expect(codes(res)).toEqual(['MONTH_BILLED_SHORT']);
    expect(res.body.warnings[0].message).toContain('26 to 28 Dec 2026 (3 of 31 days), ₹3,000');
    // Into January: the whole rest of December.
    expect((await move(id, '2027-01-10')).body.warnings[0].message).toContain('₹6,000');
    expect(codes(await move(id, '2026-12-25'))).toEqual([]);
  });

  it.each([
    ['2026-12-09', "Move-out date can't be before today (2026-12-10)"],
    ['2026-12-25', 'The move-out date is already 2026-12-25'],
  ])('refuses %s at the field', async (day, message) => {
    const { id } = await lease();
    const res = await move(id, day);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([{ path: ['moveOutDate'], message }]);
    expect(await prisma.auditLog.count({ where: { entityId: id } })).toBe(0);
  });

  it('refuses a day before the lease starts', async () => {
    const { id } = await lease('NOTICE', { startDate: '2026-12-20' });
    const res = await move(id, '2026-12-19');
    expect(res.body.error.details[0].message).toContain('on or after the start date (2026-12-20)');
    expect((await move(id, '2026-12-20')).status).toBe(200);
  });

  it('allowed on the last day itself, not after it', async () => {
    const { id } = await lease('NOTICE', { moveOutDate: '2026-12-10' });
    vi.setSystemTime(new Date('2026-12-11T00:00:30+05:30'));
    const late = await move(id, '2026-12-20');
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('MOVE_OUT_PASSED');
    vi.setSystemTime(new Date('2026-12-10T23:59:30+05:30'));
    expect((await move(id, '2026-12-20')).status).toBe(200);
  });

  it('only a lease under notice has a day to move', async () => {
    const { id } = await lease('ACTIVE');
    const res = await move(id, '2026-12-20');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATUS');
    // Ended on its last day, so it still has the date, and the day hasn't passed.
    await prisma.lease.update({
      where: { id },
      data: {
        status: 'ENDED',
        moveOutDate: new Date('2026-12-10'),
        endedAt: new Date(),
        endReason: 'MOVED_OUT',
      },
    });
    expect((await move(id, '2026-12-20')).body.error.code).toBe('INVALID_STATUS');
    expect((await move('nope', '2026-12-20')).status).toBe(404);
    expect((await move(crypto.randomUUID(), '2026-12-20')).status).toBe(404);
  });

  it('a tenant is refused, on their own lease too', async () => {
    const { id, priya } = await lease();
    const res = await api(await tokenOf(priya)).post(`/leases/${id}/move-out-date`, {
      moveOutDate: '2027-01-15',
    });
    expect(res.status).toBe(403);
  });

  // The withdrawal has read NOTICE under its lock when the move arrives. Without the move's own
  // lock it would write a move-out date onto a lease that is ACTIVE again (CHECK Lease_move_out
  // turns that into a 500).
  it('R-movewd: moving the day while the notice is withdrawn', async () => {
    const { id } = await lease();
    const locked = pauseAfter(vi.mocked(lockLeaseForUpdate), realLock);
    const withdrawing = track(api(await freshOwner()).post(`/leases/${id}/withdraw-notice`, {}));
    await locked;
    const moving = await move(id, '2027-01-15');
    expect((await withdrawing.promise).status).toBe(200);
    expect(moving.status).toBe(409);
    expect(await prisma.lease.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'ACTIVE',
      moveOutDate: null,
    });
  });
});

describe('POST /leases/:id/cancel with a reason', () => {
  const cancel = async (id: string, body: object) =>
    api(await freshOwner()).post(`/leases/${id}/cancel`, body);

  it('is kept on the lease and in the audit log', async () => {
    const { id } = await lease('DRAFT');
    const res = await cancel(id, { reason: '  Found another flat ' });
    expect(res.status).toBe(200);
    expect(res.body.lease).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Found another flat',
    });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: id } });
    expect(audit.reason).toBe('Found another flat');
  });

  it('can be left out, but not be empty', async () => {
    const { id } = await lease('DRAFT');
    const empty = await cancel(id, { reason: ' ' });
    expect(empty.status).toBe(400);
    expect(empty.body.error.details[0].path).toEqual(['reason']);
    const res = await cancel(id, {});
    expect(res.status).toBe(200);
    expect(res.body.lease.cancelReason).toBeNull();
  });

  it('belongs to a cancelled lease only (CHECK Lease_cancel_reason)', async () => {
    const { id } = await lease('ACTIVE');
    await expect(
      prisma.lease.update({ where: { id }, data: { cancelReason: 'x' } }),
    ).rejects.toThrow('Lease_cancel_reason');
  });
});
