import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { addDays, fromDateOnly, toDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { activatableFrom, lastReadyStart } from './leases.renew.rules.js';

// Piece 50: GET /leases?renewalReady=, renewal drafts the Owner can activate today. The same
// answer as the renewal's own page, whose ACTIVATE button follows activatableFrom.

describe('lastReadyStart', () => {
  it('is activatableFrom turned round, for every pair of days across two year ends', () => {
    const first = fromDateOnly('2026-11-15');
    for (let t = 0; t < 480; t += 1) {
      const today = addDays(first, t);
      const latest = lastReadyStart(today);
      // Each start date from a month before to two months after.
      for (let s = -31; s <= 62; s += 1) {
        const start = addDays(today, s);
        const ready = activatableFrom(start) <= today;
        if (start <= latest !== ready) {
          expect.fail(`today ${toDateOnly(today)}, renewal from ${toDateOnly(start)}`);
        }
      }
    }
  });

  it('is the 1st of next month', () => {
    const latest = (today: string) => toDateOnly(lastReadyStart(fromDateOnly(today)));
    expect(latest('2026-12-01')).toBe('2027-01-01');
    expect(latest('2026-12-31')).toBe('2027-01-01');
    expect(latest('2028-02-01')).toBe('2028-03-01');
  });
});

describe('GET /leases?renewalReady=', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Priya's lease on 101, ending the day before `start`, and its renewal draft from `start`.
  async function setup(
    at: string,
    start: string,
    {
      old = 'ACTIVE' as LeaseStatus,
      draft = 'DRAFT' as LeaseStatus,
      timezone = 'Asia/Kolkata',
    } = {},
  ) {
    vi.setSystemTime(new Date(at));
    const owner = await ownerToken();
    const [flat] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    await prisma.appSettings.create({
      data: { businessName: 'Test Properties', businessAddress: 'Somewhere', timezone },
    });
    const member = [{ tenantId: priya, role: 'PRIMARY' as const }];
    const oldId = await addLeaseWithRoster(flat!, old, member, {
      startDate: '2026-01-10',
      endDate: toDateOnly(addDays(fromDateOnly(start), -1)),
    });
    const renewalId = await addLeaseWithRoster(flat!, draft, member, {
      startDate: start,
      endDate: '2028-06-30',
      previousLeaseId: oldId,
    });
    const idsOf = async (flag: string) => {
      const res = await api(owner).get(`/leases?renewalReady=${flag}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.items.map((item: { id: string }) => item.id) as string[];
    };
    return { owner, oldId, renewalId, idsOf };
  }

  // Whether the filter lists the renewal: what its page's ACTIVATE says, and the opposite of
  // ?renewalReady=false. The lease it renews is never listed.
  async function ready(world: Awaited<ReturnType<typeof setup>>): Promise<boolean> {
    const listed = await world.idsOf('true');
    const rest = await world.idsOf('false');
    expect([...listed, ...rest].sort()).toEqual([world.oldId, world.renewalId].sort());
    expect(listed).not.toContain(world.oldId);
    const page = await api(world.owner).get(`/leases/${world.renewalId}`);
    const isListed = listed.includes(world.renewalId);
    expect(page.body.lease.allowedActions.includes('ACTIVATE')).toBe(isListed);
    return isListed;
  }

  it.each([
    // [when, in India, the renewal starts, ready]
    ['2026-10-31T18:15:00Z', '31 Oct 23:45', '2026-12-01', false],
    ['2026-10-31T18:45:00Z', '1 Nov 00:15, still October in UTC', '2026-12-01', true],
    ['2026-11-30T18:15:00Z', '30 Nov 23:45', '2026-12-02', false], // the old lease ends 1 Dec
    ['2026-11-30T18:45:00Z', '1 Dec 00:15, still November in UTC', '2026-12-02', true],
    ['2026-11-30T18:15:00Z', '30 Nov 23:45', '2027-01-01', false],
    ['2026-11-30T18:45:00Z', '1 Dec 00:15', '2027-01-01', true], // across the year end
    ['2026-12-31T18:15:00Z', '31 Dec 23:45', '2027-01-15', false],
    ['2026-12-31T18:45:00Z', '1 Jan 00:15, still 2026 in UTC', '2027-01-15', true],
    ['2027-03-10T06:30:00Z', '10 Mar', '2027-01-15', true], // late: still to be activated
  ])('%s (%s), renewal from %s: %s', async (at, _india, start, expected) => {
    expect(await ready(await setup(at, start))).toBe(expected);
  });

  it("in the Owner's time zone: still 31 Dec in Los Angeles", async () => {
    const world = await setup('2027-01-01T07:30:00Z', '2027-01-15', {
      timezone: 'America/Los_Angeles',
    });
    expect(await ready(world)).toBe(false);
  });

  it('also when the old lease is under notice', async () => {
    expect(await ready(await setup('2026-12-10T06:30:00Z', '2027-01-01', { old: 'NOTICE' }))).toBe(
      true,
    );
  });

  it.each<[LeaseStatus, LeaseStatus]>([
    ['ENDED', 'DRAFT'], // moved out instead of renewing
    ['ENDED', 'ACTIVE'], // done already
    ['ACTIVE', 'CANCELLED'],
  ])('not when the old lease is %s and the renewal %s', async (old, draft) => {
    const world = await setup('2026-12-10T06:30:00Z', '2027-01-01', { old, draft });
    expect(await world.idsOf('true')).toEqual([]);
  });

  it('not a draft that renews nothing', async () => {
    vi.setSystemTime(new Date('2026-12-10T06:30:00Z'));
    const owner = await ownerToken();
    const [flat] = await flatsOnOneFloor(owner, 1);
    await addLeaseWithRoster(flat!, 'DRAFT', [], {
      startDate: '2026-12-01',
      endDate: '2027-11-30',
    });
    expect((await api(owner).get('/leases?renewalReady=true')).body.items).toEqual([]);
  });
});
