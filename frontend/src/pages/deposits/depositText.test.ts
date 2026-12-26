import { describe, expect, it } from 'vitest';
import type { DepositEntryType, SettlementRow } from '@/api/deposits';
import type { CreditEntryType } from '@/api/credit';
import { creditEntryText } from '@/pages/credit/creditText';
import {
  aCreditEntry,
  aDeposit,
  aDepositEntry,
  aPayment,
  aRazorpayRefund,
  aRefundEntry,
  aSettlementRow,
  TENANT_ID,
} from '@/test/fixtures';
import { deductedText, deductLimit, entryText, settledText, whatsLeft } from './depositText';

const settling = (unpaid: SettlementRow[], refundDuePaise = 0) => ({
  unpaid,
  unpaidPaise: unpaid.reduce((sum, row) => sum + row.duePaise, 0),
  refundDuePaise,
  shortfallPaise: 0,
});

describe('deductLimit: the most one deduction can be', () => {
  it("is what's owed, or what's held when that's less", () => {
    const row = aSettlementRow({ duePaise: 1_000_000 });
    expect(deductLimit(aDeposit({ settlement: settling([row]) }), row)).toBe(1_000_000);
    const small = aDeposit({ balancePaise: 400_050, settlement: settling([row]) });
    expect(deductLimit(small, row)).toBe(400_050);
  });

  it('takes off what credit pays first, and adds the credit no invoice uses', () => {
    // ₹700 of credit: ₹200 pays the rent, and the ₹500 left joins the deposit's ₹1,000.
    const rent = aSettlementRow({ duePaise: 20_000, fromCreditPaise: 20_000, proposedPaise: 0 });
    const damage = aSettlementRow({ invoiceId: 'i2', duePaise: 900_000, proposedPaise: 150_000 });
    const deposit = aDeposit({
      balancePaise: 100_000,
      waitingCreditPaise: 70_000,
      settlement: settling([rent, damage]),
    });
    expect(deductLimit(deposit, damage)).toBe(150_000);
    expect(deductLimit(deposit, rent)).toBe(0);
  });

  it('a later invoice may take money proposed for an earlier one', () => {
    const first = aSettlementRow({ duePaise: 60_000, proposedPaise: 60_000 });
    const second = aSettlementRow({ invoiceId: 'i2', duePaise: 60_000, proposedPaise: 40_000 });
    const deposit = aDeposit({ balancePaise: 100_000, settlement: settling([first, second]) });
    expect(deductLimit(deposit, second)).toBe(60_000);
  });
});

describe('whatsLeft: what has to happen before it can be settled', () => {
  it('nothing, when it can be settled or is not being settled', () => {
    expect(whatsLeft(aDeposit({ allowedActions: ['SETTLE'] }))).toBeNull();
    expect(whatsLeft(aDeposit({ settlement: null, allowedActions: [] }))).toBeNull();
  });

  it('names each step, and an unfinished refund by its number', () => {
    const { id, razorpayRefundId, failureReason, returnedAsCredit } = aRazorpayRefund();
    const razorpay = { id, razorpayRefundId, failureReason, returnedAsCredit };
    const deposit = aDeposit({
      settlement: settling([aSettlementRow()], 500_000),
      allowedActions: ['DEDUCT', 'REFUND'],
      statement: [
        aRefundEntry({ number: 'RFD-1', razorpay: { ...razorpay, state: 'PENDING' } }),
        aRefundEntry({ number: 'RFD-2', razorpay: { ...razorpay, state: 'PROCESSED' } }),
      ],
    });
    expect(whatsLeft(deposit)).toBe(
      "Before it can be settled: deduct what's still owed, refund ₹5,000 and wait for RFD-1 to finish.",
    );
  });

  it('nothing to do but an online payment in progress: says that', () => {
    const deposit = aDeposit({ settlement: settling([aSettlementRow()]), allowedActions: [] });
    expect(whatsLeft(deposit)).toMatch(/online payment is in progress/);
  });
});

it('says what a deduction did, and that a repeated one did nothing', () => {
  const deposit = aDeposit({ balancePaise: 2_499_950 });
  const payment = aPayment({ method: 'DEPOSIT_ADJUSTMENT', amountPaise: 500_050 });
  expect(deductedText({ deposit, payment, created: true })).toBe(
    'Deducted ₹5,000.50 for INV-2026-000001. ₹24,999.50 is left in the deposit.',
  );
  expect(deductedText({ deposit, payment, created: false })).toMatch(/nothing was deducted twice/);
});

it('says how a settled deposit ended', () => {
  expect(settledText(aDeposit({ status: 'SETTLED', outcome: 'FULLY_REFUNDED' }))).toBe(
    'Settled the deposit. All of it was refunded.',
  );
});

describe('the rows of a statement, in words', () => {
  const lease = { id: 'c1', startDate: '2026-01-01' };
  it.each<[DepositEntryType, string]>([
    ['COLLECTION', 'Paid on INV-2026-000002'],
    ['TRANSFER_IN', 'Carried over from the lease from 1 Jan 2026'],
    ['TRANSFER_OUT', 'Moved to the lease from 1 Jan 2026'],
    ['CREDIT_TRANSFER', "The lease's unused credit joined it"],
    ['DEDUCTION', 'Used for INV-2026-000002'],
    ['REVERSAL', 'The payment on INV-2026-000002 was reversed'],
    ['DEDUCTION_REVERSAL', 'The deduction for INV-2026-000002 was undone'],
    ['REFUND_REVERSAL', 'A refund was undone'],
    ['CREDIT_RETURN', 'Credit went back to the lease'],
    ['RELEASE', "The deposit was lowered: moved to the lease's credit"],
  ])('deposit %s', (type, text) => {
    expect(entryText(aDepositEntry({ type, fromLease: lease, toLease: lease }))).toBe(text);
  });

  it('a refund says its number, who and how', () => {
    expect(entryText(aRefundEntry())).toBe('Refund RFD-2026-000001 to Priya Sharma, by UPI');
  });

  const refund = {
    id: 'r1',
    number: 'RFD-2026-000003',
    method: 'CASH' as const,
    reference: null,
    payee: { id: TENANT_ID, name: 'Priya Sharma' },
  };
  it.each<[CreditEntryType, string]>([
    ['OVERPAYMENT', 'Paid more than INV-2026-000001 needed'],
    ['CREDIT_NOTE', 'Credit note CN-1 on INV-2026-000001'],
    ['TRANSFER_IN', 'Carried over from the previous lease'],
    ['APPLIED', 'Used on INV-2026-000001'],
    ['REFUND', 'Refund RFD-2026-000003 to Priya Sharma, by cash'],
    ['TRANSFER_OUT', 'Moved to the renewal'],
    ['SETTLEMENT_TRANSFER', 'Joined the deposit'],
    ['REVERSAL', 'The payment on INV-2026-000001 was reversed'],
    ['APPLIED_REVERSAL', 'No longer used on INV-2026-000001'],
    ['REFUND_REVERSAL', 'Refund RFD-2026-000003 was undone'],
    ['SETTLEMENT_RETURN', 'Came back from the deposit'],
    ['DEPOSIT_RELEASE', 'The deposit was lowered: the difference became credit'],
    ['REFUND_RETURN', "A refund of the deposit couldn't be sent"],
  ])('credit %s', (type, text) => {
    expect(creditEntryText(aCreditEntry({ type, creditNoteNumber: 'CN-1', refund }))).toBe(text);
  });
});
