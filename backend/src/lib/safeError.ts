import { Prisma } from '../../generated/prisma/client.js';
import { isRecord } from './validation.js';

// Errors for the log (piece 79). A Prisma error's message quotes the whole query it's about, so a
// log line about a duplicate email address would hold that address, and the rest of the row.

const EMAIL = /[^\s"'<>()@,;:=[\]{}]+@[^\s"'<>()@,;:=[\]{}]+\.[a-z]{2,}/gi;
// 10 or more digits, as people write phone numbers: +91 98765 43210, 98765-43210.
const PHONE = /(?<![\w-])\+?\d(?:[\s-]?\d){9,}(?![\w-])/g;
// Our links' and sessions' tokens are 43 characters of base64url, and JWTs are longer. Ids (36) stay.
const TOKEN = /[A-Za-z0-9_-]{43,}/g;

export function maskPersonal(text: string): string {
  return text.replace(EMAIL, '[email]').replace(TOKEN, '[redacted]').replace(PHONE, '[number]');
}

// Postgres's own sentence about the error, without the query: "duplicate key value violates unique
// constraint "User_email_key"". It names tables and constraints, never a row's values, except for
// the errors about a value itself (class 22: 'invalid input syntax for type uuid: "…"').
function postgresSaid(err: Prisma.PrismaClientKnownRequestError): string | null {
  const adapterError = err.meta?.['driverAdapterError'];
  const cause = isRecord(adapterError) ? adapterError['cause'] : undefined;
  if (!isRecord(cause) || typeof cause['originalMessage'] !== 'string') {
    return null;
  }
  const aboutAValue = String(cause['originalCode']).startsWith('22');
  const message = cause['originalMessage'];
  return maskPersonal(aboutAValue ? message.replace(/"[^"]*"/g, '"…"') : message);
}

// One line: what went wrong, without what it was about.
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return maskPersonal(String(err));
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const model = err.meta?.['modelName'];
    const said = postgresSaid(err);
    return [
      `Prisma ${err.code}`,
      typeof model === 'string' ? ` on ${model}` : '',
      said === null ? '' : `: ${said}`,
    ].join('');
  }
  // Prisma's other errors (a wrong argument, a failed raw query) are bugs, and quote too.
  if (err.name.startsWith('PrismaClient')) {
    return `${err.name}, in full only where it can't hold anybody's details: run the same thing in a test`;
  }
  return maskPersonal(err.message);
}

// The same with the lines of code it came from, which say more than any message.
export function safeError(err: unknown): string {
  const message = errorMessage(err);
  if (!(err instanceof Error)) {
    return message;
  }
  const frames = (err.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  const cause = err.cause === undefined ? [] : [`  caused by: ${errorMessage(err.cause)}`];
  return [`${err.name}: ${message}`, ...frames, ...cause].join('\n');
}
