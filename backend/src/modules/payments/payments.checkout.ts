import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../../generated/prisma/client.js';
import { razorpayEnv } from '../../config/razorpayEnv.js';
import {
  AppError,
  atField,
  GatewayError,
  GatewayPausedError,
  notFound,
  PaymentRefusedError,
  validationFailed,
} from '../../lib/AppError.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { shortDayLabel, todayIn } from '../../lib/dates.js';
import { joinList } from '../../lib/joinList.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { formatRupees } from '../../lib/money.js';
import { prisma } from '../../lib/prisma.js';
import { razorpay } from '../../lib/razorpay.js';
import { razorpayBreaker } from '../../lib/razorpayBreaker.js';
import { lockTenantsForShare } from '../../lib/tenantLocks.js';
import type { Actor } from '../invoices/invoices.issue.js';
import { availableToPay, isOver, pendingOfOthers } from '../invoices/invoices.rules.js';
import { lockLeaseForUpdate } from '../leases/leases.locks.js';
import { checkCheckoutLimit } from './checkoutRateLimit.js';
import { readForCheckout, type CheckoutInvoice } from './payments.checkout.reads.js';
import {
  CHECKOUT_MINUTES,
  hasOpenCaptureProblem,
  MIN_ONLINE_PAYMENT_PAISE,
} from './payments.rules.js';
import type { StartCheckoutBody } from './payments.schemas.js';
import { syncOrder } from './payments.sync.js';

// POST /me/invoices/:id/pay (piece 35a; ARCHITECTURE §2.7, §3.3): a tenant starts paying an
// invoice online. We create an order at Razorpay and a PENDING payment, which reserves its
// amount on the invoice. Razorpay's window then takes the money, and the webhook, the poll or
// the browser tells us (applyCapturedPayment).
//
//   1. Check, without locks.   2. Rate limit.   3. My earlier order on this invoice, if any.
//   4. Check again, then create the order at Razorpay, with no transaction open.
//   5. In one transaction: my Tenant, the Lease, the same check, then the payment.
//
// The order comes before the payment, so no lock is held while Razorpay answers and every
// PENDING payment has its order id. If step 5 refuses, nobody ever gets that order's id, so
// nobody can pay it.
//
// A tenant has at most one PENDING payment per invoice.

// An older order isn't handed out again with less than this left: too short to finish paying.
const REUSE_MINUTES_LEFT = 10;

export interface Checkout {
  created: boolean; // false: the order this tenant already had for this amount
  paymentId: string;
  // What Razorpay's window needs. The key id is public; the secret never leaves the server.
  orderId: string;
  keyId: string;
  amountPaise: number;
  currency: 'INR';
  businessName: string;
  invoiceNumber: string;
  payer: { name: string; email: string; phone: string | null };
  expiresAt: Date; // CHECKOUT_MINUTES after the order
  timeoutSeconds: number; // the same as seconds from now, so the tenant's clock doesn't matter
}

type PaymentOnInvoice = CheckoutInvoice['payments'][number];

function expiryOf(payment: { createdAt: Date }): Date {
  return new Date(payment.createdAt.getTime() + CHECKOUT_MINUTES * 60_000);
}

