import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, atField, notFound, validationFailed } from '../../lib/AppError.js';
import { alreadyArchivedError, archivedError } from '../../lib/archivalErrors.js';
import { liveLeaseWhere } from '../../lib/occupancy.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import type { Warning } from '../../lib/warnings.js';
import { queueAnnouncement } from '../notifications/notifications.queue.js';
import { lockBuildingForShare } from '../property/property.locks.js';
import type {
  CreateAnnouncementBody,
  ListAnnouncementsQuery,
  UpdateAnnouncementBody,
} from './announcements.schemas.js';

// Notices from the Owner to the tenants of one building, or of all (ARCHITECTURE §5
// "Announcements"). Written as a draft, published once: that's when it appears in the portal and
// goes out by email. Later edits change what the portal shows and email nobody.

const announcementSelect = {
  id: true,
  title: true,
  body: true,
  isPinned: true,
  publishedAt: true,
  expiresAt: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
  building: { select: { id: true, name: true } },
} satisfies Prisma.AnnouncementSelect;

type AnnouncementRow = Prisma.AnnouncementGetPayload<{ select: typeof announcementSelect }>;

type State = 'DRAFT' | 'PUBLISHED' | 'EXPIRED' | 'ARCHIVED';

export interface AnnouncementView {
  id: string;
  title: string;
  body: string;
  isPinned: boolean;
  building: { id: string; name: string } | null; // null: every building
  state: State; // derived from the times below
  publishedAt: Date | null;
  expiresAt: Date | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  allowedActions: ('EDIT' | 'PUBLISH' | 'ARCHIVE')[];
}

function stateOf(row: Pick<AnnouncementRow, 'archivedAt' | 'publishedAt' | 'expiresAt'>): State {
  if (row.archivedAt !== null) return 'ARCHIVED';
  if (row.publishedAt === null) return 'DRAFT';
  return row.expiresAt !== null && row.expiresAt <= new Date() ? 'EXPIRED' : 'PUBLISHED';
}

const ACTIONS: Record<State, AnnouncementView['allowedActions']> = {
  DRAFT: ['EDIT', 'PUBLISH', 'ARCHIVE'],
  PUBLISHED: ['EDIT', 'ARCHIVE'],
  EXPIRED: ['EDIT', 'ARCHIVE'], // a later expiry brings it back
  ARCHIVED: [],
};

function toAnnouncementView(row: AnnouncementRow): AnnouncementView {
  const state = stateOf(row);
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    isPinned: row.isPinned,
    building: row.building === null ? null : { id: row.building.id, name: row.building.name },
    state,
    publishedAt: row.publishedAt,
    expiresAt: row.expiresAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    allowedActions: ACTIONS[state],
  };
}

