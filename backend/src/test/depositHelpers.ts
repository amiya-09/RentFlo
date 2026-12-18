import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { addInvoice } from './invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from './leaseHelpers.js';
import { api, ownerToken } from './propertyHelpers.js';

// The lease the refund tests and races share (piece 27c). NOW is 12:00 on 17 Dec in India.
// Priya's lease (with Rahul as a roommate if asked) began on 1 November: November paid,
// December billed to the 17th (₹17,000), so ending today credits nothing by itself. Every
// action goes through the API, so the rows are the ones the app really writes.

export const TODAY = '2026-12-17';
export const DEPOSIT = 6_000_000;
export const DECEMBER = 1_700_000;

export interface SettlementScenario {
  depositPaid?: number; // of ₹60,000; leave out depositPaise 0 for a lease with no deposit
  depositPaise?: number; // ₹60,000 unless set; 0 means no deposit at all
  decemberPaid?: boolean;
  roommate?: boolean; // Rahul as a co-tenant
}

export async function settlementLease({
  depositPaise = DEPOSIT,
  depositPaid = depositPaise,
  decemberPaid = true,
  roommate = false,
}: SettlementScenario = {}) {
  const owner = await ownerToken();
  const [flatId, otherFlatId] = await flatsOnOneFloor(owner, 2);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const rahul = roommate ? await newTenant(owner, 'Rahul Verma', 'rahul@example.com') : null;
  const leaseId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [
      { tenantId: priya, role: 'PRIMARY' },
      ...(rahul === null ? [] : [{ tenantId: rahul, role: 'CO_TENANT' as const }]),
    ],
    { startDate: '2026-11-01', endDate: '2027-09-30', monthlyRentPaise: 3_100_000, depositPaise },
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
    totalPaise: DECEMBER,
    periodStart: '2026-12-01',
    periodEnd: TODAY,
  });
  const depositInvoice =
    depositPaise === 0
      ? null
      : await addInvoice(leaseId, 901, {
          type: 'DEPOSIT',
          status:
            depositPaid === depositPaise ? 'PAID' : depositPaid === 0 ? 'ISSUED' : 'PARTIALLY_PAID',
          totalPaise: depositPaise,
          paidPaise: depositPaid,
        });

  const ok = async (status: number, path: string, body: object = {}) => {
    const res = await api(owner).post(path, body);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    return res.body;
  };
  // The deposit exists from activation; a lease with none gets one only if `end` finds credit.
  const depositId = async () => (await prisma.deposit.findUniqueOrThrow({ where: { leaseId } })).id;
  const refundBody = (amountPaise: number, extra: object = {}) => ({
    requestId: randomUUID(),
    amountPaise,
    method: 'UPI',
    paidOn: TODAY,
    payeeTenantId: priya,
    reference: 'UTR 4021 7788 1290',
    ...extra,
  });

  return {
    owner,
    priya,
    rahul,
    leaseId,
    otherFlatId: otherFlatId!,
    november,
    december,
    depositInvoice,
    depositId,
    refundBody,
    end: () => ok(200, `/leases/${leaseId}/end`, { moveOutDate: TODAY }),
    // A CHARGE invoice issued through the API. Returns its id.
    charge: async (amountPaise: number, description = 'Repainting the bedroom') => {
      const body = await ok(201, '/invoices', {
        leaseId,
        lines: [{ kind: 'OTHER', description, amountPaise }],
      });
      return body.invoice.id as string;
    },
    creditNote: (invoiceId: string, amountPaise: number) =>
      ok(201, `/invoices/${invoiceId}/credit-notes`, {
        amountPaise,
        reason: 'No water for a week',
      }),
    deduct: async (invoiceId: string, amountPaise: number) =>
      ok(201, `/deposits/${await depositId()}/deductions`, {
        invoiceId,
        amountPaise,
        requestId: randomUUID(),
      }),
    refund: async (amountPaise: number, extra: object = {}) =>
      api(owner).post(`/deposits/${await depositId()}/refunds`, refundBody(amountPaise, extra)),
    reverseRefund: async (refundId: string, reason = 'Typed the wrong amount') =>
      api(owner).post(`/deposits/${await depositId()}/refunds/${refundId}/reverse`, { reason }),
    settle: async () => api(owner).post(`/deposits/${await depositId()}/settle`, {}),
    screen: async () => {
      const res = await api(owner).get(`/deposits/${await depositId()}`);
      expect(res.status).toBe(200);
      return res.body.deposit;
    },
    refundCredit: (amountPaise: number, extra: object = {}) =>
      api(owner).post(`/leases/${leaseId}/credit/refunds`, refundBody(amountPaise, extra)),
    reverseCreditRefund: (refundId: string, reason = 'The transfer bounced') =>
      api(owner).post(`/leases/${leaseId}/credit/refunds/${refundId}/reverse`, { reason }),
    lease: async () => {
      const res = await api(owner).get(`/leases/${leaseId}`);
      expect(res.status).toBe(200);
      return res.body.lease;
    },
    // The CREDIT payment on `invoiceId`, reversed: the invoice is owed again and the credit
    // waits on the lease (the one way credit waits beside something it could pay).
    reverseCreditOn: async (invoiceId: string) => {
      const payment = await prisma.payment.findFirstOrThrow({
        where: { invoiceId, method: 'CREDIT', status: 'SUCCEEDED' },
      });
      await ok(200, `/payments/${payment.id}/reverse`, { reason: 'Applied by mistake' });
    },
  };
}

export type SettlementLease = Awaited<ReturnType<typeof settlementLease>>;

// The deposit used up and settled: all of it refunded to Priya. Credit that appears after
// this has nowhere to go but a credit refund.
export async function settledLease(scenario: SettlementScenario = {}): Promise<SettlementLease> {
  const s = await settlementLease(scenario);
  await s.end();
  const refund = await s.refund(DEPOSIT);
  expect(refund.status, JSON.stringify(refund.body)).toBe(201);
  expect((await s.settle()).status).toBe(200);
  return s;
}

export async function creditOn(leaseId: string): Promise<number> {
  const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
  return lease.creditBalancePaise;
}

export async function stateOf(invoiceId: string): Promise<[string, number]> {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}
