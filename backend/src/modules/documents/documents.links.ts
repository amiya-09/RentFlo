import type { Prisma } from '../../../generated/prisma/client.js';
import { fileStore } from '../../lib/cloudinary.js';
import { formatOf } from './documents.rules.js';

// Links to files. Whoever holds one can open the file until it runs out, logged in or not, so a
// link is only ever made from a row that was read through the reader's own access filter.

const LINK_MINUTES = 5;

export interface FileLink {
  url: string;
  expiresAt: Date;
}

export function linkTo(file: { cloudinaryPublicId: string; mimeType: string }): FileLink {
  const expiresAt = new Date(Date.now() + LINK_MINUTES * 60_000);
  const { cloudinaryPublicId: publicId, mimeType } = file;
  return {
    url: fileStore.downloadLink({ publicId, format: formatOf(mimeType) }, expiresAt),
    expiresAt,
  };
}

// ── The photos on a maintenance request ──
//
// Sent with the request, links included: a page with five photos then needs one call, not six.

const attachmentSelect = {
  id: true,
  cloudinaryPublicId: true,
  originalFilename: true,
  mimeType: true,
  visibleToTenant: true,
  uploadedByUserId: true,
  uploadedBy: { select: { name: true, role: true } },
  createdAt: true,
} satisfies Prisma.DocumentSelect;

export const attachmentsForOwner = {
  where: { archivedAt: null },
  select: attachmentSelect,
  orderBy: { id: 'asc' },
} satisfies Prisma.MaintenanceRequest$documentsArgs;

export const attachmentsForTenants = {
  ...attachmentsForOwner,
  where: { archivedAt: null, visibleToTenant: true },
} satisfies Prisma.MaintenanceRequest$documentsArgs;

export type AttachmentRow = Prisma.DocumentGetPayload<{ select: typeof attachmentSelect }>;

export interface Attachment {
  id: string;
  originalFilename: string;
  mimeType: string;
  link: FileLink | null; // null: the file storage isn't set up any more
  by: { type: 'OWNER' | 'TENANT'; name: string | null }; // name: tenants only, as in the timeline
  createdAt: Date;
}

export function toAttachment(row: AttachmentRow): Attachment {
  const { role, name } = row.uploadedBy;
  return {
    id: row.id,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    link: fileStore.ready ? linkTo(row) : null,
    by: { type: role, name: role === 'TENANT' ? name : null },
    createdAt: row.createdAt,
  };
}
