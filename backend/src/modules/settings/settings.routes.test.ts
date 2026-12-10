import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { app } from '../../app.js';
import { toDateOnly } from '../../lib/dates.js';
import { signAccessToken } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { ownerToday } from '../../lib/today.js';
import { createUser } from '../../test/authHelpers.js';
import { api, ownerToken, wait } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { lockSettings } from './settings.locks.js';

// Piece 19: GET and PATCH /settings, against the real app and test Postgres.

// The real lock wrapped in vi.fn, so the race test can pause a PATCH right after it.
vi.mock('./settings.locks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./settings.locks.js')>();
  return { ...actual, lockSettings: vi.fn(actual.lockSettings) };
});
const lockSpy = vi.mocked(lockSettings);

beforeEach(() => {
  lockSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Helpers ──

// The row the seed creates (the test database is emptied before every test). The column
// defaults give generation day 1, due day 5 and Asia/Kolkata.
async function seedSettings(data: Partial<Prisma.AppSettingsCreateInput> = {}): Promise<void> {
  await prisma.appSettings.create({
    data: {
      id: 1,
      businessName: 'Sharma Properties',
      businessAddress: '12 MG Road, Jaipur 302001',
      ...data,
    },
  });
}

async function tenantToken(): Promise<string> {
  const user = await createUser({ role: 'TENANT' });
  return signAccessToken({ userId: user.id, role: 'TENANT' });
}

function patchSettings(token: string, body: object) {
  return api(token).patch('/settings', body);
}

async function storedSettings() {
  return prisma.appSettings.findUniqueOrThrow({ where: { id: 1 } });
}

function settingsAudits() {
  return prisma.auditLog.findMany({ where: { action: 'SETTINGS_UPDATED' } });
}

// The paths of a 400's details, for checks that don't care about Zod's exact wording.
function errorPaths(res: request.Response): unknown[] {
  return (res.body.error.details as { path: unknown[] }[]).map((d) => d.path);
}

describe('GET /settings', () => {
  it('returns the settings to the Owner; a tenant gets 403 and no token 401', async () => {
    const owner = await ownerToken();
    await seedSettings();
    const { updatedAt } = await storedSettings();

    const res = await api(owner).get('/settings');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      settings: {
        businessName: 'Sharma Properties',
        businessAddress: '12 MG Road, Jaipur 302001',
        invoiceGenerationDay: 1,
        invoiceDueDay: 5,
        timezone: 'Asia/Kolkata',
        updatedAt: updatedAt.toISOString(),
      },
    });

    const asTenant = await api(await tenantToken()).get('/settings');
    expect(asTenant.status).toBe(403);
    expect(asTenant.body.error.code).toBe('FORBIDDEN');

    const noToken = await request(app).get('/api/v1/settings');
    expect(noToken.status).toBe(401);
  });

  it('is 404 on an unseeded database', async () => {
    const owner = await ownerToken();
    const res = await api(owner).get('/settings');
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Settings not found' });

    const patch = await patchSettings(owner, { businessName: 'New Name' });
    expect(patch.status).toBe(404);
  });
});

