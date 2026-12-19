import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { ACTIVATED_AT, renewedLease, RENT as CHAIN_RENT } from '../../test/chainHelpers.js';
import {
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
  expectTransferConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { capture, fail } from '../../test/onlinePaymentHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { INTERNAL_METHODS } from './payments.rules.js';

// Piece 31b: how a rent payment still pending when its lease ended turns out. Piece 30b lets
// the lease end; these are the ways it can go on, each settled through the API.
//
// NOW is 12:00 on 17 Dec in India. Priya's rent is ₹31,000, her deposit ₹60,000. She is paying
// December online when the Owner ends the lease with 5 December as the last day. December is
// reserved by that payment, so the ₹26,000 credit note joins the deposit: ₹86,000. She lived
// there five days of December, so whatever happens the Owner must end up with ₹5,000 for it.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const RENT = 3_100_000;
const DEPOSIT = 6_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

async function endedWhilePaying() {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [{ tenantId: priya, role: 'PRIMARY' }],
    {
      startDate: '2026-12-01',
      endDate: '2027-10-31',
      monthlyRentPaise: RENT,
      depositPaise: DEPOSIT,
    },
  );
  await addInvoice(leaseId, 901, { type: 'DEPOSIT', status: 'PAID', totalPaise: DEPOSIT });
  const december = await addInvoice(leaseId, 912, {
    type: 'RENT',
    totalPaise: RENT,
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
  });
  const paymentId = await addPendingPayment(december, RENT);
  const ended = await api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-12-05' });
  expect(ended.status, JSON.stringify(ended.body)).toBe(200);
  const { id: depositId } = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });

  const refundBody = (amountPaise: number) => ({
    requestId: randomUUID(),
    amountPaise,
    method: 'UPI',
    paidOn: '2026-12-17',
    payeeTenantId: priya,
    reference: 'UTR 4021 7788 1290',
  });
  const post = async (path: string, body: object, status: number) => {
    const res = await api(owner).post(path, body);
    expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(status);
    await expectLedgerConsistent(leaseId); // after every step
    return res;
  };
  return {
    leaseId,
    december,
    paymentId,
    refund: (amountPaise: number, status = 201) =>
      post(`/deposits/${depositId}/refunds`, refundBody(amountPaise), status),
    refundCredit: (amountPaise: number) =>
      post(`/leases/${leaseId}/credit/refunds`, refundBody(amountPaise), 201),
    deductDecember: () =>
      post(
        `/deposits/${depositId}/deductions`,
        { requestId: randomUUID(), invoiceId: december, amountPaise: RENT },
        201,
      ),
    settle: () => post(`/deposits/${depositId}/settle`, {}, 200),
    archivePriya: (status: number) => post(`/tenants/${priya}/archive`, {}, status),
    deposit: async () => {
      const row = await prisma.deposit.findUniqueOrThrow({ where: { id: depositId } });
      return [row.status, row.balancePaise];
    },
  };
}

// [status, paid] of an invoice.
async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

// Money that really came in, less money that really went back.
async function keptPaise(): Promise<number> {
  const received = await prisma.payment.aggregate({
    where: { status: 'SUCCEEDED', method: { notIn: [...INTERNAL_METHODS] } },
    _sum: { amountPaise: true },
  });
  const where = { type: 'REFUND' } as const; // stored negative
  const deposit = await prisma.depositTransaction.aggregate({ where, _sum: { amountPaise: true } });
  const credit = await prisma.creditTransaction.aggregate({ where, _sum: { amountPaise: true } });
  return (
    (received._sum.amountPaise ?? 0) +
    (deposit._sum.amountPaise ?? 0) +
    (credit._sum.amountPaise ?? 0)
  );
}

const FIVE_DAYS = 500_000;

