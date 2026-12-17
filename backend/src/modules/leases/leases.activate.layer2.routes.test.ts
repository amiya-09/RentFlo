import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordAudits } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { createLease, flatsOnOneFloor, leaseBody, newTenant } from '../../test/leaseHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { turnOffAccess } from '../tenants/tenantLogin.service.js';

// Piece 22, defence in depth. Two layers keep an ACTIVE lease off an archived tenant or flat:
//   1. a DRAFT blocks the archive of its tenants and its flat (Phase 3), and
//   2. activation's own locks and the checks it runs under them.
// The main test file shows layer 1 refusing the archive. Here layer 1 is switched off (DRAFT
// is dropped from the archive-blocking statuses), so the archive gets past its guard and
// commits while activation waits, and only layer 2 stands between them.

vi.mock('../../lib/occupancy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/occupancy.js')>();
  return { ...actual, ARCHIVE_BLOCKING_LEASE_STATUSES: actual.LIVE_LEASE_STATUSES };
});
vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The archives' last writes, wrapped so each archive can be paused after its guard passed
// and its write was made, just before its commit.
vi.mock('../tenants/tenantLogin.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tenants/tenantLogin.service.js')>();
  return { ...actual, turnOffAccess: vi.fn(actual.turnOffAccess) };
});
vi.mock('../../lib/audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/audit.js')>();
  return { ...actual, recordAudits: vi.fn(actual.recordAudits) };
});
const turnOffAccessSpy = vi.mocked(turnOffAccess);
const recordAuditsSpy = vi.mocked(recordAudits);

beforeEach(() => {
  fakeMailer.reset();
  turnOffAccessSpy.mockClear();
  recordAuditsSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  const owner = await ownerToken();
  const [flatId] = await flatsOnOneFloor(owner, 1);
  const priya = await newTenant(owner, 'Priya Sharma', 'priya@example.com');
  // Starts in a later month, so the test doesn't depend on today's date.
  const res = await createLease(
    owner,
    leaseBody(flatId!, priya, { startDate: '2099-01-01', endDate: '2099-12-31' }),
  );
  expect(res.status).toBe(201);
  return { owner, flatId: flatId!, priya, leaseId: res.body.lease.id as string };
}

describe('activation without layer 1 (DRAFT no longer blocks an archive)', () => {
  it('L2-T: a member archived while activation waits: activation sees it under its locks and refuses', async () => {
    const { owner, priya, leaseId } = await setup();
    const real = await vi.importActual<typeof import('../tenants/tenantLogin.service.js')>(
      '../tenants/tenantLogin.service.js',
    );
    const archived = pauseAfter(turnOffAccessSpy, real.turnOffAccess);

    const archive = track(api(owner).post(`/tenants/${priya}/archive`, {}));
    await archived; // past its guard (the DRAFT didn't block it), archivedAt written
    const act = track(api(owner).post(`/leases/${leaseId}/activate`, {}));
    await wait(200);
    expect(act.isDone()).toBe(false); // waiting on Priya's Tenant row

    const [ra, rb] = [await archive.promise, await act.promise];
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(409);
    expect(rb.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'Priya Sharma is archived. Unarchive them before activating this lease.',
    });
    expect(await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).toMatchObject({
      status: 'DRAFT',
    });
  });

  it('L2-F: the flat archived while activation waits: activation sees it under the Flat lock and refuses', async () => {
    const { owner, flatId, leaseId } = await setup();
    const real = await vi.importActual<typeof import('../../lib/audit.js')>('../../lib/audit.js');
    const archived = pauseAfter(recordAuditsSpy, real.recordAudits);

    const archive = track(api(owner).post(`/flats/${flatId}/archive`, {}));
    await archived; // past its guard, archivedAt written and audited
    const act = track(api(owner).post(`/leases/${leaseId}/activate`, {}));
    await wait(200);
    expect(act.isDone()).toBe(false); // waiting on the Flat lock

    const [ra, rb] = [await archive.promise, await act.promise];
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(409);
    expect(rb.body.error).toEqual({
      code: 'ARCHIVED',
      message: 'Flat 101 is archived. Unarchive it first.',
    });
    expect(await prisma.lease.findUniqueOrThrow({ where: { id: leaseId } })).toMatchObject({
      status: 'DRAFT',
    });
  });
});
