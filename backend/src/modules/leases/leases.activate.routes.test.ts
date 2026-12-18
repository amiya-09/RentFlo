import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeaseStatus } from '../../../generated/prisma/enums.js';
import { app } from '../../app.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { lockLeasesOfTenantForShare } from '../../lib/tenantLocks.js';
import { createUser } from '../../test/authHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { invoiceNumber } from '../../test/invoiceHelpers.js';
import {
  addLeaseWithRoster,
  createLease,
  fieldError,
  flatsOnOneFloor,
  leaseBody,
  newTenant,
} from '../../test/leaseHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockFlatForUpdate } from '../property/property.locks.js';
import { inviteTenant } from '../tenants/tenantInvites.js';
import { lockLeaseForUpdate } from './leases.locks.js';

// Piece 22: POST /leases/:id/activate, against the real app, test Postgres and test Redis.
// "Today" is a fake Date (only Date): NOW is 12:00 on 10 Dec 2026 in India. Default
// settings: generation day 1, due day 5, so an off-cycle invoice is due 4 days after issue.

const NOW = '2026-12-10T06:30:00.000Z';

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The real lock functions wrapped in vi.fn, so a race test can pause one party right after
// it took a lock.
vi.mock('./leases.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leases.locks.js')>();
  return { ...actual, lockLeaseForUpdate: vi.fn(actual.lockLeaseForUpdate) };
});
vi.mock('../property/property.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../property/property.locks.js')>();
  return { ...actual, lockFlatForUpdate: vi.fn(actual.lockFlatForUpdate) };
});
vi.mock('../../lib/tenantLocks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/tenantLocks.js')>();
  return { ...actual, lockLeasesOfTenantForShare: vi.fn(actual.lockLeasesOfTenantForShare) };
});
// The real invite path, wrapped so one test can make it throw (as a database failure would).
vi.mock('../tenants/tenantInvites.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tenants/tenantInvites.js')>();
  return { ...actual, inviteTenant: vi.fn(actual.inviteTenant) };
});
const leaseLockSpy = vi.mocked(lockLeaseForUpdate);
const inviteSpy = vi.mocked(inviteTenant);
const flatLockSpy = vi.mocked(lockFlatForUpdate);
const tenantLeasesSpy = vi.mocked(lockLeasesOfTenantForShare);

