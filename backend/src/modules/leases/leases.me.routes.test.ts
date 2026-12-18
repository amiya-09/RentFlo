import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 17b: the tenant portal's leases (GET /me/leases, /me/leases/:id), against the real
// app, test Postgres and test Redis. Leases are inserted directly (no activate until
// Phase 4); the fixture's default term is 2026-01-01 to 2026-11-30, rent 1,500,000.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

function primary(tenantId: string) {
  return { tenantId, role: 'PRIMARY' as LeaseTenantRole };
}

function coTenant(tenantId: string) {
  return { tenantId, role: 'CO_TENANT' as LeaseTenantRole };
}

// An access token for the tenant's own user, as login would issue it.
async function tokenOf(tenantId: string): Promise<string> {
  const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  return signAccessToken({ userId, role: 'TENANT' });
}

function me(token: string, path: string) {
  return request(app).get(`/api/v1/me${path}`).set('Authorization', `Bearer ${token}`);
}

const NOT_FOUND = { code: 'NOT_FOUND', message: 'Lease not found' };
const UNAUTHENTICATED = { code: 'UNAUTHENTICATED', message: 'Authentication required' };

// Priya: primary on an ACTIVE lease of 101 (Rahul co-tenant), co-tenant on an ENDED lease of
// 102 (Asha primary), and on a DRAFT (103) and a CANCELLED one (104). Rahul also has his own
// ACTIVE lease of 105.
async function setup() {
  const owner = await ownerToken();
  const [f1, f2, f3, f4, f5] = await flatsOnOneFloor(owner, 5);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
  const asha = await newTenant(owner, 'Asha Iyer', 'asha@example.com');
  const active = await addLeaseWithRoster(f1!, 'ACTIVE', [coTenant(rahul), primary(priya)]);
  const ended = await addLeaseWithRoster(f2!, 'ENDED', [primary(asha), coTenant(priya)], {
    startDate: '2024-01-01',
    endDate: '2024-11-30',
  });
  const draft = await addLeaseWithRoster(f3!, 'DRAFT', [primary(priya)], {
    startDate: '2027-01-01',
    endDate: '2027-11-30',
  });
  const cancelled = await addLeaseWithRoster(f4!, 'CANCELLED', [primary(priya)]);
  const rahulsOwn = await addLeaseWithRoster(f5!, 'ACTIVE', [primary(rahul)]);
  return { owner, priya, rahul, asha, active, ended, draft, cancelled, rahulsOwn };
}

// ── List ──

describe('GET /me/leases', () => {
  it("lists the tenant's own ACTIVE, NOTICE and ENDED leases, newest first, tenant fields only", async () => {
    const { priya, active, ended } = await setup();

    const res = await me(await tokenOf(priya), '/leases');
    expect(res.status).toBe(200);
    // Exact: no drafts or cancelled leases, no contact details, no Owner fields.
    expect(res.body).toEqual({
      items: [
        {
          id: active,
          status: 'ACTIVE',
          startDate: '2026-01-01',
          endDate: '2026-11-30',
          moveOutDate: null,
          monthlyRentPaise: 1_500_000,
          depositPaise: 0,
          flat: { number: '101' },
          floor: { number: 1, label: null },
          building: { name: 'Sunrise Apartments' },
          roommates: [
            { name: 'Priya Sharma', role: 'PRIMARY', isMe: true },
            { name: 'Rahul Verma', role: 'CO_TENANT', isMe: false },
          ],
        },
        {
          id: ended,
          status: 'ENDED',
          startDate: '2024-01-01',
          endDate: '2024-11-30',
          moveOutDate: '2024-11-30',
          monthlyRentPaise: 1_500_000,
          depositPaise: 0,
          flat: { number: '102' },
          floor: { number: 1, label: null },
          building: { name: 'Sunrise Apartments' },
          roommates: [
            { name: 'Asha Iyer', role: 'PRIMARY', isMe: false },
            { name: 'Priya Sharma', role: 'CO_TENANT', isMe: true },
          ],
        },
      ],
    });
  });

  it('gives a tenant without leases an empty list', async () => {
    const owner = await ownerToken();
    const meera = await newTenant(owner, 'Meera Nair', 'meera@example.com');

    const res = await me(await tokenOf(meera), '/leases');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [] });
  });
});