describe('a rent payment still pending when the lease ended', () => {
  it('it succeeds: December is paid, and the whole ₹86,000 goes back', async () => {
    const story = await endedWhilePaying();
    expect(await story.deposit()).toEqual(['IN_SETTLEMENT', 8_600_000]);
    // Until it's known, December counts as owed: only ₹55,000 may go back.
    const early = await story.refund(8_600_000, 400);
    expect(early.body.error.details[0].message).toContain('At most ₹55,000 can be refunded');
    await story.refund(5_500_000);

    expect(await capture(story.paymentId)).toMatchObject({ appliedPaise: RENT });
    await expectLedgerConsistent(story.leaseId);
    expect(await stateOf(story.december)).toEqual(['PAID', RENT]);
    await story.refund(3_100_000);
    await story.settle();
    expect(await keptPaise()).toBe(FIVE_DAYS);
  });

  it('it fails: December is owed and deducted, and ₹55,000 goes back', async () => {
    const story = await endedWhilePaying();
    expect(await fail(story.paymentId)).toEqual({ outcome: 'FAILED' });
    await expectLedgerConsistent(story.leaseId);
    expect(await stateOf(story.december)).toEqual(['ISSUED', 0]);
    expect(await story.deposit()).toEqual(['IN_SETTLEMENT', 8_600_000]);

    await story.deductDecember();
    expect(await stateOf(story.december)).toEqual(['PAID', RENT]);
    await story.refund(5_500_000);
    await story.settle();
    expect(await keptPaise()).toBe(FIVE_DAYS);
  });

  it('it fails, December is deducted, then the money arrives: it joins the deposit', async () => {
    const story = await endedWhilePaying();
    await fail(story.paymentId);
    await story.deductDecember();
    expect(await story.deposit()).toEqual(['IN_SETTLEMENT', 5_500_000]);

    expect(await capture(story.paymentId)).toMatchObject({ appliedPaise: 0 });
    await expectLedgerConsistent(story.leaseId);
    expect(await stateOf(story.december)).toEqual(['PAID', RENT]);
    expect(await story.deposit()).toEqual(['IN_SETTLEMENT', 8_600_000]);
    await story.refund(8_600_000);
    await story.settle();
    expect(await keptPaise()).toBe(FIVE_DAYS);
  });

  it('it arrives after the deposit is SETTLED: it waits on the lease and is refunded there', async () => {
    const story = await endedWhilePaying();
    await fail(story.paymentId);
    await story.deductDecember();
    await story.refund(5_500_000);
    await story.settle();

    expect(await capture(story.paymentId)).toMatchObject({ appliedPaise: 0 });
    await expectLedgerConsistent(story.leaseId);
    expect(await story.deposit()).toEqual(['SETTLED', 0]); // a finished settlement stays finished
    const blocked = await story.archivePriya(409); // she is owed ₹31,000
    expect(blocked.body.error.code).toBe('ARCHIVE_BLOCKED');
    await story.refundCredit(RENT);
    expect(await keptPaise()).toBe(FIVE_DAYS);
    await story.archivePriya(200);
  });
});

describe('a rent payment still pending when the lease was renewed', () => {
  it('fails: the rent stays owed on the old lease; late money pays it there', async () => {
    vi.setSystemTime(ACTIVATED_AT);
    const chain = await renewedLease({ novemberPaid: 0 });
    const paymentId = await addPendingPayment(chain.november, CHAIN_RENT);
    const onDeposit = await addPendingPayment(chain.depositInvoice, 1_000_000);
    await fail(onDeposit);
    await chain.activate();

    expect(await fail(paymentId)).toEqual({ outcome: 'FAILED' });
    expect(await stateOf(chain.november)).toEqual(['ISSUED', 0]);
    const creditOf = async (id: string) =>
      (await prisma.lease.findUniqueOrThrow({ where: { id } })).creditBalancePaise;

    // ₹10,000 for the old deposit invoice, already paid: credit on the old lease, which pays
    // November there. The renewal isn't touched.
    expect(await capture(onDeposit)).toMatchObject({ appliedPaise: 0 });
    expect(await stateOf(chain.november)).toEqual(['PARTIALLY_PAID', 1_000_000]);
    // And November's own ₹31,000: ₹21,000 fits, ₹10,000 waits on the old lease.
    expect(await capture(paymentId)).toMatchObject({ appliedPaise: 2_100_000 });
    expect(await stateOf(chain.november)).toEqual(['PAID', CHAIN_RENT]);
    expect([await creditOf(chain.oldId), await creditOf(chain.renewalId)]).toEqual([1_000_000, 0]);
    await expectLedgerConsistent(chain.oldId);
    await expectLedgerConsistent(chain.renewalId);
    await expectTransferConsistent(chain.oldId, chain.renewalId);
  });
});
