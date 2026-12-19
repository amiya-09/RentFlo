import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { addPendingPayment, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { createLease, flatsOnOneFloor, leaseBody, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 28e: changing a live lease's deposit (§6 item 17), and what that does to reversing the
// payments made on the old deposit invoice (§2.7), against the real app and test Postgres.
// NOW is 12:00 on 20 Nov 2026 in India. Priya's lease on flat 101 started on 1 Nov at ₹31,000
// with a ₹60,000 deposit, and was activated through the API today: that issued the deposit
// invoice and November's rent, both unpaid. The race is in leases.depositAmount.races.test.ts.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

const NOW = new Date('2026-11-20T06:30:00.000Z');
const RENT = 3_100_000;
const DEPOSIT = 6_000_000;
const REASON = 'Agreed with Priya on the phone';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

async function setup({ deposit = DEPOSIT }: { deposit?: number } = {}) {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const created = await createLease(
    owner,
    leaseBody(flatId!, priya, {
      startDate: '2026-11-01',
      endDate: '2027-10-31',
      monthlyRentPaise: RENT,
      depositPaise: deposit,
    }),
  );
  expect(created.status).toBe(201);
  const leaseId: string = created.body.lease.id;
  const activated = await api(owner).post(`/leases/${leaseId}/activate`, {});
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
  const depositInvoice = await prisma.invoice.findFirst({ where: { leaseId, type: 'DEPOSIT' } });
  const november = await prisma.invoice.findFirstOrThrow({ where: { leaseId, type: 'RENT' } });

  // A UPI payment from Priya, dated today.
  const pay = async (invoiceId: string, amountPaise: number) => {
    const res = await api(owner).post(`/invoices/${invoiceId}/payments`, {
      method: 'UPI_DIRECT',
      amountPaise,
      paidOn: '2026-11-20',
      payerTenantId: priya,
      reference: `UTR ${randomUUID().slice(0, 8)}`,
      requestId: randomUUID(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { id: res.body.payment.id as string, receipt: res.body.payment.receiptNumber as string };
  };
  const change = (depositPaise: number, reason = REASON) =>
    api(owner).post(`/leases/${leaseId}/deposit-amount`, { depositPaise, reason });
  const reverse = (paymentId: string) =>
    api(owner).post(`/payments/${paymentId}/reverse`, { reason: 'Never arrived' });
  return { owner, priya, leaseId, depositInvoice, november, pay, change, reverse };
}

async function depositOf(leaseId: string) {
  const row = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
  return [row.status, row.balancePaise];
}

async function stateOf(invoiceId: string) {
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  return [row.status, row.paidPaise];
}

async function lineOf(invoiceId: string) {
  const line = await prisma.invoiceLine.findFirstOrThrow({ where: { invoiceId } });
  return [line.description, line.amountPaise];
}

describe('POST /leases/:id/deposit-amount', () => {
  it('nothing paid: voids the deposit invoice and bills the new amount', async () => {
    const { leaseId, depositInvoice, change, pay } = await setup();

    const res = await change(5_000_000, 'Billed ₹10,000 too much');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const newInvoice = await prisma.invoice.findFirstOrThrow({
      where: { leaseId, type: 'DEPOSIT', status: 'ISSUED' },
    });
    expect(res.body.depositChange).toEqual({
      fromPaise: DEPOSIT,
      toPaise: 5_000_000,
      heldPaise: 0,
      stoppedInvoice: {
        id: depositInvoice!.id,
        number: depositInvoice!.number,
        status: 'VOID',
        paidPaise: 0,
        unpaidPaise: DEPOSIT,
      },
      newInvoice: { id: newInvoice.id, number: newInvoice.number, amountPaise: 5_000_000 },
      releasedPaise: 0,
      creditApplied: [],
    });
    expect(res.body.lease.allowedActions).toContain('CHANGE_DEPOSIT'); // again, if need be
    expect(res.body.lease).toMatchObject({
      depositPaise: 5_000_000,
      deposit: {
        status: 'PENDING',
        balancePaise: 0,
        requiredPaise: 5_000_000,
        invoiceId: newInvoice.id,
      },
    });
    expect(await lineOf(newInvoice.id)).toEqual([
      'Security deposit, changed from ₹60,000 to ₹50,000',
      5_000_000,
    ]);
    const voided = await prisma.invoice.findUniqueOrThrow({ where: { id: depositInvoice!.id } });
    expect([voided.status, voided.voidReason]).toEqual(['VOID', 'Billed ₹10,000 too much']);
    await expectLedgerConsistent(leaseId);

    // The new invoice collects into the same deposit.
    await pay(newInvoice.id, 5_000_000);
    expect(await depositOf(leaseId)).toEqual(['HELD', 5_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('all paid, raised: bills only the top-up', async () => {
    const { leaseId, depositInvoice, change, pay } = await setup();
    await pay(depositInvoice!.id, DEPOSIT);

    const res = await change(7_000_000);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.depositChange).toMatchObject({
      heldPaise: DEPOSIT,
      stoppedInvoice: null, // fully paid: nothing to stop
      newInvoice: { amountPaise: 1_000_000 },
      releasedPaise: 0,
    });
    expect(await lineOf(res.body.depositChange.newInvoice.id)).toEqual([
      'Security deposit, changed from ₹60,000 to ₹70,000 (₹60,000 already held)',
      1_000_000,
    ]);
    expect(await stateOf(depositInvoice!.id)).toEqual(['PAID', DEPOSIT]);
    expect(await depositOf(leaseId)).toEqual(['PENDING', DEPOSIT]); // ₹10,000 still to come
    await expectLedgerConsistent(leaseId);
  });

  it('part paid, raised: closes the invoice and bills the new amount less what is held', async () => {
    const { leaseId, depositInvoice, change, pay } = await setup();
    await pay(depositInvoice!.id, 2_000_000);

    const res = await change(7_000_000);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.depositChange).toMatchObject({
      heldPaise: 2_000_000,
      stoppedInvoice: { status: 'CLOSED', paidPaise: 2_000_000, unpaidPaise: 4_000_000 },
      newInvoice: { amountPaise: 5_000_000 }, // ₹70,000 − ₹20,000, not ₹70,000 − ₹60,000
      releasedPaise: 0,
    });
    expect(await lineOf(res.body.depositChange.newInvoice.id)).toEqual([
      'Security deposit, changed from ₹60,000 to ₹70,000 (₹20,000 already held)',
      5_000_000,
    ]);
    expect(await stateOf(depositInvoice!.id)).toEqual(['CLOSED', 2_000_000]);
    expect(await depositOf(leaseId)).toEqual(['PENDING', 2_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('all paid, lowered: releases the excess to credit, which pays November at once', async () => {
    const { owner, leaseId, depositInvoice, november, change, pay } = await setup();
    await pay(depositInvoice!.id, DEPOSIT);

    const res = await change(5_000_000, 'Renegotiated: ₹50,000');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.depositChange).toMatchObject({
      heldPaise: DEPOSIT,
      stoppedInvoice: null,
      newInvoice: null,
      releasedPaise: 1_000_000,
      creditApplied: [expect.objectContaining({ invoiceId: november.id, amountPaise: 1_000_000 })],
    });
    expect(res.body.lease).toMatchObject({
      creditBalancePaise: 0,
      deposit: { status: 'HELD', balancePaise: 5_000_000, requiredPaise: 5_000_000 },
    });
    expect(await stateOf(november.id)).toEqual(['PARTIALLY_PAID', 1_000_000]);

    // Both halves carry the reason, and the deposit's statement counts it as released.
    const { id: depositId } = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
    const screen = (await api(owner).get(`/deposits/${depositId}`)).body.deposit;
    expect(screen.totals).toMatchObject({ collectedPaise: DEPOSIT, releasedPaise: 1_000_000 });
    expect(screen.statement.at(-1)).toMatchObject({
      type: 'RELEASE',
      amountPaise: -1_000_000,
      reason: 'Renegotiated: ₹50,000',
    });
    const credit = (await api(owner).get(`/leases/${leaseId}/credit`)).body;
    expect(credit.items.map((row: { type: string }) => row.type)).toEqual([
      'APPLIED',
      'DEPOSIT_RELEASE',
    ]);
    expect(credit.items[1]).toMatchObject({
      amountPaise: 1_000_000,
      reason: 'Renegotiated: ₹50,000',
    });

    // One audit row with the reason and every row written.
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'LEASE_UPDATED', entityId: leaseId },
      orderBy: { id: 'desc' },
    });
    expect(audit.reason).toBe('Renegotiated: ₹50,000');
    expect(audit.before).toEqual({
      depositPaise: DEPOSIT,
      depositStatus: 'HELD',
      depositBalancePaise: DEPOSIT,
    });
    expect(audit.after).toMatchObject({
      depositPaise: 5_000_000,
      depositId,
      releasedPaise: 1_000_000,
      release: {
        deposit: { depositId, amountPaise: -1_000_000, balancePaise: 5_000_000 },
        credit: { amountPaise: 1_000_000 },
      },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('part paid, lowered: closes the invoice, then releases only what is above the new amount', async () => {
    const { leaseId, depositInvoice, november, change, pay } = await setup();
    await pay(depositInvoice!.id, 2_000_000);

    // Down to exactly what is held: nothing billed, nothing released; all of it is in.
    const toHeld = await change(2_000_000);
    expect(toHeld.status, JSON.stringify(toHeld.body)).toBe(200);
    expect(toHeld.body.depositChange).toMatchObject({
      stoppedInvoice: { status: 'CLOSED', unpaidPaise: 4_000_000 },
      newInvoice: null,
      releasedPaise: 0,
    });
    expect(await depositOf(leaseId)).toEqual(['HELD', 2_000_000]);
    await expectLedgerConsistent(leaseId);

    // Then below it: no open invoice left, ₹5,000 released.
    const below = await change(1_500_000);
    expect(below.status, JSON.stringify(below.body)).toBe(200);
    expect(below.body.depositChange).toMatchObject({
      stoppedInvoice: null,
      releasedPaise: 500_000,
    });
    expect(await depositOf(leaseId)).toEqual(['HELD', 1_500_000]);
    expect(await stateOf(november.id)).toEqual(['PARTIALLY_PAID', 500_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('a lease activated with no deposit gets a Deposit row and an invoice', async () => {
    const { leaseId, depositInvoice, change, pay } = await setup({ deposit: 0 });
    expect(depositInvoice).toBeNull();
    expect(await prisma.deposit.count({ where: { leaseId } })).toBe(0);

    const res = await change(3_000_000);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.depositChange).toMatchObject({ stoppedInvoice: null, heldPaise: 0 });
    expect(await lineOf(res.body.depositChange.newInvoice.id)).toEqual([
      'Security deposit, changed from ₹0 to ₹30,000',
      3_000_000,
    ]);
    expect(res.body.lease.deposit).toMatchObject({
      status: 'PENDING',
      requiredPaise: 3_000_000,
      invoiceId: res.body.depositChange.newInvoice.id,
    });
    await pay(res.body.depositChange.newInvoice.id, 3_000_000);
    expect(await depositOf(leaseId)).toEqual(['HELD', 3_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  // Piece 30b.
  it('refuses while the deposit invoice is being paid online, but not for a pending rent payment', async () => {
    const { leaseId, depositInvoice, november, change } = await setup();
    await addPendingPayment(november.id, RENT);
    const paymentId = await addPendingPayment(depositInvoice!.id, 1_000_000);
    const audits = await prisma.auditLog.count();

    const res = await change(5_000_000);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'PAYMENT_IN_PROGRESS',
      message: `Priya Sharma's online payment of ₹10,000 on ${depositInvoice!.number} is in progress. Change the deposit once it has finished.`,
    });
    expect(await stateOf(depositInvoice!.id)).toEqual(['ISSUED', 0]);
    const lease = await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } });
    expect(lease.depositPaise).toBe(DEPOSIT);
    expect(await prisma.auditLog.count()).toBe(audits);

    // Once it has failed the change goes through, with November still being paid.
    await prisma.payment.update({ where: { id: paymentId }, data: { status: 'FAILED' } });
    const changed = await change(5_000_000);
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    await expectLedgerConsistent(leaseId);
  });

  it('refuses a draft, an ended lease, the same amount and a bad body', async () => {
    const { owner, priya, leaseId, change } = await setup();
    const [otherFlat] = await flatsOnOneFloor(owner, 1);

    // The same amount, at its field.
    const same = await change(DEPOSIT);
    expect(same.status).toBe(400);
    expect(same.body.error.details).toEqual([
      { path: ['depositPaise'], message: 'The deposit is already ₹60,000.' },
    ]);
    // Both fields are required; the amount can't be negative.
    for (const body of [{ depositPaise: 5_000_000 }, { depositPaise: -1, reason: REASON }]) {
      const bad = await api(owner).post(`/leases/${leaseId}/deposit-amount`, body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
    }

    // A draft is edited instead.
    const draft = await createLease(owner, leaseBody(otherFlat!, priya, { depositPaise: DEPOSIT }));
    const onDraft = await api(owner).post(`/leases/${draft.body.lease.id}/deposit-amount`, {
      depositPaise: 5_000_000,
      reason: REASON,
    });
    expect([onDraft.status, onDraft.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    expect(onDraft.body.error.message).toBe(
      'This lease is a DRAFT, so nothing has been billed yet. Edit the draft to change its deposit.',
    );

    // Once ended, settlement uses what was collected.
    const ended = await api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-11-20' });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body.lease.allowedActions).not.toContain('CHANGE_DEPOSIT');
    const onEnded = await change(5_000_000);
    expect(onEnded.status).toBe(409);
    expect(onEnded.body.error.message).toBe(
      'This lease has ended. Its deposit is settled from what was collected, so its amount no longer changes.',
    );

    const missing = await api(owner).post(`/leases/${randomUUID()}/deposit-amount`, {
      depositPaise: 5_000_000,
      reason: REASON,
    });
    expect(missing.status).toBe(404);
  });
});

describe('reversing a deposit payment after the deposit changed (§2.7)', () => {
  it('its invoice was CLOSED by the change: refused, and not offered', async () => {
    const { owner, leaseId, depositInvoice, change, pay, reverse } = await setup();
    const paid = await pay(depositInvoice!.id, 2_000_000);
    expect((await change(7_000_000)).status).toBe(200);

    const invoice = (await api(owner).get(`/invoices/${depositInvoice!.id}`)).body.invoice;
    expect(invoice.payments[0]).toMatchObject({ id: paid.id, allowedActions: [] });
    const res = await reverse(paid.id);
    expect([res.status, res.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    expect(res.body.error.message).toBe(
      `${depositInvoice!.number} was closed on 2026-11-20, when the deposit was changed, so its payments can't be reversed: the new amount was billed from what they had paid. If ${paid.receipt} never arrived, raise a charge for it.`,
    );
    expect(await depositOf(leaseId)).toEqual(['PENDING', 2_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('part of its money was RELEASEd to credit: refused, naming the release; what is still held can be', async () => {
    const { leaseId, depositInvoice, november, change, pay, reverse } = await setup();
    const first = await pay(depositInvoice!.id, 3_000_000);
    const second = await pay(depositInvoice!.id, 3_000_000);
    expect((await change(5_000_000)).status).toBe(200); // ₹10,000 released, paid on November

    // The deposit holds ₹50,000, not the ₹60,000 both put in. Each alone is still there.
    const res = await reverse(second.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stateOf(depositInvoice!.id)).toEqual(['PARTIALLY_PAID', 3_000_000]);
    expect(await depositOf(leaseId)).toEqual(['PENDING', 2_000_000]); // + ₹30,000 owed = ₹50,000
    await expectLedgerConsistent(leaseId);

    // Now ₹20,000 is held, and RCPT for ₹30,000 put in ₹10,000 of what was released.
    const refused = await reverse(first.id);
    expect([refused.status, refused.body.error.code]).toEqual([409, 'DEPOSIT_SPENT']);
    expect(refused.body.error.message).toBe(
      `₹10,000 of what ${first.receipt} put into the deposit was released to credit when the deposit was lowered to ₹50,000, so this payment can't be reversed. If it never arrived, raise a charge for it.`,
    );
    expect(await stateOf(november.id)).toEqual(['PARTIALLY_PAID', 1_000_000]);
    await expectLedgerConsistent(leaseId);
  });

  it('after the lease ended, a release still blocks it, as the settlement would', async () => {
    const { leaseId, depositInvoice, change, pay, reverse, owner } = await setup();
    const paid = await pay(depositInvoice!.id, DEPOSIT);
    expect((await change(5_000_000)).status).toBe(200);
    expect(
      (await api(owner).post(`/leases/${leaseId}/end`, { moveOutDate: '2026-11-20' })).status,
    ).toBe(200);

    const res = await reverse(paid.id);
    expect([res.status, res.body.error.code]).toEqual([409, 'DEPOSIT_SPENT']);
    expect(res.body.error.message).toContain(
      'was released to credit when the deposit was lowered to ₹50,000',
    );
  });

  it('its invoice was VOIDed by the change: its payment had already been reversed', async () => {
    const { leaseId, depositInvoice, change, pay, reverse } = await setup();
    const paid = await pay(depositInvoice!.id, 2_000_000);
    expect((await reverse(paid.id)).status).toBe(200); // nothing paid on it again
    expect((await change(5_000_000)).status).toBe(200);
    expect(await stateOf(depositInvoice!.id)).toEqual(['VOID', 0]);

    const again = await reverse(paid.id);
    expect([again.status, again.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    expect(again.body.error.message).toBe(`${paid.receipt} is already reversed.`);
    await expectLedgerConsistent(leaseId);
  });
});
