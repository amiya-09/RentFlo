import { z } from 'zod';
import { pageQuerySchema } from '../../lib/pagination.js';
import { idSchema, queryFlagSchema } from '../../lib/validation.js';

const fields = {
  // One line: it's the subject of the email too.
  title: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\r\n]*$/, 'Use a single line'),
  body: z.string().trim().min(1).max(5000),
  isPinned: z.boolean(),
  // A moment with its time zone, in the future (checked in the service). Null: until archived.
  expiresAt: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .nullable(),
  buildingId: idSchema.nullable(), // null: every building
};

export const createAnnouncementBodySchema = z.strictObject({
  ...fields,
  isPinned: fields.isPinned.default(false),
  expiresAt: fields.expiresAt.default(null),
  // Required, so "every tenant I have" is always something the Owner chose.
  buildingId: fields.buildingId,
});
export type CreateAnnouncementBody = z.infer<typeof createAnnouncementBodySchema>;

export const updateAnnouncementBodySchema = z
  .strictObject(fields)
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');
export type UpdateAnnouncementBody = z.infer<typeof updateAnnouncementBodySchema>;

export const listAnnouncementsQuerySchema = z.strictObject({
  ...pageQuerySchema.shape,
  archived: queryFlagSchema, // true: the archived ones too
  buildingId: z.uuid().optional(), // this building's own, without those for every building
});
export type ListAnnouncementsQuery = z.infer<typeof listAnnouncementsQuerySchema>;