// Why this amount can't be paid, or null when it can. `others` are the roommates' payments in
// progress, already taken off `availablePaise`. The body's own minimum (₹1) has been checked.
export function amountProblem(
  amountPaise: number,
  availablePaise: number,
  invoiceNumber: string,
  others: { amountPaise: number; name: string }[],
): string | null {
  const beingPaid = joinList(
    others.map((other) => `${formatRupees(other.amountPaise)} is being paid by ${other.name}`),
  );
  if (availablePaise < MIN_ONLINE_PAYMENT_PAISE) {
    return others.length > 0
      ? `Nothing more can be paid on ${invoiceNumber} right now: ${beingPaid}.`
      : `Only ${formatRupees(availablePaise)} is left on ${invoiceNumber}, and the least you can pay online is ₹1. Ask the Owner how to pay it.`;
  }
  if (amountPaise > availablePaise) {
    const most = `You can pay at most ${formatRupees(availablePaise)} now`;
    return others.length > 0 ? `${most}: ${beingPaid}.` : `${most}.`;
  }
  const restPaise = availablePaise - amountPaise;
  if (restPaise > 0 && restPaise < MIN_ONLINE_PAYMENT_PAISE) {
    const part = availablePaise - MIN_ONLINE_PAYMENT_PAISE; // leaves exactly ₹1
    const orPart = part >= MIN_ONLINE_PAYMENT_PAISE ? `, or at most ${formatRupees(part)}` : '';
    return `Pay all ${formatRupees(availablePaise)}${orPart}: less than ₹1 can't be paid online later.`;
  }
  return null;
}

// Paying again while the Owner still has to look at an earlier payment may mean paying twice,
// so the tenant is asked first (decided 2026-12-19). Roommates too: it's the same bill.
async function needsCheckError(
  db: Prisma.TransactionClient,
  flagged: PaymentOnInvoice[],
): Promise<AppError> {
  const { timezone } = await readBillingSettings(db);
  const payments = flagged.map(({ amountPaise, paidBy, createdAt }) => {
    const day = shortDayLabel(todayIn(timezone, createdAt)); // the Owner's day
    return `${formatRupees(amountPaise)} by ${paidBy!.user.name} on ${day}`; // online, so it has a payer
  });
  return new AppError(
    409,
    payments.length === 1
      ? `A payment of ${payments[0]} is waiting for the Owner to check it. Paying again may mean paying twice.`
      : `Payments of ${joinList(payments)} are waiting for the Owner to check them. Paying again may mean paying twice.`,
    'PAYMENT_NEEDS_CHECK',
  );
}

// May this tenant pay this amount on this invoice? Steps 1, 4 and 5 all call this one function,
// so the check under the lock can't differ from the ones before it.
//
// The tenant's own PENDING payment isn't taken off what's available, as in the portal's numbers
// (pendingOfOthers). It's returned instead, and the caller reuses, replaces or refuses: it must
// never insert a second one beside it.
async function checkPayable(
  db: Prisma.TransactionClient,
  tenantId: string,
  invoiceId: string,
  body: StartCheckoutBody,
): Promise<{ invoice: CheckoutInvoice; myOrder: PaymentOnInvoice | null }> {
  const invoice = await readForCheckout(db, tenantId, invoiceId);
  if (invoice === null) {
    throw notFound('Invoice');
  }
  if (invoice.status === 'PAID') {
    throw new AppError(409, `${invoice.number} is already paid.`, 'INVALID_STATUS');
  }
  if (isOver(invoice.status)) {
    throw new AppError(
      409,
      `${invoice.number} is ${invoice.status}, so it can't be paid any more.`,
      'INVALID_STATUS',
    );
  }

  const pending = invoice.payments.filter((payment) => payment.status === 'PENDING');
  const flagged = invoice.payments.filter((payment) => payment.status !== 'PENDING');
  if (flagged.length > 0 && !body.confirmNeedsCheck) {
    throw await needsCheckError(db, flagged);
  }

  const others = pending.filter((payment) => payment.paidByTenantId !== tenantId);
  const problem = amountProblem(
    body.amountPaise,
    availableToPay(invoice, pendingOfOthers(pending, tenantId)),
    invoice.number,
    others.map(({ amountPaise, paidBy }) => ({ amountPaise, name: paidBy!.user.name })),
  );
  if (problem !== null) {
    throw validationFailed([{ path: ['amountPaise'], message: problem }]);
  }
  return {
    invoice,
    myOrder: pending.find((payment) => payment.paidByTenantId === tenantId) ?? null,
  };
}

