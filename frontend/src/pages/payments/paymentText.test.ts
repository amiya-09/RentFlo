import { describe, expect, it } from 'vitest';
import {
  anInvoiceDetail,
  aPayment,
  aPendingDepositPayment,
  aRazorpayRefund,
} from '@/test/fixtures';
import { checkedRefundText, isUnfinished, refundText, stateText } from '@/pages/refunds/refundText';
import {
  checkedText,
  paymentEffect,
  paymentNotes,
  recordedText,
  reversedText,
  reverseQuestion,
} from './paymentText';

describe('paymentEffect: what a payment will do, before it is recorded', () => {
  const invoice = {
    number: 'INV-1',
    balancePaise: 1_500_000,
    availablePaise: 1_500_000,
    pendingPaise: 0,
  };

  it.each([
    [500_050, 'Leaves ₹9,999.50 owed on INV-1.'],
    [1_499_999, 'Leaves ₹0.01 owed on INV-1.'],
    [1_500_000, 'Pays INV-1 in full.'],
    [
      1_900_000,
      'Pays INV-1 in full. ₹4,000 becomes credit on the lease, which pays its other unpaid invoices first.',
    ],
  ])('%i paise', (paise, text) => {
    expect(paymentEffect(invoice, paise)).toBe(text);
  });

  it('leaves room for what is being paid online right now, and says why', () => {
    const pending = { ...invoice, availablePaise: 500_000, pendingPaise: 1_000_000 };
    expect(paymentEffect(pending, 500_000)).toBe('Leaves ₹10,000 owed on INV-1.');
    expect(paymentEffect(pending, 700_000)).toBe(
      'Leaves ₹10,000 owed on INV-1. ₹2,000 becomes credit on the lease, which pays its other unpaid invoices first. (₹10,000 is being paid online right now.)',
    );
  });

  it('on a paid invoice, all of it is credit', () => {
    expect(paymentEffect({ ...invoice, balancePaise: 0, availablePaise: 0 }, 100)).toBe(
      'Nothing is owed on INV-1. ₹1 becomes credit on the lease, which pays its other unpaid invoices first.',
    );
  });
});

describe('recordedText', () => {
  const none = { applied: [], balancePaise: 0, sweptPaise: 0, createdPaise: 0 };

  it('says who paid, the receipt, and what is left', () => {
    expect(
      recordedText({
        payment: aPayment({ amountPaise: 500_000 }),
        invoice: anInvoiceDetail({ balancePaise: 1_000_000 }),
        created: true,
        credit: none,
      }),
    ).toBe(
      'Recorded ₹5,000 from Priya Sharma. Receipt RCT-2026-000001. ₹10,000 is still owed on INV-2026-000001.',
    );
  });

  it('says what was kept as credit and what that credit then paid', () => {
    expect(
      recordedText({
        payment: aPayment({ amountPaise: 1_900_000, receiptNumber: null }),
        invoice: anInvoiceDetail({ balancePaise: 0 }),
        created: true,
        credit: {
          createdPaise: 400_000,
          applied: [{ invoiceId: 'b', number: 'INV-2', paymentId: 'q', amountPaise: 300_000 }],
          balancePaise: 100_000,
          sweptPaise: 0,
        },
      }),
    ).toBe(
      'Recorded ₹19,000 from Priya Sharma. INV-2026-000001 is paid. ₹4,000 was kept as credit. Credit paid ₹3,000 of INV-2. The lease now has ₹1,000 of credit.',
    );
  });

  it('a payment that was there already is never called recorded again', () => {
    expect(
      recordedText({
        payment: aPayment(),
        invoice: anInvoiceDetail(),
        created: false,
        credit: null,
      }),
    ).toBe(
      'This payment of ₹15,000 had been recorded already, so nothing was recorded twice. Receipt RCT-2026-000001.',
    );
  });
});

