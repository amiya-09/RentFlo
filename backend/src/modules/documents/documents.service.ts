import type { Prisma } from '../../../generated/prisma/client.js';
import type { DocumentCategory, Role } from '../../../generated/prisma/enums.js';
import { atField, notFound, validationFailed } from '../../lib/AppError.js';
import { alreadyArchivedError, archivedError } from '../../lib/archivalErrors.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { linkTo, type FileLink } from './documents.links.js';
import {
  PARENT_FIELDS,
  PARENT_NAMES,
  placeProblems,
  type Parent,
  type ParentField,
} from './documents.rules.js';
import type {
  CreateDocumentBody,
  ListDocumentsQuery,
  UpdateDocumentBody,
  UploadSignatureBody,
} from './documents.schemas.js';
import {
  checkUpload,
  savingDocument,
  signUpload,
  type UploadPermission,
} from './documents.uploads.js';

// The Owner's side of documents (SPEC rule 12, ARCHITECTURE §5 "Documents"). A document is never
// deleted, only archived, and its file stays in Cloudinary.

const flatSelect = {
  select: { number: true, floor: { select: { building: { select: { name: true } } } } },
} satisfies Prisma.FlatDefaultArgs;

const documentSelect = {
  id: true,
  originalFilename: true,
  mimeType: true,
  sizeBytes: true,
  category: true,
  visibleToTenant: true,
  archivedAt: true,
  createdAt: true,
  buildingId: true,
  flatId: true,
  tenantId: true,
  leaseId: true,
  maintenanceRequestId: true,
  expenseId: true,
  uploadedBy: { select: { name: true, role: true } },
  building: { select: { name: true } },
  flat: flatSelect,
  tenant: { select: { user: { select: { name: true } } } },
  lease: { select: { flat: flatSelect } },
  maintenanceRequest: { select: { number: true, title: true } },
  expense: { select: { description: true } },
} satisfies Prisma.DocumentSelect;

type DocumentRow = Prisma.DocumentGetPayload<{ select: typeof documentSelect }>;

export interface DocumentView {
  id: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  category: DocumentCategory;
  visibleToTenant: boolean;
  parent: Parent & { name: string }; // field: 'leaseId', …; the same name the filters use
  uploadedBy: { name: string; role: Role };
  archivedAt: Date | null;
  createdAt: Date;
  allowedActions: ('EDIT' | 'ARCHIVE')[];
}

function parentOf(row: Pick<DocumentRow, ParentField>): Parent {
  for (const field of PARENT_FIELDS) {
    const id = row[field];
    if (id !== null) {
      return { field, id };
    }
  }
  throw new Error('A document without a parent'); // Document_exactly_one_parent rules it out
}

// How the list names what a document belongs to.
function parentName(row: DocumentRow): string {
  const flat = row.flat ?? row.lease?.flat;
  if (flat !== undefined && flat !== null) {
    return `${flat.number}, ${flat.floor.building.name}`;
  }
  const { maintenanceRequest: request } = row;
  if (request !== null) {
    return `#${request.number} ${request.title}`;
  }
  return row.building?.name ?? row.tenant?.user.name ?? row.expense?.description ?? '';
}

function toDocumentView(row: DocumentRow): DocumentView {
  return {
    id: row.id,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    category: row.category,
    visibleToTenant: row.visibleToTenant,
    parent: { ...parentOf(row), name: parentName(row) },
    uploadedBy: { name: row.uploadedBy.name, role: row.uploadedBy.role },
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    allowedActions: row.archivedAt === null ? ['EDIT', 'ARCHIVE'] : [],
  };
}

// Archived records may take documents: papers often arrive after a tenant has left.
async function parentExists({ field, id }: Parent): Promise<boolean> {
  const where = { id };
  const count = {
    buildingId: () => prisma.building.count({ where }),
    flatId: () => prisma.flat.count({ where }),
    tenantId: () => prisma.tenant.count({ where }),
    leaseId: () => prisma.lease.count({ where }),
    maintenanceRequestId: () => prisma.maintenanceRequest.count({ where }),
    expenseId: () => prisma.expense.count({ where }),
  } satisfies Record<ParentField, () => Promise<number>>;
  return (await count[field]()) > 0;
}

