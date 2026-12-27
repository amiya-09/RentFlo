import type { Prisma } from '../../../generated/prisma/client.js';
import type { DocumentCategory } from '../../../generated/prisma/enums.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import {
  myLeaseRefSelect,
  myLeaseWhere,
  toMyLeaseRef,
  type MyLeaseRef,
} from '../leases/myLeases.service.js';
import { householdLeases, myRequestWhere } from '../maintenance/maintenance.household.js';
import { getMyRequest, lockMyRequest, type Me } from '../maintenance/myMaintenance.service.js';
import type { MyRequestDetail } from '../maintenance/maintenance.views.js';
import { linkTo, type FileLink } from './documents.links.js';
import type { Parent } from './documents.rules.js';
import type { AttachPhotoBody, ListMyDocumentsQuery } from './documents.schemas.js';
import {
  checkUpload,
  savingDocument,
  signUpload,
  type UploadPermission,
} from './documents.uploads.js';
import { checkUploadLimit } from './uploadRateLimit.js';

// The tenants' side of documents. The tenant comes from the token, never from the request, and
// anything that isn't theirs to see is a 404, as if it didn't exist.

// The two conditions every document a tenant sees must meet, whatever it belongs to. Turning
// either off takes it away at once; a link already made lives at most five more minutes.
const shownToTenants = {
  visibleToTenant: true,
  archivedAt: null,
} satisfies Prisma.DocumentWhereInput;

// Their own papers (never a roommate's: an ID proof is personal), and their leases'.
const mine = (tenantId: string): Prisma.DocumentWhereInput[] => [
  { tenantId },
  { lease: myLeaseWhere(tenantId) },
];

const myDocumentSelect = {
  id: true,
  originalFilename: true,
  mimeType: true,
  sizeBytes: true,
  category: true,
  createdAt: true,
  lease: myLeaseRefSelect,
} satisfies Prisma.DocumentSelect;

export interface MyDocumentView {
  id: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  category: DocumentCategory;
  createdAt: Date;
  about: MyLeaseRef | null; // the lease it belongs to; null: a personal document
}

// Photos aren't in this list: they come with their maintenance request.
export async function listMyDocuments(
  { tenantId }: Me,
  { limit, cursor }: ListMyDocumentsQuery,
): Promise<Page<MyDocumentView>> {
  const rows = await prisma.document.findMany({
    where: { AND: [shownToTenants, { OR: mine(tenantId) }, pageWhere(cursor, 'desc')] },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: myDocumentSelect,
  });
  const page = toPage(rows, limit);
  return {
    items: page.items.map((row) => ({
      id: row.id,
      originalFilename: row.originalFilename,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      category: row.category,
      createdAt: row.createdAt,
      about: row.lease === null ? null : toMyLeaseRef(row.lease),
    })),
    nextCursor: page.nextCursor,
  };
}

// The photos of their household's requests too: a link in a page that was open too long is made
// again here.
export async function getMyDocumentLink({ tenantId }: Me, id: string): Promise<FileLink> {
  const household = await householdLeases(prisma, tenantId);
  const row = await prisma.document.findFirst({
    where: {
      AND: [
        { id },
        shownToTenants,
        { OR: [...mine(tenantId), { maintenanceRequest: myRequestWhere(household) }] },
      ],
    },
    select: { cloudinaryPublicId: true, mimeType: true },
  });
  if (row === null) {
    throw notFound('Document');
  }
  return linkTo(row);
}

// ── Photos ──

export const PHOTOS_PER_REQUEST = 5; // the household's together; the Owner's don't count

// Whether this tenant may add a photo now: their household's request, one that still takes
// comments, and fewer than five so far. The row lock makes two uploads at once count one after
// the other.
async function assertMayAddPhoto(
  tx: Prisma.TransactionClient,
  me: Me,
  requestId: string,
): Promise<void> {
  await lockMyRequest(tx, me, requestId, 'COMMENT');
  const photos = await tx.document.count({
    where: {
      maintenanceRequestId: requestId,
      archivedAt: null,
      uploadedBy: { role: 'TENANT' },
    },
  });
  if (photos >= PHOTOS_PER_REQUEST) {
    throw new AppError(
      409,
      `A request can have at most ${PHOTOS_PER_REQUEST} photos from your household.`,
      'PHOTO_LIMIT',
    );
  }
}

const requestAsParent = (id: string): Parent => ({ field: 'maintenanceRequestId', id });

export async function signMyPhotoUpload(me: Me, requestId: string): Promise<UploadPermission> {
  await prisma.$transaction((tx) => assertMayAddPhoto(tx, me, requestId));
  await checkUploadLimit(me.tenantId);
  return signUpload(requestAsParent(requestId), me.userId, 'MAINTENANCE_PHOTO');
}

export async function attachMyPhoto(
  me: Me,
  requestId: string,
  { publicId, originalFilename }: AttachPhotoBody,
): Promise<MyRequestDetail> {
  const parent = requestAsParent(requestId);
  // Access first: nobody learns anything about a file, or uses up our Cloudinary calls, on a
  // request that isn't theirs. Then Cloudinary, with no lock held. Then access again, under the
  // lock: the request may have been closed, or got its fifth photo, in between.
  await prisma.$transaction((tx) => assertMayAddPhoto(tx, me, requestId));
  const file = await checkUpload(publicId, parent, me.userId, 'MAINTENANCE_PHOTO');
  await savingDocument(parent, () =>
    prisma.$transaction(async (tx) => {
      await assertMayAddPhoto(tx, me, requestId);
      await tx.document.create({
        data: {
          ...file,
          originalFilename,
          category: 'MAINTENANCE_PHOTO',
          visibleToTenant: true,
          uploadedByUserId: me.userId,
          maintenanceRequestId: requestId,
        },
      });
      await tx.maintenanceRequest.update({
        where: { id: requestId },
        data: { updatedAt: new Date() }, // as a comment does
      });
    }),
  );
  return getMyRequest(me, requestId);
}
