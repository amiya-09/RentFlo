import type { Prisma, WebhookEvent } from '../../../generated/prisma/client.js';
import type { PaymentStatus } from '../../../generated/prisma/enums.js';
import { AppError, notFound } from '../../lib/AppError.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { isRecord } from '../../lib/validation.js';
import type { ListWebhookEventsQuery, ResolveWebhookEventBody } from './webhookEvents.schemas.js';

// The messages Razorpay sent us, for the Owner (group H). The webhook stores an error when
// somebody should look into a message (a refund made in Razorpay's dashboard, a payment captured
// twice); before this, only the server's log said so. Resolving is a note to oneself: it changes
// nothing in the books. The event row itself says who, when and what, so there's no audit row.

export interface WebhookEventItem {
  id: string;
  eventType: string; // "payment.captured"
  receivedAt: Date;
  processedAt: Date | null; // null: nothing was done with it
  error: string | null;
  // Razorpay's own ids, to look the thing up in its dashboard.
  razorpay: { orderId: string | null; paymentId: string | null; refundId: string | null };
  // Our payment it's about, when there is one.
  payment: {
    id: string;
    status: PaymentStatus;
    invoice: { id: string; number: string };
    leaseId: string;
  } | null;
  resolved: { at: Date; by: { id: string; name: string } | null; note: string } | null;
  allowedActions: 'RESOLVE'[];
}

export function webhookEventWhere({
  open,
}: Pick<ListWebhookEventsQuery, 'open'>): Prisma.WebhookEventWhereInput {
  const isOpen: Prisma.WebhookEventWhereInput = { error: { not: null }, resolvedAt: null };
  if (open === undefined) return {};
  return open ? isOpen : { NOT: isOpen };
}

// A text field of the stored message: payload.payment.order_id, say.
function idIn(payload: Prisma.JsonValue, entity: string, field: string): string | null {
  const part = isRecord(payload) ? payload[entity] : undefined;
  const value = isRecord(part) ? part[field] : undefined;
  return typeof value === 'string' ? value : null;
}

function razorpayIds({ payload }: WebhookEvent): WebhookEventItem['razorpay'] {
  return {
    orderId: idIn(payload, 'payment', 'order_id') ?? idIn(payload, 'order', 'id'),
    paymentId: idIn(payload, 'payment', 'id') ?? idIn(payload, 'refund', 'payment_id'),
    refundId: idIn(payload, 'refund', 'id'),
  };
}

const present = (ids: (string | null)[]): string[] => ids.filter((id) => id !== null);

// Our payments and the names, in two queries for the whole page.
async function toItems(events: WebhookEvent[]): Promise<WebhookEventItem[]> {
  const ids = events.map(razorpayIds);
  const orderIds = present(ids.map(({ orderId }) => orderId));
  const paymentIds = present(ids.map(({ paymentId }) => paymentId));
  const [payments, users] = await Promise.all([
    prisma.payment.findMany({
      where: {
        OR: [{ razorpayOrderId: { in: orderIds } }, { razorpayPaymentId: { in: paymentIds } }],
      },
      select: {
        id: true,
        status: true,
        razorpayOrderId: true,
        razorpayPaymentId: true,
        invoice: { select: { id: true, number: true, leaseId: true } },
      },
    }),
    prisma.user.findMany({
      where: { id: { in: present(events.map((event) => event.resolvedByUserId)) } },
      select: { id: true, name: true },
    }),
  ]);
  return events.map((event) => {
    const razorpay = razorpayIds(event);
    // By the order first: a second payment on the same order still belongs to our payment.
    const payment =
      payments.find((p) => razorpay.orderId !== null && p.razorpayOrderId === razorpay.orderId) ??
      payments.find(
        (p) => razorpay.paymentId !== null && p.razorpayPaymentId === razorpay.paymentId,
      );
    const { resolvedAt, resolutionNote: note } = event;
    const by = users.find((user) => user.id === event.resolvedByUserId) ?? null;
    return {
      id: event.id,
      eventType: event.eventType,
      receivedAt: event.receivedAt,
      processedAt: event.processedAt,
      error: event.error,
      razorpay,
      payment:
        payment === undefined
          ? null
          : {
              id: payment.id,
              status: payment.status,
              invoice: { id: payment.invoice.id, number: payment.invoice.number },
              leaseId: payment.invoice.leaseId,
            },
      resolved: resolvedAt === null || note === null ? null : { at: resolvedAt, by, note },
      allowedActions: event.error !== null && resolvedAt === null ? ['RESOLVE'] : [],
    };
  });
}

// Newest first.
export async function listWebhookEvents({
  limit,
  cursor,
  ...filters
}: ListWebhookEventsQuery): Promise<Page<WebhookEventItem>> {
  const rows = await prisma.webhookEvent.findMany({
    where: { AND: [webhookEventWhere(filters), pageWhere(cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: limit + 1,
  });
  const page = toPage(rows, limit);
  return { items: await toItems(page.items), nextCursor: page.nextCursor };
}

// One conditional update, so of two clicks at the same moment one resolves it and the other is
// told it's done.
export async function resolveWebhookEvent(
  id: string,
  { note }: ResolveWebhookEventBody,
  claims: AccessTokenClaims,
): Promise<WebhookEventItem> {
  const { count } = await prisma.webhookEvent.updateMany({
    where: { id, ...webhookEventWhere({ open: true }) },
    data: { resolvedAt: new Date(), resolvedByUserId: claims.userId, resolutionNote: note },
  });
  const event = await prisma.webhookEvent.findUnique({ where: { id } });
  if (event === null) {
    throw notFound('Webhook event');
  }
  if (count === 0) {
    throw new AppError(
      409,
      event.error === null
        ? 'This message had no problem, so there is nothing to resolve.'
        : 'This message has already been dealt with. Reload to see the note.',
      'INVALID_STATUS',
    );
  }
  const [item] = await toItems([event]);
  if (item === undefined) {
    throw new Error('toItems returned nothing for one event');
  }
  return item;
}
