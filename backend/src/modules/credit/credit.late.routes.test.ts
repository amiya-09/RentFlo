import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditAction } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 26c: credit that appears after the lease ended. Every lease here is ended through the
// API, so the deposit is in the state endLease really leaves it in. NOW is 12:00 on 17 Dec in
// India; December is billed to the 17th (₹17,000), so ending today credits nothing by itself.

const TODAY = '2026-12-17';
const DEPOSIT = 6_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

interface Scenario {
  depositPaid?: number; // of ₹60,000; leave it out for a lease with no deposit at all
  decemberPaid?: boolean;
  decemberTo?: string; // billed to this day; later than the 17th means unused days
  decemberPaise?: number;
}

async function setup({
  depositPaid,
  decemberPaid = true,
  decemberTo = TODAY,
  decemberPaise = 1_700_000,
}: Scenario) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [{ tenantId: priya, role: 'PRIMARY' }],
    {
      startDate: '2026-11-01',
      endDate: '2027-09-30',
      monthlyRentPaise: 3_100_000,
      depositPaise: depositPaid === undefined ? 0 : DEPOSIT,
    },
  );
  const november = await addInvoice(leaseId, 911, {
    type: 'RENT',
    status: 'PAID',
    totalPaise: 3_100_000,
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
  });
  const december = await addInvoice(leaseId, 912, {
    type: 'RENT',
    status: decemberPaid ? 'PAID' : 'ISSUED',
    totalPaise: decemberPaise,
    periodStart: '2026-12-01',
    periodEnd: decemberTo,
  });
  if (depositPaid !== undefined) {
    await addInvoice(leaseId, 901, {
      type: 'DEPOSIT',
      status: depositPaid === DEPOSIT ? 'PAID' : depositPaid === 0 ? 'ISSUED' : 'PARTIALLY_PAID',
      totalPaise: DEPOSIT,
      paidPaise: depositPaid,
      dueDate: '2026-12-31',
    });
  }

  const ok = async (status: number, path: string, body: object) => {
    const res = await api(owner).post(path, body);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    return res.body;
  };
  return {
    owner,
    priya,
    leaseId,
    november,
    december,
    end: () => ok(200, `/leases/${leaseId}/end`, { moveOutDate: TODAY }),
    creditNote: (invoiceId: string, amountPaise: number) =>
      ok(201, `/invoices/${invoiceId}/credit-notes`, { amountPaise, reason: 'No water' }),
    charge: (amountPaise: number) =>
      ok(201, '/invoices', {
        leaseId,
        lines: [{ kind: 'OTHER', description: 'Broken window', amountPaise }],
      }),
    pay: (invoiceId: string, amountPaise: number) =>
      ok(201, `/invoices/${invoiceId}/payments`, {
        method: 'CASH',
        amountPaise,
        paidOn: TODAY,
        payerTenantId: priya,
        requestId: randomUUID(),
      }),
    reverse: (paymentId: string) =>
      api(owner).post(`/payments/${paymentId}/reverse`, { reason: 'Typo' }),
  };
}

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

async function creditOn(leaseId: string): Promise<number> {
  const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
  return lease.creditBalancePaise;
}

// The newest entry of this action, and the two ledger rows of the newest sweep, which that
// entry must name (SPEC rule 8).
async function expectSweepAudited(leaseId: string, action: AuditAction, amountPaise: number) {
  const out = await prisma.creditTransaction.findFirstOrThrow({
    where: { leaseId, type: 'SETTLEMENT_TRANSFER' },
    orderBy: { id: 'desc' },
  });
  const into = await prisma.depositTransaction.findFirstOrThrow({
    where: { deposit: { leaseId }, type: 'CREDIT_TRANSFER' },
    orderBy: { id: 'desc' },
  });
  expect([out.amountPaise, into.amountPaise]).toEqual([-amountPaise, amountPaise]);
  const audit = await prisma.auditLog.findFirstOrThrow({
    where: { action },
    orderBy: { id: 'desc' },
  });
  expect(audit.after).toMatchObject({
    creditSweep: { amountPaise, creditTransactionId: out.id, depositTransactionId: into.id },
  });
}

