import type {
  CheckedRefund,
  RazorpayRefundInfo,
  RazorpayRefundView,
  RefundKind,
} from '@/api/refunds';
import { formatPaise } from '@/lib/money';

// Sentences about refunds through Razorpay, one per state. "Refunded" is said only once Razorpay
// says so (PROCESSED): until then the money is on its way, and after FAILED it's back.

export function isUnfinished({ state }: Pick<RazorpayRefundInfo, 'state'>): boolean {
  return state === 'REQUESTED' || state === 'PENDING';
}

// Where the money of a refund that failed is now.
const BACK_IN: Record<RefundKind, string> = {
  DEPOSIT: 'The money is back in the deposit.',
  CREDIT: "The money is back in the lease's credit.",
  CAPTURE_PROBLEM: 'Razorpay still has the money, and the problem is open again.',
};

// What a state means, beside its badge.
export function stateText(
  refund: Pick<RazorpayRefundInfo, 'state' | 'failureReason' | 'returnedAsCredit'>,
  kind: RefundKind,
): string {
  switch (refund.state) {
    case 'REQUESTED':
      return "Recorded here, but Razorpay hasn't confirmed it yet. The app keeps asking.";
    case 'PENDING':
      return 'Razorpay is sending it. It can take up to 5 working days.';
    case 'PROCESSED':
      return 'Razorpay has sent it back the way it was paid.';
    case 'FAILED':
      return [
        `It wasn't sent${refund.failureReason === null ? '.' : `: ${withFullStop(refund.failureReason)}`}`,
        refund.returnedAsCredit
          ? 'The deposit had been settled by then, so the money is credit on the lease.'
          : BACK_IN[kind],
      ].join(' ');
  }
}

// Razorpay's descriptions don't always end in a full stop.
function withFullStop(text: string): string {
  return /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
}

const nameOf = ({ number, amountPaise }: RazorpayRefundView) =>
  number === null
    ? `The refund of ${formatPaise(amountPaise)}`
    : `Refund ${number} of ${formatPaise(amountPaise)}`;

const STATE_WORD: Record<RazorpayRefundView['state'], string> = {
  REQUESTED: 'is requested',
  PENDING: 'is pending',
  PROCESSED: 'is processed',
  FAILED: 'failed',
};

// After asking for a refund, or checking one.
export function refundText(refund: RazorpayRefundView, kind: RefundKind): string {
  return `${nameOf(refund)} ${STATE_WORD[refund.state]}. ${stateText(refund, kind)}`;
}

export function checkedRefundText({ kind, razorpayRefund, problem }: CheckedRefund): string {
  return problem === null
    ? refundText(razorpayRefund, kind)
    : `${withFullStop(problem)} Nothing was changed: look at it in Razorpay's dashboard.`;
}
