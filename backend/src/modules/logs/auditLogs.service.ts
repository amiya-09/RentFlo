import type { AuditLog, Prisma } from '../../../generated/prisma/client.js';
import type { ActorType, AuditAction, AuditEntity } from '../../../generated/prisma/enums.js';
import { readBillingSettings } from '../../lib/billingSettings.js';
import { addDays, instantAt } from '../../lib/dates.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { isRecord } from '../../lib/validation.js';
import type { ListAuditLogsQuery } from './logs.schemas.js';
import { redact, redactText } from './redact.js';

// GET /audit-logs (group H; SPEC rule 8): who changed what, for the Owner.

export interface AuditLogItem {
  id: string;
  at: Date;
  action: AuditAction;
  actor: { type: ActorType; id: string | null; name: string | null }; // SYSTEM has neither
  // `label` is what people call it: "101, Sunrise Apartments", "INV-2026-000012". null when the
  // record is gone and its last state didn't say.
  entity: { type: AuditEntity; id: string; label: string | null };
  before: Prisma.JsonValue; // only what changed, as it was written; anything secret hidden
  after: Prisma.JsonValue;
  reason: string | null;
  ip: string | null;
}

const flatSelect = {
  number: true,
  floor: { select: { building: { select: { name: true } } } },
} satisfies Prisma.FlatSelect;

function flatLabel(flat: Prisma.FlatGetPayload<{ select: typeof flatSelect }>): string {
  return `${flat.number}, ${flat.floor.building.name}`;
}

// What each kind of record is called, for the ids given. One query per kind, not one per row.
// A Record over AuditEntity, so a new kind of record doesn't compile until it has a name here.
const LABELS: Record<AuditEntity, (ids: string[]) => Promise<[id: string, label: string][]>> = {
  SETTINGS: async (ids) => ids.map((id) => [id, 'Settings']),
  USER: async (ids) => {
    const rows = await prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return rows.map(({ id, name }) => [id, name]);
  },
  BUILDING: async (ids) => {
    const rows = await prisma.building.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return rows.map(({ id, name }) => [id, name]);
  },
  FLOOR: async (ids) => {
    const rows = await prisma.floor.findMany({
      where: { id: { in: ids } },
      select: { id: true, number: true, building: { select: { name: true } } },
    });
    return rows.map(({ id, number, building }) => [id, `Floor ${number}, ${building.name}`]);
  },
  FLAT: async (ids) => {
    const rows = await prisma.flat.findMany({
      where: { id: { in: ids } },
      select: { id: true, ...flatSelect },
    });
    return rows.map((row) => [row.id, flatLabel(row)]);
  },
  TENANT: async (ids) => {
    const rows = await prisma.tenant.findMany({
      where: { id: { in: ids } },
      select: { id: true, user: { select: { name: true } } },
    });
    return rows.map(({ id, user }) => [id, user.name]);
  },
  LEASE: async (ids) => {
    const rows = await prisma.lease.findMany({
      where: { id: { in: ids } },
      select: { id: true, flat: { select: flatSelect } },
    });
    return rows.map(({ id, flat }) => [id, flatLabel(flat)]);
  },
  INVOICE: async (ids) => {
    const rows = await prisma.invoice.findMany({
      where: { id: { in: ids } },
      select: { id: true, number: true },
    });
    return rows.map(({ id, number }) => [id, number]);
  },
  PAYMENT: async (ids) => {
    const rows = await prisma.payment.findMany({
      where: { id: { in: ids } },
      select: { id: true, receiptNumber: true, invoice: { select: { number: true } } },
    });
    // An online payment that never arrived has no receipt.
    return rows.map(({ id, receiptNumber, invoice }) => [
      id,
      receiptNumber ?? `Payment on ${invoice.number}`,
    ]);
  },
  DEPOSIT: async (ids) => {
    const rows = await prisma.deposit.findMany({
      where: { id: { in: ids } },
      select: { id: true, lease: { select: { flat: { select: flatSelect } } } },
    });
    return rows.map(({ id, lease }) => [id, `Deposit of ${flatLabel(lease.flat)}`]);
  },
  EXPENSE: async (ids) => {
    const rows = await prisma.expense.findMany({
      where: { id: { in: ids } },
      select: { id: true, description: true },
    });
    return rows.map(({ id, description }) => [id, description]);
  },
  MAINTENANCE_REQUEST: async (ids) => {
    const rows = await prisma.maintenanceRequest.findMany({
      where: { id: { in: ids } },
      select: { id: true, number: true, title: true },
    });
    return rows.map(({ id, number, title }) => [id, `#${number} ${title}`]);
  },
  ANNOUNCEMENT: async (ids) => {
    const rows = await prisma.announcement.findMany({
      where: { id: { in: ids } },
      select: { id: true, title: true },
    });
    return rows.map(({ id, title }) => [id, title]);
  },
  DOCUMENT: async (ids) => {
    const rows = await prisma.document.findMany({
      where: { id: { in: ids } },
      select: { id: true, originalFilename: true },
    });
    return rows.map(({ id, originalFilename }) => [id, originalFilename]);
  },
};

async function labelsFor(rows: AuditLog[]): Promise<Map<string, string>> {
  const types = [...new Set(rows.map(({ entityType }) => entityType))];
  const found = await Promise.all(
    types.map(async (type) => {
      const ids = rows.filter((row) => row.entityType === type).map((row) => row.entityId);
      return LABELS[type]([...new Set(ids)]);
    }),
  );
  return new Map(found.flat());
}

// A deleted building's row still says what it was called.
function nameBefore({ before }: AuditLog): string | null {
  const name = isRecord(before) ? (before['name'] ?? before['number']) : undefined;
  return typeof name === 'string' || typeof name === 'number' ? String(name) : null;
}

// Newest first.
export async function listAuditLogs({
  limit,
  cursor,
  from,
  to,
  ...exact
}: ListAuditLogsQuery): Promise<Page<AuditLogItem>> {
  const { timezone } = await readBillingSettings(prisma);
  const createdAt: Prisma.DateTimeFilter = {
    ...(from !== undefined && { gte: instantAt(timezone, from, 0) }),
    ...(to !== undefined && { lt: instantAt(timezone, addDays(to, 1), 0) }),
  };
  const rows = await prisma.auditLog.findMany({
    where: { AND: [{ ...exact, createdAt }, pageWhere(cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: limit + 1,
  });
  const page = toPage(rows, limit);
  const actorIds = page.items.flatMap(({ actorUserId }) => actorUserId ?? []);
  const [actors, labels] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } }),
    labelsFor(page.items),
  ]);
  return {
    items: page.items.map((row) => ({
      id: row.id,
      at: row.createdAt,
      action: row.action,
      actor: {
        type: row.actorType,
        id: row.actorUserId,
        name: actors.find(({ id }) => id === row.actorUserId)?.name ?? null,
      },
      entity: {
        type: row.entityType,
        id: row.entityId,
        label: labels.get(row.entityId) ?? nameBefore(row),
      },
      before: redact(row.before),
      after: redact(row.after),
      reason: row.reason === null ? null : redactText(row.reason),
      ip: row.ip,
    })),
    nextCursor: page.nextCursor,
  };
}