describe('credit after the end, while the deposit is being settled', () => {
  it('a credit note on a paid month goes straight into the deposit, each time', async () => {
    const s = await setup({ depositPaid: DEPOSIT });
    await s.end();
    const { credit } = await s.creditNote(s.november, 300_000);
    // No ledger ids in the response: `sweep` is for the audit row only.
    expect(credit).toEqual({ applied: [], balancePaise: 0, sweptPaise: 300_000 });
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 300_000]);
    await expectSweepAudited(s.leaseId, 'CREDIT_NOTE_ISSUED', 300_000);

    await s.creditNote(s.november, 200_000);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 500_000]);
    await expectSweepAudited(s.leaseId, 'CREDIT_NOTE_ISSUED', 200_000);
    await expectLedgerConsistent(s.leaseId);
  });

  it('pays what is still owed first, and sweeps only the rest', async () => {
    const s = await setup({ depositPaid: DEPOSIT, decemberPaid: false });
    await s.end();
    const { credit } = await s.creditNote(s.november, 2_000_000);
    expect(credit).toMatchObject({
      applied: [{ invoiceId: s.december, amountPaise: 1_700_000 }],
      balancePaise: 0,
      sweptPaise: 300_000,
    });
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 300_000]);

    // Nothing left over: no empty sweep.
    await s.charge(500_000);
    const exact = await s.creditNote(s.november, 500_000);
    expect(exact.credit).toMatchObject({ balancePaise: 0, sweptPaise: 0 });
    await expectLedgerConsistent(s.leaseId);
  });

  it('an overpayment recorded late is swept too', async () => {
    const s = await setup({ depositPaid: DEPOSIT, decemberPaid: false });
    await s.end();
    const { credit } = await s.pay(s.december, 2_100_000);
    expect(credit).toEqual({
      createdPaise: 400_000,
      applied: [],
      balancePaise: 0,
      sweptPaise: 400_000,
    });
    await expectSweepAudited(s.leaseId, 'PAYMENT_RECORDED_OFFLINE', 400_000);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a reversed CREDIT payment still waits; the next credit event sweeps what it leaves', async () => {
    const s = await setup({ depositPaid: DEPOSIT, decemberPaid: false });
    await s.end();
    const { credit } = await s.creditNote(s.november, 1_700_000); // pays December
    const back = await s.reverse(credit.applied[0].paymentId);
    // Not swept, or the Owner could never free it to reverse the payment it came from.
    expect(back.body.credit).toEqual({
      changePaise: 1_700_000,
      applied: [],
      balancePaise: 1_700_000,
      sweptPaise: 0,
    });
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT]);
    await expectLedgerConsistent(s.leaseId, { creditWaits: true });

    // A charge: the waiting credit pays December, then nothing is left.
    await s.charge(100_000);
    expect(await creditOn(s.leaseId)).toBe(0);
    await expectLedgerConsistent(s.leaseId);
  });

  it('an invoice issued sweeps the waiting credit it can`t use', async () => {
    const s = await setup({ depositPaid: DEPOSIT, decemberPaid: false });
    await s.end();
    // Credit paid December; that's undone and December is paid in cash instead, so ₹17,000
    // waits with nothing owed.
    const { credit } = await s.creditNote(s.november, 1_700_000);
    await s.reverse(credit.applied[0].paymentId);
    await s.pay(s.december, 1_700_000);
    expect(await creditOn(s.leaseId)).toBe(1_700_000);

    await s.charge(200_000);
    expect(await creditOn(s.leaseId)).toBe(0);
    await expectSweepAudited(s.leaseId, 'INVOICE_ISSUED', 1_500_000);
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 1_500_000]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('so does an offline reversal, after the reopened invoice has taken its part', async () => {
    const s = await setup({ depositPaid: DEPOSIT, decemberPaid: false });
    await s.end();
    const charge = await s.charge(100_000);
    const { payment: wrong } = await s.pay(charge.invoice.id, 100_000);
    const { credit } = await s.creditNote(s.november, 1_700_000);
    await s.reverse(credit.applied[0].paymentId);
    await s.pay(s.december, 1_700_000); // ₹17,000 waits, nothing owed

    const res = await s.reverse(wrong.id);
    expect(res.body.credit).toMatchObject({
      changePaise: 0,
      applied: [{ invoiceId: charge.invoice.id, amountPaise: 100_000 }],
      balancePaise: 0,
      sweptPaise: 1_600_000,
    });
    expect(res.body.credit).not.toHaveProperty('sweep');
    await expectSweepAudited(s.leaseId, 'PAYMENT_REVERSED', 1_600_000);
    await expectLedgerConsistent(s.leaseId);
  });
});

