import type { Prisma } from '../../../generated/prisma/client.js';
import type { RazorpayRefundState } from '../../../generated/prisma/enums.js';

// Where Razorpay stands with a refund, on the statement rows that show it (piece 38c): the
// Owner's deposit and credit statements, and, in fewer words, the tenant portal's.

export const UNFINISHED_STATES = ['REQUESTED', 'PENDING'] as const satisfies RazorpayRefundState[];

export function isUnfinished(state: RazorpayRefundState): boolean {
  return UNFINISHED_STATES.some((unfinished) => unfinished === state);
}

export const razorpayInfoSelect = {
  id: true,
  state: true,
  razorpayRefundId: true,
  failureReason: true,
  returnCreditTransactionId: true,
} satisfies Prisma.RazorpayRefundSelect;

type RazorpayInfoRow = Prisma.RazorpayRefundGetPayload<{ select: typeof razorpayInfoSelect }>;

// The Owner's view. `id` is for POST /razorpay-refunds/:id/check.
export interface RazorpayRefundInfo {
  id: string;
  state: RazorpayRefundState;
  razorpayRefundId: string | null; // rfnd_…, to find it in Razorpay's dashboard
  failureReason: string | null;
  returnedAsCredit: boolean; // failed after its deposit was SETTLED: the money is lease credit
}

export function toRazorpayInfo(row: RazorpayInfoRow): RazorpayRefundInfo {
  return {
    id: row.id,
    state: row.state,
    razorpayRefundId: row.razorpayRefundId,
    failureReason: row.failureReason,
    returnedAsCredit: row.returnCreditTransactionId !== null,
  };
}

// The tenant's view: no ids of Razorpay's (piece 37's rule) and no reason, only how far it got.
// ON_ITS_WAY until Razorpay has sent it; FAILED means it was undone.
export type TenantRefundState = 'ON_ITS_WAY' | 'SENT' | 'FAILED';

export function tenantStateOf(state: RazorpayRefundState): TenantRefundState {
  if (state === 'PROCESSED') {
    return 'SENT';
  }
  return state === 'FAILED' ? 'FAILED' : 'ON_ITS_WAY';
}
