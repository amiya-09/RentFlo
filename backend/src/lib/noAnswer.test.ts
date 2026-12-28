import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../middleware/errorHandler.js';
import { createUser } from '../test/authHelpers.js';
import { isNoAnswer } from './noAnswer.js';
import { prisma } from './prisma.js';
import { requestContext } from './requestContext.js';

// Which errors mean "our Postgres or Redis didn't answer", and what the caller is told. The errors
// of services that really stop answering are in src/frozen.

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

const errorOf = async (work: Promise<unknown>) =>
  work.then(() => null).catch((err: unknown) => err);

// Out of time after 50 ms, as a transaction is that waited too long.
const outOfTime = () =>
  prisma.$transaction(
    async (tx) => {
      await tx.user.count();
      await new Promise((resolve) => setTimeout(resolve, 120));
      await tx.user.count();
    },
    { timeout: 50 },
  );

describe('isNoAnswer', () => {
  it('no: refusals, bugs, and anything else', async () => {
    await createUser({ email: 'a@example.com' });
    const errors = [
      await errorOf(createUser({ email: 'a@example.com' })), // P2002
      await errorOf(prisma.user.findUniqueOrThrow({ where: { email: 'b@example.com' } })), // P2025
      await errorOf(prisma.$queryRaw`SELECT 1/0`),
      new Error('Redis is down'), // what the tests of a stopped Redis throw
      new TypeError('x is undefined'),
      'text',
      null,
    ];
    expect(errors.map(isNoAnswer)).toEqual(errors.map(() => false));
  });

  it('yes: a transaction out of time, no free connection, and what the libraries only say', async () => {
    expect(isNoAnswer(await errorOf(outOfTime()))).toBe(true);
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const said = [
      'Command timed out',
      'Connection is closed.',
      'Connection terminated unexpectedly',
    ];
    for (const err of [refused, ...said.map((message) => new Error(message))]) {
      expect(isNoAnswer(err), err.message).toBe(true);
    }
  });
});

describe('what the caller is told', () => {
  const answerTo = (handler: RequestHandler) =>
    request(express().use(requestContext).get('/', handler).use(errorHandler)).get('/');

  it('503 and when to try again, if nothing that may be saved was sent', async () => {
    const res = await answerTo(() => {
      throw new Error('Command timed out');
    });
    expect(res.status).toBe(503);
    expect(res.headers).toMatchObject({ 'retry-after': '5', 'cache-control': 'no-store' });
    expect(res.body.error.code).toBe('SERVER_BUSY');
  });

  it("500 and no 'try again', once a transaction had started", async () => {
    const res = await answerTo(async () => {
      await outOfTime();
    });
    expect(res.status).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body.error.code).toBe('OUTCOME_UNKNOWN');
    expect(res.body.error.message).not.toMatch(/try again/i);
  });

  it('a write that finished and a read that did not: unknown as well', async () => {
    const res = await answerTo(async () => {
      await createUser({ email: 'c@example.com' });
      throw new Error('Connection terminated unexpectedly');
    });
    expect(res.body.error.code).toBe('OUTCOME_UNKNOWN');
  });
});
