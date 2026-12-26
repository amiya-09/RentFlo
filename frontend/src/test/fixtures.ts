import type { TenantDetail } from '@/api/tenants';
import type { CreditEntry } from '@/api/credit';
import type { Dashboard, DashboardCounts } from '@/api/dashboard';
import type { DepositDetail, DepositEntry, DepositListItem, SettlementRow } from '@/api/deposits';
import type { InvoiceDetail, InvoiceListItem } from '@/api/invoices';
import type {
  ActivatedLease,
  ActivatePreview,
  EndedLease,
  EndPreview,
  Lease,
  LeaseDetail,
} from '@/api/leases';
import type { PaymentListItem } from '@/api/payments';
import type { RazorpayRefundListItem, RazorpayRefundView } from '@/api/refunds';
import type { Building, BuildingDetail, Flat, FlatDetail, Floor } from '@/api/property';

// Typed factories for API rows (ARCHITECTURE §8 Testing): a test names only what matters to
// it, and a change to a type in src/api/ breaks every test built on that shape, which is how
// drift from the backend's views shows up.

export const BUILDING_ID = '0190b5a0-0000-7000-8000-00000000b001';

export function aBuilding(overrides: Partial<Building> = {}): Building {
  return {
    id: BUILDING_ID,
    name: 'Sunrise Apartments',
    addressLine1: '12 MG Road',
    addressLine2: null,
    city: 'Pune',
    state: 'Maharashtra',
    pincode: '411001',
    archivedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

export function aFloor(overrides: Partial<Floor> = {}): Floor {
  const number = overrides.number ?? 1;
  return {
    id: `0190b5a0-0000-7000-8000-0000000f${String(number + 100).padStart(4, '0')}`,
    buildingId: BUILDING_ID,
    number,
    label: null,
    archivedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

export function aBuildingDetail(
  building: Partial<Building> = {},
  floors: Floor[] = [],
): BuildingDetail {
  return { building: aBuilding(building), floors };
}

export const FLAT_ID = '0190b5a0-0000-7000-8000-00000000a101';

export function aFlat(overrides: Partial<Flat> = {}): Flat {
  const floor = aFloor();
  return {
    id: FLAT_ID,
    floorId: floor.id,
    number: '101',
    bedrooms: null,
    areaSqft: null,
    defaultRentPaise: null,
    defaultDepositPaise: null,
    notes: null,
    archivedAt: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    occupied: false,
    floor: { id: floor.id, number: floor.number, label: floor.label },
    building: { id: BUILDING_ID, name: 'Sunrise Apartments' },
    ...overrides,
  };
}

export function aLease(overrides: Partial<Lease> = {}): Lease {
  const { floor, building } = aFlat();
  return {
    id: '0190b5a0-0000-7000-8000-00000000c001',
    status: 'ACTIVE',
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    moveOutDate: null,
    monthlyRentPaise: 1_500_000,
    depositPaise: 3_000_000,
    flat: { id: FLAT_ID, number: '101' },
    floor,
    building,
    tenants: [
      { id: '0190b5a0-0000-7000-8000-00000000d001', name: 'Priya Sharma', role: 'PRIMARY' },
    ],
    memberCount: 1,
    creditBalancePaise: 0,
    previousLeaseId: null,
    createdAt: '2025-12-20T10:00:00.000Z',
    ...overrides,
  };
}

export function aFlatDetail(flat: Partial<Flat> = {}, leaseHistory: Lease[] = []): FlatDetail {
  const row = aFlat(flat);
  const currentLease =
    leaseHistory.find((lease) => lease.status === 'ACTIVE' || lease.status === 'NOTICE') ?? null;
  return {
    flat: { ...row, occupied: currentLease !== null },
    floor: { ...row.floor, archivedAt: null },
    building: { ...row.building, archivedAt: null },
    occupied: currentLease !== null,
    currentLease,
    leaseHistory,
  };
}

export const TENANT_ID = '0190b5a0-0000-7000-8000-00000000d001';

// Invited, and not yet accepted.
export function aTenant(overrides: Partial<TenantDetail> = {}): TenantDetail {
  return {
    id: TENANT_ID,
    userId: '0190b5a0-0000-7000-8000-000000000002',
    name: 'Priya Sharma',
    email: 'priya@example.com',
    phone: '+919876543210',
    loginEnabled: true,
    hasPassword: false,
    accountStatus: 'INVITE_PENDING',
    archivedAt: null,
    createdAt: '2026-12-20T10:00:00.000Z',
    alternatePhone: null,
    permanentAddress: null,
    occupation: null,
    emergencyContactName: null,
    emergencyContactPhone: null,
    notes: null,
    lastLoginAt: null,
    updatedAt: '2026-12-20T10:00:00.000Z',
    invite: { expiresAt: '2026-12-31T20:00:00.000Z' },
    ...overrides,
  };
}

export const LEASE_ID = '0190b5a0-0000-7000-8000-00000000c001';

// An active lease, its deposit held in full, nothing owed.
export function aLeaseDetail(overrides: Partial<LeaseDetail> = {}): LeaseDetail {
  const { tenants, ...lease } = aLease();
  return {
    ...lease,
    tenants: tenants.map((tenant) => ({
      ...tenant,
      email: 'priya@example.com',
      phone: '+919876543210',
      accountStatus: 'ACTIVE',
      archived: false,
    })),
    noticePeriodDays: 30,
    terms: null,
    endReason: null,
    endNote: null,
    activatedAt: '2025-12-28T10:00:00.000Z',
    endedAt: null,
    cancelledAt: null,
    updatedAt: '2025-12-28T10:00:00.000Z',
    previousLease: null,
    renewedBy: null,
    activatableFrom: null,
    deposit: {
      id: '0190b5a0-0000-7000-8000-00000000e001',
      status: 'HELD',
      balancePaise: 3_000_000,
      requiredPaise: 3_000_000,
      invoiceId: null,
    },
    allowedActions: [
      'RECORD_NOTICE',
      'END',
      'RENEW',
      'CHANGE_DEPOSIT',
      'RAISE_CHARGE',
      'GENERATE_RENT',
    ],
    invoices: [],
    invoiceSummary: { count: 0, unpaidCount: 0, overdueCount: 0, outstandingPaise: 0 },
    payments: [],
    ...overrides,
  };
}

export function aDraftLease(overrides: Partial<LeaseDetail> = {}): LeaseDetail {
  return aLeaseDetail({
    status: 'DRAFT',
    activatedAt: null,
    deposit: null,
    allowedActions: ['UPDATE', 'REPLACE_TENANTS', 'CANCEL', 'ACTIVATE'],
    ...overrides,
  });
}

export function anInvoice(overrides: Partial<InvoiceListItem> = {}): InvoiceListItem {
  const { flat, floor, building } = aLease();
  return {
    id: '0190b5a0-0000-7000-8000-00000000f001',
    number: 'INV-2026-000001',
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
    lease: { id: LEASE_ID, status: 'ACTIVE' },
    flat,
    floor,
    building,
    billTo: { id: TENANT_ID, name: 'Priya Sharma' },
    ...overrides,
  };
}

export const INVOICE_ID = '0190b5a0-0000-7000-8000-00000000f001';

// December's rent, unpaid, with nothing done to it yet.
export function anInvoiceDetail(overrides: Partial<InvoiceDetail> = {}): InvoiceDetail {
  const { tenants } = aLeaseDetail();
  return {
    ...anInvoice(),
    lines: [
      { id: 'l1', kind: 'RENT', description: 'Rent for December 2026', amountPaise: 1_500_000 },
    ],
    creditNotes: [],
    creditedPaise: 0,
    creditablePaise: 1_500_000,
    payments: [],
    pendingPaise: 0,
    availablePaise: 1_500_000,
    members: tenants,
    deposit: null,
    allowedActions: ['RECORD_PAYMENT', 'ISSUE_CREDIT_NOTE', 'VOID'],
    daysBilled: 31,
    daysInMonth: 31,
    voidedAt: null,
    voidReason: null,
    closedAt: null,
    createdAt: '2026-12-01T00:05:00.000Z',
    ...overrides,
  };
}

export function aPayment(overrides: Partial<PaymentListItem> = {}): PaymentListItem {
  const { id, number, type, status, lease, flat, floor, building } = anInvoice();
  return {
    id: '0190b5a0-0000-7000-8000-00000000aa01',
    method: 'CASH',
    status: 'SUCCEEDED',
    amountPaise: 1_500_000,
    appliedPaise: 1_500_000,
    creditedPaise: 0,
    paidOn: '2026-12-04',
    receiptNumber: 'RCT-2026-000001',
    reference: null,
    payer: { id: TENANT_ID, name: 'Priya Sharma' },
    reversedAt: null,
    reversalReason: null,
    failureReason: null,
    captureProblem: null,
    captureResolvedAt: null,
    captureResolutionNote: null,
    lateCapture: false,
    refundablePaise: null,
    captureRefund: null,
    allowedActions: ['REVERSE'],
    createdAt: '2026-12-04T10:00:00.000Z',
    invoice: { id, number, type, status },
    lease,
    flat,
    floor,
    building,
    ...overrides,
  };
}

// Activating an ordinary draft: its whole deposit is billed, and this month's rent.
export function anActivatePreview(overrides: Partial<ActivatePreview> = {}): ActivatePreview {
  return {
    previousLease: null,
    deposit: {
      carriedOverPaise: 0,
      requiredPaise: 3_000_000,
      intoDepositPaise: 0,
      billedPaise: 3_000_000,
      toCreditPaise: 0,
    },
    credit: { carriedOverPaise: 0 },
    rent: { month: '2026-12', amountPaise: 1_500_000 },
    warnings: [],
    ...overrides,
  };
}

export function anActivatedLease(overrides: Partial<ActivatedLease> = {}): ActivatedLease {
  return {
    lease: aLeaseDetail(),
    invites: [{ tenantId: TENANT_ID, name: 'Priya Sharma', result: 'SENT' }],
    warnings: [],
    previousLease: null,
    transfer: null,
    ...overrides,
  };
}

// A renewal draft of aLeaseDetail(), starting the day after it ends.
export const RENEWAL_ID = '0190b5a0-0000-7000-8000-00000000c002';
export function aRenewalDraft(overrides: Partial<LeaseDetail> = {}): LeaseDetail {
  return aDraftLease({
    id: RENEWAL_ID,
    startDate: '2027-01-01',
    endDate: '2027-12-31',
    previousLeaseId: LEASE_ID,
    previousLease: {
      id: LEASE_ID,
      status: 'ACTIVE',
      startDate: '2026-01-01',
      moveOutDate: null,
      endReason: null,
    },
    activatableFrom: '2026-12-01',
    ...overrides,
  });
}

// Ending a lease whose rent is already right: nothing to bill or credit.
export function anEndPreview(overrides: Partial<EndPreview> = {}): EndPreview {
  return {
    creditNotes: [],
    newInvoices: [],
    depositInvoiceToClose: null,
    deposit: { status: 'HELD', balancePaise: 3_000_000, requiredPaise: 3_000_000 },
    creditBalancePaise: 0,
    warnings: [],
    ...overrides,
  };
}

export function anEndedLease(overrides: Partial<EndedLease> = {}): EndedLease {
  return {
    lease: aLeaseDetail({
      status: 'ENDED',
      moveOutDate: '2026-12-20',
      endReason: 'MOVED_OUT',
      allowedActions: [],
      deposit: {
        id: '0190b5a0-0000-7000-8000-00000000e001',
        status: 'IN_SETTLEMENT',
        balancePaise: 3_000_000,
        requiredPaise: 3_000_000,
        invoiceId: null,
      },
    }),
    moveOut: { creditNotes: [], invoices: [], closedInvoice: null, sweptPaise: 0 },
    warnings: [],
    ...overrides,
  };
}

// An online payment of a deposit, not finished yet.
export function aPendingDepositPayment(overrides: Partial<PaymentListItem> = {}): PaymentListItem {
  return aPayment({
    method: 'RAZORPAY',
    status: 'PENDING',
    amountPaise: 1_000_000,
    appliedPaise: 0,
    paidOn: null,
    receiptNumber: null,
    invoice: { id: 'f2', number: 'INV-2026-000002', type: 'DEPOSIT', status: 'ISSUED' },
    allowedActions: ['CHECK'],
    ...overrides,
  });
}

// A deposit's refund through Razorpay, sent.
export function aRazorpayRefund(overrides: Partial<RazorpayRefundView> = {}): RazorpayRefundView {
  return {
    id: '0190b5a0-0000-7000-8000-00000000bb01',
    number: 'RFD-2026-000001',
    state: 'PROCESSED',
    amountPaise: 1_000_000,
    sourcePaymentId: '0190b5a0-0000-7000-8000-00000000aa01',
    razorpayRefundId: 'rfnd_1',
    failureReason: null,
    returnedAsCredit: false,
    requestedAt: '2026-12-26T10:00:00.000Z',
    processedAt: '2026-12-26T10:00:01.000Z',
    failedAt: null,
    ...overrides,
  };
}

// Razorpay took ₹4,000 of a ₹5,000 order, so none of it was counted.
export function aCaptureProblem(overrides: Partial<PaymentListItem> = {}): PaymentListItem {
  return aPayment({
    method: 'RAZORPAY',
    status: 'FAILED',
    amountPaise: 500_000,
    appliedPaise: 0,
    paidOn: null,
    receiptNumber: null,
    captureProblem: 'Razorpay captured ₹4,000, not ₹5,000.',
    allowedActions: ['RESOLVE_CAPTURE_PROBLEM', 'REFUND_CAPTURE_PROBLEM'],
    ...overrides,
  });
}

export const DEPOSIT_ID = '0190b5a0-0000-7000-8000-00000000e001';

export function aDepositListItem(overrides: Partial<DepositListItem> = {}): DepositListItem {
  const { flat, floor, building } = aLease();
  return {
    id: DEPOSIT_ID,
    status: 'IN_SETTLEMENT',
    requiredPaise: 3_000_000,
    balancePaise: 3_000_000,
    waitingCreditPaise: 0,
    settledAt: null,
    lease: {
      id: LEASE_ID,
      status: 'ENDED',
      moveOutDate: '2026-12-20',
      endedAt: '2026-12-20T10:00:00.000Z',
    },
    flat,
    floor,
    building,
    primaryTenant: { id: TENANT_ID, name: 'Priya Sharma' },
    ...overrides,
  };
}

export function aDepositEntry(overrides: Partial<DepositEntry> = {}): DepositEntry {
  return {
    id: '0190b5a0-0000-7000-8000-00000000dd01',
    type: 'COLLECTION',
    amountPaise: 3_000_000,
    balanceAfterPaise: 3_000_000,
    occurredOn: '2026-01-01',
    createdAt: '2026-01-01T10:00:00.000Z',
    reason: null,
    invoice: { id: 'f2', number: 'INV-2026-000002', type: 'DEPOSIT' },
    payment: { id: 'p1', method: 'CASH', status: 'SUCCEEDED', receiptNumber: 'RCT-2026-000002' },
    number: null,
    refundMethod: null,
    reference: null,
    payee: null,
    reversesId: null,
    reversedById: null,
    fromLease: null,
    toLease: null,
    allowedActions: [],
    ...overrides,
  };
}

// ₹10,000 of it given back by UPI.
export function aRefundEntry(overrides: Partial<DepositEntry> = {}): DepositEntry {
  return aDepositEntry({
    id: '0190b5a0-0000-7000-8000-00000000dd02',
    type: 'REFUND',
    amountPaise: -1_000_000,
    balanceAfterPaise: 2_000_000,
    occurredOn: '2026-12-22',
    invoice: null,
    payment: null,
    number: 'RFD-2026-000001',
    refundMethod: 'UPI',
    reference: 'UTR9',
    payee: { id: TENANT_ID, name: 'Priya Sharma' },
    allowedActions: ['REVERSE'],
    ...overrides,
  });
}

export function aSettlementRow(overrides: Partial<SettlementRow> = {}): SettlementRow {
  return {
    invoiceId: INVOICE_ID,
    number: 'INV-2026-000001',
    type: 'RENT',
    description: 'Rent, December 2026',
    lease: { id: LEASE_ID, startDate: '2026-01-01', current: true },
    dueDate: '2026-12-05',
    duePaise: 1_000_000,
    fromCreditPaise: 0,
    proposedPaise: 1_000_000,
    ...overrides,
  };
}

// ₹30,000 held after the tenants moved out, nothing owed: all of it is to be refunded.
export function aDeposit(overrides: Partial<DepositDetail> = {}): DepositDetail {
  return {
    ...aDepositListItem(),
    tenants: aLeaseDetail().tenants,
    depositInvoice: { id: 'f2', number: 'INV-2026-000002', status: 'PAID' },
    settlement: { unpaid: [], unpaidPaise: 0, refundDuePaise: 3_000_000, shortfallPaise: 0 },
    totals: {
      collectedPaise: 3_000_000,
      transferredPaise: 0,
      creditPaise: 0,
      deductedPaise: 0,
      refundedPaise: 0,
      releasedPaise: 0,
    },
    outcome: null,
    statement: [aDepositEntry()],
    allowedActions: ['REFUND'],
    ...overrides,
  };
}

export function aCreditEntry(overrides: Partial<CreditEntry> = {}): CreditEntry {
  return {
    id: '0190b5a0-0000-7000-8000-00000000cc01',
    type: 'OVERPAYMENT',
    amountPaise: 500_000,
    balanceAfterPaise: 500_000,
    reason: null,
    occurredOn: '2026-12-04',
    createdAt: '2026-12-04T10:00:00.000Z',
    creditNoteNumber: null,
    invoice: { id: INVOICE_ID, number: 'INV-2026-000001' },
    payment: null,
    refund: null,
    reversedById: null,
    allowedActions: [],
    ...overrides,
  };
}

// Nothing waiting, unless the test says so.
export function aDashboard(
  counts: Partial<DashboardCounts> = {},
  unbilledMonths: Dashboard['unbilledMonths'] = [],
): Dashboard {
  return {
    counts: {
      leasesNeedingEnding: 0,
      leasesExpiring: 0,
      renewalsReady: 0,
      rentUnbilled: 0,
      leasesWithCreditToRefund: 0,
      overdueInvoices: 0,
      captureProblems: 0,
      depositsInSettlement: 0,
      unfinishedRefunds: 0,
      ...counts,
    },
    unbilledMonths,
  };
}

// A row of the refunds list: ₹10,000 of a deposit that Razorpay hasn't confirmed.
export function aRefundRow(
  overrides: Partial<RazorpayRefundListItem> = {},
): RazorpayRefundListItem {
  return {
    id: '0190b5a0-0000-7000-8000-00000000bb01',
    kind: 'DEPOSIT',
    number: 'RFD-2026-000001',
    state: 'REQUESTED',
    amountPaise: 1_000_000,
    razorpayRefundId: null,
    failureReason: null,
    returnedAsCredit: false,
    requestedAt: '2026-12-26T10:00:00.000Z',
    processedAt: null,
    failedAt: null,
    payee: { id: TENANT_ID, name: 'Priya Sharma' },
    depositId: DEPOSIT_ID,
    lease: { id: LEASE_ID },
    flat: { id: FLAT_ID, number: '101' },
    building: { id: BUILDING_ID, name: 'Sunrise Apartments' },
    invoice: { id: INVOICE_ID, number: 'INV-2026-000001' },
    allowedActions: ['CHECK'],
    ...overrides,
  };
}