describe('credit after the end that isn`t swept', () => {
  it('a SETTLED deposit isn`t reopened: the credit stays on the lease', async () => {
    const s = await setup({ depositPaid: 0 });
    const ended = await s.end();
    expect(ended.lease.deposit.status).toBe('SETTLED');
    const { credit } = await s.creditNote(s.november, 300_000);
    expect(credit).toEqual({ applied: [], balancePaise: 300_000, sweptPaise: 0 });
    expect(await depositOf(s.leaseId)).toEqual(['SETTLED', 0]);
    expect(await creditOn(s.leaseId)).toBe(300_000);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a lease that ended with no deposit behaves the same, and gets no deposit later', async () => {
    const s = await setup({});
    const ended = await s.end();
    expect(ended.lease.deposit).toBeNull();
    const { credit } = await s.creditNote(s.november, 300_000);
    expect(credit).toEqual({ applied: [], balancePaise: 300_000, sweptPaise: 0 });
    expect(await prisma.deposit.count()).toBe(0);
    // It still pays a later charge.
    await s.charge(200_000);
    expect(await creditOn(s.leaseId)).toBe(100_000);
    expect(await prisma.deposit.count()).toBe(0);
    await expectLedgerConsistent(s.leaseId);
  });

  it('a live lease keeps its credit for the next bill, whatever its deposit holds', async () => {
    for (const depositPaid of [DEPOSIT, 2_000_000]) {
      await prisma.$executeRaw`TRUNCATE "User", "Building", "Lease", "Counter" CASCADE`;
      const s = await setup({ depositPaid });
      const { credit } = await s.creditNote(s.november, 100_000);
      expect(credit.sweptPaise).toBe(0);
      expect(await prisma.depositTransaction.count({ where: { type: 'CREDIT_TRANSFER' } })).toBe(0);
    }
  });
});