// Newest first, drafts included.
export async function listAnnouncements({
  limit,
  cursor,
  archived,
  buildingId,
}: ListAnnouncementsQuery): Promise<Page<AnnouncementView>> {
  const rows = await prisma.announcement.findMany({
    where: {
      AND: [archived ? {} : { archivedAt: null }, { buildingId }, pageWhere(cursor, 'desc')],
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: announcementSelect,
  });
  const page = toPage(rows, limit);
  return { items: page.items.map(toAnnouncementView), nextCursor: page.nextCursor };
}

function assertFuture(expiresAt: Date | null | undefined): void {
  if (expiresAt && expiresAt <= new Date()) {
    throw validationFailed([
      { path: ['expiresAt'], message: 'Choose a time in the future, or leave it open.' },
    ]);
  }
}

// FOR SHARE, so the building can't be archived or deleted before the announcement is in.
async function assertLiveBuilding(tx: Prisma.TransactionClient, buildingId: string | null) {
  if (buildingId === null) {
    return;
  }
  const building = await lockBuildingForShare(tx, buildingId);
  if (building === null) {
    throw atField(notFound('Building'), ['buildingId']);
  }
  if (building.archivedAt !== null) {
    throw atField(archivedError('building'), ['buildingId']);
  }
}

export async function createAnnouncement(body: CreateAnnouncementBody): Promise<AnnouncementView> {
  assertFuture(body.expiresAt);
  const row = await prisma.$transaction(async (tx) => {
    await assertLiveBuilding(tx, body.buildingId);
    return tx.announcement.create({ data: body, select: announcementSelect });
  });
  return toAnnouncementView(row);
}

// NO KEY UPDATE for the reason in lockRequest (maintenance.write.ts): a building being deleted
// looks at this row.
async function lockAnnouncement(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM "Announcement" WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  const row = await tx.announcement.findUnique({
    where: { id },
    select: { buildingId: true, publishedAt: true, expiresAt: true, archivedAt: true },
  });
  if (row === null) {
    throw notFound('Announcement');
  }
  return row;
}

export async function updateAnnouncement(
  id: string,
  body: UpdateAnnouncementBody,
): Promise<AnnouncementView> {
  assertFuture(body.expiresAt);
  const row = await prisma.$transaction(async (tx) => {
    const before = await lockAnnouncement(tx, id);
    if (before.archivedAt !== null) {
      throw new AppError(409, "This announcement is archived, so it can't be changed.", 'ARCHIVED');
    }
    if (body.buildingId !== undefined && body.buildingId !== before.buildingId) {
      // Its email went to the tenants of one place. Moving it would show it to others who never
      // got one, and hide it from those who did.
      if (before.publishedAt !== null) {
        throw atField(
          new AppError(
            409,
            'It has been published, so its building is fixed. Archive it and write a new one.',
            'INVALID_STATUS',
          ),
          ['buildingId'],
        );
      }
      await assertLiveBuilding(tx, body.buildingId);
    }
    return tx.announcement.update({ where: { id }, data: body, select: announcementSelect });
  });
  return toAnnouncementView(row);
}

export interface PublishResult {
  announcement: AnnouncementView;
  emailed: number; // how many tenants get the email
  warnings: Warning[];
}

export async function publishAnnouncement(id: string): Promise<PublishResult> {
  const { row, emailed } = await prisma.$transaction(async (tx) => {
    const before = await lockAnnouncement(tx, id);
    const state = stateOf(before);
    if (state !== 'DRAFT') {
      throw state === 'ARCHIVED'
        ? new AppError(409, "This announcement is archived, so it can't be published.", 'ARCHIVED')
        : new AppError(409, 'This announcement is already published.', 'INVALID_STATUS');
    }
    assertFuture(before.expiresAt); // it was in the future when the draft was written
    await assertLiveBuilding(tx, before.buildingId);
    const published = await tx.announcement.update({
      where: { id },
      data: { publishedAt: new Date() },
      select: announcementSelect,
    });
    // Everybody living there now. Read after the building's lock; a lease that starts a moment
    // later gets no email, and its tenants see the announcement in the portal.
    const tenants = await tx.tenant.findMany({
      where: { leaseMemberships: { some: { lease: liveLeaseIn(before.buildingId) } } },
      select: { userId: true },
      orderBy: { userId: 'asc' },
    });
    const userIds = tenants.map((tenant) => tenant.userId);
    return { row: published, emailed: await queueAnnouncement(tx, id, userIds) };
  });
  return {
    announcement: toAnnouncementView(row),
    emailed,
    warnings:
      emailed > 0
        ? []
        : [
            {
              code: 'NO_RECIPIENTS',
              message: 'Nobody lives there at the moment, so no email was sent.',
            },
          ],
  };
}

// Takes it out of the portal at once. Emails that haven't gone out yet are skipped by the worker.
export async function archiveAnnouncement(id: string): Promise<AnnouncementView> {
  const row = await prisma.$transaction(async (tx) => {
    const { archivedAt } = await lockAnnouncement(tx, id);
    if (archivedAt !== null) {
      throw alreadyArchivedError('announcement');
    }
    return tx.announcement.update({
      where: { id },
      data: { archivedAt: new Date() },
      select: announcementSelect,
    });
  });
  return toAnnouncementView(row);
}

function liveLeaseIn(buildingId: string | null): Prisma.LeaseWhereInput {
  return buildingId === null
    ? liveLeaseWhere
    : { AND: [liveLeaseWhere, { flat: { floor: { buildingId } } }] };
}

// ── For the tenants (GET /me/announcements) ──

export interface MyAnnouncement {
  id: string;
  title: string;
  body: string;
  isPinned: boolean;
  building: { name: string } | null; // null: for every building
  publishedAt: Date;
}

export const MY_ANNOUNCEMENTS_MAX = 100;

// What is on the notice board of the buildings where they live now: pinned first, then newest.
// Somebody who has moved out sees none, not even those for every building. Not paged: expired and
// archived ones drop out, so the board stays short; the cap is only a safety net.
export async function listMyAnnouncements(tenantId: string): Promise<{ items: MyAnnouncement[] }> {
  const homes = await prisma.lease.findMany({
    where: { AND: [liveLeaseWhere, { tenants: { some: { tenantId } } }] },
    select: { flat: { select: { floor: { select: { buildingId: true } } } } },
  });
  if (homes.length === 0) {
    return { items: [] };
  }
  const buildingIds = homes.map((lease) => lease.flat.floor.buildingId);
  const rows = await prisma.announcement.findMany({
    where: {
      archivedAt: null,
      publishedAt: { not: null },
      AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        { OR: [{ buildingId: null }, { buildingId: { in: buildingIds } }] },
      ],
    },
    orderBy: [{ isPinned: 'desc' }, { publishedAt: 'desc' }, { id: 'desc' }],
    take: MY_ANNOUNCEMENTS_MAX,
    select: announcementSelect,
  });
  return {
    items: rows.flatMap((row) =>
      row.publishedAt === null
        ? [] // the filter leaves none; this tells TypeScript
        : [
            {
              id: row.id,
              title: row.title,
              body: row.body,
              isPinned: row.isPinned,
              building: row.building === null ? null : { name: row.building.name },
              publishedAt: row.publishedAt,
            },
          ],
    ),
  };
}
