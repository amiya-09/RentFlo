import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { createLease, flatsOnOneFloor, leaseBody, newTenant } from '../../test/leaseHelpers.js';
import { drawnBy } from '../../test/pdfHelpers.js';
import { me, portalWorld, tokenOf, type PortalWorld } from '../../test/portalHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { track } from '../../test/raceHelpers.js';
import { signAccessToken } from '../../lib/jwt.js';
import * as invoicesRent from '../invoices/invoices.rent.js';
import { freezeAgreement } from './leases.agreement.js';

// The agreement through the API: frozen at activation, made late for older leases, and shown only
// to the people on the lease.

vi.mock('../invoices/invoices.rent.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../invoices/invoices.rent.js')>();
  return { ...actual, ensureRentInvoice: vi.fn(actual.ensureRentInvoice) };
});
vi.mock('./leases.agreement.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.agreement.js')>();
  return { ...actual, freezeAgreement: vi.fn(actual.freezeAgreement) };
});

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-10T06:00:00Z') });
  await prisma.appSettings.create({
    data: { id: 1, businessName: 'Sunrise Rentals', businessAddress: '4 Park Street, Pune' },
  });
});

interface Read {
  status: number;
  headers: Record<string, string>;
  text: string; // every word on it
  pdf: Buffer;
}
async function read(
  request: () => PromiseLike<{ status: number; headers: object; body: unknown }>,
) {
  const { result, texts } = await drawnBy(async () => request());
  return {
    status: result.status,
    headers: result.headers as Read['headers'],
    text: texts.join('\n'),
    pdf: result.body as Buffer,
  } satisfies Read;
}
// A new token each time: the old one runs out when a test moves the clock.
async function ownerNow(): Promise<string> {
  const { id } = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
  return signAccessToken({ userId: id, role: 'OWNER' });
}
const readAs = async (tenantId: string, id: string) => {
  const token = await tokenOf(tenantId);
  return read(() => me(token, `/leases/${id}/agreement`));
};

async function readAsOwner(id: string) {
  const token = await ownerNow();
  return read(() => api(token).get(`/leases/${id}/agreement`));
}

