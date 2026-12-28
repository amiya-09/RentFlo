import type { MyInvoice, MyInvoiceDetail } from '@/api/myInvoices';
import type { MyLease, MyLeaseDetail } from '@/api/myLeases';
import type { MyPayment, MyPaymentListItem } from '@/api/myPayments';

// What the API answers in the tenant portal, as typed functions like fixtures.ts: a change of a
// type breaks every test that uses it. Priya and Rohan share flat 101.

export const MY_LEASE_ID = '0190b5a0-0000-7000-8000-00000000c101';
export const MY_INVOICE_ID = '0190b5a0-0000-7000-8000-00000000f101';
export const MY_PAYMENT_ID = '0190b5a0-0000-7000-8000-00000000aa11';

const place = {
  flat: { number: '101' },
  floor: { number: 1, label: null },
  building: { name: 'Sunrise Apartments' },
};

export function myLease(overrides: Partial<MyLease> = {}): MyLease {
  return {
    id: MY_LEASE_ID,
    status: 'ACTIVE',
    startDate: '2026-03-15',
    endDate: '2027-02-14',
    moveOutDate: null,
    monthlyRentPaise: 1_500_000,
    depositPaise: 5_000_000,
    deposit: { status: 'HELD', balancePaise: 5_000_000 },
    creditBalancePaise: 0,
    roommates: [
      { name: 'Priya Sharma', role: 'PRIMARY', isMe: true },
      { name: 'Rohan Mehta', role: 'CO_TENANT', isMe: false },
    ],
    ...place,
    ...overrides,
  };
}

export function myLeaseDetail(overrides: Partial<MyLeaseDetail> = {}): MyLeaseDetail {
  return {
    ...myLease(),
    building: {
      name: 'Sunrise Apartments',
      address: {
        line1: '12 MG Road',
        line2: null,
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
      },
    },
    noticePeriodDays: 30,
    terms: 'No smoking.\nOne parking space.',
    ...overrides,
  };
}

export function myInvoice(overrides: Partial<MyInvoice> = {}): MyInvoice {
  return {
    id: MY_INVOICE_ID,
    number: 'INV-2026-000012',
    type: 'RENT',
    status: 'ISSUED',
    overdue: false,
    issueDate: '2026-12-01',
    dueDate: '2026-12-05',
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
    totalPaise: 1_500_000,
    paidPaise: 0,
    balancePaise: 1_500_000,
    pendingPaise: 0,
    availablePaise: 1_500_000,
    canPay: true,
    lease: { id: MY_LEASE_ID, status: 'ACTIVE' },
    ...place,
    ...overrides,
  };
}

export function myInvoiceDetail(overrides: Partial<MyInvoiceDetail> = {}): MyInvoiceDetail {
  return {
    ...myInvoice(),
    lines: [{ kind: 'RENT', description: 'Rent for December 2026', amountPaise: 1_500_000 }],
    daysBilled: 31,
    daysInMonth: 31,
    creditNotes: [],
    payments: [],
    ...overrides,
  };
}

export function myPayment(overrides: Partial<MyPayment> = {}): MyPayment {
  return {
    id: MY_PAYMENT_ID,
    method: 'RAZORPAY',
    status: 'SUCCEEDED',
    amountPaise: 1_500_000,
    appliedPaise: 1_500_000,
    creditedPaise: 0,
    paidOn: '2026-12-04',
    receiptNumber: 'RCT-2026-000007',
    reference: null,
    payer: { name: 'Priya Sharma', isMe: true },
    failureReason: null,
    reversedAt: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    ...overrides,
  };
}

export function myPaymentListItem(overrides: Partial<MyPaymentListItem> = {}): MyPaymentListItem {
  return {
    ...myPayment(),
    ...place,
    lease: { id: MY_LEASE_ID, status: 'ACTIVE' },
    invoice: { id: MY_INVOICE_ID, number: 'INV-2026-000012', type: 'RENT', status: 'PAID' },
    ...overrides,
  };
}

export const page = <T>(items: T[], nextCursor: string | null = null) => ({
  body: { items, nextCursor },
});
