import type { Prisma } from '../../../generated/prisma/client.js';
import { myLeaseWhere } from '../leases/myLeases.service.js';
import { openCaptureProblem } from './payments.service.js';

// In its own module so the race tests can pause a checkout right after the locked read
// (vi.mock only intercepts calls between modules), and not in payments.reads.ts, which the
// worker loads too.

// What checkout decides from (payments.checkout.ts): the invoice, if it's on a lease this tenant
// may see, with the payments in progress on it and those Razorpay captured differently that the
// Owner hasn't resolved. Read without locks first, then again under the Lease lock: only that
// second answer counts.
export async function readForCheckout(
  db: Prisma.TransactionClient,
  tenantId: string,
  invoiceId: string,
) {
  return db.invoice.findFirst({
    where: { AND: [{ id: invoiceId }, { lease: myLeaseWhere(tenantId) }] },
    select: {
      id: true,
      leaseId: true,
      number: true,
      status: true,
      totalPaise: true,
      paidPaise: true,
      payments: {
        where: { OR: [{ status: 'PENDING' }, openCaptureProblem] },
        select: {
          id: true,
          status: true,
          amountPaise: true,
          createdAt: true,
          paidByTenantId: true,
          paidBy: { select: { user: { select: { name: true } } } },
        },
        orderBy: { id: 'asc' }, // oldest first
      },
    },
  });
}

export type CheckoutInvoice = NonNullable<Awaited<ReturnType<typeof readForCheckout>>>;