async function draft() {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const tenantId = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const res = await createLease(
    owner,
    leaseBody(flatId!, tenantId, {
      startDate: '2026-12-01',
      endDate: '2027-10-31',
      terms: 'No pets.',
    }),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { owner, flatId: flatId!, tenantId, leaseId: res.body.lease.id as string };
}
async function activated() {
  const lease = await draft();
  const res = await api(lease.owner).post(`/leases/${lease.leaseId}/activate`, {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return lease;
}

// Everything the text came from, changed through the real endpoints.
async function changeEverything({ owner, flatId, tenantId }: Awaited<ReturnType<typeof draft>>) {
  const { id: buildingId } = await prisma.building.findFirstOrThrow();
  for (const [path, body] of [
    [`/tenants/${tenantId}`, { name: 'Somebody Else' }],
    [`/flats/${flatId}`, { number: '999' }],
    [`/buildings/${buildingId}`, { name: 'Moonlight', addressLine1: '1 New Road' }],
    ['/settings', { businessName: 'New Name', businessAddress: 'New Address', invoiceDueDay: 20 }],
  ] as const) {
    const res = await api(owner).patch(path, body);
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
  }
}

describe('after activation', () => {
  it('the text never changes, whatever is edited later', async () => {
    const lease = await activated();
    const before = await readAsOwner(lease.leaseId);
    expect(before.status).toBe(200);
    for (const word of ['Priya Sharma', '101, Sunrise', 'Sunrise Rentals', '5th', 'No pets.']) {
      expect(before.text).toContain(word);
    }
    expect(before.text).toContain('Prepared on 10 December 2026, when the lease was activated.');
    const stored = await prisma.leaseAgreement.findUniqueOrThrow({
      where: { leaseId: lease.leaseId },
    });
    expect(stored.atActivation).toBe(true);

    await changeEverything(lease);
    vi.setSystemTime(new Date('2027-03-01T06:00:00Z'));
    const after = await readAsOwner(lease.leaseId);
    expect(after.text).toBe(before.text);
    for (const word of ['Somebody Else', '999', 'Moonlight', 'New ', '20th']) {
      expect(after.text).not.toContain(word);
    }
    expect((await readAs(lease.tenantId, lease.leaseId)).text).toBe(before.text);
    expect(
      await prisma.leaseAgreement.findUniqueOrThrow({ where: { leaseId: lease.leaseId } }),
    ).toEqual(stored);
  });

  it('prints the flat`s whole address, and keeps it when every part of it changes', async () => {
    const lease = await draft();
    const { id: buildingId } = await prisma.building.findFirstOrThrow();
    const at = (address: object) => api(lease.owner).patch(`/buildings/${buildingId}`, address);
    const address = {
      addressLine1: '12 MG Road',
      addressLine2: 'Near City Park',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411001',
    };
    expect((await at(address)).status).toBe(200);
    expect((await api(lease.owner).post(`/leases/${lease.leaseId}/activate`, {})).status).toBe(200);
    const elsewhere = {
      addressLine1: '9 Hill Street',
      addressLine2: 'Behind the mall',
      city: 'Nashik',
      state: 'Goa',
      pincode: '422001',
    };
    expect((await at(elsewhere)).status).toBe(200);

    // The PDF breaks long lines, so the words are compared without their spaces.
    const { text } = await readAsOwner(lease.leaseId);
    const words = text.replace(/\s+/g, '');
    expect(words).toContain('12MGRoad,NearCityPark,Pune,Maharashtra411001');
    for (const part of Object.values(elsewhere)) {
      expect(words).not.toContain(part.replace(/\s+/g, ''));
    }
  });

  it('it is one insert, inside the transaction, and no request to anybody', async () => {
    const lease = await draft();
    const outside = vi.spyOn(globalThis, 'fetch');
    // The last write before the audit row: failing it undoes the whole activation.
    vi.mocked(freezeAgreement).mockRejectedValueOnce(new Error('disk full'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    const failed = await api(lease.owner).post(`/leases/${lease.leaseId}/activate`, {});
    expect(failed.status).toBe(500);
    const { status } = await prisma.lease.findUniqueOrThrow({ where: { id: lease.leaseId } });
    expect(status).toBe('DRAFT');
    expect(await prisma.invoice.count()).toBe(0);

    // And a failure before it leaves no agreement behind.
    vi.mocked(invoicesRent.ensureRentInvoice).mockRejectedValueOnce(new Error('no'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    await api(lease.owner).post(`/leases/${lease.leaseId}/activate`, {});
    expect(await prisma.leaseAgreement.count()).toBe(0);

    const res = await api(lease.owner).post(`/leases/${lease.leaseId}/activate`, {});
    expect(res.status).toBe(200);
    expect(await prisma.leaseAgreement.count()).toBe(1);
    expect(outside).not.toHaveBeenCalled();
  });

  it('a renewal has its own, and says what it replaces', async () => {
    const lease = await activated();
    const renewed = await api(lease.owner).post(`/leases/${lease.leaseId}/renew`, {});
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(201);
    const id = renewed.body.lease.id as string;
    const moved = await api(lease.owner).patch(`/leases/${id}`, {
      startDate: '2026-12-20',
      endDate: '2027-11-19',
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const live = await api(lease.owner).post(`/leases/${id}/activate`, {});
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect((await readAsOwner(id)).text).toContain(
      'renews the one that started on 1 December 2026, and replaces it from 20 December 2026',
    );
    expect(await prisma.leaseAgreement.count()).toBe(2);
  });
});

describe('a lease that was active before agreements existed', () => {
  // The world's leases are inserted directly, as those were: no agreement was frozen.
  let world: PortalWorld;
  beforeEach(async () => {
    world = await portalWorld();
  });

  it('gets the date it was prepared and says it is not the original; then it is frozen', async () => {
    expect(await prisma.leaseAgreement.count()).toBe(0);
    const { activatedAt } = await prisma.lease.findUniqueOrThrow({ where: { id: world.home } });
    expect(activatedAt).not.toBeNull();
    const first = await readAsOwner(world.home);
    expect(first.status).toBe(200);
    expect(first.text).toMatch(
      /Prepared on 10 December 2026, from the records of that day\. It is not the text from the day the lease was activated \(\d+ \w+ \d{4}\)\./,
    );
    const stored = await prisma.leaseAgreement.findUniqueOrThrow({
      where: { leaseId: world.home },
    });
    expect(stored.atActivation).toBe(false);

    await api(world.owner).patch(`/tenants/${world.priya}`, { name: 'Somebody Else' });
    vi.setSystemTime(new Date('2027-01-20T06:00:00Z'));
    expect((await readAsOwner(world.home)).text).toBe(first.text);
    expect((await readAs(world.priya, world.home)).text).toBe(first.text);
    // An ended one too.
    expect((await readAs(world.asha, world.old)).text).toContain('Prepared on 20 January 2027');
  });

  it('two first downloads at once: the text stored first is what both get', async () => {
    // Somebody else's download, which has stored its text but not committed yet.
    const { content } = await prisma.$transaction(async (tx) => {
      await freezeAgreement(tx, world.home, new Date());
      const row = await tx.leaseAgreement.findUniqueOrThrow({ where: { leaseId: world.home } });
      await tx.leaseAgreement.delete({ where: { leaseId: world.home } });
      return row;
    });
    const firstText = JSON.parse(
      JSON.stringify(content).replace('Prepared on', 'Stored first on'),
    ) as object;
    let mine!: ReturnType<typeof track<Read>>;
    await prisma.$transaction(async (tx) => {
      await tx.leaseAgreement.create({
        data: { leaseId: world.home, content: firstText, atActivation: false },
      });
      mine = track(readAsOwner(world.home));
      await wait(400);
      expect(mine.isDone()).toBe(false); // it has its own text, and waits to store it
    });
    const answer = await mine.promise;
    expect(answer.status).toBe(200);
    expect(answer.text).toContain('Stored first on 10 December 2026');
    expect(await prisma.leaseAgreement.count()).toBe(1);
  });
});

describe('who gets it', () => {
  it('everybody on the lease; for anybody else it does not exist', async () => {
    const world = await portalWorld();
    for (const [tenant, lease, status] of [
      [world.priya, world.home, 200],
      [world.arjun, world.home, 200],
      [world.arjun, world.old, 200],
      [world.asha, world.old, 200],
      [world.priya, world.old, 404], // from before she joined
      [world.asha, world.home, 404],
      [world.meera, world.home, 404],
      [world.meera, world.old, 404],
      [world.meera, randomUUID(), 404],
    ] as const) {
      const res = await me(await tokenOf(tenant), `/leases/${lease}/agreement`);
      expect(res.status).toBe(status);
      if (status === 404) {
        expect(res.body).toEqual({ error: { message: 'Lease not found', code: 'NOT_FOUND' } });
      }
    }
    // Being refused prepares nothing.
    expect(await prisma.leaseAgreement.count()).toBe(2);
    expect((await me(world.owner, `/leases/${world.home}/agreement`)).status).toBe(403);
    const tenant = api(await tokenOf(world.priya));
    expect((await tenant.get(`/leases/${world.home}/agreement`)).status).toBe(403);
  });

  it('a draft: the Owner only, stamped DRAFT, always up to date, never stored', async () => {
    const lease = await draft();
    const first = await readAsOwner(lease.leaseId);
    expect(first.text).toContain('\nDRAFT\n');
    expect(first.text).toContain('Draft of 10 December 2026.');
    expect(first.headers['content-disposition']).toBe(
      'attachment; filename="lease-agreement-2026-12-01-draft.pdf"',
    );
    await api(lease.owner).patch(`/tenants/${lease.tenantId}`, { name: 'Priya Rao' });
    expect((await readAsOwner(lease.leaseId)).text).toContain('Priya Rao');
    expect(await prisma.leaseAgreement.count()).toBe(0);
    const res = await me(await tokenOf(lease.tenantId), `/leases/${lease.leaseId}/agreement`);
    expect(res.status).toBe(404);
  });

  it('a cancelled lease has none', async () => {
    const lease = await draft();
    expect((await api(lease.owner).post(`/leases/${lease.leaseId}/cancel`, {})).status).toBe(200);
    const res = await api(lease.owner).get(`/leases/${lease.leaseId}/agreement`);
    expect([res.status, res.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    expect((await api(lease.owner).get('/leases/nonsense/agreement')).status).toBe(404);
  });

  it('it is sent as a file nobody keeps a copy of, without anybody`s contact details', async () => {
    const lease = await activated();
    await prisma.user.updateMany({ data: { phone: '+919876543210' } });
    const { headers, pdf, text } = await readAsOwner(lease.leaseId);
    expect(headers).toMatchObject({
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="lease-agreement-2026-12-01.pdf"',
      'cache-control': 'no-store',
    });
    expect(pdf.toString('latin1').startsWith('%PDF-')).toBe(true);
    for (const secret of ['priya@example.com', '9876543210', lease.tenantId, lease.leaseId]) {
      expect(text).not.toContain(secret);
    }
  });
});

it('without a settings row yet, activating still works', async () => {
  await prisma.appSettings.deleteMany();
  const lease = await activated();
  expect((await readAsOwner(lease.leaseId)).text).toContain('between The Owner (“the');
});