describe('reversing', () => {
  const credit = { applied: [], balancePaise: 0, sweptPaise: 0 };
  const reversed = (changePaise: number, extra = {}) =>
    reversedText({
      payment: aPayment(),
      invoice: anInvoiceDetail(),
      credit: { ...credit, ...extra, changePaise },
    });

  it('says what is owed again and what the credit did', () => {
    const base = 'Reversed the ₹15,000. ₹15,000 is still owed on INV-2026-000001.';
    expect(reversed(0)).toBe(base);
    expect(reversed(-400_000)).toBe(`${base} The ₹4,000 of credit it had made was taken back.`);
    expect(reversed(400_000, { balancePaise: 500_000 })).toBe(
      `${base} ₹4,000 went back to the lease's credit. The lease now has ₹5,000 of credit.`,
    );
  });

  it('asks first, by what kind of payment it is', () => {
    const ask = (overrides: Parameters<typeof aPayment>[0]) =>
      reverseQuestion(aPayment(overrides), 'INV-1');
    expect(ask({ amountPaise: 1_900_000, creditedPaise: 400_000 })).toMatch(
      /₹15,000 is owed on INV-1 again, and the ₹4,000 of credit it made is taken back\./,
    );
    expect(ask({ method: 'DEPOSIT_ADJUSTMENT' })).toBe(
      '₹15,000 goes back into the deposit, and is owed on INV-1 again.',
    );
    expect(ask({ method: 'CREDIT' })).toMatch(/goes back to the lease's credit/);
  });
});

describe('paymentNotes', () => {
  it.each([
    [{}, []],
    [{ creditedPaise: 400_000 }, ['₹4,000 of it became credit.']],
    [
      { creditedPaise: 400_000, lateCapture: true },
      ['It came after its invoice had stopped waiting for it, so ₹4,000 became credit.'],
    ],
    [{ status: 'REVERSED', reversalReason: 'Bounced' }, ['Why: Bounced']],
    [{ status: 'FAILED', failureReason: 'Card declined' }, ['Card declined']],
    [{ status: 'FAILED', failureReason: 'x', captureProblem: 'Took ₹4,000' }, ['Took ₹4,000']],
    [
      { status: 'FAILED', captureProblem: 'Took ₹4,000', captureResolutionNote: 'By hand' },
      ['Took ₹4,000', 'Dealt with: By hand'],
    ],
  ] as const)('%j', (overrides, notes) => {
    expect(paymentNotes(aPayment(overrides))).toEqual(notes);
  });
});

describe('refunds through Razorpay, state by state', () => {
  const info = { failureReason: null, returnedAsCredit: false };

  it('says "sent back" only once Razorpay has', () => {
    const text = (state: 'REQUESTED' | 'PENDING' | 'PROCESSED') =>
      stateText({ ...info, state }, 'DEPOSIT');
    expect(text('REQUESTED')).toMatch(/hasn't confirmed it yet/);
    expect(text('PENDING')).toMatch(/up to 5 working days/);
    expect(text('PROCESSED')).toMatch(/has sent it back/);
  });

  it('failed: Razorpay`s reason, and where the money is now', () => {
    const failed = { ...info, state: 'FAILED', failureReason: 'Not enough balance' } as const;
    expect(stateText(failed, 'DEPOSIT')).toBe(
      "It wasn't sent: Not enough balance. The money is back in the deposit.",
    );
    expect(stateText(failed, 'CREDIT')).toMatch(/back in the lease's credit\.$/);
    expect(stateText(failed, 'CAPTURE_PROBLEM')).toMatch(/the problem is open again\.$/);
    expect(stateText({ ...failed, returnedAsCredit: true }, 'DEPOSIT')).toBe(
      "It wasn't sent: Not enough balance. The deposit had been settled by then, so the money is credit on the lease.",
    );
  });

  it.each([
    ['REQUESTED', true],
    ['PENDING', true],
    ['PROCESSED', false],
    ['FAILED', false],
  ] as const)('%s can be checked: %s', (state, unfinished) => {
    expect(isUnfinished({ state })).toBe(unfinished);
  });

  it('names the refund, and never says a failed one went out', () => {
    expect(refundText(aRazorpayRefund({ state: 'PENDING' }), 'DEPOSIT')).toMatch(
      /^Refund RFD-2026-000001 of ₹10,000 is pending\./,
    );
    expect(
      refundText(aRazorpayRefund({ number: null, state: 'FAILED' }), 'CAPTURE_PROBLEM'),
    ).toMatch(/^The refund of ₹10,000 failed\. It wasn't sent\./);
  });

  it('an answer that is not about this refund changes nothing', () => {
    expect(
      checkedRefundText({
        kind: 'CREDIT',
        razorpayRefund: aRazorpayRefund(),
        problem: 'Razorpay reports rfnd_2',
      }),
    ).toBe("Razorpay reports rfnd_2. Nothing was changed: look at it in Razorpay's dashboard.");
  });
});

it('a payment that failed gives the reason Razorpay gave', () => {
  const payment = aPendingDepositPayment({ failureReason: 'Card declined' });
  expect(checkedText({ payment, outcome: 'NOT_PAID', releasableAt: null }, null)).toMatch(
    /no longer in the way\. Reason: Card declined$/,
  );
});

it.each([
  ['PAID', 'has arrived.'],
  ['NOT_PAID', "wasn't made, so it's no longer in the way."],
  ['CAPTURE_PROBLEM', "reached Razorpay but couldn't be recorded: Invoice is void"],
] as const)('a checked payment: %s', (outcome, text) => {
  const payment = aPendingDepositPayment({ captureProblem: 'Invoice is void' });
  expect(checkedText({ payment, outcome, releasableAt: null }, null)).toBe(
    `Priya Sharma's payment of ₹10,000 on INV-2026-000002 ${text}`,
  );
});