// Razorpay hasn't been answering, so it isn't asked (piece 81). Two texts, because "you haven't been
// charged" can only be said when there's no earlier payment of theirs that may have gone through.
const notCharged = (seconds: number) =>
  new GatewayPausedError(
    seconds,
    "Razorpay isn't answering right now. You haven't been charged. Try again in a minute.",
  );
const earlierPaymentUnknown = (seconds: number, amount: string) =>
  new GatewayPausedError(
    seconds,
    `Razorpay isn't answering right now, so we can't tell whether your earlier payment of ${amount} went through. Try again in a minute.`,
  );

// Step 3. I opened a payment here before and didn't finish it, or I did and we haven't heard.
// Razorpay knows, so it's asked before anything else starts. Returns true when that order can be
// used again, false when it's out of the way, and throws when nothing new should start.
async function settleMyOrder(
  order: PaymentOnInvoice,
  invoiceNumber: string,
  amountPaise: number,
  actor: Actor,
): Promise<boolean> {
  const now = new Date();
  const amount = formatRupees(order.amountPaise);
  const minutesLeft = (expiryOf(order).getTime() - now.getTime()) / 60_000;
  const reuse = order.amountPaise === amountPaise && minutesLeft >= REUSE_MINUTES_LEFT;
  try {
    await syncOrder(order.id, { now, releaseAfterMinutes: reuse ? 'never' : 0, actor });
  } catch (err) {
    // Not "you haven't been charged": this is about a payment that may well have gone through.
    if (err instanceof GatewayPausedError) {
      throw earlierPaymentUnknown(err.retryAfterSeconds, amount);
    }
    if (err instanceof GatewayError) {
      throw new GatewayError(
        `Razorpay couldn't tell us whether your earlier payment of ${amount} went through. Try again in a minute.`,
      );
    }
    throw err;
  }

  // Decided from what's stored now, not from what the sync did: a webhook may have been first.
  const stored = await prisma.payment.findUniqueOrThrow({
    where: { id: order.id },
    select: { status: true, captureProblem: true, captureResolvedAt: true },
  });
  // Found out just now, so it's asked even if they already said "pay anyway": that was about
  // another payment.
  if (hasOpenCaptureProblem(stored)) {
    throw await needsCheckError(prisma, [order]);
  }
  if (stored.status === 'FAILED') {
    return false; // released: its amount is free again
  }
  if (stored.status !== 'PENDING') {
    throw new AppError(
      409,
      `Your payment of ${amount} on ${invoiceNumber} has just arrived, so nothing new was started.`,
      'PAYMENT_ARRIVED',
    );
  }
  if (!reuse) {
    // Asked to release it at once, and it's still PENDING: the bank has approved it.
    throw new AppError(
      409,
      `Your bank has approved your payment of ${amount} on ${invoiceNumber}, and Razorpay is still collecting it. Wait a few minutes, then look again.`,
      'PAYMENT_IN_PROGRESS',
    );
  }
  return true;
}

async function createOrder(invoiceNumber: string, amountPaise: number): Promise<string> {
  // Razorpay refuses a receipt it has seen, and an invoice can be paid in parts.
  const receipt = `${invoiceNumber}-${randomUUID().slice(0, 8)}`;
  try {
    return (await razorpay.createOrder({ amountPaise, receipt })).orderId;
  } catch (err) {
    if (err instanceof GatewayPausedError) {
      throw notCharged(err.retryAfterSeconds);
    }
    if (err instanceof GatewayError) {
      throw new GatewayError("Razorpay didn't answer. You haven't been charged. Try again.");
    }
    throw err instanceof PaymentRefusedError ? atField(err, ['amountPaise']) : err;
  }
}

