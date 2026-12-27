import { Prisma } from '../../../generated/prisma/client.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { toMonthString, todayIn } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import { monthsDue, unbilledIn } from '../billing/billing.rules.js';
import { depositWhere } from '../deposits/deposits.service.js';
import { invoiceWhere } from '../invoices/invoices.service.js';
import { leaseWhere, type LeaseFilters } from '../leases/leases.filters.js';
import { requestWhere } from '../maintenance/maintenance.service.js';
import { paymentWhere } from '../payments/payments.service.js';
import { refundWhere } from '../refunds/razorpayRefund.list.js';
import { webhookEventWhere } from '../webhooks/webhookEvents.service.js';
import type { DashboardQuery } from './dashboard.schemas.js';

// GET /dashboard (piece 50): how many things wait for the Owner. Every count is a list's own
// filter counted, so opening that list with the filter named here shows exactly that many.

export interface DashboardCounts {
  leasesNeedingEnding: number; // /leases?needsEnding=true
  leasesExpiring: number; // /leases?expiringWithinDays=N
  renewalsReady: number; // /leases?renewalReady=true
  rentUnbilled: number; // /leases?rentUnbilled=true
  leasesWithCreditToRefund: number; // /leases?creditToRefund=true
  overdueInvoices: number; // /invoices?overdue=true
  captureProblems: number; // /payments?captureProblem=true
  depositsInSettlement: number; // /deposits?status=IN_SETTLEMENT
  unfinishedRefunds: number; // /razorpay-refunds?unfinished=true
  openMaintenance: number; // /maintenance?open=true
  webhookProblems: number; // /webhook-events?open=true
}

export interface Dashboard {
  counts: DashboardCounts;
  // Which months `rentUnbilled` is about, oldest first, only those with something missing. A
  // lease missing two months is one lease in the count and in both months here.
  unbilledMonths: { month: string; leases: number }[]; // month: "2026-12"
}

// REPEATABLE READ: every count is taken from one snapshot of the database, with one "today". At
// READ COMMITTED, a lease ended between two counts could be missing from both or counted twice.
export async function getDashboard({ expiringWithinDays }: DashboardQuery): Promise<Dashboard> {
  return prisma.$transaction(
    async (tx) => {
      const settings = await readBillingSettings(tx);
      const now = new Date();
      const today = todayIn(settings.timezone, now);
      const leases = (filters: LeaseFilters) =>
        tx.lease.count({ where: leaseWhere(filters, settings, now) });

      // One after the other: a transaction is one connection, which runs one query at a time.
      const counts: DashboardCounts = {
        leasesNeedingEnding: await leases({ needsEnding: true }),
        leasesExpiring: await leases({ expiringWithinDays }),
        renewalsReady: await leases({ renewalReady: true }),
        rentUnbilled: await leases({ rentUnbilled: true }),
        leasesWithCreditToRefund: await leases({ creditToRefund: true }),
        overdueInvoices: await tx.invoice.count({ where: invoiceWhere({ overdue: true }, today) }),
        captureProblems: await tx.payment.count({ where: paymentWhere({ captureProblem: true }) }),
        depositsInSettlement: await tx.deposit.count({
          where: depositWhere({ status: 'IN_SETTLEMENT' }),
        }),
        unfinishedRefunds: await tx.razorpayRefund.count({
          where: refundWhere({ unfinished: true }),
        }),
        openMaintenance: await tx.maintenanceRequest.count({ where: requestWhere({ open: true }) }),
        webhookProblems: await tx.webhookEvent.count({ where: webhookEventWhere({ open: true }) }),
      };

      const unbilledMonths: Dashboard['unbilledMonths'] = [];
      for (const month of monthsDue(today, settings.invoiceGenerationDay)) {
        const missing = await tx.lease.count({ where: unbilledIn(month) });
        if (missing > 0) {
          unbilledMonths.push({ month: toMonthString(month), leases: missing });
        }
      }
      return { counts, unbilledMonths };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
