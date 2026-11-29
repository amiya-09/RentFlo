import { z } from 'zod';

export const loginBodySchema = z.object({
  // Trim and lowercase before checking the format, so "  Owner@Example.COM " finds the
  // row the seed stored as "owner@example.com".
  email: z.string().trim().toLowerCase().pipe(z.email()),
  // No 12-character minimum here: that rule applies when a password is set, not when one
  // is checked. The maximum caps how much work one request can make scrypt do.
  password: z.string().min(1).max(128),
});

export type LoginBody = z.infer<typeof loginBodySchema>;
