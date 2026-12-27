import type { Prisma } from '../../../generated/prisma/client.js';

// The last guard before a log leaves the API (group H). Nothing secret is written to these
// tables in the first place: the audit rows of passwords and invites hold ids and times, and an
// email's row holds ids to write it from. But the audit log keeps "whatever changed", from about
// fifty places, and one of them could get it wrong some day. So what looks like a password, a
// token or a link is hidden here, whoever wrote it.

const HIDDEN = '[hidden]';

// Names of fields whose value is never shown.
const SECRET_NAME = /password|token|secret|hash|signature|cookie|link|url/i;
// A web address: a one-time link carries its token.
const WEB_ADDRESS = /\bhttps?:\/\/\S+/gi;
// 40 letters and digits in a row: our tokens have 43, hashes 64. An id has 36, dashes included.
const LONG_CODE = /[A-Za-z0-9_-]{40,}/g;

export function redactText(text: string): string {
  return text.replace(WEB_ADDRESS, HIDDEN).replace(LONG_CODE, HIDDEN);
}

// Walks any JSON value: objects and lists inside it too. Recursive, like JSON itself.
export function redact(value: Prisma.JsonValue): Prisma.JsonValue {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([name, inside]) => [
        name,
        SECRET_NAME.test(name) ? HIDDEN : redact(inside ?? null),
      ]),
    );
  }
  return value; // a number, true, false or null
}
