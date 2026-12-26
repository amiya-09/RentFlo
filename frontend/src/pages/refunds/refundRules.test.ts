import { describe, expect, it } from 'vitest';
import { aPayment, aRazorpayRefund, TENANT_ID } from '@/test/fixtures';
import { askedText, refundBody, refundSchema, type RefundInputs } from './refundRules';

const source = aPayment({ id: 'p1', method: 'RAZORPAY', refundablePaise: 400_000 });
const limits = { duePaise: 1_000_000, sources: [source], today: '2026-12-26' };
const typed: RefundInputs = {
  method: 'UPI',
  amountPaise: '5,000.50',
  payeeTenantId: TENANT_ID,
  paidOn: '2026-12-26',
  reference: ' UTR1 ',
  sourcePaymentId: '',
};
function check(changes: Partial<RefundInputs>) {
  const values = { ...typed, ...changes };
  const parsed = refundSchema(values, limits).safeParse(values);
  return parsed.success
    ? { body: refundBody(parsed.data, 'r1') }
    : { errors: parsed.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`) };
}

describe('the body of a refund', () => {
  it('paid by hand: paise, who, when and the UTR, and never a source payment', () => {
    expect(check({ sourcePaymentId: 'p1' }).body).toEqual({
      requestId: 'r1',
      amountPaise: 500_050,
      method: 'UPI',
      payeeTenantId: TENANT_ID,
      paidOn: '2026-12-26',
      reference: 'UTR1',
    });
  });

  it('cash without a reference leaves it out', () => {
    expect(check({ method: 'CASH', reference: ' ' }).body).toEqual({
      requestId: 'r1',
      amountPaise: 500_050,
      method: 'CASH',
      payeeTenantId: TENANT_ID,
      paidOn: '2026-12-26',
    });
  });

  it('through Razorpay: the payment it goes back through, and nothing typed for the other way', () => {
    expect(
      check({ method: 'RAZORPAY', amountPaise: '4000', sourcePaymentId: 'p1', paidOn: '' }).body,
    ).toEqual({ requestId: 'r1', amountPaise: 400_000, method: 'RAZORPAY', sourcePaymentId: 'p1' });
  });
});

describe('what a refund may be', () => {
  it('up to all of it, and not a paisa more', () => {
    expect(check({ amountPaise: '10000' }).errors).toBeUndefined();
    expect(check({ amountPaise: '10000.01' }).errors).toEqual([
      'amountPaise: At most ₹10,000 can be refunded.',
    ]);
    expect(check({ amountPaise: '0' }).errors).toHaveLength(1);
    expect(check({ amountPaise: '1.005' }).errors).toHaveLength(1);
  });

  it('through Razorpay, also no more than the payment has left', () => {
    const online = { method: 'RAZORPAY', sourcePaymentId: 'p1' } as const;
    expect(check({ ...online, amountPaise: '4000.01' }).errors).toEqual([
      'amountPaise: At most ₹4,000 can still go back through this payment.',
    ]);
    expect(check({ ...online, amountPaise: '10000.01' }).errors).toEqual([
      'amountPaise: At most ₹10,000 can be refunded.',
    ]);
    // Chosen, then changed to UPI: the payment's limit no longer counts.
    expect(check({ sourcePaymentId: 'p1', amountPaise: '4000.01' }).errors).toBeUndefined();
  });

  it('asks for a UTR unless it was cash, a payee, and a day that has come', () => {
    expect(
      check({ reference: '', payeeTenantId: '', paidOn: '2026-12-27' }).errors?.toSorted(),
    ).toEqual([
      "paidOn: That day hasn't come yet.",
      'payeeTenantId: Choose who got the money.',
      'reference: Enter the UTR, so the tenants can match it to their bank statement.',
    ]);
    expect(check({ method: 'BANK_TRANSFER', reference: '' }).errors).toHaveLength(1);
    expect(check({ method: 'RAZORPAY', amountPaise: '1' }).errors).toEqual([
      'sourcePaymentId: Choose a payment.',
    ]);
  });
});

describe('what it says afterwards', () => {
  const asked = (changes = {}) => ({
    created: true,
    razorpayRefund: null,
    warnings: [],
    ...changes,
  });
  const body = { amountPaise: 500_050, method: 'UPI' } as const;

  it('by hand', () => {
    expect(askedText(asked(), body, 'Priya Sharma', 'DEPOSIT')).toBe(
      'Recorded the refund of ₹5,000.50 to Priya Sharma by UPI.',
    );
    expect(askedText(asked({ created: false }), body, 'Priya Sharma', 'DEPOSIT')).toBe(
      'This refund had been asked for already, so nothing was sent or recorded twice.',
    );
  });

  it.each([
    ['REQUESTED', /is requested\. Recorded here/],
    ['PENDING', /is pending\. Razorpay is sending it/],
    ['PROCESSED', /is processed\. Razorpay has sent it back/],
    ['FAILED', /failed\. It wasn't sent.*back in the deposit/],
  ] as const)('through Razorpay, %s', (state, text) => {
    const razorpayRefund = aRazorpayRefund({ state });
    const said = askedText(asked({ razorpayRefund }), body, 'Priya Sharma', 'DEPOSIT');
    expect(said).toMatch(text);
    expect(said).not.toMatch(/already|Recorded the refund/);
  });

  it('through Razorpay, asked twice: says so, and where the first one stands', () => {
    const razorpayRefund = aRazorpayRefund({ state: 'PENDING' });
    expect(
      askedText(asked({ created: false, razorpayRefund }), body, 'Priya Sharma', 'CREDIT'),
    ).toMatch(/^This refund had been asked for already.*is pending/);
  });
});
