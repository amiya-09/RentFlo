import { z } from 'zod';
import {
  MaintenanceCategory,
  MaintenancePriority,
  MaintenanceStatus,
} from '../../../generated/prisma/enums.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { idSchema, queryFlagValueSchema, reasonSchema } from '../../lib/validation.js';

// One line: it's the subject of the emails too.
const title = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\r\n]*$/, 'Use a single line');
const text = z.string().trim().min(1).max(2000);
const vendorName = z.string().trim().min(1).max(100);
const vendorPhone = z.string().trim().min(1).max(30); // free text by design (SPEC rule 4)
// A moment with its time zone, as `Date.toISOString()` writes it.
const moment = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

const what = {
  // Made once by the form when it opens and sent with every try, so a double click or a retry
  // raises one request (as for payments).
  requestId: idSchema,
  title,
  description: text,
  category: z.enum(MaintenanceCategory),
  priority: z.enum(MaintenancePriority).default('MEDIUM'),
};

// POST /maintenance: a flat, or a building for a common area such as the lift.
export const createRequestBodySchema = z
  .strictObject({ ...what, flatId: idSchema.optional(), buildingId: idSchema.optional() })
  .refine((body) => (body.flatId === undefined) !== (body.buildingId === undefined), {
    path: ['flatId'],
    message: 'Choose a flat, or a building for a common area.',
  });
export type CreateRequestBody = z.infer<typeof createRequestBodySchema>;

// POST /me/maintenance
export const createMyRequestBodySchema = z.strictObject({ ...what, leaseId: idSchema });
export type CreateMyRequestBody = z.infer<typeof createMyRequestBodySchema>;

// Absent = leave it, null = clear it, as on every PATCH.
export const updateRequestBodySchema = z
  .strictObject({
    category: z.enum(MaintenanceCategory),
    priority: z.enum(MaintenancePriority),
    vendorName: vendorName.nullable(),
    vendorPhone: vendorPhone.nullable(),
    scheduledFor: moment.nullable(),
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Send at least one field to change');
export type UpdateRequestBody = z.infer<typeof updateRequestBodySchema>;

export const startBodySchema = z.strictObject({
  vendorName: vendorName.optional(),
  vendorPhone: vendorPhone.optional(),
  scheduledFor: moment.optional(),
});
export type StartBody = z.infer<typeof startBodySchema>;

export const noteBodySchema = z.strictObject({ note: text }); // resolve, and every comment
export const reasonBodySchema = z.strictObject({ reason: reasonSchema }); // reject, reopen
export const withdrawBodySchema = z.strictObject({ reason: reasonSchema.optional() });

const listFilters = {
  ...pageQuerySchema.shape,
  status: z.enum(MaintenanceStatus).optional(),
  // true: still to be done (OPEN and IN_PROGRESS). false: the rest. Left out: all of them.
  open: queryFlagValueSchema.optional(),
};

export const listRequestsQuerySchema = z.strictObject({
  ...listFilters,
  buildingId: z.uuid().optional(),
  flatId: z.uuid().optional(),
  priority: z.enum(MaintenancePriority).optional(),
  category: z.enum(MaintenanceCategory).optional(),
});
export type ListRequestsQuery = z.infer<typeof listRequestsQuerySchema>;

export const listMyRequestsQuerySchema = z.strictObject(listFilters);
export type ListMyRequestsQuery = z.infer<typeof listMyRequestsQuerySchema>;