describe('PATCH /settings', () => {
  it('changes what was sent and audits only the fields that really changed', async () => {
    const owner = await ownerToken();
    await seedSettings();

    const res = await patchSettings(owner, {
      businessName: 'Sharma Properties', // the stored value: not a change
      businessAddress: '  14 MG Road, Jaipur 302001  ',
      invoiceDueDay: 7,
    });
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({
      businessName: 'Sharma Properties',
      businessAddress: '14 MG Road, Jaipur 302001',
      invoiceGenerationDay: 1,
      invoiceDueDay: 7,
      timezone: 'Asia/Kolkata',
    });
    const stored = await storedSettings();
    expect(res.body.settings.updatedAt).toBe(stored.updatedAt.toISOString());
    expect(stored.invoiceDueDay).toBe(7);

    const audits = await settingsAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: 'OWNER', entityType: 'SETTINGS', entityId: '1' });
    // Exact, not toMatchObject (which allows extra keys): the unchanged businessName must
    // not appear.
    expect(audits[0]?.before).toEqual({
      businessAddress: '12 MG Road, Jaipur 302001',
      invoiceDueDay: 5,
    });
    expect(audits[0]?.after).toEqual({
      businessAddress: '14 MG Road, Jaipur 302001',
      invoiceDueDay: 7,
    });
  });

  it('writes nothing for a PATCH that sends the stored values back', async () => {
    const owner = await ownerToken();
    await seedSettings();
    const before = await storedSettings();
    await wait(20); // a write now would give updatedAt a later millisecond

    const res = await patchSettings(owner, { invoiceDueDay: 5, timezone: 'Asia/Kolkata' });
    expect(res.status).toBe(200);
    expect(res.body.settings.updatedAt).toBe(before.updatedAt.toISOString());
    expect((await storedSettings()).updatedAt).toEqual(before.updatedAt);
    expect(await settingsAudits()).toHaveLength(0);
  });

  it('rejects bad bodies with 400 and a tenant with 403, changing nothing', async () => {
    const owner = await ownerToken();
    await seedSettings();

    const empty = await patchSettings(owner, {});
    expect(empty.status).toBe(400);
    expect(empty.body.error.message).toBe('Validation failed');

    const unknownKey = await patchSettings(owner, { currency: 'INR' });
    expect(unknownKey.status).toBe(400);

    for (const day of [0, 29, 1.5, '3']) {
      const res = await patchSettings(owner, { invoiceGenerationDay: day });
      expect(res.status).toBe(400);
      expect(errorPaths(res)).toEqual([['invoiceGenerationDay']]);
    }
    const blankName = await patchSettings(owner, { businessName: '   ' });
    expect(blankName.status).toBe(400);
    expect(errorPaths(blankName)).toEqual([['businessName']]);

    const asTenant = await patchSettings(await tenantToken(), { businessName: 'Mine' });
    expect(asTenant.status).toBe(403);

    expect(await storedSettings()).toMatchObject({
      businessName: 'Sharma Properties',
      invoiceGenerationDay: 1,
    });
    expect(await settingsAudits()).toHaveLength(0);
  });

  it('accepts Asia/Kolkata, Asia/Calcutta and UTC, stored exactly as sent', async () => {
    const owner = await ownerToken();
    await seedSettings({ timezone: 'Europe/London' });

    // Asia/Calcutta is the old alias of Asia/Kolkata. Node resolves Kolkata to Calcutta,
    // so storing Intl's resolved name would silently change the Owner's choice.
    for (const timezone of ['Asia/Kolkata', 'Asia/Calcutta', 'UTC']) {
      const res = await patchSettings(owner, { timezone });
      expect(res.status).toBe(200);
      expect(res.body.settings.timezone).toBe(timezone);
      expect((await storedSettings()).timezone).toBe(timezone);
    }
  });

  it('drives "today": after a change, ownerToday answers in the new zone', async () => {
    const owner = await ownerToken();
    await seedSettings();
    // 12:00 UTC on 10 Dec is 17:30 in Kolkata but already 02:00 on 11 Dec in Kiritimati (UTC+14).
    const instant = new Date('2026-12-10T12:00:00Z');
    expect(toDateOnly(await ownerToday(prisma, instant))).toBe('2026-12-10');

    const res = await patchSettings(owner, { timezone: 'Pacific/Kiritimati' });
    expect(res.status).toBe(200);
    expect(toDateOnly(await ownerToday(prisma, instant))).toBe('2026-12-11');
  });

  it('rejects unknown zones and offsets on the timezone field', async () => {
    const owner = await ownerToken();
    await seedSettings();

    for (const timezone of ['Mars/Phobos', '+05:30', '-08:00', '']) {
      const res = await patchSettings(owner, { timezone });
      expect(res.status).toBe(400);
      expect(res.body.error).toEqual({
        message: 'Validation failed',
        details: [
          {
            path: ['timezone'],
            message: 'Unknown time zone. Use an IANA name such as Asia/Kolkata.',
          },
        ],
      });
    }
    expect((await storedSettings()).timezone).toBe('Asia/Kolkata');
  });

  it('keeps the due day on or after the generation day, whether sent or stored', async () => {
    const owner = await ownerToken();
    await seedSettings({ invoiceGenerationDay: 3, invoiceDueDay: 8 });

    const bothSent = await patchSettings(owner, { invoiceGenerationDay: 10, invoiceDueDay: 9 });
    expect(bothSent.status).toBe(400);
    expect(bothSent.body.error.details).toEqual([
      {
        path: ['invoiceDueDay'],
        message: 'The due day (9) must be on or after the generation day (10)',
      },
    ]);

    const dueOnly = await patchSettings(owner, { invoiceDueDay: 2 });
    expect(dueOnly.status).toBe(400);
    expect(dueOnly.body.error).toEqual({
      message: 'Validation failed',
      details: [
        {
          path: ['invoiceDueDay'],
          message: 'The due day (2) must be on or after the generation day (3)',
        },
      ],
    });

    const generationOnly = await patchSettings(owner, { invoiceGenerationDay: 9 });
    expect(generationOnly.status).toBe(400);
    expect(generationOnly.body.error.details).toEqual([
      {
        path: ['invoiceGenerationDay'],
        message: 'The generation day (9) must be on or before the due day (8)',
      },
    ]);

    // Equal days are allowed (due on the day it's issued).
    const equal = await patchSettings(owner, { invoiceGenerationDay: 8 });
    expect(equal.status).toBe(200);
    expect(await storedSettings()).toMatchObject({ invoiceGenerationDay: 8, invoiceDueDay: 8 });
  });

  it('R1: a PATCH waits for another, then checks against its values', async () => {
    const owner = await ownerToken();
    await seedSettings(); // generation day 1, due day 5
    const real = await vi.importActual<typeof import('./settings.locks.js')>('./settings.locks.js');
    const locked = pauseAfter(lockSpy, real.lockSettings);

    const first = track(patchSettings(owner, { invoiceDueDay: 3 }));
    await locked;
    // Fine against the old row (4 ≤ 5), not against the first PATCH's (4 > 3).
    const second = track(patchSettings(owner, { invoiceGenerationDay: 4 }));
    await wait(200);
    expect(second.isDone()).toBe(false);

    expect([(await first.promise).status, (await second.promise).status]).toEqual([200, 400]);
    expect((await second.promise).body.error.details).toEqual([
      {
        path: ['invoiceGenerationDay'],
        message: 'The generation day (4) must be on or before the due day (3)',
      },
    ]);
    expect(await storedSettings()).toMatchObject({ invoiceGenerationDay: 1, invoiceDueDay: 3 });
  });
});
