import type { Prisma } from '../../../generated/prisma/client.js';
import type {
  ActorType,
  ExpenseCategory,
  MaintenanceCategory,
  MaintenanceEventKind,
  MaintenancePriority,
  MaintenanceStatus,
} from '../../../generated/prisma/enums.js';
import { toDateOnly } from '../../lib/dates.js';
import {
  attachmentsForOwner,
  attachmentsForTenants,
  toAttachment,
  type Attachment,
} from '../documents/documents.links.js';
import {
  closesAt,
  ownerActions,
  tenantActions,
  type OwnerAction,
  type TenantAction,
} from './maintenance.rules.js';

// What the two sides see of a request. Explicit copies, like every view, so a new column is never
// sent by accident. The tenant's has no ids of people or places, no costs and no phone numbers of
// roommates; the vendor's name and number are there, because the tenant opens the door to them.

const nameOf = { select: { id: true, user: { select: { name: true } } } } as const;

export const requestListSelect = {
  id: true,
  number: true,
  title: true,
  category: true,
  priority: true,
  status: true,
  vendorName: true,
  scheduledFor: true,
  resolvedAt: true,
  reopenCount: true,
  leaseId: true,
  raisedByTenantId: true,
  createdAt: true,
  updatedAt: true,
  building: { select: { id: true, name: true } },
  flat: { select: { id: true, number: true } },
  raisedBy: nameOf,
} satisfies Prisma.MaintenanceRequestSelect;

const timelineSelect = {
  select: {
    id: true,
    kind: true,
    fromStatus: true,
    toStatus: true,
    note: true,
    actorType: true,
    actorUserId: true,
    actor: { select: { name: true } },
    createdAt: true,
  },
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
} satisfies Prisma.MaintenanceRequest$eventsArgs;

const detailFields = {
  ...requestListSelect,
  description: true,
  vendorPhone: true,
  closedAt: true,
  cancelledAt: true,
  events: timelineSelect,
} satisfies Prisma.MaintenanceRequestSelect;

