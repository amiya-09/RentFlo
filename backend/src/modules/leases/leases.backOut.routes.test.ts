import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { ACTIVATED_AT, DEPOSIT as CHAIN_DEPOSIT, renewedLease } from '../../test/chainHelpers.js';
import {
  addPendingPayment,
  expectLedgerConsistent,
  expectTransferConsistent,
} from '../../test/invoiceHelpers.js';
import { createLease, flatsOnOneFloor, leaseBody, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';
import { runMonthlyBilling } from '../billing/monthlyBilling.js';

// Piece 28d: backing out before the start (§6 item 21), against the real app and test
// Postgres. NOW is 12:00 on 20 Nov 2026 in India. Priya's lease on flat 101 starts on 1 Dec
// at ₹31,000 with a ₹60,000 deposit, and is activated through the API (so its deposit invoice
// is the one activation issues). The rules on their own are in leases.moveOut.test.ts and
// invoices.rent.test.ts, the race in leases.backOut.races.test.ts.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const RENT = 3_100_000;
const DEPOSIT = 6_000_000;
const START_DAY = new Date('2026-12-01T06:30:00.000Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ACTIVATED_AT);
  vi.spyOn(console, 'log').mockImplementation(() => undefined); // the job's summary line
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Moves the clock with a fresh token: the setup's expires in 15 minutes.
async function ownerAt(at: Date): Promise<string> {
  vi.setSystemTime(at);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: 'owner@example.com' } });
  return signAccessToken({ userId: user.id, role: 'OWNER' });
}

