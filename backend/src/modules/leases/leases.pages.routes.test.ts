import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { addLeaseWithRoster, flatsOnOneFloor, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken } from '../../test/propertyHelpers.js';

// Piece 17a: leases on the Owner's flat and tenant pages, and in their lists, against the
// real app, test Postgres and test Redis. Leases are inserted directly (no activate until
// Phase 4); the fixture's default term is 2026-01-01 to 2026-11-30.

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

// ── Flat detail ──

describe('GET /flats/:id', () => {
  it('shows the current lease and the whole history, newest first', async () => {
    const owner = await ownerToken();
    const [flatId] = await flatsOnOneFloor(owner, 1);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const ended = await addLeaseWithRoster(flatId!, 'ENDED', [primary(rahul)], {
      startDate: '2025-01-01',
      endDate: '2025-11-30',
    });
    const cancelled = await addLeaseWithRoster(flatId!, 'CANCELLED', [primary(rahul)], {
      startDate: '2025-12-15',
      endDate: '2026-11-14',
    });
    const active = await addLeaseWithRoster(flatId!, 'ACTIVE', [coTenant(rahul), primary(priya)]);
    const renewal = (await api(owner).post(`/leases/${active}/renew`, {})).body.lease.id;

    const res = await api(owner).get(`/flats/${flatId}`);
    expect(res.status).toBe(200);
    expect(res.body.occupied).toBe(true);
    expect(res.body.flat.occupied).toBe(true);
    expect(res.body.currentLease).toEqual({
      id: active,
      status: 'ACTIVE',
      startDate: '2026-01-01',
      endDate: '2026-11-30',
      moveOutDate: null,
      monthlyRentPaise: 1_500_000,
      depositPaise: 0,
      flat: { id: flatId, number: '101' },
      floor: { id: res.body.floor.id, number: 1, label: null },
      building: { id: res.body.building.id, name: 'Sunrise Apartments' },
      tenants: [
        { id: priya, name: 'Priya Sharma', role: 'PRIMARY' },
        { id: rahul, name: 'Rahul Verma', role: 'CO_TENANT' },
      ],
      memberCount: 2,
      creditBalancePaise: 0,
      previousLeaseId: null,
      createdAt: expect.any(String),
    });

    // The renewal draft (starts 2026-12-01), the current lease, the cancelled draft, the
    // ended lease: every status, by start date, newest first.
    const history = res.body.leaseHistory as { id: string; status: string }[];
    expect(history.map(({ id, status }) => [id, status])).toEqual([
      [renewal, 'DRAFT'],
      [active, 'ACTIVE'],
      [cancelled, 'CANCELLED'],
      [ended, 'ENDED'],
    ]);
    expect(history[1]).toEqual(res.body.currentLease);
  });

  it('counts a lease under notice as current, and a draft as not', async () => {
    const owner = await ownerToken();
    const [onNotice, draftOnly] = await flatsOnOneFloor(owner, 2);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const notice = await addLeaseWithRoster(onNotice!, 'NOTICE', [primary(priya)]);
    const draft = await addLeaseWithRoster(draftOnly!, 'DRAFT', [primary(priya)]);

    const leaving = (await api(owner).get(`/flats/${onNotice}`)).body;
    expect(leaving.occupied).toBe(true);
    expect(leaving.currentLease).toMatchObject({
      id: notice,
      status: 'NOTICE',
      moveOutDate: '2026-11-30',
    });

    const planned = (await api(owner).get(`/flats/${draftOnly}`)).body;
    expect(planned.occupied).toBe(false);
    expect(planned.currentLease).toBeNull();
    expect(planned.leaseHistory.map((lease: { id: string }) => lease.id)).toEqual([draft]);
  });
});

// ── Flat list ──

describe('GET /flats', () => {
  it("says who lives in each flat: the live lease's roster, not a draft's", async () => {
    const owner = await ownerToken();
    const [f101, f102, f103, f104] = await flatsOnOneFloor(owner, 4);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const asha = await newTenant(owner, 'Asha Iyer', 'asha@example.com');
    const active = await addLeaseWithRoster(f101!, 'ACTIVE', [coTenant(rahul), primary(priya)]);
    const notice = await addLeaseWithRoster(f102!, 'NOTICE', [primary(asha)], {
      moveOutDate: '2026-10-31',
    });
    await addLeaseWithRoster(f103!, 'DRAFT', [primary(asha)]);
    await addLeaseWithRoster(f104!, 'ENDED', [primary(rahul)], {
      startDate: '2025-01-01',
      endDate: '2025-11-30',
    });

    const res = await api(owner).get('/flats');
    expect(res.status).toBe(200);
    const byNumber = Object.fromEntries(
      res.body.items.map((item: { number: string; currentLease: unknown }) => [
        item.number,
        item.currentLease,
      ]),
    );
    expect(byNumber).toEqual({
      '101': {
        id: active,
        status: 'ACTIVE',
        moveOutDate: null,
        tenants: [
          { id: priya, name: 'Priya Sharma', role: 'PRIMARY' },
          { id: rahul, name: 'Rahul Verma', role: 'CO_TENANT' },
        ],
      },
      '102': {
        id: notice,
        status: 'NOTICE',
        moveOutDate: '2026-10-31',
        tenants: [{ id: asha, name: 'Asha Iyer', role: 'PRIMARY' }],
      },
      '103': null,
      '104': null,
    });
  });
});

