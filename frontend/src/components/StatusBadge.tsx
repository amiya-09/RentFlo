import type {
  AccountStatus,
  DepositStatus,
  InvoiceStatus,
  LeaseStatus,
  PaymentStatus,
  RazorpayRefundState,
} from '@/api/statuses';
import { Badge } from '@/components/ui/badge';

// A status as a word and a colour. The same value can mean different things in different
// places (PENDING on a payment is "Awaiting payment", on a deposit "Not fully collected"), so
// the badge is told what the status belongs to: <StatusBadge kind="lease" status="NOTICE" />.
// The word carries the meaning; the colour only helps scanning a list.

type Tone = 'current' | 'waiting' | 'finished' | 'problem';

// shadcn's Badge variants, one per tone: filled for "in force", grey for "waiting on
// something", outlined for "over", red for "went wrong".
const VARIANT = {
  current: 'default',
  waiting: 'secondary',
  finished: 'outline',
  problem: 'destructive',
} as const;

interface BadgeStyle {
  label: string;
  tone: Tone;
}

// `satisfies` checks the object against the type without changing what TypeScript knows
// about it: each kind must list every status of its type (Record<LeaseStatus, …> needs all
// five keys), so a status added to statuses.ts is a type error here until it has a label.
const BADGES = {
  lease: {
    DRAFT: { label: 'Draft', tone: 'waiting' },
    ACTIVE: { label: 'Active', tone: 'current' },
    NOTICE: { label: 'On notice', tone: 'current' },
    ENDED: { label: 'Ended', tone: 'finished' },
    CANCELLED: { label: 'Cancelled', tone: 'finished' },
  },
  invoice: {
    ISSUED: { label: 'Unpaid', tone: 'waiting' },
    PARTIALLY_PAID: { label: 'Part paid', tone: 'waiting' },
    PAID: { label: 'Paid', tone: 'current' },
    VOID: { label: 'Void', tone: 'finished' },
    CLOSED: { label: 'Closed', tone: 'finished' },
  },
  payment: {
    PENDING: { label: 'Awaiting payment', tone: 'waiting' },
    SUCCEEDED: { label: 'Received', tone: 'current' },
    FAILED: { label: 'Failed', tone: 'problem' },
    REFUNDED: { label: 'Refunded', tone: 'finished' },
    REVERSED: { label: 'Reversed', tone: 'finished' },
  },
  deposit: {
    PENDING: { label: 'Not fully collected', tone: 'waiting' },
    HELD: { label: 'Held', tone: 'current' },
    IN_SETTLEMENT: { label: 'Being settled', tone: 'waiting' },
    SETTLED: { label: 'Settled', tone: 'finished' },
  },
  refund: {
    REQUESTED: { label: 'Requested', tone: 'waiting' },
    PENDING: { label: 'With Razorpay', tone: 'waiting' },
    PROCESSED: { label: 'Refunded', tone: 'current' },
    FAILED: { label: 'Failed', tone: 'problem' },
  },
  // A tenant's login.
  account: {
    DISABLED: { label: 'Login off', tone: 'problem' },
    ACTIVE: { label: 'Can log in', tone: 'current' },
    INVITE_PENDING: { label: 'Invited', tone: 'waiting' },
    INVITE_EXPIRED: { label: 'Invite expired', tone: 'problem' },
    NO_INVITE: { label: 'Not invited', tone: 'finished' },
  },
} satisfies {
  lease: Record<LeaseStatus, BadgeStyle>;
  invoice: Record<InvoiceStatus, BadgeStyle>;
  payment: Record<PaymentStatus, BadgeStyle>;
  deposit: Record<DepositStatus, BadgeStyle>;
  refund: Record<RazorpayRefundState, BadgeStyle>;
  account: Record<AccountStatus, BadgeStyle>;
};

// A discriminated union of props: `kind` decides which statuses `status` may be, so
// <StatusBadge kind="deposit" status="PAID" /> is a type error.
export type StatusBadgeProps =
  | { kind: 'lease'; status: LeaseStatus }
  | { kind: 'invoice'; status: InvoiceStatus }
  | { kind: 'payment'; status: PaymentStatus }
  | { kind: 'deposit'; status: DepositStatus }
  | { kind: 'refund'; status: RazorpayRefundState }
  | { kind: 'account'; status: AccountStatus };

// Each branch narrows `props`, so TypeScript knows which table `status` indexes. (One
// `BADGES[props.kind][props.status]` can't be checked: TypeScript doesn't track that the two
// came from the same branch of the union.)
function styleOf(props: StatusBadgeProps): BadgeStyle {
  switch (props.kind) {
    case 'lease':
      return BADGES.lease[props.status];
    case 'invoice':
      return BADGES.invoice[props.status];
    case 'payment':
      return BADGES.payment[props.status];
    case 'deposit':
      return BADGES.deposit[props.status];
    case 'refund':
      return BADGES.refund[props.status];
    case 'account':
      return BADGES.account[props.status];
  }
}

export function StatusBadge(props: StatusBadgeProps) {
  const { label, tone } = styleOf(props);
  return <Badge variant={VARIANT[tone]}>{label}</Badge>;
}
