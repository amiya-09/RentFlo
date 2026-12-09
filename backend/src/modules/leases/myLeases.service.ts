import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus, LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { notFound } from '../../lib/AppError.js';
import { toDateOnly } from '../../lib/dates.js';
import {
  TENANT_VISIBLE_LEASE_STATUSES,
  type TenantVisibleLeaseStatus,
} from '../../lib/occupancy.js';
import { prisma } from '../../lib/prisma.js';
import { rosterOrder } from './leases.views.js';

// The tenant portal's leases (GET /me/leases, /me/leases/:id; ARCHITECTURE §2.6). The
// tenant id comes from the token (requireActiveTenant), never from the request.

// The one filter every /me lease read goes through: leases this tenant is on (as primary or
// co-tenant) and may see. A lease that fails it is a 404, whether it's another tenant's,
// unknown, or the tenant's own draft: they can't tell which, so they can't probe for ids.
export function myLeaseWhere(tenantId: string): Prisma.LeaseWhereInput {
  return {
    tenants: { some: { tenantId } },
    status: { in: [...TENANT_VISIBLE_LEASE_STATUSES] },
  };
}

// Only what a tenant should see: no ids of flats or buildings (no /me route takes them), no
// roommates' contact details (personal data the Owner holds), nothing Owner-only.
const myLeaseInclude = {
  flat: {
    select: {
      number: true,
      floor: {
        select: {
          number: true,
          label: true,
          building: {
            select: {
              name: true,
              addressLine1: true,
              addressLine2: true,
              city: true,
              state: true,
              pincode: true,
            },
          },
        },
      },
    },
  },
  tenants: {
    select: {
      tenantId: true,
      role: true,
      tenant: { select: { user: { select: { name: true } } } },
    },
  },
} satisfies Prisma.LeaseInclude;

type MyLeaseRow = Prisma.LeaseGetPayload<{ include: typeof myLeaseInclude }>;

export interface MyRoommate {
  name: string;
  role: LeaseTenantRole;
  isMe: boolean; // lets the UI label "You"
}

export interface MyLeaseView {
  id: string;
  status: TenantVisibleLeaseStatus;
  startDate: string; // YYYY-MM-DD
  endDate: string;
  moveOutDate: string | null;
  monthlyRentPaise: number;
  depositPaise: number;
  flat: { number: string };
  floor: { number: number; label: string | null };
  building: { name: string };
  roommates: MyRoommate[]; // primary first, then by name
}

export interface MyLeaseDetail extends Omit<MyLeaseView, 'building'> {
  building: {
    name: string;
    address: {
      line1: string;
      line2: string | null;
      city: string;
      state: string;
      pincode: string;
    };
  };
  noticePeriodDays: number;
  terms: string | null;
  activatedAt: Date | null;
  endedAt: Date | null;
}

// A user-defined type guard: when it returns true, TypeScript narrows `status` from any
// LeaseStatus to the visible ones. myLeaseWhere already filters, so a false here means the
// filter and this view disagree: a bug, reported as such rather than sent to a tenant.
function isTenantVisible(status: LeaseStatus): status is TenantVisibleLeaseStatus {
  return TENANT_VISIBLE_LEASE_STATUSES.some((visible) => visible === status);
}

// Explicit copies, like the other views, so a new column never leaks by accident.
function toMyLeaseView(row: MyLeaseRow, tenantId: string): MyLeaseView {
  if (!isTenantVisible(row.status)) {
    throw new Error(`Lease ${row.id} is ${row.status}, which tenants don't see`);
  }
  const roommates = row.tenants
    .map((m) => ({ id: m.tenantId, name: m.tenant.user.name, role: m.role }))
    .sort(rosterOrder)
    .map(({ id, name, role }) => ({ name, role, isMe: id === tenantId }));
  return {
    id: row.id,
    status: row.status,
    startDate: toDateOnly(row.startDate),
    endDate: toDateOnly(row.endDate),
    moveOutDate: row.moveOutDate === null ? null : toDateOnly(row.moveOutDate),
    monthlyRentPaise: row.monthlyRentPaise,
    depositPaise: row.depositPaise,
    flat: { number: row.flat.number },
    floor: { number: row.flat.floor.number, label: row.flat.floor.label },
    building: { name: row.flat.floor.building.name },
    roommates,
  };
}

// GET /me/leases: newest first; not paginated (a person's leases are a short list). The
// portal home takes the first ACTIVE or NOTICE one as "my home".
export async function listMyLeases(tenantId: string): Promise<{ items: MyLeaseView[] }> {
  const rows = await prisma.lease.findMany({
    where: myLeaseWhere(tenantId),
    orderBy: [{ startDate: 'desc' }, { id: 'desc' }],
    include: myLeaseInclude,
  });
  return { items: rows.map((row) => toMyLeaseView(row, tenantId)) };
}

// GET /me/leases/:id: 404 unless this tenant is on it and may see it.
export async function getMyLease(tenantId: string, leaseId: string): Promise<MyLeaseDetail> {
  const row = await prisma.lease.findFirst({
    where: { id: leaseId, ...myLeaseWhere(tenantId) },
    include: myLeaseInclude,
  });
  if (!row) {
    throw notFound('Lease');
  }
  const { building } = row.flat.floor;
  return {
    ...toMyLeaseView(row, tenantId),
    building: {
      name: building.name,
      address: {
        line1: building.addressLine1,
        line2: building.addressLine2,
        city: building.city,
        state: building.state,
        pincode: building.pincode,
      },
    },
    noticePeriodDays: row.noticePeriodDays,
    terms: row.terms,
    activatedAt: row.activatedAt,
    endedAt: row.endedAt,
  };
}
