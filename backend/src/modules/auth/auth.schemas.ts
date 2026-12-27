import { z } from 'zod';
import { emailSchema, newPasswordSchema } from '../../lib/validation.js';

export const loginBodySchema = z.object({
  // Trimmed and lowercased (lib/validation.ts), so "  Owner@Example.COM " finds the row
  // the seed stored as "owner@example.com".
  email: emailSchema,
  // No 12-character minimum here: that rule applies when a password is set, not when one
  // is checked. The maximum caps how much work one request can make scrypt do.
  password: z.string().min(1).max(128),
});

export type LoginBody = z.infer<typeof loginBodySchema>;

// The token of an emailed one-time link. Any string up to 256 characters: a value that isn't a
// live token, including a malformed one, gets the same generic 400 as an unknown token. The cap
// stops anyone making us hash a huge string.
const linkToken = z.string().min(1).max(256);

export const acceptInviteBodySchema = z.object({
  token: linkToken,
  password: newPasswordSchema,
});

export type AcceptInviteBody = z.infer<typeof acceptInviteBodySchema>;

export const forgotPasswordBodySchema = z.object({ email: emailSchema });

export const resetPasswordBodySchema = z.object({
  token: linkToken,
  password: newPasswordSchema,
});

export type ResetPasswordBody = z.infer<typeof resetPasswordBodySchema>;

export const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(128), // checked, not set: no minimum, as at login
  newPassword: newPasswordSchema,
});

export type ChangePasswordBody = z.infer<typeof changePasswordBodySchema>;

export const confirmEmailBodySchema = z.object({
  token: linkToken,
  password: z.string().min(1).max(128), // checked, not set: no minimum, as at login
});

export type ConfirmEmailBody = z.infer<typeof confirmEmailBodySchema>;
