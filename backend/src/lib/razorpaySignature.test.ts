import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyCheckoutSignature, verifyWebhookSignature } from './razorpaySignature.js';

// The example in Razorpay's own docs (Standard Checkout, integration steps), so the formula is
// checked against something we didn't compute ourselves.
const example = {
  orderId: 'order_IEIaMR65cu6nz3',
  razorpayPaymentId: 'pay_IH4NVgf4Dreq1l',
  signature: '0d4e745a1838664ad6c9c9902212a32d627d68e917290b0ad5f08ff4561bc50f',
};
const exampleSecret = 'EnLs21M47BllR3X8PSFtjtbd';

// Never right, and never a throw (timingSafeEqual throws on different lengths).
const broken: [string, (good: string) => string][] = [
  ['empty', () => ''],
  ['cut short', (good) => good.slice(0, -1)],
  ['followed by more', (good) => `${good}zz`],
  ['one character different', (good) => (good.startsWith('0') ? '1' : '0') + good.slice(1)],
  ['as long, but not ASCII', () => 'é'.repeat(64)],
  ['as many bytes, but not ASCII', () => 'é'.repeat(32)],
];

describe('verifyCheckoutSignature', () => {
  it('accepts the example in Razorpay`s docs', () => {
    expect(verifyCheckoutSignature(example, exampleSecret)).toBe(true);
  });

  it('refuses it for another order, another payment or another secret', () => {
    const verify = verifyCheckoutSignature;
    expect(verify({ ...example, orderId: 'order_other' }, exampleSecret)).toBe(false);
    expect(verify({ ...example, razorpayPaymentId: 'pay_other' }, exampleSecret)).toBe(false);
    expect(verify(example, 'another-secret')).toBe(false);
  });

  it.each(broken)('refuses a signature that is %s', (_, change) => {
    const signature = change(example.signature);
    expect(verifyCheckoutSignature({ ...example, signature }, exampleSecret)).toBe(false);
  });
});

describe('verifyWebhookSignature', () => {
  // Razorpay publishes no example for webhooks. A space and an escape that JSON.stringify
  // wouldn't write the same way.
  const body = Buffer.from('{"event": "payment.captured", "note": "\\u20b9500"}');
  const signature = createHmac('sha256', 'webhook-secret').update(body).digest('hex');

  it('accepts the exact bytes that were signed', () => {
    expect(verifyWebhookSignature(body, signature, 'webhook-secret')).toBe(true);
  });

  it('refuses the same JSON parsed and written again, other bytes, and another secret', () => {
    const rewritten = Buffer.from(JSON.stringify(JSON.parse(body.toString())));
    expect(verifyWebhookSignature(rewritten, signature, 'webhook-secret')).toBe(false);
    const other = Buffer.from(body.toString().replace('500', '900'));
    expect(verifyWebhookSignature(other, signature, 'webhook-secret')).toBe(false);
    expect(verifyWebhookSignature(body, signature, 'another-secret')).toBe(false);
  });

  it.each(broken)('refuses a signature that is %s', (_, change) => {
    expect(verifyWebhookSignature(body, change(signature), 'webhook-secret')).toBe(false);
  });
});