beforeEach(() => {
  fakeMailer.reset();
  leaseLockSpy.mockClear();
  flatLockSpy.mockClear();
  tenantLeasesSpy.mockClear();
  inviteSpy.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Helpers ──

const RENT = 3_100_000; // ₹31,000: 20 of 31 days is exactly ₹20,000
const DEPOSIT = 6_200_000;

async function realLocks() {
  const leases = await vi.importActual<typeof import('./leases.locks.js')>('./leases.locks.js');
  const property = await vi.importActual<typeof import('../property/property.locks.js')>(
    '../property/property.locks.js',
  );
  const tenants = await vi.importActual<typeof import('../../lib/tenantLocks.js')>(
    '../../lib/tenantLocks.js',
  );
  return {
    lease: leases.lockLeaseForUpdate,
    flat: property.lockFlatForUpdate,
    tenantLeases: tenants.lockLeasesOfTenantForShare,
  };
}

function activate(owner: string, leaseId: string) {
  return api(owner).post(`/leases/${leaseId}/activate`, {});
}

async function tenantToken(): Promise<string> {
  const user = await createUser({ email: 'portal@example.com', role: 'TENANT' });
  return signAccessToken({ userId: user.id, role: 'TENANT' });
}

async function giveAccount(tenantId: string): Promise<void> {
  const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  await prisma.user.update({ where: { id: userId }, data: { passwordHash: 'not-a-real-hash' } });
}

// The Owner, n flats, Priya (no account yet) and Rahul (has set a password).
async function setup(flatCount = 1) {
  const owner = await ownerToken();
  const flats = await flatsOnOneFloor(owner, flatCount);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  const rahul = await newTenant(owner, 'Rahul Verma', 'rahul@example.com');
  await giveAccount(rahul);
  // A DRAFT on flat i through the API: Priya primary, `extra` overrides the body.
  const draft = async (i: number, extra: object = {}) => {
    const res = await createLease(owner, {
      ...leaseBody(flats[i]!, priya, {
        startDate: '2026-12-12',
        endDate: '2027-10-31',
        monthlyRentPaise: RENT,
        depositPaise: DEPOSIT,
      }),
      ...extra,
    });
    expect(res.status).toBe(201);
    return res.body.lease.id as string;
  };
  return { owner, flats, priya, rahul, draft };
}

function auditsOf(action: 'LEASE_ACTIVATED' | 'INVOICE_ISSUED' | 'TENANT_INVITED') {
  return prisma.auditLog.findMany({ where: { action }, orderBy: { id: 'asc' } });
}

function counterRows() {
  return prisma.counter.findMany({ orderBy: { key: 'asc' } });
}

// Nothing of an activation was written: still a DRAFT, no money rows, no number spent.
async function expectNothingWritten(leaseId: string) {
  expect(await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).toMatchObject({
    status: 'DRAFT',
    activatedAt: null,
  });
  expect(await prisma.invoice.count({ where: { leaseId } })).toBe(0);
  expect(await prisma.deposit.count({ where: { leaseId } })).toBe(0);
  expect(await auditsOf('LEASE_ACTIVATED')).toEqual([]);
  expect(await counterRows()).toEqual([]);
}

// The invoice fields a lease page shows, newest first.
function invoiceRows(lease: { invoices: Record<string, unknown>[] }) {
  return lease.invoices.map(
    ({ number, type, issueDate, dueDate, periodStart, periodEnd, totalPaise }) => ({
      number,
      type,
      issueDate,
      dueDate,
      periodStart,
      periodEnd,
      totalPaise,
    }),
  );
}

// ── Activate ──

describe('POST /leases/:id/activate', () => {
  it('activates: deposit + DEPOSIT invoice, the prorated month, invites after the commit, audited', async () => {
    const { owner, priya, rahul, draft } = await setup();
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const leaseId = await draft(0, { coTenantIds: [rahul] });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect(res.body.invites).toEqual([
      { tenantId: priya, name: 'Priya Sharma', result: 'SENT' },
      { tenantId: rahul, name: 'Rahul Verma', result: 'HAS_ACCOUNT' },
    ]);
    const lease = res.body.lease;
    expect(lease).toMatchObject({
      status: 'ACTIVE',
      activatedAt: NOW,
      startDate: '2026-12-12',
      allowedActions: ['RECORD_NOTICE', 'END', 'RENEW', 'RAISE_CHARGE', 'GENERATE_RENT'],
      invoiceSummary: {
        count: 2,
        unpaidCount: 2,
        overdueCount: 0,
        outstandingPaise: DEPOSIT + 2_000_000,
      },
    });
    const depositInvoice = lease.invoices[1];
    const rentInvoice = lease.invoices[0];
    expect(lease.deposit).toEqual({
      id: expect.any(String),
      status: 'PENDING',
      balancePaise: 0,
      requiredPaise: DEPOSIT,
      invoiceId: depositInvoice.id,
    });
    expect(invoiceRows(lease)).toEqual([
      {
        number: invoiceNumber(2),
        type: 'RENT',
        issueDate: '2026-12-10',
        dueDate: '2026-12-14', // D9: max(5 Dec, 10 Dec + 4). Before move-in: advance rent.
        periodStart: '2026-12-12',
        periodEnd: '2026-12-31',
        totalPaise: 2_000_000, // 20 of 31 days of ₹31,000
      },
      {
        number: invoiceNumber(1),
        type: 'DEPOSIT',
        issueDate: '2026-12-10',
        dueDate: '2026-12-14', // issue + offset (D11)
        periodStart: null,
        periodEnd: null,
        totalPaise: DEPOSIT,
      },
    ]);
    const lines = await prisma.invoiceLine.findMany({
      where: { invoiceId: depositInvoice.id },
      select: { kind: true, description: true, amountPaise: true },
    });
    expect(lines).toEqual([
      { kind: 'DEPOSIT', description: 'Security deposit', amountPaise: DEPOSIT },
    ]);

    const [activated] = await auditsOf('LEASE_ACTIVATED');
    expect(activated).toMatchObject({
      actorType: 'OWNER',
      actorUserId: ownerUser.id,
      entityType: 'LEASE',
      entityId: leaseId,
      before: { status: 'DRAFT' },
      after: {
        status: 'ACTIVE',
        activatedAt: NOW,
        tenants: [
          { tenantId: priya, role: 'PRIMARY' },
          { tenantId: rahul, role: 'CO_TENANT' },
        ],
        depositInvoiceId: depositInvoice.id,
        rentInvoiceId: rentInvoice.id,
      },
    });
    expect(await auditsOf('INVOICE_ISSUED')).toHaveLength(2);
    const invited = await auditsOf('TENANT_INVITED');
    expect(invited.map((a) => a.entityId)).toEqual([priya]);
    expect(fakeMailer.sent.map((email) => email.to)).toEqual(['priya@example.com']);
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 2 }]);
  });

  it('with no deposit: no Deposit row and the rent is the first number', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0, { depositPaise: 0 });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.lease.deposit).toBeNull();
    expect(invoiceRows(res.body.lease).map((i) => [i.number, i.type])).toEqual([
      [invoiceNumber(1), 'RENT'],
    ]);
    expect(await prisma.deposit.count()).toBe(0);
  });

  it('starting in a later month: the deposit only, the monthly job bills January (D1)', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0, { startDate: '2027-01-12' });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    expect(invoiceRows(res.body.lease).map((i) => i.type)).toEqual(['DEPOSIT']);
    const [audit] = await auditsOf('LEASE_ACTIVATED');
    expect(audit?.after).toMatchObject({ rentInvoiceId: null });
  });

  it('starting on the 1st of this month: the full month, one line, no warning', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0, { startDate: '2026-12-01', depositPaise: 0 });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([]);
    const [rent] = invoiceRows(res.body.lease);
    expect(rent).toMatchObject({
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      totalPaise: RENT,
    });
    expect(await prisma.invoiceLine.count()).toBe(1);
  });

  it('backdated by months: bills December only and warns to generate September to November', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0, { startDate: '2026-09-15', depositPaise: 0 });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([
      {
        code: 'BACKDATED_START',
        message:
          'This lease started on 2026-09-15. Only December 2026 was billed now; generate September 2026 to November 2026 from the lease page.',
      },
    ]);
    expect(invoiceRows(res.body.lease)).toEqual([
      expect.objectContaining({
        periodStart: '2026-12-01',
        periodEnd: '2026-12-31',
        totalPaise: RENT,
      }),
    ]);
  });

  it('backdated by one month: the warning names that month alone', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0, { startDate: '2026-11-20', depositPaise: 0 });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.warnings).toEqual([
      {
        code: 'BACKDATED_START',
        message:
          'This lease started on 2026-11-20. Only December 2026 was billed now; generate November 2026 from the lease page.',
      },
    ]);
  });

  it('refuses a term that ended yesterday (409 on endDate, nothing written); ending today is fine', async () => {
    const { owner, draft } = await setup(2);
    const over = await draft(0, { startDate: '2026-11-01', endDate: '2026-12-09' });

    const res = await activate(owner, over);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual(
      fieldError(
        'TERM_ENDED',
        "This lease's term ended on 2026-12-09, before today. Change the end date or cancel this draft.",
        ['endDate'],
      ),
    );
    await expectNothingWritten(over);

    const lastDay = await draft(1, { startDate: '2026-11-01', endDate: '2026-12-10' });
    expect((await activate(owner, lastDay)).status).toBe(200);
  });

  it('refuses while the flat has an ACTIVE or NOTICE lease, naming it', async () => {
    const { owner, flats, rahul, draft } = await setup(2);
    for (const [i, status] of (['ACTIVE', 'NOTICE'] as LeaseStatus[]).entries()) {
      await addLeaseWithRoster(flats[i]!, status, [{ tenantId: rahul, role: 'PRIMARY' }], {
        startDate: '2026-04-01',
        endDate: '2027-02-28',
        moveOutDate: status === 'NOTICE' ? '2026-12-31' : null,
      });
      const leaseId = await draft(i);

      const res = await activate(owner, leaseId);
      expect(res.status, status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'FLAT_OCCUPIED',
        message: `Flat ${101 + i} already has a live lease (${status}, from 2026-04-01). End that lease first if the tenants have left, or cancel this draft.`,
      });
      await expectNothingWritten(leaseId);
    }
  });

  it('refuses while a member is archived, naming them', async () => {
    const { owner, priya, rahul, draft } = await setup();
    const leaseId = await draft(0, { coTenantIds: [rahul] });
    await prisma.tenant.update({ where: { id: rahul }, data: { archivedAt: new Date() } });

    const one = await activate(owner, leaseId);
    expect(one.status).toBe(409);
    expect(one.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'Rahul Verma is archived. Unarchive them before activating this lease.',
    });

    await prisma.tenant.update({ where: { id: priya }, data: { archivedAt: new Date() } });
    const two = await activate(owner, leaseId);
    expect(two.body.error.message).toBe(
      'Priya Sharma and Rahul Verma are archived. Unarchive them before activating this lease.',
    );
    await expectNothingWritten(leaseId);
  });

  it('refuses a lease with no PRIMARY (not reachable through the API)', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0);
    await prisma.leaseTenant.updateMany({ where: { leaseId }, data: { role: 'CO_TENANT' } });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'NO_PRIMARY_TENANT',
      message: 'This lease has no primary tenant. Set one in the roster before activating.',
    });
    await expectNothingWritten(leaseId);
  });

  it('refuses a lease that is not a DRAFT, a renewal draft, and an unknown lease', async () => {
    const { owner, flats, priya } = await setup(4);
    const member = [{ tenantId: priya, role: 'PRIMARY' as const }];
    for (const [i, status] of (['ACTIVE', 'ENDED', 'CANCELLED'] as LeaseStatus[]).entries()) {
      const leaseId = await addLeaseWithRoster(flats[i]!, status, member);
      const res = await activate(owner, leaseId);
      expect(res.status, status).toBe(409);
      expect(res.body.error).toEqual({
        code: 'INVALID_STATUS',
        message: `This lease is ${status}. Only a DRAFT lease can be activated.`,
      });
    }

    const source = await addLeaseWithRoster(flats[3]!, 'ACTIVE', member);
    const renewal = await api(owner).post(`/leases/${source}/renew`, {});
    expect(renewal.status).toBe(201);
    expect(renewal.body.lease.allowedActions).not.toContain('ACTIVATE');
    const res = await activate(owner, renewal.body.lease.id);
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INVALID_STATUS',
      message:
        "This is a renewal draft. Renewals can't be activated yet: activating one ends the current lease and moves its deposit across.",
    });

    expect((await activate(owner, randomUUID())).status).toBe(404);
    expect(await counterRows()).toEqual([]);
  });

  it('is Owner-only', async () => {
    const { draft } = await setup();
    const leaseId = await draft(0);
    const tenant = await request(app)
      .post(`/api/v1/leases/${leaseId}/activate`)
      .set('Authorization', `Bearer ${await tenantToken()}`);
    expect(tenant.status).toBe(403);
    expect((await request(app).post(`/api/v1/leases/${leaseId}/activate`)).status).toBe(401);
    await expectNothingWritten(leaseId);
  });

  it('invites: keeps a live invite, skips disabled login, and a failed email is NOT_SENT, not an error', async () => {
    const { owner, priya, draft } = await setup();
    const sunita = await newTenant(owner, 'Sunita Rao', 'sunita@example.com');
    const arjun = await newTenant(owner, 'Arjun Mehta', 'arjun@example.com');
    // Priya already holds a working link.
    expect((await api(owner).post(`/tenants/${priya}/invite`, {})).status).toBe(200);
    const priyaUser = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    const tokensBefore = await prisma.authToken.findMany({ where: { userId: priyaUser.userId } });
    await prisma.user.updateMany({
      where: { tenant: { id: sunita } },
      data: { loginEnabled: false },
    });
    fakeMailer.reset();
    fakeMailer.failNextSend(); // Arjun's email, the only one sent
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const leaseId = await draft(0, { coTenantIds: [sunita, arjun] });

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.lease.status).toBe('ACTIVE');
    expect(res.body.invites).toEqual([
      { tenantId: priya, name: 'Priya Sharma', result: 'ALREADY_INVITED' },
      { tenantId: arjun, name: 'Arjun Mehta', result: 'NOT_SENT' },
      { tenantId: sunita, name: 'Sunita Rao', result: 'LOGIN_DISABLED' },
    ]);
    expect(await prisma.authToken.findMany({ where: { userId: priyaUser.userId } })).toEqual(
      tokensBefore,
    );
    // Arjun's token exists, so the Owner can re-send; the log never carries the link.
    const arjunUser = await prisma.tenant.findUniqueOrThrow({ where: { id: arjun } });
    expect(await prisma.authToken.count({ where: { userId: arjunUser.userId } })).toBe(1);
    expect(fakeMailer.attempts.map((email) => email.to)).toEqual(['arjun@example.com']);
    expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/#token=[A-Za-z0-9_-]{43}/);
  });

  it('an invite that fails outright is NOT_SENT and logged with the tenant id; the lease stays ACTIVE', async () => {
    const { owner, priya, draft } = await setup();
    const leaseId = await draft(0);
    inviteSpy.mockRejectedValueOnce(new Error('connection lost'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await activate(owner, leaseId);
    expect(res.status).toBe(200);
    expect(res.body.invites).toEqual([
      { tenantId: priya, name: 'Priya Sharma', result: 'NOT_SENT' },
    ]);
    expect(res.body.lease.status).toBe('ACTIVE');
    expect(errorLog.mock.calls).toEqual([
      ['Activation invite failed', { tenantId: priya, error: 'connection lost' }],
    ]);
  });

  it('freezes the lease: PATCH and roster PUT are refused afterwards', async () => {
    const { owner, priya, draft } = await setup();
    const leaseId = await draft(0);
    expect((await activate(owner, leaseId)).status).toBe(200);

    const patch = await api(owner).patch(`/leases/${leaseId}`, { monthlyRentPaise: 1 });
    expect([patch.status, patch.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    const put = await api(owner).put(`/leases/${leaseId}/tenants`, {
      primaryTenantId: priya,
      coTenantIds: [],
    });
    expect([put.status, put.body.error.code]).toEqual([409, 'INVALID_STATUS']);
  });

  it('GET /leases/:id: ACTIVATE on a draft, the deposit after activation', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0);
    const before = await api(owner).get(`/leases/${leaseId}`);
    expect(before.body.lease).toMatchObject({
      allowedActions: ['UPDATE', 'REPLACE_TENANTS', 'CANCEL', 'ACTIVATE'],
      deposit: null,
    });
    await activate(owner, leaseId);
    const after = await api(owner).get(`/leases/${leaseId}`);
    expect(after.body.lease.deposit).toMatchObject({
      status: 'PENDING',
      balancePaise: 0,
      requiredPaise: DEPOSIT,
    });
  });
});

