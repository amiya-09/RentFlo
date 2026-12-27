import { z } from 'zod';
import { DocumentCategory } from '../../../generated/prisma/enums.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { idSchema, queryFlagSchema } from '../../lib/validation.js';
import { PARENT_FIELDS, type Parent } from './documents.rules.js';

const parentIds = {
  buildingId: idSchema.optional(),
  flatId: idSchema.optional(),
  tenantId: idSchema.optional(),
  leaseId: idSchema.optional(),
  maintenanceRequestId: idSchema.optional(),
  expenseId: idSchema.optional(),
};

// Turns the one id that was sent into { field, id }, or refuses none and several.
function parentOf<B extends Partial<Record<Parent['field'], string>>>(
  body: B,
  ctx: z.RefinementCtx,
) {
  const parents = PARENT_FIELDS.flatMap((field): Parent[] => {
    const id = body[field];
    return id === undefined ? [] : [{ field, id }];
  });
  const [parent] = parents;
  if (parent === undefined || parents.length > 1) {
    ctx.addIssue({
      code: 'custom',
      message: `Say what this document belongs to: exactly one of ${PARENT_FIELDS.join(', ')}`,
    });
    return z.NEVER;
  }
  return { ...body, parent };
}

// Only shown, never used as a path. No control characters: Postgres can't store a NUL.
const filename = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^\P{Cc}*$/u, "The file's name has characters that can't be shown");

// The name we gave the file when we signed its upload. Which folder it must be in is the
// service's to say.
const publicId = z.string().min(1).max(300);

export const uploadSignatureBodySchema = z
  .strictObject({ ...parentIds, category: z.enum(DocumentCategory) })
  .transform(parentOf);
export type UploadSignatureBody = z.infer<typeof uploadSignatureBodySchema>;

export const createDocumentBodySchema = z
  .strictObject({
    ...parentIds,
    publicId,
    originalFilename: filename,
    category: z.enum(DocumentCategory),
    visibleToTenant: z.boolean().default(false),
  })
  .transform(parentOf);
export type CreateDocumentBody = z.infer<typeof createDocumentBodySchema>;

export const updateDocumentBodySchema = z
  .strictObject({
    originalFilename: filename,
    category: z.enum(DocumentCategory),
    visibleToTenant: z.boolean(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');
export type UpdateDocumentBody = z.infer<typeof updateDocumentBodySchema>;

export const listDocumentsQuerySchema = z.strictObject({
  ...pageQuerySchema.shape,
  ...parentIds,
  category: z.enum(DocumentCategory).optional(),
  archived: queryFlagSchema,
});
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

// ── The tenants (/me): photos of their own household's requests, nothing else ──

export const myUploadSignatureBodySchema = z.strictObject({ maintenanceRequestId: idSchema });
export const attachPhotoBodySchema = z.strictObject({ publicId, originalFilename: filename });
export type AttachPhotoBody = z.infer<typeof attachPhotoBodySchema>;

export const listMyDocumentsQuerySchema = z.strictObject(pageQuerySchema.shape);
export type ListMyDocumentsQuery = z.infer<typeof listMyDocumentsQuerySchema>;