// Piece 27d: while the deposit is being settled, reversing a payment takes its swept credit
// back out of the deposit. Only credit that paid an invoice must be undone first.
describe('reversing a payment whose credit was swept into the deposit', () => {
  // This payment's rows on both ledgers, oldest first.
  async function rowsOf(paymentId: string) {
    const where = { where: { paymentId }, orderBy: { id: 'asc' } } as const;
    const pick = (row: { type: string; amountPaise: number }) => [row.type, row.amountPaise];
    return {
      deposit: (await prisma.depositTransaction.findMany(where)).map(pick),
      credit: (await prisma.creditTransaction.findMany(where)).map(pick),
    };
  }

  it('takes back only this payment`s part of the sweep; the invoice is owed again', async () => {
    // December billed in full and unpaid; leaving on the 17th credits ₹14,000.
    const s = await setup({
      depositPaid: DEPOSIT,
      decemberPaid: false,
      decemberTo: '2026-12-31',
      decemberPaise: 3_100_000,
    });
    await s.creditNote(s.november, 100_000); // pays ₹1,000 of December: not this payment's
    const { payment } = await s.pay(s.december, 3_400_000); // ₹4,000 too much
    const ended = await s.end();
    expect(ended.moveOut.sweptPaise).toBe(1_800_000);

    const res = await s.reverse(payment.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // The ₹14,000 for unused days stays: it came from the credit note, not this payment.
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 1_400_000]);
    expect(await rowsOf(payment.id)).toEqual({
      deposit: [['CREDIT_RETURN', -400_000]],
      credit: [
        ['OVERPAYMENT', 400_000],
        ['SETTLEMENT_RETURN', 400_000],
        ['REVERSAL', -400_000],
      ],
    });
    expect(await creditOn(s.leaseId)).toBe(0);
    const december = await prisma.invoice.findUniqueOrThrow({ where: { id: s.december } });
    expect(december.status).toBe('PARTIALLY_PAID');

    // SPEC rule 8: the entry names both rows of the return.
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'PAYMENT_REVERSED' },
    });
    const [returned, settled] = await Promise.all([
      prisma.depositTransaction.findFirstOrThrow({ where: { type: 'CREDIT_RETURN' } }),
      prisma.creditTransaction.findFirstOrThrow({ where: { type: 'SETTLEMENT_RETURN' } }),
    ]);
    expect(audit.after).toMatchObject({
      creditReturn: {
        amountPaise: 400_000,
        depositTransactionId: returned.id,
        creditTransactionId: settled.id,
      },
    });
    await expectLedgerConsistent(s.leaseId);
  });

  it('names what used part of it first; once that is undone, takes the rest back', async () => {
    // The sweep holds ₹14,000 for unused days as well, which mustn't hide the ₹5,000.
    const s = await setup({
      depositPaid: DEPOSIT,
      decemberPaid: false,
      decemberTo: '2026-12-31',
      decemberPaise: 3_100_000,
    });
    const charge = await s.charge(500_000); // INV-2026-000001
    const { payment } = await s.pay(s.december, 4_000_000); // ₹9,000 too much: ₹5,000 used here
    expect((await s.end()).moveOut.sweptPaise).toBe(1_800_000);
    const refused = await s.reverse(payment.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toEqual({
      code: 'CREDIT_SPENT',
      message:
        '₹9,000 of the credit from RCPT-2026-000001 has been used: ₹5,000 credit on INV-2026-000001, and ₹4,000 was moved into the deposit. First reverse: ₹5,000 credit on INV-2026-000001. This reversal then takes the ₹4,000 back from the deposit.',
    });
    expect(await rowsOf(payment.id)).toEqual({ deposit: [], credit: [['OVERPAYMENT', 900_000]] });

    // Its ₹5,000 waits on the lease (a CREDIT reversal doesn't re-apply it), so only the
    // swept ₹4,000 comes out of the deposit.
    const used = await prisma.payment.findFirstOrThrow({
      where: { invoiceId: charge.invoice.id, method: 'CREDIT' },
    });
    expect((await s.reverse(used.id)).status).toBe(200);
    expect((await s.reverse(payment.id)).status).toBe(200);
    expect(await rowsOf(payment.id)).toEqual({
      deposit: [['CREDIT_RETURN', -400_000]],
      credit: [
        ['OVERPAYMENT', 900_000],
        ['SETTLEMENT_RETURN', 400_000],
        ['REVERSAL', -900_000],
      ],
    });
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 1_400_000]);
    expect(await creditOn(s.leaseId)).toBe(0);
    await expectLedgerConsistent(s.leaseId);
  });

  it('doesn`t blame credit used after the sweep, which can`t be this payment`s', async () => {
    const s = await setup({ depositPaid: DEPOSIT, decemberPaid: false });
    await s.end();
    const { payment } = await s.pay(s.december, 2_100_000); // ₹4,000 too much, swept at once
    await s.charge(300_000);
    const { credit } = await s.creditNote(s.november, 500_000); // pays the charge...
    expect(credit.sweptPaise).toBe(200_000); // ...and makes a second sweep
    const res = await s.reverse(payment.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await rowsOf(payment.id)).toMatchObject({ deposit: [['CREDIT_RETURN', -400_000]] });
    expect(await depositOf(s.leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + 200_000]);
    await expectLedgerConsistent(s.leaseId);
  });

  it('doesn`t blame a sweep from before this payment', async () => {
    const s = await setup({ depositPaid: DEPOSIT, decemberPaid: false });
    await s.end();
    await s.creditNote(s.november, 2_000_000); // pays December, ₹3,000 swept
    const charge = await s.charge(100_000); // INV-2026-000001
    await s.charge(200_000); // INV-2026-000002, which takes the ₹2,000 paid too much below
    const { payment } = await s.pay(charge.invoice.id, 300_000);
    const res = await s.reverse(payment.id);
    expect(res.body.error.message).toBe(
      '₹2,000 of the credit from RCPT-2026-000001 has been used. First reverse: ₹2,000 credit on INV-2026-000002.',
    );
  });
});