async function checkPlace(
  category: DocumentCategory,
  parent: Parent,
  visibleToTenant?: boolean,
): Promise<void> {
  const problems = placeProblems(category, parent.field, visibleToTenant);
  if (problems.length > 0) {
    throw validationFailed(problems);
  }
  if (!(await parentExists(parent))) {
    throw atField(notFound(PARENT_NAMES[parent.field]), [parent.field]);
  }
}

export async function signDocumentUpload(
  { category, parent }: UploadSignatureBody,
  userId: string,
): Promise<UploadPermission> {
  await checkPlace(category, parent);
  return signUpload(parent, userId, category);
}

export async function createDocument(
  { category, parent, visibleToTenant, originalFilename, publicId }: CreateDocumentBody,
  userId: string,
): Promise<DocumentView> {
  await checkPlace(category, parent, visibleToTenant);
  const file = await checkUpload(publicId, parent, userId, category);
  const row = await savingDocument(parent, () =>
    prisma.document.create({
      data: {
        ...file,
        originalFilename,
        category,
        visibleToTenant,
        uploadedByUserId: userId,
        [parent.field]: parent.id,
      },
      select: documentSelect,
    }),
  );
  return toDocumentView(row);
}

// Newest first. Without ?archived=true, only the ones that aren't.
export async function listDocuments({
  limit,
  cursor,
  archived,
  ...exact
}: ListDocumentsQuery): Promise<Page<DocumentView>> {
  const rows = await prisma.document.findMany({
    where: {
      AND: [exact, { archivedAt: archived ? { not: null } : null }, pageWhere(cursor, 'desc')],
    },
    orderBy: { id: 'desc' },
    take: limit + 1,
    select: documentSelect,
  });
  const page = toPage(rows, limit);
  return { items: page.items.map(toDocumentView), nextCursor: page.nextCursor };
}

// The Owner can still open an archived document.
export async function getDocumentLink(id: string): Promise<FileLink> {
  const row = await prisma.document.findUnique({
    where: { id },
    select: { cloudinaryPublicId: true, mimeType: true },
  });
  if (row === null) {
    throw notFound('Document');
  }
  return linkTo(row);
}

// The lock makes an edit and an archive of one document queue, so neither writes on a state the
// other has just changed.
async function lockDocument(tx: Prisma.TransactionClient, id: string): Promise<DocumentRow> {
  await tx.$queryRaw`SELECT id FROM "Document" WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.document.findUnique({ where: { id }, select: documentSelect });
  if (row === null) {
    throw notFound('Document');
  }
  return row;
}

export async function updateDocument(id: string, body: UpdateDocumentBody): Promise<DocumentView> {
  const row = await prisma.$transaction(async (tx) => {
    const before = await lockDocument(tx, id);
    if (before.archivedAt !== null) {
      throw archivedError('document');
    }
    const category = body.category ?? before.category;
    const problems = placeProblems(
      category,
      parentOf(before).field,
      body.visibleToTenant ?? before.visibleToTenant,
    );
    if (category === 'MAINTENANCE_PHOTO' && before.mimeType === 'application/pdf') {
      problems.push({ path: ['category'], message: "A PDF isn't a photo." });
    }
    if (problems.length > 0) {
      throw validationFailed(problems);
    }
    return tx.document.update({ where: { id }, data: body, select: documentSelect });
  });
  return toDocumentView(row);
}

export async function archiveDocument(id: string): Promise<DocumentView> {
  const row = await prisma.$transaction(async (tx) => {
    const { archivedAt } = await lockDocument(tx, id);
    if (archivedAt !== null) {
      throw alreadyArchivedError('document');
    }
    return tx.document.update({
      where: { id },
      data: { archivedAt: new Date() },
      select: documentSelect,
    });
  });
  return toDocumentView(row);
}
