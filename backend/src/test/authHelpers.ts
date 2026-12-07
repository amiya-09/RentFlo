import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Role } from '../../generated/prisma/enums.js';
import { app } from '../app.js';
import { hashPassword } from '../lib/password.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';

// Shared by the auth route test files. These run the real app against the test Postgres
// and Redis db 1 (src/test/setup.ts empties both before each test).

export const ALLOWED_ORIGIN = 'http://localhost:5173'; // CORS_ORIGIN in vitest.config.ts
export const PASSWORD = 'correct horse battery staple';

export interface NewUser {
  email?: string;
  role?: Role;
  password?: string | null; // null = invited tenant who hasn't set a password yet
  loginEnabled?: boolean;
}

export async function createUser(options: NewUser = {}) {
  const password = options.password === undefined ? PASSWORD : options.password;
  return prisma.user.create({
    data: {
      email: options.email ?? `tenant-${randomUUID()}@example.com`,
      role: options.role ?? 'TENANT',
      name: 'Test User',
      passwordHash: password === null ? null : await hashPassword(password),
      loginEnabled: options.loginEnabled ?? true,
    },
  });
}

export function postLogin(body: object | string) {
  return request(app).post('/api/v1/auth/login').set('Origin', ALLOWED_ORIGIN).send(body);
}

// Splits "rf_rt=abc; Max-Age=...; Path=/api/v1/auth; HttpOnly" into its value and attributes.
export function getRefreshCookie(res: request.Response): { value: string; attributes: string[] } {
  const cookie = res.get('Set-Cookie')?.find((c) => c.startsWith('rf_rt='));
  if (!cookie) throw new Error('Response did not set the rf_rt cookie');
  const [pair = '', ...attributes] = cookie.split('; ');
  return { value: pair.slice('rf_rt='.length), attributes };
}

// Session keys only. Login attempts also leave rate-limit counters (auth:rl:...),
// which a failed login is supposed to create.
export async function sessionKeys(): Promise<string[]> {
  const keys = await redis.keys('auth:*');
  return keys.filter((key) => !key.startsWith('auth:rl:'));
}