// ── Detail ──

describe('GET /me/leases/:id', () => {
  it("shows one of the tenant's leases with its terms and the building address", async () => {
    const { priya, active } = await setup();
    await prisma.lease.update({
      where: { id: active },
      data: { depositPaise: 3_000_000, terms: 'No pets.', noticePeriodDays: 45 },
    });

    const res = await me(await tokenOf(priya), `/leases/${active}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      lease: {
        id: active,
        status: 'ACTIVE',
        startDate: '2026-01-01',
        endDate: '2026-11-30',
        moveOutDate: null,
        monthlyRentPaise: 1_500_000,
        depositPaise: 3_000_000,
        flat: { number: '101' },
        floor: { number: 1, label: null },
        building: {
          name: 'Sunrise Apartments',
          address: {
            line1: '12 MG Road',
            line2: null,
            city: 'Bengaluru',
            state: 'Karnataka',
            pincode: '560001',
          },
        },
        roommates: [
          { name: 'Priya Sharma', role: 'PRIMARY', isMe: true },
          { name: 'Rahul Verma', role: 'CO_TENANT', isMe: false },
        ],
        noticePeriodDays: 45,
        terms: 'No pets.',
        activatedAt: '2026-01-01T00:00:00.000Z',
        endedAt: null,
      },
    });
  });

  it("is a 404 for another tenant's lease, an unknown id, and the tenant's own draft or cancelled lease", async () => {
    const { priya, draft, cancelled, rahulsOwn } = await setup();
    const token = await tokenOf(priya);

    for (const id of [rahulsOwn, randomUUID(), 'not-a-uuid', draft, cancelled]) {
      const res = await me(token, `/leases/${id}`);
      expect(res.status, id).toBe(404);
      expect(res.body.error, id).toEqual(NOT_FOUND);
    }
  });

  it('lets a co-tenant see the lease too: membership, not only the primary', async () => {
    const { rahul, active, rahulsOwn } = await setup();
    const token = await tokenOf(rahul);

    const list = await me(token, '/leases');
    expect(list.body.items.map((lease: { id: string }) => lease.id).sort()).toEqual(
      [active, rahulsOwn].sort(),
    );
    const detail = await me(token, `/leases/${active}`);
    expect(detail.status).toBe(200);
    expect(detail.body.lease.roommates).toEqual([
      { name: 'Priya Sharma', role: 'PRIMARY', isMe: false },
      { name: 'Rahul Verma', role: 'CO_TENANT', isMe: true },
    ]);
  });
});

// ── Who may use the portal ──

describe('portal access', () => {
  it('refuses a disabled or archived tenant at once, even with an unexpired token', async () => {
    const { owner, priya, asha, active, ended } = await setup();
    const priyaToken = await tokenOf(priya);
    expect((await me(priyaToken, '/leases')).status).toBe(200);

    // Disabled: the token is still valid for up to 15 minutes, but the portal says no now.
    const user = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    await prisma.user.update({ where: { id: user.userId }, data: { loginEnabled: false } });
    for (const path of ['/leases', `/leases/${active}`]) {
      const res = await me(priyaToken, path);
      expect(res.status, path).toBe(401);
      expect(res.body.error, path).toEqual(UNAUTHENTICATED);
    }

    // Archived through the real endpoint (Asha's only lease has ended, so it's allowed).
    const ashaToken = await tokenOf(asha);
    expect((await me(ashaToken, `/leases/${ended}`)).status).toBe(200);
    const archived = await api(owner).post(`/tenants/${asha}/archive`, {});
    expect(archived.status).toBe(200);
    const res = await me(ashaToken, '/leases');
    expect(res.status).toBe(401);
    expect(res.body.error).toEqual(UNAUTHENTICATED);
  });

  it('needs a token, and the tenant role: an Owner gets 403', async () => {
    const anonymous = await request(app).get('/api/v1/me/leases');
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

    const asOwner = await me(await ownerToken(), '/leases');
    expect(asOwner.status).toBe(403);
    expect(asOwner.body.error.code).toBe('FORBIDDEN');
  });
});
