import { createHmac, timingSafeEqual } from 'node:crypto';

// Proof that a message came from Razorpay (piece 32a, ARCHITECTURE §4.4). Both checks are an
// HMAC: a hash of the message mixed with a secret only Razorpay and we know, so nobody else
// can compute it, and any change to the message changes it.
//
// Pure functions: the caller passes the secret. False for anything that doesn't match, never
// a throw, whatever the sender put in the signature.

function matches(message: string | Buffer, signature: string, secret: string): boolean {
  // Compared as hex text, not as the bytes it stands for: Buffer.from(…, 'hex') stops at the
  // first invalid character, so a good signature followed by "zz" would pass.
  const expected = Buffer.from(createHmac('sha256', secret).update(message).digest('hex'));
  const received = Buffer.from(signature);
  // === stops at the first different character, so its timing tells an attacker how much was
  // right. timingSafeEqual always reads everything, but throws on different lengths. Checking
  // the length first gives nothing away: it's always 64.
  return received.length === expected.length && timingSafeEqual(received, expected);
}

// What Checkout hands the tenant's browser after a payment, signed with the API key secret.
// `orderId` is the one WE stored, not the one the browser sends back: otherwise a valid
// signature from somebody's other order would be accepted for this payment.
export function verifyCheckoutSignature(
  {
    orderId,
    razorpayPaymentId,
    signature,
  }: { orderId: string; razorpayPaymentId: string; signature: string },
  keySecret: string,
): boolean {
  return matches(`${orderId}|${razorpayPaymentId}`, signature, keySecret);
}

// A webhook, signed with the webhook's own secret. `rawBody` is the exact bytes received:
// parsing the JSON and writing it again can change spacing or escapes, and so the hash.
export function verifyWebhookSignature(
  rawBody: Buffer,
  signature: string,
  webhookSecret: string,
): boolean {
  return matches(rawBody, signature, webhookSecret);
}
