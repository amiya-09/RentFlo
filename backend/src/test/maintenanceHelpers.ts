import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { api } from './propertyHelpers.js';
import { mePost, tokenOf } from './portalHelpers.js';

// Raising maintenance requests through the real endpoints, for the tests of everything about them.

export function requestBody(extra: object = {}) {
  return {
    requestId: randomUUID(),
    title: 'Leaking tap',
    description: 'The kitchen tap drips all night.',
    category: 'PLUMBING',
    ...extra,
  };
}

export async function raiseAs(tenantId: string, leaseId: string, extra: object = {}) {
  const res = await mePost(
    await tokenOf(tenantId),
    '/maintenance',
    requestBody({ leaseId, ...extra }),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.request as { id: string; number: number };
}

export async function raiseAsOwner(owner: string, place: object, extra: object = {}) {
  const res = await api(owner).post('/maintenance', requestBody({ ...place, ...extra }));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.request as { id: string; number: number };
}

// An action by the Owner that must succeed.
export async function ownerDoes(owner: string, id: string, action: string, body: object = {}) {
  const res = await api(owner).post(`/maintenance/${id}/${action}`, body);
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body.request;
}

export async function resolvedDaysAgo(id: string, days: number): Promise<void> {
  const resolvedAt = new Date(Date.now() - days * 86_400_000);
  await prisma.maintenanceRequest.update({ where: { id }, data: { resolvedAt } });
}
