import { mailEnv } from '../config/mailEnv.js';

// Links to the frontend, for emails the worker sends.

export function appUrl(path = '/'): string {
  return new URL(path, mailEnv.APP_URL).toString();
}

// A link with a one-time token. The token goes in the fragment (#...), which browsers never send
// to any server, so it stays out of access logs, and a program that opens every link in an email
// can't use it up (the same as inviteLink in tenantInvites.ts).
export function tokenLink(path: '/reset-password' | '/confirm-email', rawToken: string): string {
  const url = new URL(path, mailEnv.APP_URL);
  url.hash = `token=${rawToken}`;
  return url.toString();
}
