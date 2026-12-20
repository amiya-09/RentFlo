import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { expect, vi } from 'vitest';
import type { LeaseTenantRole } from '../../generated/prisma/enums.js';
import { app } from '../app.js';
import { razorpayEnv } from '../config/razorpayEnv.js';
import { signAccessToken } from '../lib/jwt.js';
import { prisma } from '../lib/prisma.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from './leaseHelpers.js';
import { api, ownerToken } from './propertyHelpers.js';

// Shared by the tenant portal's test files (/api/v1/me).

export function primary(tenantId: string) {
  return { tenantId, role: 'PRIMARY' as LeaseTenantRole };
}

export function coTenant(tenantId: string) {
  return { tenantId, role: 'CO_TENANT' as LeaseTenantRole };
}

// An access token for the tenant's own user, as login would issue it.
export async function tokenOf(tenantId: string): Promise<string> {
  const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  return signAccessToken({ userId, role: 'TENANT' });
}

export function me(token: string, path: string) {
  return request(app).get(`/api/v1/me${path}`).set('Authorization', `Bearer ${token}`);
}

export function mePost(token: string, path: string, body: object) {
  return request(app).post(`/api/v1/me${path}`).set('Authorization', `Bearer ${token}`).send(body);
}

// What Razorpay's window hands the browser after a payment: the body of POST …/verify.
export function signedCheckout(
  orderId: string,
  razorpayPaymentId: string,
  secret = razorpayEnv.RAZORPAY_KEY_SECRET,
) {
  const razorpaySignature = createHmac('sha256', secret)
    .update(`${orderId}|${razorpayPaymentId}`)
    .digest('hex');
  return { razorpayPaymentId, razorpaySignature };
}

// Priya and Arjun share flat 101 (`home`). It's the renewal of `old`, which Arjun shared with
// Asha: Priya joined at the renewal, so `old` isn't hers to see. Meera lives in 102 (`other`).
export async function portalWorld() {
  const owner = await ownerToken();
  const [f101, f102, f103, f104] = await flatsOnOneFloor(owner, 4);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const arjun = await newTenant(owner, 'Arjun Mehta', 'arjun@example.com');
  const asha = await newTenant(owner, 'Asha Iyer', 'asha@example.com');
  const meera = await newTenant(owner, 'Meera Nair', 'meera@example.com');
  const old = await addLeaseWithRoster(f101!, 'ENDED', [primary(asha), coTenant(arjun)], {
    startDate: '2025-01-01',
    endDate: '2025-12-31',
  });
  const home = await addLeaseWithRoster(f101!, 'ACTIVE', [primary(priya), coTenant(arjun)], {
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    previousLeaseId: old,
  });
  const other = await addLeaseWithRoster(f102!, 'ACTIVE', [primary(meera)]);
  return { owner, f103: f103!, f104: f104!, priya, arjun, asha, meera, old, home, other };
}

export type PortalWorld = Awaited<ReturnType<typeof portalWorld>>;

// Money the Owner records by hand, through the real endpoint. Returns the payment's id.
export async function recordCash(
  owner: string,
  invoiceId: string,
  payerTenantId: string,
  amountPaise: number,
): Promise<string> {
  const res = await api(owner).post(`/invoices/${invoiceId}/payments`, {
    method: 'BANK_TRANSFER',
    amountPaise,
    paidOn: '2026-12-02',
    payerTenantId,
    reference: 'UTR-1',
    requestId: randomUUID(),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payment.id;
}

// Everything that would tell one roommate who another is inside the app, or how to reach them.
// Their name is the only thing the portal may show.
export async function privateValues(tenantIds: string[]): Promise<string[]> {
  await Promise.all(
    tenantIds.map(async (id, i) => {
      const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id } });
      await prisma.user.update({ where: { id: userId }, data: { phone: `+91987650000${i}` } });
    }),
  );
  const tenants = await prisma.tenant.findMany({
    where: { id: { in: tenantIds } },
    include: { user: true },
  });
  return tenants.flatMap(({ id, user }) => [id, user.id, user.email, user.phone!]);
}

// How many SQL statements reach Postgres while `work` runs. Counted in the driver, below
// Prisma, so a query per row can't hide. `work` must succeed.
export async function countStatements(work: () => PromiseLike<request.Response>): Promise<number> {
  const spy = vi.spyOn(pg.Client.prototype, 'query');
  try {
    expect((await work()).status).toBe(200);
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}