// ── Races (each paused right after a lock, so a competitor that isn't blocked finishes
//    during the pause; the first party's deciding reads and writes are still ahead) ──

describe('races', () => {
  it('R1: two drafts on one flat activated at once: the second waits and gets the service check', async () => {
    const { owner, rahul, draft } = await setup();
    const first = await draft(0);
    const second = await draft(0, { primaryTenantId: rahul });
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).lease);

    const a = track(activate(owner, first));
    await locked;
    const b = track(activate(owner, second));
    await wait(200);
    expect(b.isDone()).toBe(false); // waiting on the Flat lock

    const [ra, rb] = [await a.promise, await b.promise];
    expect([ra.status, rb.status]).toEqual([200, 409]);
    expect(rb.body.error).toEqual({
      code: 'FLAT_OCCUPIED',
      message:
        'Flat 101 already has a live lease (ACTIVE, from 2026-12-12). End that lease first if the tenants have left, or cancel this draft.',
    });
    expect(await prisma.lease.count({ where: { status: 'ACTIVE' } })).toBe(1);
    expect(await prisma.invoice.count({ where: { leaseId: second } })).toBe(0);
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 2 }]);
  });

  it('R2A: activate first, then a member`s archive: the archive waits, then is blocked', async () => {
    const { owner, priya, draft } = await setup();
    const leaseId = await draft(0);
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).lease);

    const act = track(activate(owner, leaseId));
    await locked;
    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await wait(200);
    expect(archive.isDone()).toBe(false); // waiting on Priya's Tenant row

    const [ra, rb] = [await act.promise, await archive.promise];
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(409);
    // The guard read after the activation committed: the lease, its invoices and deposit.
    expect(rb.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this tenant while they have open leases: flat 101 (floor 1, Sunrise Apartments, ACTIVE); " +
        'unpaid invoices: INV-2026-000001, INV-2026-000002; unsettled deposits: flat 101 (PENDING). ' +
        'First end or cancel the leases, get the invoices paid or voided and settle the deposits.',
    });
    expect(await prisma.tenant.findUniqueOrThrow({ where: { id: priya } })).toMatchObject({
      archivedAt: null,
    });
  });

  it('R2B: a member`s archive first (paused before its guard): activate waits, the archive is blocked by the draft', async () => {
    const { owner, priya, draft } = await setup();
    const leaseId = await draft(0);
    const locked = pauseAfter(tenantLeasesSpy, (await realLocks()).tenantLeases);

    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await locked;
    const act = track(activate(owner, leaseId));
    await wait(200);
    expect(act.isDone()).toBe(false); // waiting on Priya's Tenant row

    const [ra, rb] = [await archive.promise, await act.promise];
    expect(ra.status).toBe(409);
    // Layer 1: the DRAFT blocks the archive. leases.activate.layer2.routes.test.ts removes
    // that rule to show activation's own locks and checks hold without it.
    expect(ra.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this tenant while they have open leases: flat 101 (floor 1, Sunrise Apartments, DRAFT). " +
        'First end or cancel the leases.',
    });
    expect(rb.status).toBe(200);
  });

  it('R3A: activate first, then a flat archive: the archive waits, then is blocked', async () => {
    const { owner, flats, draft } = await setup();
    const leaseId = await draft(0);
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).lease);

    const act = track(activate(owner, leaseId));
    await locked;
    const archive = track(api(owner).post(`/flats/${flats[0]}/archive`, {}));
    await wait(200);
    expect(archive.isDone()).toBe(false); // waiting on the Flat lock

    const [ra, rb] = [await act.promise, await archive.promise];
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(409);
    expect(rb.body.error).toEqual({
      code: 'ARCHIVE_BLOCKED',
      message:
        "Can't archive this flat while it has an active, notice or draft lease (ACTIVE). End or cancel it first.",
    });
  });

  it('R3B: a flat archive first (paused after its flat lock): activate waits, the archive is blocked by the draft', async () => {
    const { owner, flats, draft } = await setup();
    const leaseId = await draft(0);
    const locked = pauseAfter(flatLockSpy, (await realLocks()).flat);

    const archive = track(api(owner).post(`/flats/${flats[0]}/archive`, {}));
    await locked;
    const act = track(activate(owner, leaseId));
    await wait(200);
    expect(act.isDone()).toBe(false); // waiting on the Flat lock

    const [ra, rb] = [await archive.promise, await act.promise];
    expect([ra.status, ra.body.error.code]).toEqual([409, 'ARCHIVE_BLOCKED']);
    expect(rb.status).toBe(200);
  });

  it('R4A: a roster PUT first: activate waits, then activates the new roster and invites it', async () => {
    const { owner, priya, draft } = await setup();
    const arjun = await newTenant(owner, 'Arjun Mehta', 'arjun@example.com');
    const leaseId = await draft(0);
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).lease);

    const put = track(
      api(owner).put(`/leases/${leaseId}/tenants`, {
        primaryTenantId: priya,
        coTenantIds: [arjun],
      }),
    );
    await locked;
    const act = track(activate(owner, leaseId));
    await wait(200);
    expect(act.isDone()).toBe(false); // waiting on the Flat lock (the PUT holds it FOR SHARE)

    const [ra, rb] = [await put.promise, await act.promise];
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(rb.body.invites).toEqual([
      { tenantId: priya, name: 'Priya Sharma', result: 'SENT' },
      { tenantId: arjun, name: 'Arjun Mehta', result: 'SENT' },
    ]);
    const [audit] = await auditsOf('LEASE_ACTIVATED');
    expect(audit?.after).toMatchObject({
      tenants: [
        { tenantId: priya, role: 'PRIMARY' },
        { tenantId: arjun, role: 'CO_TENANT' },
      ],
    });
  });

  it('R4B: activate first, then a roster PUT: the PUT waits, then is refused', async () => {
    const { owner, priya, rahul, draft } = await setup();
    const leaseId = await draft(0);
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).lease);

    const act = track(activate(owner, leaseId));
    await locked;
    const put = track(
      api(owner).put(`/leases/${leaseId}/tenants`, {
        primaryTenantId: priya,
        coTenantIds: [rahul],
      }),
    );
    await wait(200);
    expect(put.isDone()).toBe(false);

    const [ra, rb] = [await act.promise, await put.promise];
    expect(ra.status).toBe(200);
    expect([rb.status, rb.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    expect(await prisma.leaseTenant.count({ where: { leaseId } })).toBe(1);
  });

  it('R5: a double click: the second waits, then is refused; one deposit, one of each invoice', async () => {
    const { owner, draft } = await setup();
    const leaseId = await draft(0);
    const locked = pauseAfter(leaseLockSpy, (await realLocks()).lease);

    const a = track(activate(owner, leaseId));
    await locked;
    const b = track(activate(owner, leaseId));
    await wait(200);
    expect(b.isDone()).toBe(false);

    const [ra, rb] = [await a.promise, await b.promise];
    expect([ra.status, rb.status]).toEqual([200, 409]);
    expect(rb.body.error).toEqual({
      code: 'INVALID_STATUS',
      message: 'This lease is ACTIVE. Only a DRAFT lease can be activated.',
    });
    expect(await prisma.deposit.count()).toBe(1);
    expect(await prisma.invoice.count()).toBe(2);
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 2 }]);
    expect(await auditsOf('LEASE_ACTIVATED')).toHaveLength(1);
  });
});
