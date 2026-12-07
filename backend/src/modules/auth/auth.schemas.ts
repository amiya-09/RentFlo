import { z } from 'zod';
import { emailSchema } from '../../lib/validation.js';

export const loginBodySchema = z.object({
  // Trimmed and lowercased (lib/validation.ts), so "  Owner@Example.COM " finds the row
  // the seed stored as "owner@example.com".
  email: emailSchema,
  // No 12-character minimum here: that rule applies when a password is set, not when one
  // is checked. The maximum caps how much work one request can make scrypt do.
  password: z.string().min(1).max(128),
});

export type LoginBody = z.infer<typeof loginBodySchema>;