export const myRequestDetailSelect = {
  ...detailFields,
  documents: attachmentsForTenants,
} satisfies Prisma.MaintenanceRequestSelect;
export const requestDetailSelect = {
  ...detailFields,
  documents: attachmentsForOwner,
  expenses: {
    select: {
      id: true,
      category: true,
      amountPaise: true,
      incurredOn: true,
      payee: true,
      voidedAt: true,
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.MaintenanceRequestSelect;

type ListRow = Prisma.MaintenanceRequestGetPayload<{ select: typeof requestListSelect }>;
type DetailRow = Prisma.MaintenanceRequestGetPayload<{ select: typeof requestDetailSelect }>;
type MyDetailRow = Prisma.MaintenanceRequestGetPayload<{ select: typeof myRequestDetailSelect }>;

interface RequestBase {
  id: string;
  number: number; // "#42"
  title: string;
  category: MaintenanceCategory;
  priority: MaintenancePriority;
  status: MaintenanceStatus;
  vendorName: string | null;
  scheduledFor: Date | null;
  resolvedAt: Date | null;
  closesAt: Date | null; // RESOLVED only: until then it can be reopened, then it closes by itself
  reopenCount: number;
  createdAt: Date;
  updatedAt: Date;
}

function toBase(row: ListRow): RequestBase {
  return {
    id: row.id,
    number: row.number,
    title: row.title,
    category: row.category,
    priority: row.priority,
    status: row.status,
    vendorName: row.vendorName,
    scheduledFor: row.scheduledFor,
    resolvedAt: row.resolvedAt,
    closesAt:
      row.status === 'RESOLVED' && row.resolvedAt !== null ? closesAt(row.resolvedAt) : null,
    reopenCount: row.reopenCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ── For the Owner ──

export interface RequestListItem extends RequestBase {
  building: { id: string; name: string };
  flat: { id: string; number: string } | null; // null: a common area
  leaseId: string | null; // the household; null when no tenant can see it
  raisedBy: { id: string; name: string } | null; // the tenant; null: the Owner
  allowedActions: OwnerAction[];
}

export interface TimelineEntry {
  id: string;
  kind: MaintenanceEventKind;
  fromStatus: MaintenanceStatus | null;
  toStatus: MaintenanceStatus | null;
  note: string | null;
  by: { type: ActorType; name: string | null }; // name: tenants only
  createdAt: Date;
}

export interface RequestDetail extends RequestListItem {
  description: string;
  vendorPhone: string | null;
  closedAt: Date | null;
  cancelledAt: Date | null;
  timeline: TimelineEntry[]; // oldest first
  // Photos and papers, oldest first, each with a link that works for five minutes.
  attachments: (Attachment & { visibleToTenant: boolean })[];
  expenses: {
    id: string;
    category: ExpenseCategory;
    amountPaise: number;
    incurredOn: string; // YYYY-MM-DD
    payee: string | null;
    voided: boolean;
  }[];
  expensesTotalPaise: number; // without the voided ones
}

function toTimelineEntry(event: DetailRow['events'][number]): TimelineEntry {
  return {
    id: event.id,
    kind: event.kind,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    note: event.note,
    by: {
      type: event.actorType,
      name: event.actorType === 'TENANT' ? (event.actor?.name ?? null) : null,
    },
    createdAt: event.createdAt,
  };
}

export function toRequestListItem(row: ListRow): RequestListItem {
  return {
    ...toBase(row),
    building: { id: row.building.id, name: row.building.name },
    flat: row.flat === null ? null : { id: row.flat.id, number: row.flat.number },
    leaseId: row.leaseId,
    raisedBy: row.raisedBy === null ? null : { id: row.raisedBy.id, name: row.raisedBy.user.name },
    allowedActions: ownerActions(row),
  };
}

export function toRequestDetail(row: DetailRow): RequestDetail {
  return {
    ...toRequestListItem(row),
    description: row.description,
    vendorPhone: row.vendorPhone,
    closedAt: row.closedAt,
    cancelledAt: row.cancelledAt,
    timeline: row.events.map(toTimelineEntry),
    attachments: row.documents.map((document) => ({
      ...toAttachment(document),
      visibleToTenant: document.visibleToTenant,
    })),
    expenses: row.expenses.map((expense) => ({
      id: expense.id,
      category: expense.category,
      amountPaise: expense.amountPaise,
      incurredOn: toDateOnly(expense.incurredOn),
      payee: expense.payee,
      voided: expense.voidedAt !== null,
    })),
    expensesTotalPaise: row.expenses.reduce(
      (sum, { amountPaise, voidedAt }) => (voidedAt === null ? sum + amountPaise : sum),
      0,
    ),
  };
}

// ── For the household ──

// Who is looking, and whether they live there now.
export interface Viewer {
  tenantId: string;
  userId: string;
  household: Map<string, boolean>;
  now: Date;
}

export interface MyRequestListItem extends RequestBase {
  building: { name: string };
  flat: { number: string } | null;
  raisedBy: { name: string; isMe: boolean } | null; // null: the Owner
  allowedActions: TenantAction[];
}

export interface MyRequestDetail extends MyRequestListItem {
  description: string;
  vendorPhone: string | null;
  closedAt: Date | null;
  cancelledAt: Date | null;
  timeline: (Omit<TimelineEntry, 'by'> & { by: TimelineEntry['by'] & { isMe: boolean } })[];
  attachments: (Omit<Attachment, 'by'> & { by: Attachment['by'] & { isMe: boolean } })[];
}

export function toMyRequestListItem(row: ListRow, viewer: Viewer): MyRequestListItem {
  const lives = row.leaseId !== null && viewer.household.get(row.leaseId) === true;
  return {
    ...toBase(row),
    building: { name: row.building.name },
    flat: row.flat === null ? null : { number: row.flat.number },
    raisedBy:
      row.raisedBy === null
        ? null
        : { name: row.raisedBy.user.name, isMe: row.raisedBy.id === viewer.tenantId },
    allowedActions: tenantActions(row, lives, viewer.now),
  };
}

export function toMyRequestDetail(row: MyDetailRow, viewer: Viewer): MyRequestDetail {
  return {
    ...toMyRequestListItem(row, viewer),
    description: row.description,
    vendorPhone: row.vendorPhone,
    closedAt: row.closedAt,
    cancelledAt: row.cancelledAt,
    timeline: row.events.map((event) => {
      const entry = toTimelineEntry(event);
      return { ...entry, by: { ...entry.by, isMe: event.actorUserId === viewer.userId } };
    }),
    attachments: row.documents.map((document) => {
      const file = toAttachment(document);
      return { ...file, by: { ...file.by, isMe: document.uploadedByUserId === viewer.userId } };
    }),
  };
}
