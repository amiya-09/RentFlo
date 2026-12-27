import type { DocumentCategory } from '../../../generated/prisma/enums.js';
import type { ErrorDetail } from '../../lib/AppError.js';

// What may be uploaded, and where it may hang (SPEC rule 12, ARCHITECTURE §5 "Documents").

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

// The formats as Cloudinary names them, and the type we store for each.
const MIME_TYPES = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
} as const;

// keyof typeof X: the names of an object's keys as a type, here 'jpg' | 'png' | 'webp' | 'pdf'.
export type FileFormat = keyof typeof MIME_TYPES;
export type FileMimeType = (typeof MIME_TYPES)[FileFormat];

const IMAGE_FORMATS = ['jpg', 'png', 'webp'] as const satisfies readonly FileFormat[];
const ALL_FORMATS = [...IMAGE_FORMATS, 'pdf'] as const satisfies readonly FileFormat[];

export function formatsFor(category: DocumentCategory): readonly FileFormat[] {
  return category === 'MAINTENANCE_PHOTO' ? IMAGE_FORMATS : ALL_FORMATS;
}

export function mimeTypeOf(format: FileFormat): FileMimeType {
  return MIME_TYPES[format];
}

export function formatOf(mimeType: string): FileFormat {
  const format = ALL_FORMATS.find((one) => MIME_TYPES[one] === mimeType);
  if (format === undefined) {
    throw new Error(`No format for ${mimeType}`); // the CHECK Document_file rules it out
  }
  return format;
}

// The record a document belongs to: exactly one of these six columns is set.
export const PARENT_FIELDS = [
  'buildingId',
  'flatId',
  'tenantId',
  'leaseId',
  'maintenanceRequestId',
  'expenseId',
] as const;
export type ParentField = (typeof PARENT_FIELDS)[number];

export interface Parent {
  field: ParentField;
  id: string;
}

export const PARENT_NAMES: Record<ParentField, string> = {
  buildingId: 'Building',
  flatId: 'Flat',
  tenantId: 'Tenant',
  leaseId: 'Lease',
  maintenanceRequestId: 'Request',
  expenseId: 'Expense',
};

// Where each kind of paper goes. null: not something anybody uploads; the agreement is drawn
// from the lease. A new category won't compile until it has its line here.
const CATEGORY_PARENT: Record<DocumentCategory, ParentField | 'ANY' | null> = {
  LEASE_AGREEMENT: null,
  SIGNED_AGREEMENT: 'leaseId',
  ID_PROOF: 'tenantId',
  EXPENSE_RECEIPT: 'expenseId',
  MAINTENANCE_PHOTO: 'maintenanceRequestId',
  OTHER: 'ANY',
};

// Whose tenants could see it. A building's or an expense's papers are the Owner's alone.
const SHAREABLE: readonly ParentField[] = ['tenantId', 'leaseId', 'maintenanceRequestId'];

export function placeProblems(
  category: DocumentCategory,
  field: ParentField,
  visibleToTenant = false,
): ErrorDetail[] {
  const problems: ErrorDetail[] = [];
  const belongs = CATEGORY_PARENT[category];
  if (belongs === null) {
    problems.push({
      path: ['category'],
      message: 'The agreement is made from the lease. Upload the signed copy instead.',
    });
  } else if (belongs !== 'ANY' && belongs !== field) {
    const name = PARENT_NAMES[belongs].toLowerCase();
    problems.push({ path: ['category'], message: `This kind of document belongs to a ${name}.` });
  }
  if (visibleToTenant && !SHAREABLE.includes(field)) {
    problems.push({
      path: ['visibleToTenant'],
      message: 'Only the documents of a tenant, a lease or a request can be shown to tenants.',
    });
  }
  return problems;
}
