import {
  fetchMyPayment,
  verifyCheckout,
  type CheckoutProof,
  type MyPaymentListItem,
} from '@/api/myPayments';
import { ApiError } from './api';
import { isGatewayTrouble, isServerBusy, isUnsure } from './forms';

// After Razorpay's window says "paid": ask our server until it knows. The window's word isn't
// enough, and losing our server's answer must never look like a payment that didn't work.

export interface PaidInWindow {
  paymentId: string;
  invoiceId: string;
  invoiceNumber: string;
  amountPaise: number;
  proof: CheckoutProof;
}

export type ConfirmStage =
  | 'CONFIRMING' // our server is looking, or waits for Razorpay
  | 'UNREACHED'; // our server didn't answer; asked again by itself

export type ConfirmResult =
  | { kind: 'PAID'; payment: MyPaymentListItem }
  | { kind: 'NEEDS_CHECK' }
  | { kind: 'NOT_COMPLETED'; reason: string | null }
  | { kind: 'REFUSED'; text: string }; // the API's own words

const RETRY_SECONDS = [3, 5, 10, 20, 30]; // after no answer; then every 30
export const LOOK_EVERY_MS = 4_000;
const LOOKS_BEFORE_SLOWING = 15;
const LOOK_SLOWLY_MS = 20_000;

// Resolves once it's certain. Rejects only when it was aborted, or the session is over.
export async function confirmPayment(
  { paymentId, proof }: PaidInWindow,
  onStage: (stage: ConfirmStage) => void,
  signal: AbortSignal,
): Promise<ConfirmResult> {
  // Sending `verify` again is safe: it only makes our server look.
  for (let tries = 0; ; tries++) {
    try {
      const { outcome, payment } = await verifyCheckout(paymentId, proof, signal);
      if (outcome === 'PAID') {
        return { kind: 'PAID', payment };
      }
      if (outcome === 'NEEDS_CHECK') {
        return { kind: 'NEEDS_CHECK' };
      }
      onStage('CONFIRMING');
      return await watchPayment(paymentId, signal);
    } catch (err) {
      if (!isPassing(err)) {
        return refusal(err);
      }
      onStage('UNREACHED');
      const asked = err instanceof ApiError ? err.retryAfterSeconds : undefined;
      await sleep((asked ?? RETRY_SECONDS[tries] ?? 30) * 1000, signal);
    }
  }
}

// Looks at the payment until it's no longer PENDING. Razorpay's message, or our own question to
// them every half hour at the latest, settles it.
async function watchPayment(paymentId: string, signal: AbortSignal): Promise<ConfirmResult> {
  for (let looks = 1; ; looks++) {
    await sleep(looks <= LOOKS_BEFORE_SLOWING ? LOOK_EVERY_MS : LOOK_SLOWLY_MS, signal);
    let payment: MyPaymentListItem;
    try {
      payment = await fetchMyPayment(paymentId, signal);
    } catch (err) {
      if (isPassing(err)) {
        continue; // nothing learned; look again
      }
      return refusal(err);
    }
    switch (payment.status) {
      case 'PENDING':
        break;
      case 'FAILED':
        return { kind: 'NOT_COMPLETED', reason: payment.failureReason };
      case 'NEEDS_CHECK':
        return { kind: 'NEEDS_CHECK' };
      default:
        return { kind: 'PAID', payment }; // it arrived, whatever became of it since
    }
  }
}

// No clear answer, or "later": the payment itself is as it was.
function isPassing(err: unknown): boolean {
  return (
    isUnsure(err) ||
    isServerBusy(err) ||
    isGatewayTrouble(err) ||
    (err instanceof ApiError && err.status === 429)
  );
}

// A clear "no" from the API, in its words. Anything else, such as a session that is over, is for
// the caller.
function refusal(err: unknown): ConfirmResult {
  if (err instanceof ApiError && err.status !== 401) {
    return { kind: 'REFUSED', text: err.message };
  }
  throw err;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}
