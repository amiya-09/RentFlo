import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { settledLease, settlementLease, type SettlementLease } from '../../test/depositHelpers.js';
import { addCredit } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { api } from '../../test/propertyHelpers.js';

// Piece 34a: GET /leases?creditToRefund=, ended leases holding credit that nothing will use. NOW
// is 12:00 on 17 Dec in India; leases end today.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

// Whether the filter lists the lease, which must be what its REFUND_CREDIT button says, and the
// opposite of ?creditToRefund=false.
async function toRefund(s: SettlementLease): Promise<boolean> {
  const idsOf = async (query: string) => {
    const res = await api(s.owner).get(`/leases?creditToRefund=${query}`);
    expect(res.status).toBe(200);
    return res.body.items.map((item: { id: string }) => item.id) as string[];
  };
  const listed = (await idsOf('true')).includes(s.leaseId);
  expect((await idsOf('false')).includes(s.leaseId)).toBe(!listed);
  expect((await s.lease()).allowedActions.includes('REFUND_CREDIT')).toBe(listed);
  return listed;
}

describe('GET /leases?creditToRefund=', () => {
  it('a settled lease with late credit: the row says how much, until it is refunded', async () => {
    const s = await settledLease();
    expect(await toRefund(s)).toBe(false); // nothing to refund yet
    await s.creditNote(s.november, 200_000);
    expect(await toRefund(s)).toBe(true);

    const other = await addLeaseWithRoster(s.otherFlatId, 'ENDED', []);
    const { items } = (await api(s.owner).get('/leases?creditToRefund=true')).body;
    expect(items).toMatchObject([
      {
        id: s.leaseId,
        status: 'ENDED',
        creditBalancePaise: 200_000,
        flat: { number: '101' },
        tenants: [{ name: 'Priya Sharma' }],
      },
    ]);
    const rest = (await api(s.owner).get('/leases?creditToRefund=false')).body.items;
    expect(rest).toMatchObject([{ id: other, creditBalancePaise: 0 }]);

    expect((await s.refundCredit(200_000)).status).toBe(201);
    expect(await toRefund(s)).toBe(false);
  });

  it('a lease that ended without a deposit', async () => {
    const s = await settlementLease({ depositPaise: 0 });
    await addCredit(s.leaseId, 300_000);
    expect(await toRefund(s)).toBe(false); // live: the credit pays the next bill
    const lostKey = await s.charge(300_000, 'Lost key'); // the credit pays it
    await s.end();
    expect(await toRefund(s)).toBe(false);
    await s.reverseCreditOn(lostKey);
    expect(await toRefund(s)).toBe(true);
  });

  it('not while the deposit is being settled: the credit joins it', async () => {
    const s = await settlementLease();
    await addCredit(s.leaseId, 500_000);
    const lostKey = await s.charge(500_000, 'Lost key');
    await s.end();
    await s.reverseCreditOn(lostKey);
    expect((await s.lease()).creditBalancePaise).toBe(500_000);
    expect(await toRefund(s)).toBe(false);
  });

  it('a lease whose member is archived is still listed: late money has to go back', async () => {
    const s = await settledLease();
    expect((await api(s.owner).post(`/tenants/${s.priya}/archive`, {})).status).toBe(200);
    await addCredit(s.leaseId, 100_000); // as a late capture leaves it
    expect(await toRefund(s)).toBe(true);
    expect(await prisma.tenant.count({ where: { archivedAt: { not: null } } })).toBe(1);
  });

  it('names the filter when its value is wrong', async () => {
    const s = await settlementLease();
    const res = await api(s.owner).get('/leases?creditToRefund=maybe');
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toEqual(['creditToRefund']);
  });
});
