import type { Prisma } from '../../../generated/prisma/client.js';
import type { BillingSettings } from '../../lib/billingSettings.js';
import { addDays, todayIn } from '../../lib/dates.js';
import { LIVE_LEASE_STATUSES } from '../../lib/occupancy.js';
import { monthsDue, unbilledIn } from '../billing/billing.rules.js';
import { lastReadyStart } from './leases.renew.rules.js';
import type { ListLeasesQuery } from './leases.schemas.js';

// GET /leases' filters as one `where`. The list and the dashboard's counts (piece 50) both call
// leaseWhere, so a count can't include a lease its list leaves out. Pure: the caller reads the
// settings and decides "now" once, so several counts agree on the day.

export type LeaseFilters = Omit<ListLeasesQuery, 'limit' | 'cursor'>;

export function leaseWhere(
  query: LeaseFilters,
  settings: BillingSettings,
  now: Date,
): Prisma.LeaseWhereInput {
  const today = todayIn(settings.timezone, now);
  return {
    AND: [
      query.status === undefined ? {} : { status: query.status },
      query.flatId === undefined ? {} : { flatId: query.flatId },
      // Any roster member: EXISTS on LeaseTenant, served by its tenantId index.
      query.tenantId === undefined ? {} : { tenants: { some: { tenantId: query.tenantId } } },
      query.expiringWithinDays === undefined ? {} : expiring(today, query.expiringWithinDays),
      flagWhere(query.needsEnding, needsEnding(today)),
      flagWhere(query.creditToRefund, creditToRefund),
      flagWhere(query.rentUnbilled, rentUnbilled(today, settings.invoiceGenerationDay)),
      flagWhere(query.renewalReady, renewalReady(today)),
    ],
  };
}

// ?flag=true lists what `where` matches, ?flag=false everything else, and left out, both.
function flagWhere(
  wanted: boolean | undefined,
  where: Prisma.LeaseWhereInput,
): Prisma.LeaseWhereInput {
  if (wanted === undefined) {
    return {};
  }
  return wanted ? where : { NOT: where };
}

// ?needsEnding=true: notice given and the last day passed, but nobody has ended the lease
// (nothing does it automatically, §3.1). The last day itself doesn't count: they're still in.
function needsEnding(today: Date): Prisma.LeaseWhereInput {
  return { status: 'NOTICE', moveOutDate: { lt: today } };
}

// ?expiringWithinDays=N: live leases whose expected last day is in [today, today + N], both
// ends included, today in the Owner's time zone. The expected last day is moveOutDate for a
// NOTICE lease (when they actually leave) and endDate for an ACTIVE one (when the term
// ends). Past ones are left out: a holdover past its endDate is normal and would otherwise
// stay "expiring" forever.
function expiring(today: Date, days: number): Prisma.LeaseWhereInput {
  const window = { gte: today, lte: addDays(today, days) };
  return {
    OR: [
      { status: 'ACTIVE', endDate: window },
      { status: 'NOTICE', moveOutDate: window },
    ],
  };
}

// canRefundCredit (leases.service.ts) as a database filter (GET /leases?creditToRefund=, piece
// 34a). Mostly money that arrived late; a lease leaves the list once its credit is refunded.
const creditToRefund = {
  status: 'ENDED',
  creditBalancePaise: { gt: 0 },
  OR: [{ deposit: { is: null } }, { deposit: { is: { status: 'SETTLED' } } }],
} satisfies Prisma.LeaseWhereInput;

// ?rentUnbilled=true: last month's rent, or this month's once the generation day has come, was
// never billed (piece 50). Normally none: the monthly job does it. It's how the Owner notices
// that the worker is down.
function rentUnbilled(today: Date, invoiceGenerationDay: number): Prisma.LeaseWhereInput {
  return { OR: monthsDue(today, invoiceGenerationDay).map(unbilledIn) };
}

// ?renewalReady=true: renewal drafts that can be activated from today or earlier, the lease they
// renew still live (piece 50). The same condition as the lease page's ACTIVATE on a renewal.
function renewalReady(today: Date): Prisma.LeaseWhereInput {
  return {
    status: 'DRAFT',
    startDate: { lte: lastReadyStart(today) },
    previousLease: { is: { status: { in: [...LIVE_LEASE_STATUSES] } } },
  };
}