// Step 5. Locks: the payer's Tenant FOR SHARE, then the Lease FOR UPDATE (§1). The Tenant,
// although nothing on it changes: inserting the payment makes Postgres lock that row for the
// foreign key anyway. Left until then, an archive that already holds the Tenant and wants this
// Lease would deadlock with us (race R-payarchon).
//
// No check for an archived member: an unpaid invoice blocks archiving, so under both locks an
// invoice that can still be paid means nobody on its lease is archived.
async function storePayment(
  tx: Prisma.TransactionClient,
  tenantId: string,
  { id: invoiceId, leaseId }: { id: string; leaseId: string }, // an invoice never changes lease
  body: StartCheckoutBody,
  orderId: string,
): Promise<{ paymentId: string; created: boolean }> {
  await lockTenantsForShare(tx, [tenantId]);
  await lockLeaseForUpdate(tx, leaseId);
  const { invoice, myOrder } = await checkPayable(tx, tenantId, invoiceId, body);
  if (myOrder !== null) {
    // Another click or tab of mine got here first. Razorpay can't be asked under a lock, and
    // needn't be: that order is seconds old.
    if (myOrder.amountPaise === body.amountPaise) {
      return { paymentId: myOrder.id, created: false };
    }
    throw new AppError(
      409,
      `You've just started paying ${formatRupees(myOrder.amountPaise)} on ${invoice.number} in another window. Try again.`,
      'PAYMENT_IN_PROGRESS',
    );
  }
  const { id } = await tx.payment.create({
    data: {
      invoiceId,
      paidByTenantId: tenantId,
      method: 'RAZORPAY',
      status: 'PENDING',
      amountPaise: body.amountPaise,
      appliedPaise: 0,
      razorpayOrderId: orderId,
    },
    select: { id: true },
  });
  return { paymentId: id, created: true };
}

async function toCheckout(paymentId: string, created: boolean): Promise<Checkout> {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      amountPaise: true,
      razorpayOrderId: true,
      createdAt: true,
      invoice: { select: { number: true } },
      paidBy: { select: { user: { select: { name: true, email: true, phone: true } } } },
    },
  });
  const settings = await prisma.appSettings.findUnique({
    where: { id: 1 },
    select: { businessName: true },
  });
  const { name, email, phone } = payment.paidBy!.user; // an online payment has a payer (CHECK)
  const expiresAt = expiryOf(payment);
  return {
    created,
    paymentId,
    orderId: payment.razorpayOrderId!, // and an order (CHECK)
    keyId: razorpayEnv.RAZORPAY_KEY_ID,
    amountPaise: payment.amountPaise,
    currency: 'INR',
    businessName: settings?.businessName ?? 'RentFlo', // no row only before the seed has run
    invoiceNumber: payment.invoice.number,
    payer: { name, email, phone },
    expiresAt,
    timeoutSeconds: Math.floor((expiresAt.getTime() - Date.now()) / 1000),
  };
}

export async function startCheckout(
  tenantId: string,
  invoiceId: string,
  body: StartCheckoutBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<Checkout> {
  // First, so that a typo in the amount never costs the tenant their earlier order.
  const { invoice, myOrder } = await checkPayable(prisma, tenantId, invoiceId, body);
  // Before the limit: a try that can't get anywhere must not count as one of theirs.
  const pausedFor = razorpayBreaker.pausedForSeconds();
  if (pausedFor !== null) {
    throw myOrder === null
      ? notCharged(pausedFor)
      : earlierPaymentUnknown(pausedFor, formatRupees(myOrder.amountPaise));
  }
  await checkCheckoutLimit(tenantId);

  if (myOrder !== null) {
    const actor = { actorType: claims.role, actorUserId: claims.userId, ip };
    if (await settleMyOrder(myOrder, invoice.number, body.amountPaise, actor)) {
      return toCheckout(myOrder.id, false);
    }
    // Releasing it may have let waiting credit pay part of the invoice.
    await checkPayable(prisma, tenantId, invoiceId, body);
  }

  const orderId = await createOrder(invoice.number, body.amountPaise);
  const { paymentId, created } = await prisma.$transaction((tx) =>
    storePayment(tx, tenantId, invoice, body, orderId),
  );
  return toCheckout(paymentId, created);
}
