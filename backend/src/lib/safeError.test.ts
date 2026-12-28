import { describe, expect, it } from 'vitest';
import { createUser } from '../test/authHelpers.js';
import { errorMessage, maskPersonal, safeError } from './safeError.js';
import { prisma } from './prisma.js';

// Real errors from a real Postgres: what they hold is the point.
const EMAIL = 'asha.rao@example.com';
const PHONE = '+91 98765 43210';
const PERSONAL = /asha|rao|98765/i;

async function errorOf(work: PromiseLike<unknown>): Promise<Error> {
  try {
    await work;
  } catch (err) {
    if (err instanceof Error) return err;
  }
  throw new Error('That should have failed');
}

describe('errorMessage', () => {
  it('a duplicate email: says which rule, not whose', async () => {
    await createUser({ email: EMAIL });
    const err = await errorOf(
      prisma.user.create({
        data: { email: EMAIL, name: 'Asha Rao', phone: PHONE, role: 'TENANT' },
      }),
    );
    expect(errorMessage(err)).toBe(
      'Prisma P2002 on User: duplicate key value violates unique constraint "User_email_key"',
    );
    const full = safeError(err);
    expect(full).toMatch(/\n\s+at /); // where in our code
    expect(full).not.toMatch(PERSONAL);
  });

  it('a wrong argument: Prisma prints the whole query, so none of it is kept', async () => {
    const data = {
      email: EMAIL,
      name: 5 as unknown as string,
      phone: PHONE,
      role: 'TENANT' as const,
    };
    const err = await errorOf(prisma.user.create({ data }));
    expect(err.message).toContain(EMAIL); // what used to be logged
    expect(errorMessage(err)).toMatch(/^PrismaClientValidationError/);
    expect(safeError(err)).not.toMatch(PERSONAL);
  });

  it('a value Postgres refuses is left out of its sentence', async () => {
    const err = await errorOf(prisma.$queryRaw`SELECT ${'Asha Rao'}::text::uuid`);
    expect(errorMessage(err)).toBe('Prisma P2010: invalid input syntax for type uuid: "…"');
  });

  it('keeps an ordinary message, and masks what is personal in it', () => {
    const id = '01a2bb46-fcef-772e-9e51-eceb1ac16726';
    expect(errorMessage(new Error(`Payment ${id} has no order`))).toBe(
      `Payment ${id} has no order`,
    );
    expect(errorMessage(new Error(`No reply from <${EMAIL}>, ${PHONE}`))).toBe(
      'No reply from <[email]>, [number]',
    );
    expect(errorMessage('just text')).toBe('just text');
  });

  it('says what an error was caused by', () => {
    const err = new Error('fetch failed', { cause: new Error(`refused for ${EMAIL}`) });
    expect(safeError(err)).toMatch(/caused by: refused for \[email\]$/);
  });
});

it('masks emails, phone numbers and tokens, and nothing that only looks a little like them', () => {
  const token = 'a'.repeat(43);
  expect(maskPersonal(`${EMAIL} 9876543210, 98765-43210, ${token}`)).toBe(
    '[email] [number], [number], [redacted]',
  );
  const fine = 'INV-2026-00012, ₹15,000, 2026-12-28, pay_Abc123DEF456gh, port 5432, 10000 ms';
  expect(maskPersonal(fine)).toBe(fine);
});
