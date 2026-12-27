import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { signAccessToken } from '../lib/jwt.js';
import { prisma } from '../lib/prisma.js';
import type { AnalyticsSummary } from '../modules/analytics/analytics.service.js';
import { addInvoice, type InvoiceFixture } from './invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from './leaseHelpers.js';
import { api, ownerToken } from './propertyHelpers.js';

// Priya's lease in flat 101 since January, billed and paid through the real endpoints, for the
// tests of the Owner's figures (group H).

// A new token each time: these tests move the clock by days, and a token lasts 15 minutes.
export async function freshOwner(): Promise<string> {
  const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  return signAccessToken({ userId: owner.id, role: 'OWNER' });
}

export async function ownerPosts(path: string, body: object, status = 201) {
  const res = await api(await freshOwner()).post(path, body);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}

export async function moneyWorld() {
  const token = await ownerToken();
  const [flatId, emptyFlatId] = await flatsOnOneFloor(token, 2);
  const priya = await newTenant(token, 'Priya Sharma', 'priya@example.com');
  const leaseId = await addLeaseWithRoster(
    flatId!,
    'ACTIVE',
    [{ tenantId: priya, role: 'PRIMARY' }],
    { startDate: '2026-01-01', endDate: '2027-12-31' },
  );
  let number = 900;
  return {
    priya,
    leaseId,
    flatId: flatId!,
    emptyFlatId: emptyFlatId!,
    // An unpaid rent invoice of ₹15,000 unless said otherwise.
    rent: (month: string, fixture: InvoiceFixture = {}) =>
      addInvoice(leaseId, (number += 1), {
        type: 'RENT',
        totalPaise: 1_500_000,
        periodStart: `${month}-01`,
        periodEnd: `${month}-28`,
        issueDate: `${month}-01`,
        ...fixture,
      }),
    pay: async (invoiceId: string, amountPaise: number, paidOn: string): Promise<string> => {
      const body = await ownerPosts(`/invoices/${invoiceId}/payments`, {
        method: 'CASH',
        amountPaise,
        paidOn,
        payerTenantId: priya,
        requestId: randomUUID(),
      });
      return body.payment.id;
    },
    creditNote: (invoiceId: string, amountPaise: number) =>
      ownerPosts(`/invoices/${invoiceId}/credit-notes`, { amountPaise, reason: 'No water' }),
    charge: async (amountPaise: number, description = 'Broken window'): Promise<string> => {
      const lines = [{ kind: 'OTHER', description, amountPaise }];
      return (await ownerPosts('/invoices', { leaseId, lines })).invoice.id;
    },
    reverse: (paymentId: string) =>
      ownerPosts(`/payments/${paymentId}/reverse`, { reason: 'Typed twice' }, 200),
  };
}

export async function summaryOf(month?: string): Promise<AnalyticsSummary> {
  const query = month === undefined ? '' : `?month=${month}`;
  const res = await api(await freshOwner()).get(`/analytics/summary${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