async function setup({ depositPaid = 0 }: { depositPaid?: number } = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const created = await createLease(
    owner,
    leaseBody(flatId!, priya, {
      startDate: '2026-12-01',
      endDate: '2027-11-30',
      monthlyRentPaise: RENT,
      depositPaise: DEPOSIT,
    }),
  );
  expect(created.status).toBe(201);
  const leaseId: string = created.body.lease.id;
  const activated = await api(owner).post(`/leases/${leaseId}/activate`, {});
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
  const depositInvoice = await prisma.invoice.findFirstOrThrow({
    where: { leaseId, type: 'DEPOSIT' },
  });
  if (depositPaid > 0) {
    const paid = await api(owner).post(`/invoices/${depositInvoice.id}/payments`, {
      method: 'UPI_DIRECT',
      amountPaise: depositPaid,
      paidOn: '2026-11-18',
      payerTenantId: priya,
      reference: 'UTR 1100 2200 3300',
      requestId: randomUUID(),
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
  }
  return { owner, flatId: flatId!, priya, leaseId, depositInvoice };
}

function backOut(owner: string, leaseId: string, body: object = {}) {
  return api(owner).post(`/leases/${leaseId}/back-out`, body);
}

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

describe('POST /leases/:id/back-out', () => {
  it('ends the lease on the day before the start, closes the unpaid deposit invoice, and settles the empty deposit', async () => {
    const { owner, priya, leaseId, depositInvoice } = await setup();

    const res = await backOut(owner, leaseId, { note: 'Took a job in Pune instead' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.lease).toMatchObject({
      status: 'ENDED',
      endReason: 'BACKED_OUT',
      moveOutDate: '2026-11-30',
      endNote: 'Took a job in Pune instead',
      allowedActions: ['RAISE_CHARGE', 'GENERATE_RENT'],
    });
    expect(res.body.moveOut).toEqual({
      creditNotes: [],
      invoices: [],
      closedInvoice: expect.objectContaining({
        id: depositInvoice.id,
        number: depositInvoice.number,
      }),
      sweptPaise: 0,
    });
    expect(res.body.warnings).toEqual([]);
    // Nothing was paid into it, so there's nothing to settle.
    expect(await depositOf(leaseId)).toEqual(['SETTLED', 0]);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'LEASE_ENDED', entityId: leaseId },
    });
    expect(audit.after).toMatchObject({
      endReason: 'BACKED_OUT',
      moveOutDate: '2026-11-30',
      endNote: 'Took a job in Pune instead',
    });
    await expectLedgerConsistent(leaseId);

    // Her last day (30 Nov) is still ahead, but she never lived there: she can go now.
    const archived = await api(owner).post(`/tenants/${priya}/archive`, {});
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
  });

  it('a paid deposit settles as any other: a cancellation charge deducted, the rest refunded today', async () => {
    const { owner, priya, leaseId } = await setup({ depositPaid: DEPOSIT });
    expect((await backOut(owner, leaseId)).status).toBe(200);
    expect(await depositOf(leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT]);

    const charge = await api(owner).post('/invoices', {
      leaseId,
      lines: [{ kind: 'OTHER', description: 'Cancellation fee', amountPaise: 1_000_000 }],
    });
    expect(charge.status, JSON.stringify(charge.body)).toBe(201);
    const { id: depositId } = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
    const deducted = await api(owner).post(`/deposits/${depositId}/deductions`, {
      invoiceId: charge.body.invoice.id,
      amountPaise: 1_000_000,
      requestId: randomUUID(),
    });
    expect(deducted.status, JSON.stringify(deducted.body)).toBe(201);

    // The last day is 30 Nov, but the money can go back from the day they backed out.
    const refund = (paidOn: string) =>
      api(owner).post(`/deposits/${depositId}/refunds`, {
        requestId: randomUUID(),
        amountPaise: 5_000_000,
        method: 'UPI',
        paidOn,
        payeeTenantId: priya,
        reference: 'UTR 4021 7788 1290',
      });
    const early = await refund('2026-11-19');
    expect(early.status).toBe(400);
    expect(early.body.error.details).toEqual([
      {
        path: ['paidOn'],
        message: "The refund date can't be before the day they backed out (2026-11-20).",
      },
    ]);
    expect((await refund('2026-11-20')).status).toBe(201);
    const settled = await api(owner).post(`/deposits/${depositId}/settle`, {});
    expect(settled.status, JSON.stringify(settled.body)).toBe(200);
    expect(settled.body.deposit).toMatchObject({
      status: 'SETTLED',
      outcome: 'PARTIALLY_REFUNDED',
      totals: { deductedPaise: 1_000_000, refundedPaise: 5_000_000 },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('on the start day, after the job billed December: credits it in full', async () => {
    const { leaseId } = await setup({ depositPaid: DEPOSIT });
    const owner = await ownerAt(START_DAY);
    expect(await runMonthlyBilling(new Date())).toMatchObject({ created: 1 });
    const december = await prisma.invoice.findFirstOrThrow({ where: { leaseId, type: 'RENT' } });

    const preview = await api(owner).get(`/leases/${leaseId}/back-out-preview`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toEqual({
      lastDay: '2026-11-30',
      creditNotes: [
        {
          invoiceId: december.id,
          number: december.number,
          month: '2026-12',
          amountPaise: RENT,
          alreadyCreditedPaise: 0,
          reason: 'Backed out before moving in on 2026-12-01 (31 of 31 days)',
        },
      ],
      newInvoices: [],
      depositInvoiceToClose: null,
      deposit: { status: 'HELD', balancePaise: DEPOSIT, requiredPaise: DEPOSIT },
      creditBalancePaise: 0,
      warnings: [],
    });
    // The preview wrote nothing.
    expect(await prisma.creditTransaction.count({ where: { type: 'CREDIT_NOTE' } })).toBe(0);

    const res = await backOut(owner, leaseId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.moveOut.creditNotes).toEqual([
      expect.objectContaining({ invoiceId: december.id, amountPaise: RENT }),
    ]);
    // The credit note pays its own invoice: nothing is owed, and the deposit is all theirs.
    const after = await prisma.invoice.findUniqueOrThrow({ where: { id: december.id } });
    expect(after.status).toBe('PAID');
    expect(await depositOf(leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT]);
    await expectLedgerConsistent(leaseId);
  });

  // Piece 30b.
  it('refuses, preview too, while the deposit invoice is being paid online', async () => {
    const { owner, leaseId, depositInvoice } = await setup();
    await addPendingPayment(depositInvoice.id, 1_000_000);
    const audits = await prisma.auditLog.count();
    const refusal = {
      code: 'PAYMENT_IN_PROGRESS',
      message: `Priya Sharma's online payment of ₹10,000 on ${depositInvoice.number} is in progress. Back out once it has finished.`,
    };
    const preview = () => api(owner).get(`/leases/${leaseId}/back-out-preview`);

    const shown = await preview();
    expect([shown.status, shown.body.error]).toEqual([409, refusal]);
    const refused = await backOut(owner, leaseId);
    expect([refused.status, refused.body.error]).toEqual([409, refusal]);
    const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
    expect(lease.status).toBe('ACTIVE');
    expect(await depositOf(leaseId)).toEqual(['PENDING', 0]);
    expect(await prisma.auditLog.count()).toBe(audits);

    await prisma.payment.updateMany({ data: { status: 'FAILED' } });
    expect((await preview()).status).toBe(200);
    expect((await backOut(owner, leaseId)).status).toBe(200);
    await expectLedgerConsistent(leaseId);
  });

  it('a pending rent payment doesn`t block: the credited rent waits in the deposit', async () => {
    const { leaseId } = await setup({ depositPaid: DEPOSIT });
    const owner = await ownerAt(START_DAY);
    expect(await runMonthlyBilling(new Date())).toMatchObject({ created: 1 });
    const december = await prisma.invoice.findFirstOrThrow({ where: { leaseId, type: 'RENT' } });
    await addPendingPayment(december.id, RENT);

    expect((await api(owner).get(`/leases/${leaseId}/back-out-preview`)).status).toBe(200);
    expect((await backOut(owner, leaseId)).status).toBe(200);
    expect(await depositOf(leaseId)).toEqual(['IN_SETTLEMENT', DEPOSIT + RENT]);
    await expectLedgerConsistent(leaseId);
  });

  it('a lease under notice can be backed out of too, and says the notice is replaced', async () => {
    const { owner, leaseId } = await setup();
    const notice = await api(owner).post(`/leases/${leaseId}/notice`, {
      moveOutDate: '2026-12-31',
    });
    expect(notice.status, JSON.stringify(notice.body)).toBe(200);

    const res = await backOut(owner, leaseId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.lease).toMatchObject({ endReason: 'BACKED_OUT', moveOutDate: '2026-11-30' });
    expect(res.body.warnings).toEqual([
      {
        code: 'MOVE_OUT_DIFFERS_FROM_NOTICE',
        message:
          'Notice was for 2026-12-31; the last day is 2026-11-30. Rent is settled to the last day.',
      },
    ]);
  });

  it('refuses after the start, a lease that isn`t live, one with a renewal draft, and an unknown lease', async () => {
    const { owner, flatId, priya, leaseId } = await setup();
    const refused = async (id: string, message: string, code = 'INVALID_STATUS', as = owner) => {
      const res = await backOut(as, id);
      expect(res.status, message).toBe(409);
      expect(res.body.error).toEqual({ code, message });
    };

    // A draft is cancelled, not backed out of.
    const draft = await createLease(
      owner,
      leaseBody(flatId, priya, { startDate: '2027-12-01', endDate: '2028-11-30' }),
    );
    await refused(
      draft.body.lease.id,
      'This lease is DRAFT. Only an ACTIVE lease or one under notice can be backed out of.',
    );
    await api(owner).post(`/leases/${draft.body.lease.id}/cancel`, {});

    const renewal = await api(owner).post(`/leases/${leaseId}/renew`, {});
    expect(renewal.status, JSON.stringify(renewal.body)).toBe(201);
    await refused(
      leaseId,
      'This lease has a renewal draft from 2027-12-01. Cancel that draft before backing out.',
      'RENEWAL_DRAFT_EXISTS',
    );
    await api(owner).post(`/leases/${renewal.body.lease.id}/cancel`, {});

    const unknown = await backOut(owner, randomUUID());
    expect(unknown.status).toBe(404);
    const extra = await backOut(owner, leaseId, { moveOutDate: '2026-11-30' });
    expect(extra.status).toBe(400);

    // 2 Dec: they've lived there a day.
    const later = await ownerAt(new Date('2026-12-02T06:30:00.000Z'));
    await refused(
      leaseId,
      'They have lived here since 2026-12-01. End the lease with their last day instead.',
      'INVALID_STATUS',
      later,
    );
    expect((await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).status).toBe(
      'ACTIVE',
    );
  });

  it('lists BACK_OUT up to the start day and END from it; ending before the start points here', async () => {
    const { owner, leaseId } = await setup();
    const actionsAt = async (token: string) =>
      (await api(token).get(`/leases/${leaseId}`)).body.lease.allowedActions;

    expect(await actionsAt(owner)).toEqual([
      'RECORD_NOTICE',
      'BACK_OUT',
      'RENEW',
      'CHANGE_DEPOSIT',
      'RAISE_CHARGE',
      'GENERATE_RENT',
    ]);
    const ended = await api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-11-19' });
    expect(ended.status).toBe(400);
    expect(ended.body.error.details).toEqual([
      {
        path: ['moveOutDate'],
        message:
          "The last day can't be before the start date (2026-12-01). If they never moved in, back out of the lease instead.",
      },
    ]);

    const startDay = await ownerAt(START_DAY);
    expect(await actionsAt(startDay)).toEqual([
      'RECORD_NOTICE',
      'END',
      'BACK_OUT',
      'RENEW',
      'CHANGE_DEPOSIT',
      'RAISE_CHARGE',
      'GENERATE_RENT',
    ]);
    const nextDay = await ownerAt(new Date('2026-12-02T06:30:00.000Z'));
    expect(await actionsAt(nextDay)).toEqual([
      'RECORD_NOTICE',
      'END',
      'RENEW',
      'CHANGE_DEPOSIT',
      'RAISE_CHARGE',
      'GENERATE_RENT',
    ]);
  });
});

describe('backing out of a renewal activated before its start', () => {
  it('ends it on the old lease`s last day; its deposit settles the chain, the old lease stays RENEWED', async () => {
    // Activated on 20 Nov; ₹10,000 of the old lease's November still owed.
    const chain = await renewedLease();
    await chain.activate();

    const res = await backOut(chain.owner, chain.renewalId, { note: 'Moving to Pune after all' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.lease).toMatchObject({
      status: 'ENDED',
      endReason: 'BACKED_OUT',
      moveOutDate: '2026-11-30',
      previousLease: { id: chain.oldId, status: 'ENDED', endReason: 'RENEWED' },
    });
    const old = await prisma.lease.findUniqueOrThrow({ where: { id: chain.oldId } });
    expect([old.status, old.endReason]).toEqual(['ENDED', 'RENEWED']);

    // The deposit it brought over is being settled, and the old lease's debt is on the list.
    const { id: depositId } = await prisma.deposit.findUniqueOrThrow({
      where: { leaseId: chain.renewalId },
    });
    const screen = (await api(chain.owner).get(`/deposits/${depositId}`)).body.deposit;
    expect(screen).toMatchObject({ status: 'IN_SETTLEMENT', balancePaise: CHAIN_DEPOSIT });
    expect(screen.settlement).toMatchObject({
      unpaid: [
        expect.objectContaining({
          invoiceId: chain.november,
          lease: { id: chain.oldId, startDate: '2026-11-01', current: false },
          proposedPaise: 1_000_000,
        }),
      ],
      refundDuePaise: CHAIN_DEPOSIT - 1_000_000,
    });

    // Deduct the old month today; refund the rest on the old lease's last day, then settle.
    const deducted = await api(chain.owner).post(`/deposits/${depositId}/deductions`, {
      invoiceId: chain.november,
      amountPaise: 1_000_000,
      requestId: randomUUID(),
    });
    expect(deducted.status, JSON.stringify(deducted.body)).toBe(201);
    await chain.moveClockTo(new Date('2026-11-30T06:30:00.000Z'));
    const refunded = await api(chain.owner).post(`/deposits/${depositId}/refunds`, {
      requestId: randomUUID(),
      amountPaise: CHAIN_DEPOSIT - 1_000_000,
      method: 'UPI',
      paidOn: '2026-11-30',
      payeeTenantId: chain.priya,
      reference: 'UTR 4021 7788 1290',
    });
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(201);
    expect((await api(chain.owner).post(`/deposits/${depositId}/settle`, {})).status).toBe(200);
    await expectLedgerConsistent(chain.oldId);
    await expectLedgerConsistent(chain.renewalId);
    await expectTransferConsistent(chain.oldId, chain.renewalId);
  });

  it('its refunds keep the move-out day: the moved deposit still secures the old lease`s last days', async () => {
    const chain = await renewedLease({ novemberPaid: 3_100_000 });
    await chain.activate();
    expect((await backOut(chain.owner, chain.renewalId)).status).toBe(200);
    const { id: depositId } = await prisma.deposit.findUniqueOrThrow({
      where: { leaseId: chain.renewalId },
    });
    const refund = (paidOn: string) =>
      api(chain.owner).post(`/deposits/${depositId}/refunds`, {
        requestId: randomUUID(),
        amountPaise: CHAIN_DEPOSIT,
        method: 'CASH',
        paidOn,
        payeeTenantId: chain.priya,
      });

    // Backed out on 20 Nov, but they live there until 30 Nov: the back-out day isn't enough.
    const early = await refund('2026-11-20');
    expect(early.status).toBe(400);
    expect(early.body.error.details).toEqual([
      {
        path: ['paidOn'],
        message: "The refund date can't be before the move-out day (2026-11-30).",
      },
    ]);

    await chain.moveClockTo(new Date('2026-11-30T06:30:00.000Z'));
    const onTime = await refund('2026-11-30');
    expect(onTime.status, JSON.stringify(onTime.body)).toBe(201);
  });

  it('Priya still lives there until the old lease`s last day: only that lease blocks her archive', async () => {
    const chain = await renewedLease({ novemberPaid: 3_100_000 });
    await chain.activate();
    expect((await backOut(chain.owner, chain.renewalId)).status).toBe(200);

    // Both leases end on 30 Nov; the renewal was backed out of, so only the old one counts
    // as a last day still to come. Its deposit can't be refunded before then either.
    const early = await api(chain.owner).post(`/tenants/${chain.priya}/archive`, {});
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe(
      "Can't archive this tenant while they have a last day still to come: flat 101 (until 2026-11-30); unsettled deposits: flat 101 (IN_SETTLEMENT). First wait until their last day has passed and settle the deposits.",
    );

    // On the last day: nothing owed, so refund it all, settle, archive.
    await chain.moveClockTo(new Date('2026-11-30T06:30:00.000Z'));
    const { id: depositId } = await prisma.deposit.findUniqueOrThrow({
      where: { leaseId: chain.renewalId },
    });
    const refunded = await api(chain.owner).post(`/deposits/${depositId}/refunds`, {
      requestId: randomUUID(),
      amountPaise: CHAIN_DEPOSIT,
      method: 'CASH',
      paidOn: '2026-11-30',
      payeeTenantId: chain.priya,
    });
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(201);
    expect((await api(chain.owner).post(`/deposits/${depositId}/settle`, {})).status).toBe(200);
    const res = await api(chain.owner).post(`/tenants/${chain.priya}/archive`, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});