// ── Tenant detail ──

describe('GET /tenants/:id', () => {
  it("returns { tenant, leases }: the tenant's leases in any role and status, newest first", async () => {
    const owner = await ownerToken();
    const [f1, f2, f3, f4, f5] = await flatsOnOneFloor(owner, 5);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const asha = await newTenant(owner, 'Asha Iyer', 'asha@example.com');
    const own = await addLeaseWithRoster(f1!, 'ACTIVE', [primary(priya)]);
    const shared = await addLeaseWithRoster(f2!, 'ACTIVE', [primary(rahul), coTenant(priya)], {
      startDate: '2026-03-01',
    });
    const past = await addLeaseWithRoster(f3!, 'ENDED', [primary(priya)], {
      startDate: '2024-01-01',
      endDate: '2024-11-30',
    });
    const next = await addLeaseWithRoster(f4!, 'DRAFT', [primary(priya)], {
      startDate: '2027-01-01',
      endDate: '2027-11-30',
    });
    await addLeaseWithRoster(f5!, 'ACTIVE', [primary(asha)]); // not Priya's

    const res = await api(owner).get(`/tenants/${priya}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['leases', 'tenant']);
    expect(res.body.tenant).toMatchObject({ id: priya, name: 'Priya Sharma' });
    const leases = res.body.leases as { id: string; role: string; status: string }[];
    expect(leases.map(({ id, role, status }) => [id, role, status])).toEqual([
      [next, 'PRIMARY', 'DRAFT'],
      [shared, 'CO_TENANT', 'ACTIVE'],
      [own, 'PRIMARY', 'ACTIVE'],
      [past, 'PRIMARY', 'ENDED'],
    ]);
    // Each entry is the full list view: the whole roster, the flat and building.
    expect(res.body.leases[1]).toMatchObject({
      flat: { id: f2, number: '102' },
      building: { name: 'Sunrise Apartments' },
      tenants: [
        { id: rahul, name: 'Rahul Verma', role: 'PRIMARY' },
        { id: priya, name: 'Priya Sharma', role: 'CO_TENANT' },
      ],
    });

    // Asha's page lists only her own lease.
    const ashas = await api(owner).get(`/tenants/${asha}`);
    expect(ashas.body.leases.map((lease: { id: string }) => lease.id)).toHaveLength(1);
    expect((await api(owner).get(`/tenants/${randomUUID()}`)).status).toBe(404);
  });
});

// ── Tenant list ──

describe('GET /tenants', () => {
  it('says where each tenant lives: ACTIVE and NOTICE leases only', async () => {
    const owner = await ownerToken();
    const [f1, f2, f3, f4] = await flatsOnOneFloor(owner, 4);
    const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
    const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
    const asha = await newTenant(owner, 'Asha Iyer', 'asha@example.com');
    await newTenant(owner, 'Meera Nair', 'meera@example.com');
    const active = await addLeaseWithRoster(f1!, 'ACTIVE', [primary(priya), coTenant(rahul)]);
    const notice = await addLeaseWithRoster(f2!, 'NOTICE', [primary(rahul)], {
      startDate: '2026-02-01',
    });
    await addLeaseWithRoster(f3!, 'DRAFT', [primary(asha)]);
    await addLeaseWithRoster(f4!, 'ENDED', [primary(asha)], {
      startDate: '2025-01-01',
      endDate: '2025-11-30',
    });
    const building = await prisma.building.findFirstOrThrow({ select: { id: true } });
    const place = (flatId: string, number: string) => ({
      flat: { id: flatId, number },
      building: { id: building.id, name: 'Sunrise Apartments' },
    });

    const res = await api(owner).get('/tenants');
    expect(res.status).toBe(200);
    const byName = Object.fromEntries(
      res.body.items.map((item: { name: string; liveLeases: unknown }) => [
        item.name,
        item.liveLeases,
      ]),
    );
    expect(byName).toEqual({
      'Priya Sharma': [{ id: active, status: 'ACTIVE', ...place(f1!, '101') }],
      // On two live leases (co-tenant on one, primary on the other): newest first.
      'Rahul Verma': [
        { id: notice, status: 'NOTICE', ...place(f2!, '102') },
        { id: active, status: 'ACTIVE', ...place(f1!, '101') },
      ],
      'Asha Iyer': [], // a draft and an ended lease don't count
      'Meera Nair': [],
    });
  });
});
