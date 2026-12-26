import { z } from 'zod';
import type { PaymentListItem } from '@/api/payments';
import {
  REFUND_METHOD_LABEL,
  REFUND_METHODS,
  type AskedRefund,
  type RefundBody,
  type RefundKind,
} from '@/api/refunds';
import { isoDateSchema, optionalTextSchema, rupeesSchema } from '@/lib/forms';
import { formatPaise } from '@/lib/money';
import { refundText } from './refundText';

// The rules of a refund (of a deposit, or of credit), for the form.

export interface RefundInputs {
  method: (typeof REFUND_METHODS)[number];
  amountPaise: string;
  payeeTenantId: string; // paid by hand
  paidOn: string;
  reference: string;
  sourcePaymentId: string; // through Razorpay
}

export interface RefundLimits {
  duePaise: number; // the most that can be given back
  sources: readonly PaymentListItem[]; // the online payments it can go back through
  today: string;
}

// The schema for what's typed now. Two kinds of refund share the form, and each asks for its own
// fields only: a payee, a day and a UTR when the Owner has paid it, an online payment when
// Razorpay sends it. The fields that aren't shown aren't checked.
export function refundSchema(
  { method, sourcePaymentId }: Pick<RefundInputs, 'method' | 'sourcePaymentId'>,
  { duePaise, sources, today }: RefundLimits,
) {
  const online = method === 'RAZORPAY';
  const source = online ? sources.find(({ id }) => id === sourcePaymentId) : undefined;
  const roomPaise = source?.refundablePaise ?? duePaise;
  const reference = optionalTextSchema(100);
  return z.object({
    method: z.enum(REFUND_METHODS),
    amountPaise: rupeesSchema()
      .refine((paise) => paise <= duePaise, {
        error: `At most ${formatPaise(duePaise)} can be refunded.`,
        abort: true,
      })
      .refine((paise) => paise <= roomPaise, {
        error: `At most ${formatPaise(roomPaise)} can still go back through this payment.`,
      }),
    payeeTenantId: online ? z.string() : z.string().min(1, 'Choose who got the money.'),
    paidOn: online
      ? z.string()
      : isoDateSchema('Enter the day you paid it.').refine((day) => day <= today, {
          error: "That day hasn't come yet.",
        }),
    reference:
      online || method === 'CASH'
        ? reference
        : reference.refine((text) => text !== null, {
            error: 'Enter the UTR, so the tenants can match it to their bank statement.',
          }),
    sourcePaymentId: online ? z.string().min(1, 'Choose a payment.') : z.string(),
  });
}

export type RefundValues = z.output<ReturnType<typeof refundSchema>>;

// The API takes one body or the other, and refuses any field of the wrong one.
export function refundBody(values: RefundValues, requestId: string): RefundBody {
  const { method, amountPaise, payeeTenantId, paidOn, reference, sourcePaymentId } = values;
  if (method === 'RAZORPAY') {
    return { requestId, amountPaise, method, sourcePaymentId };
  }
  return {
    requestId,
    amountPaise,
    method,
    payeeTenantId,
    paidOn,
    ...(reference === null ? {} : { reference }),
  };
}

// After it: what was recorded, or what Razorpay says. Never "refunded" for one that isn't.
export function askedText(
  { created, razorpayRefund }: AskedRefund,
  { amountPaise, method }: Pick<RefundBody, 'amountPaise' | 'method'>,
  payee: string,
  kind: RefundKind,
): string {
  const again = 'This refund had been asked for already, so nothing was sent or recorded twice.';
  if (razorpayRefund !== null) {
    return `${created ? '' : `${again} `}${refundText(razorpayRefund, kind)}`;
  }
  return created
    ? `Recorded the refund of ${formatPaise(amountPaise)} to ${payee} by ${REFUND_METHOD_LABEL[method]}.`
    : again;
}
