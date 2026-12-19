import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  addCredit,
  addInvoice,
  addPendingPayment,
  expectLedgerConsistent,
} from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { capture, fail, moneyRows, SYSTEM } from '../../test/onlinePaymentHelpers.js';
import { ownerToken } from '../../test/propertyHelpers.js';
import { failPendingPayment } from './payments.fail.js';

// Piece 31b: failPendingPayment. ₹10,000 invoices.

let leaseId: string;
let invoiceId: string;

beforeEach(async () => {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  leaseId = await addLeaseWithRoster(flatId!, 'ACTIVE', [{ tenantId: priya, role: 'PRIMARY' }]);
  invoiceId = await addInvoice(leaseId, 901);
});

describe('failPendingPayment', () => {
  it('frees the invoice, and credit that had to wait pays it; audited', async () => {
    const id = await addPendingPayment(invoiceId, 1_000_000);
    await addCredit(leaseId, 400_000);

    expect(await fail(id, 'No payment within 30 minutes')).toEqual({ outcome: 'FAILED' });
    expect(await prisma.payment.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'FAILED',
      failureReason: 'No payment within 30 minutes',
      captureProblem: null,
    });
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect([invoice.status, invoice.paidPaise]).toEqual(['PARTIALLY_PAID', 400_000]);
    expect(
      await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_FAILED' } }),
    ).toMatchObject({
      actorType: 'SYSTEM',
      entityType: 'PAYMENT',
      entityId: id,
      reason: 'No payment within 30 minutes',
      before: { status: 'PENDING' },
      after: { status: 'FAILED', creditApplied: [{ invoiceId, amountPaise: 400_000 }] },
    });
    await expectLedgerConsistent(leaseId);
  });

  it('keeps the reason Razorpay gave; the audit row has ours', async () => {
    const id = await addPendingPayment(invoiceId, 1_000_000);
    await prisma.payment.update({ where: { id }, data: { failureReason: 'Card declined' } });
    await fail(id, 'No payment within 30 minutes');
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id } });
    expect(payment.failureReason).toBe('Card declined');
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_FAILED' } });
    expect(audit.reason).toBe('No payment within 30 minutes');
  });

  it('a failureReason from the caller replaces an older one', async () => {
    const id = await addPendingPayment(invoiceId, 1_000_000);
    await prisma.payment.update({ where: { id }, data: { failureReason: 'Card declined' } });
    await prisma.$transaction((tx) =>
      failPendingPayment(tx, id, {
        reason: 'For the audit row',
        failureReason: 'For the payer',
        actor: SYSTEM,
      }),
    );
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id } });
    expect(payment.failureReason).toBe('For the payer');
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PAYMENT_FAILED' } });
    expect(audit.reason).toBe('For the audit row');
  });

  it('leaves a payment that has finished alone, and says what it is', async () => {
    const paid = await addPendingPayment(invoiceId, 600_000);
    await capture(paid);
    const failed = await addPendingPayment(invoiceId, 400_000);
    await fail(failed);
    const before = await moneyRows();
    expect(await fail(paid)).toEqual({ outcome: 'NOT_PENDING', status: 'SUCCEEDED' });
    expect(await fail(failed)).toEqual({ outcome: 'NOT_PENDING', status: 'FAILED' });
    expect(await moneyRows()).toEqual(before);
  });
});
