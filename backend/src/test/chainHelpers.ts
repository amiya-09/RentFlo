import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { signAccessToken } from '../lib/jwt.js';
import { prisma } from '../lib/prisma.js';
import { addInvoice } from './invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from './leaseHelpers.js';
import { api, ownerToken } from './propertyHelpers.js';

// A renewal chain, for piece 28c's tests and races. Every step after the first lease goes
// through the API, so the rows are the ones renewal and `end` really write.
//
// 20 Nov 2026, 12:00 in India (ACTIVATED_AT, set by the caller):
//   - Priya's lease on flat 101 runs 1 to 30 Nov at ₹31,000, its ₹60,000 deposit held.
//     November is paid `novemberPaid` of ₹31,000 (₹21,000: ₹10,000 still owed).
//   - Rahul is her roommate on it if `rahulLeaves`, and isn't on the renewal.
//   - She renews from 1 Dec at ₹33,000, the same ₹60,000 deposit, and it's activated: the old
//     lease ends RENEWED on 30 Nov and the deposit moves to the renewal (`renewalDeposit` is what
//     it requires, if not ₹60,000).
//   - Asha joins at the renewal if `ashaJoins`: she was never on the old lease.
// endRenewal() then moves the clock to 31 Dec (ENDED_AT) and ends the renewal that day: the
// move-out bills December, ₹33,000, and the deposit is being settled.

export const ACTIVATED_AT = new Date('2026-11-20T06:30:00.000Z');
export const ENDED_AT = new Date('2026-12-31T06:30:00.000Z');
export const RENT = 3_100_000;
export const NEW_RENT = 3_300_000;
export const DEPOSIT = 6_000_000;

export interface ChainScenario {
  novemberPaid?: number;
  rahulLeaves?: boolean;
  ashaJoins?: boolean;
  renewalDeposit?: number;
}

export async function renewedLease({
  novemberPaid = 2_100_000,
  rahulLeaves = false,
  ashaJoins = false,
  renewalDeposit = DEPOSIT,
}: ChainScenario = {}) {
  let owner = await ownerToken();
  const [flatId, otherFlatId] = await flatsOnOneFloor(owner, 2);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
  const asha = ashaJoins ? await newTenant(owner, 'Asha Iyer', 'asha@example.com') : null;
  const oldId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [
      { tenantId: priya, role: 'PRIMARY' },
      ...(rahulLeaves ? [{ tenantId: rahul, role: 'CO_TENANT' as const }] : []),
    ],
    {
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      monthlyRentPaise: RENT,
      depositPaise: DEPOSIT,
    },
  );
  const depositInvoice = await addInvoice(oldId, 901, {
    type: 'DEPOSIT',
    status: 'PAID',
    totalPaise: DEPOSIT,
    issueDate: '2026-11-01',
    dueDate: '2026-11-05',
  });
  const november = await addInvoice(oldId, 911, {
    type: 'RENT',
    status: novemberPaid === RENT ? 'PAID' : novemberPaid === 0 ? 'ISSUED' : 'PARTIALLY_PAID',
    totalPaise: RENT,
    paidPaise: novemberPaid,
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    issueDate: '2026-11-01',
    dueDate: '2026-11-05',
  });

  const ok = async (status: number, path: string, body: object, put = false) => {
    const res = put ? await api(owner).put(path, body) : await api(owner).post(path, body);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    return res.body;
  };
  const renewed = await ok(201, `/leases/${oldId}/renew`, {});
  const renewalId: string = renewed.lease.id;
  const patched = await api(owner).patch(`/leases/${renewalId}`, {
    monthlyRentPaise: NEW_RENT,
    depositPaise: renewalDeposit,
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  if (rahulLeaves || asha !== null) {
    await ok(
      200,
      `/leases/${renewalId}/tenants`,
      { primaryTenantId: priya, coTenantIds: asha === null ? [] : [asha] },
      true,
    );
  }

  return {
    // A getter, so `chain.owner` is always the latest token: moveClockTo replaces it.
    get owner() {
      return owner;
    },
    priya,
    rahul,
    asha,
    flatId: flatId!,
    otherFlatId: otherFlatId!,
    oldId,
    renewalId,
    depositInvoice,
    november,
    activate: () => ok(200, `/leases/${renewalId}/activate`, {}),
    // Moves the clock to `at` with a fresh token: the one from the setup expires in 15 minutes.
    moveClockTo: async (at: Date) => {
      vi.setSystemTime(at);
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.com' } });
      owner = await signAccessToken({ userId: user.id, role: 'OWNER' });
    },
    // A CASH payment of `amountPaise` on `invoiceId` from Priya. Returns the response.
    pay: (invoiceId: string, amountPaise: number) =>
      api(owner).post(`/invoices/${invoiceId}/payments`, {
        method: 'CASH',
        amountPaise,
        paidOn: '2026-11-18',
        payerTenantId: priya,
        requestId: randomUUID(),
      }),
  };
}

export type RenewedLease = Awaited<ReturnType<typeof renewedLease>>;

// The renewal ended on 31 Dec: its deposit is being settled. Returns the deposit's id, its
// December invoice and the requests the settlement makes.
export async function endRenewal(chain: RenewedLease) {
  await chain.moveClockTo(ENDED_AT);
  const ended = await api(chain.owner).post(`/leases/${chain.renewalId}/end`, {
    moveOutDate: '2026-12-31',
  });
  expect(ended.status, JSON.stringify(ended.body)).toBe(200);
  const { id: depositId } = await prisma.deposit.findUniqueOrThrow({
    where: { leaseId: chain.renewalId },
  });
  const { id: december } = await prisma.invoice.findFirstOrThrow({
    where: { leaseId: chain.renewalId, type: 'RENT' },
  });
  return {
    depositId,
    december,
    deduct: (invoiceId: string, amountPaise: number) =>
      api(chain.owner).post(`/deposits/${depositId}/deductions`, {
        invoiceId,
        amountPaise,
        requestId: randomUUID(),
      }),
    refund: (amountPaise: number) =>
      api(chain.owner).post(`/deposits/${depositId}/refunds`, {
        requestId: randomUUID(),
        amountPaise,
        method: 'UPI',
        paidOn: '2026-12-31',
        payeeTenantId: chain.priya,
        reference: 'UTR 4021 7788 1290',
      }),
    settle: () => api(chain.owner).post(`/deposits/${depositId}/settle`, {}),
    screen: async () => {
      const res = await api(chain.owner).get(`/deposits/${depositId}`);
      expect(res.status).toBe(200);
      return res.body.deposit;
    },
  };
}
