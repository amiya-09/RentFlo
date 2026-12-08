import { randomUUID } from 'node:crypto';
import { SignJWT, UnsecuredJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken, verifyAccessToken } from './jwt.js';

const userId = randomUUID();
const secret = new TextEncoder().encode(process.env.JWT_ACCESS_SECRET);

// Builds a token like signAccessToken does, but lets a test change one part of it.
function customToken(overrides: { issuer?: string; audience?: string; role?: string }) {
  return new SignJWT({ role: overrides.role ?? 'OWNER' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuer(overrides.issuer ?? 'rentflo-api')
    .setAudience(overrides.audience ?? 'rentflo-app')
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(secret);
}

const invalid = { statusCode: 401, code: 'INVALID_TOKEN' };

describe('access tokens', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('round-trips the user id and role', async () => {
    const token = await signAccessToken({ userId, role: 'TENANT' });
    await expect(verifyAccessToken(token)).resolves.toEqual({ userId, role: 'TENANT' });
  });

  it('is still valid just before 15 minutes and expired just after', async () => {
    // Fake only Date, so jose's promises still run normally.
    vi.useFakeTimers({ toFake: ['Date'] });
    const token = await signAccessToken({ userId, role: 'OWNER' });

    vi.advanceTimersByTime((ACCESS_TOKEN_TTL_SECONDS - 1) * 1000);
    await expect(verifyAccessToken(token)).resolves.toMatchObject({ userId });

    vi.advanceTimersByTime(2000);
    await expect(verifyAccessToken(token)).rejects.toMatchObject({
      statusCode: 401,
      code: 'TOKEN_EXPIRED',
    });
  });

  it('rejects a token whose payload was edited', async () => {
    const token = await signAccessToken({ userId, role: 'TENANT' });
    const [header, , signature] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ sub: userId, role: 'OWNER', iss: 'rentflo-api', aud: 'rentflo-app' }),
    ).toString('base64url');
    await expect(
      verifyAccessToken(`${header}.${forgedPayload}.${signature}`),
    ).rejects.toMatchObject(invalid);
  });

  it('rejects a token signed with a different secret', async () => {
    const otherKey = new TextEncoder().encode('another-secret-that-is-at-least-32-chars');
    const token = await new SignJWT({ role: 'OWNER' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer('rentflo-api')
      .setAudience('rentflo-app')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(otherKey);
    await expect(verifyAccessToken(token)).rejects.toMatchObject(invalid);
  });

  it('rejects an unsigned "alg: none" token', async () => {
    const token = new UnsecuredJWT({ role: 'OWNER' })
      .setSubject(userId)
      .setIssuer('rentflo-api')
      .setAudience('rentflo-app')
      .setIssuedAt()
      .setExpirationTime('15m')
      .encode();
    await expect(verifyAccessToken(token)).rejects.toMatchObject(invalid);
  });

  it('rejects the wrong issuer or audience', async () => {
    await expect(verifyAccessToken(await customToken({ issuer: 'evil' }))).rejects.toMatchObject(
      invalid,
    );
    await expect(verifyAccessToken(await customToken({ audience: 'evil' }))).rejects.toMatchObject(
      invalid,
    );
  });

  it('rejects a correctly signed token with an unknown role', async () => {
    await expect(verifyAccessToken(await customToken({ role: 'ADMIN' }))).rejects.toMatchObject(
      invalid,
    );
  });

  it('rejects garbage', async () => {
    await expect(verifyAccessToken('not-a-jwt')).rejects.toMatchObject(invalid);
  });
});
