import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  InvoiceStatus,
  InvoiceType,
  LeaseStatus,
  PaymentMethod,
  PaymentStatus,
} from '../../../generated/prisma/enums.js';
import { toDateOnly } from '../../lib/dates.js';
import { flatSelect } from '../leases/leases.views.js';
import { isReversibleMethod } from './payments.rules.js';

// A payment as the API shows it: on its invoice's page (PaymentView), and in lists, where
// each row also says which invoice, lease and flat it's for, so the UI never fetches per row.

export const paymentSelect = {
  id: true,
  method: true,
  status: true,
  amountPaise: true,
  appliedPaise: true,
  paidOn: true,
  receiptNumber: true,
  reference: true,
  reversedAt: true,
  reversalReason: true,
  failureReason: true,
  captureProblem: true,
  createdAt: true,
  paidBy: { select: { id: true, user: { select: { name: true } } } },
  // The deposit a deduction or a collection touched, to know whether it can still be undone.
  // Not shown.
  depositTransactions: {
    where: { type: { in: ['DEDUCTION', 'COLLECTION'] } },
    select: { type: true, deposit: { select: { status: true } } },
  },
  // A deposit invoice CLOSED by a deposit change keeps its payments (piece 28e). Not shown.
  invoice: { select: { status: true } },
} satisfies Prisma.PaymentSelect;

export const paymentListSelect = {
  ...paymentSelect,
  invoice: {
    select: {
      id: true,
      number: true,
      type: true,
      status: true,
      lease: { select: { id: true, status: true, flat: flatSelect } },
    },
  },
} satisfies Prisma.PaymentSelect;

type PaymentRow = Prisma.PaymentGetPayload<{ select: typeof paymentSelect }>;
type PaymentListRow = Prisma.PaymentGetPayload<{ select: typeof paymentListSelect }>;

// What the Owner can do to the payment, so the UI shows the right buttons. By method and status,
// plus, for a deduction, its deposit still being settled. Spent credit or an archived member
// shows up as a 409 on the click.
export type PaymentAction = 'REVERSE';

export interface PaymentView {
  id: string;
  method: PaymentMethod;
  status: PaymentStatus;
  amountPaise: number; // the money received
  appliedPaise: number; // what its invoice took
  creditedPaise: number; // the rest, which became lease credit
  paidOn: string | null; // YYYY-MM-DD, the day it arrived; null until it has
  receiptNumber: string | null; // null on internal and unfinished payments
  reference: string | null;
  payer: { id: string; name: string } | null; // null on internal payments
  reversedAt: Date | null;
  reversalReason: string | null;
  failureReason: string | null; // an online payment that didn't go through: why
  // Razorpay captured money that doesn't match this payment, so none of it was applied. The
  // Owner checks it in the Razorpay dashboard. Owner only: the portal must not show it.
  captureProblem: string | null;
  allowedActions: PaymentAction[];
  createdAt: Date;
}

export interface PaymentListItem extends PaymentView {
  invoice: { id: string; number: string; type: InvoiceType; status: InvoiceStatus };
  lease: { id: string; status: LeaseStatus };
  flat: { id: string; number: string };
  floor: { id: string; number: number; label: string | null };
  building: { id: string; name: string };
}

// A deduction only while its deposit is being settled; a deposit collection until the deposit
// is SETTLED, which is final (piece 27d), and not once a deposit change has CLOSED its invoice
// on a live lease (piece 28e). Money a change released from the deposit shows up as a 409 on
// the click, as spent credit does.
function reversible(row: PaymentRow): boolean {
  if (row.status !== 'SUCCEEDED' || !isReversibleMethod(row.method)) {
    return false;
  }
  const touched = row.depositTransactions[0];
  if (row.method === 'DEPOSIT_ADJUSTMENT') {
    return touched?.deposit.status === 'IN_SETTLEMENT';
  }
  if (touched?.type !== 'COLLECTION') {
    return true;
  }
  const { status } = touched.deposit;
  const closedByChange = row.invoice.status === 'CLOSED' && status !== 'IN_SETTLEMENT';
  return status !== 'SETTLED' && !closedByChange;
}

export function toPaymentView(row: PaymentRow): PaymentView {
  const arrived = row.status !== 'PENDING' && row.status !== 'FAILED';
  return {
    id: row.id,
    method: row.method,
    status: row.status,
    amountPaise: row.amountPaise,
    appliedPaise: row.appliedPaise,
    // An order in progress has applied nothing yet, but none of it is credit either.
    creditedPaise: arrived ? row.amountPaise - row.appliedPaise : 0,
    paidOn: row.paidOn === null ? null : toDateOnly(row.paidOn),
    receiptNumber: row.receiptNumber,
    reference: row.reference,
    payer: row.paidBy === null ? null : { id: row.paidBy.id, name: row.paidBy.user.name },
    reversedAt: row.reversedAt,
    reversalReason: row.reversalReason,
    failureReason: row.failureReason,
    captureProblem: row.captureProblem,
    allowedActions: reversible(row) ? ['REVERSE'] : [],
    createdAt: row.createdAt,
  };
}

export function toPaymentListItem(row: PaymentListRow): PaymentListItem {
  const { lease, ...invoice } = row.invoice;
  const { flat } = lease;
  return {
    ...toPaymentView(row),
    invoice,
    lease: { id: lease.id, status: lease.status },
    flat: { id: flat.id, number: flat.number },
    floor: { id: flat.floor.id, number: flat.floor.number, label: flat.floor.label },
    building: { id: flat.floor.building.id, name: flat.floor.building.name },
  };
}
