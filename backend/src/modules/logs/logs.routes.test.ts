import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AuditEntity } from '../../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { freshOwner, moneyWorld, ownerPosts } from '../../test/analyticsHelpers.js';
import { addPendingPayment } from '../../test/invoiceHelpers.js';
import { tokenInLastEmail } from '../../test/emailHelpers.js';
import { fakeMailer } from '../../test/fakeMailer.js';
import { countStatements, tokenOf } from '../../test/portalHelpers.js';
import { invitedTenant, postAccept } from '../../test/tenantHelpers.js';
import { sendWaitingEmails } from '../notifications/notifications.send.js';
import { api, newBuilding } from '../../test/propertyHelpers.js';

// GET /audit-logs and GET /notification-logs (group H). NOW is 12:00 on 17 Dec 2026 in India.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});

beforeEach(() => {
  fakeMailer.reset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T12:00:00+05:30'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function list(path: string, status = 200) {
  const res = await api(await freshOwner()).get(path);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}

const SECRET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'; // 43, as our tokens

function audit(row: Partial<Prisma.AuditLogUncheckedCreateInput>) {
  return prisma.auditLog.create({
    data: {
      actorType: 'SYSTEM',
      action: 'LEASE_CREATED',
      entityType: 'LEASE',
      entityId: randomUUID(),
      ...row,
    },
  });
}

describe('GET /audit-logs', () => {
  it('says who did what to which record, newest first, by name', async () => {
    const { rent, pay, leaseId } = await moneyWorld();
    const invoiceId = await rent('2026-12');
    const paymentId = await pay(invoiceId, 1_500_000, '2026-12-17');
    const body = await list('/audit-logs?limit=1');
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    expect(body.items).toEqual([
      {
        id: expect.any(String),
        at: expect.any(String),
        action: 'PAYMENT_RECORDED_OFFLINE',
        actor: { type: 'OWNER', id: owner.id, name: owner.name },
        entity: { type: 'PAYMENT', id: paymentId, label: payment.receiptNumber },
        before: null,
        after: expect.objectContaining({ amountPaise: 1_500_000 }),
        reason: null,
        ip: expect.any(String),
      },
    ]);
    expect(body.nextCursor).toBeNull();
    await ownerPosts(`/leases/${leaseId}/notice`, { moveOutDate: '2027-01-31' }, 200);
    const [newest] = (await list('/audit-logs')).items;
    expect(newest.entity).toEqual({
      type: 'LEASE',
      id: leaseId,
      label: '101, Sunrise Apartments',
    });
  });

  it('names every kind of record, and a deleted one by what it was called', async () => {
    const world = await moneyWorld();
    const invoiceId = await world.rent('2026-12');
    const flat = await prisma.flat.findFirstOrThrow({ include: { floor: true } });
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const deposit = await prisma.deposit.create({ data: { leaseId: world.leaseId } });
    const { expense } = await ownerPosts('/expenses', {
      requestId: randomUUID(),
      category: 'REPAIRS',
      amountPaise: 100,
      incurredOn: '2026-12-01',
      description: 'Pump',
      paymentMethod: 'CASH',
    });
    const onlineId = await addPendingPayment(invoiceId, 100, world.priya);
    const { request } = await ownerPosts('/maintenance', {
      requestId: randomUUID(),
      flatId: flat.id,
      title: 'Leaking tap',
      description: 'Drips',
      category: 'PLUMBING',
    });
    const announcement = await prisma.announcement.create({
      data: { title: 'Water off', body: 'Sunday', publishedAt: new Date() },
    });
    const document = await prisma.document.create({
      data: {
        cloudinaryPublicId: 'rentflo/x',
        resourceType: 'IMAGE',
        originalFilename: 'plan.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1,
        category: 'OTHER',
        uploadedByUserId: owner.id,
        flatId: flat.id,
      },
    });
    const cases: [AuditEntity, string, string][] = [
      ['SETTINGS', '1', 'Settings'],
      ['USER', owner.id, owner.name],
      ['BUILDING', flat.floor.buildingId, 'Sunrise Apartments'],
      ['FLOOR', flat.floorId, 'Floor 1, Sunrise Apartments'],
      ['FLAT', flat.id, `${flat.number}, Sunrise Apartments`],
      ['TENANT', world.priya, 'Priya Sharma'],
      ['LEASE', world.leaseId, '101, Sunrise Apartments'],
      ['INVOICE', invoiceId, 'INV-2026-000901'],
      ['PAYMENT', onlineId, 'Payment on INV-2026-000901'],
      ['DEPOSIT', deposit.id, 'Deposit of 101, Sunrise Apartments'],
      ['EXPENSE', expense.id, 'Pump'],
      ['MAINTENANCE_REQUEST', request.id, `#${request.number} Leaking tap`],
      ['ANNOUNCEMENT', announcement.id, 'Water off'],
      ['DOCUMENT', document.id, 'plan.pdf'],
    ];
    for (const [entityType, entityId] of cases) {
      await audit({ entityType, entityId });
    }
    await audit({
      entityType: 'BUILDING',
      before: { name: 'Old House' },
      action: 'ENTITY_DELETED',
    });
    await audit({ entityType: 'DOCUMENT' });
    const { items } = await list('/audit-logs?limit=16');
    expect(items.map((item: { entity: { label: string } }) => item.entity.label)).toEqual([
      null, // a document that is gone, and whose row didn't say
      'Old House',
      ...cases.map(([, , label]) => label).reverse(),
    ]);
    expect(cases.map(([type]) => type).sort()).toEqual(Object.keys(AuditEntity).sort());
  });

  it('filters by record, action and the Owner’s days', async () => {
    await moneyWorld();
    const entityId = randomUUID();
    // Midnight in India is 18:30 UTC.
    const first = await audit({ entityId, createdAt: new Date('2026-12-09T18:30:00Z') });
    const last = await audit({ entityId, createdAt: new Date('2026-12-10T18:29:59Z') });
    await audit({ entityId, createdAt: new Date('2026-12-09T18:29:59Z') });
    await audit({ entityId, createdAt: new Date('2026-12-10T18:30:00Z') });
    await audit({ entityId, action: 'LEASE_UPDATED', createdAt: first.createdAt });
    const ids = async (query: string) =>
      (await list(`/audit-logs?${query}`)).items.map((item: { id: string }) => item.id);
    const one = `entityType=LEASE&entityId=${entityId}`;
    expect(await ids(`${one}&action=LEASE_CREATED&from=2026-12-10&to=2026-12-10`)).toEqual([
      last.id,
      first.id,
    ]);
    expect(await ids(one)).toHaveLength(5);
    expect(await ids(`${one}&from=2026-12-11`)).toHaveLength(1);
    expect(await ids(`${one}&to=2026-12-09`)).toHaveLength(1);
    expect(await ids('entityType=EXPENSE')).toEqual([]);
    for (const bad of ['entityType=PET', 'action=EAT', 'from=2026-12-02&to=2026-12-01', 'x=1']) {
      await list(`/audit-logs?${bad}`, 400);
    }
  });

  it('pages without gaps or repeats, in a fixed number of queries', async () => {
    await moneyWorld();
    for (let i = 0; i < 7; i += 1) {
      await audit({ entityType: 'INVOICE' });
    }
    const all = (await list('/audit-logs')).items.map((item: { id: string }) => item.id);
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(`/audit-logs?limit=3${cursor === null ? '' : `&cursor=${cursor}`}`);
      paged.push(...page.items.map((item: { id: string }) => item.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(paged).toEqual(all);
    const owner = api(await freshOwner());
    const few = await countStatements(() => owner.get('/audit-logs?entityType=INVOICE&limit=2'));
    expect(await countStatements(() => owner.get('/audit-logs?entityType=INVOICE&limit=7'))).toBe(
      few,
    );
  });

  it('never shows a password, a token or a link, whoever wrote it there', async () => {
    await moneyWorld();
    await audit({
      before: { passwordHash: 'scrypt$1$2', email: 'priya@example.com' },
      after: { list: [{ token: SECRET }], text: `https://app.example/x#token=${SECRET}` },
      reason: `Sent ${SECRET}`,
    });
    const [item] = (await list('/audit-logs?limit=1')).items;
    expect(JSON.stringify(item)).not.toMatch(/abcdefgh|scrypt|https/);
    expect(item.before.email).toBe('priya@example.com');
  });
});

describe('what the app itself writes', () => {
  // The real flows that handle passwords, invites and links, then every byte of both logs.
  it('no invite or reset secret is in either log', async () => {
    const { priya } = await moneyWorld();
    await ownerPosts(`/tenants/${priya}/invite`, {}, 200);
    const owner = await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } });
    const forgot = await api('').post('/auth/password/forgot', { email: owner.email });
    expect(forgot.status).toBeLessThan(300);
    // The queued rows are written before the answer or just after it; then the worker's turn.
    await vi.waitFor(async () => {
      expect(await prisma.notificationLog.count({ where: { type: 'PASSWORD_RESET' } })).toBe(1);
    });
    await sendWaitingEmails(new Date());
    const logs = JSON.stringify([
      await list('/audit-logs?limit=100'),
      await list('/notification-logs?limit=100'),
    ]);
    const tokens = [
      ...[
        ...fakeMailer.sent.map(({ link }) => link),
        ...fakeMailer.messages.map(({ text }) => text),
      ]
        .map((text) => /#token=([\w-]{43})/.exec(text)?.[1])
        .filter((token) => token !== undefined),
      ...(await prisma.authToken.findMany()).map((token) => token.tokenHash),
    ];
    expect(tokens).toHaveLength(4); // the invite and the reset link, and the hash of each
    for (const token of tokens) {
      expect(logs).not.toContain(token);
    }
    expect(logs).toContain('TENANT_INVITED');
    expect(logs).not.toMatch(/https?:/);
  });
});

describe('what the app itself writes about passwords and a new address', () => {
  it('no password, no hash and no confirm link is in either log', async () => {
    await moneyWorld();
    const FIRST = 'the first password of Rahul';
    const SECOND = 'the second password of Rahul';
    const { tenantId, userId, token } = await invitedTenant(
      await freshOwner(),
      'rahul@example.com',
    );
    const accepted = await postAccept({ token, password: FIRST });
    expect(accepted.status).toBe(200);
    const hashes = [await passwordHashOf(userId)];
    const changed = await api(accepted.body.accessToken).patch('/auth/me/password', {
      currentPassword: FIRST,
      newPassword: SECOND,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBeLessThan(300);
    hashes.push(await passwordHashOf(userId));
    await ownerPosts(`/tenants/${tenantId}/email`, { email: 'rahul.new@example.com' }, 200);
    await sendWaitingEmails(new Date());
    const link = tokenInLastEmail('confirm-email');
    const confirmed = await api('').post('/auth/email/confirm', { token: link, password: SECOND });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBeLessThan(300);
    await sendWaitingEmails(new Date());

    const logs = JSON.stringify([
      await list('/audit-logs?limit=100'),
      await list('/notification-logs?limit=100'),
    ]);
    // It did happen, and both logs say so.
    expect(logs).toContain('PASSWORD_CHANGED');
    expect(logs).toContain('TENANT_EMAIL_CHANGED');
    expect(logs).toContain('EMAIL_CHANGE_CONFIRM');
    const stored = (await prisma.authToken.findMany()).map((row) => row.tokenHash);
    expect(new Set(hashes).size).toBe(2);
    expect(stored.length).toBeGreaterThanOrEqual(2);
    for (const secret of [FIRST, SECOND, token, link, ...hashes, ...stored]) {
      expect(logs).not.toContain(secret);
    }
    expect(logs).not.toMatch(/https?:|scrypt/);
  });
});

async function passwordHashOf(userId: string): Promise<string> {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).passwordHash!;
}

describe('GET /notification-logs', () => {
  it('says what was sent to whom about which invoice, and why not', async () => {
    const { priya, rent } = await moneyWorld();
    const invoiceId = await rent('2026-12');
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    const base = { userId, channel: 'EMAIL' as const };
    await prisma.notificationLog.createMany({
      data: [
        {
          ...base,
          type: 'INVOICE_ISSUED',
          dedupeKey: 'a',
          invoiceId,
          status: 'SENT',
          attempts: 1,
          toEmail: 'priya@example.com',
          sentAt: new Date(),
          data: { secret: 'inside' },
          createdAt: new Date('2026-12-01T10:00:00Z'),
        },
        {
          ...base,
          type: 'PASSWORD_RESET',
          dedupeKey: 'b',
          status: 'FAILED',
          attempts: 7,
          error: `No answer from https://api.example/${SECRET}`,
          createdAt: new Date('2026-12-02T10:00:00Z'),
        },
        { ...base, type: 'INVOICE_ISSUED', dedupeKey: 'c', nextAttemptAt: new Date() },
      ],
    });
    const { items } = await list(`/notification-logs?userId=${userId}`);
    expect(items).toHaveLength(3);
    expect(items.find((i: { status: string }) => i.status === 'SENT')).toEqual({
      id: expect.any(String),
      type: 'INVOICE_ISSUED',
      status: 'SENT',
      to: { userId, name: 'Priya Sharma', role: 'TENANT' },
      email: 'priya@example.com',
      invoice: { id: invoiceId, number: 'INV-2026-000901' },
      attempts: 1,
      nextAttemptAt: null,
      error: null,
      createdAt: expect.any(String),
      sentAt: expect.any(String),
    });
    const failed = items.find((i: { status: string }) => i.status === 'FAILED');
    expect(failed.error).toBe('No answer from [hidden]');
    expect(failed.nextAttemptAt).toBeNull();
    const waiting = items.find((i: { status: string }) => i.status === 'QUEUED');
    expect(waiting.nextAttemptAt).toEqual(expect.any(String));
    expect(JSON.stringify(items)).not.toContain('inside');
    expect((await list(`/notification-logs?invoiceId=${invoiceId}`)).items).toHaveLength(1);
    expect((await list(`/notification-logs?userId=${randomUUID()}`)).items).toEqual([]);
    await list('/notification-logs?userId=me', 400);
  });
});

describe('both logs are the Owner’s', () => {
  it('a tenant is refused, even their own emails; so is nobody', async () => {
    const { priya } = await moneyWorld();
    const tenant = api(await tokenOf(priya));
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: priya } });
    for (const path of [
      '/audit-logs',
      '/notification-logs',
      `/notification-logs?userId=${userId}`,
    ]) {
      const res = await tenant.get(path);
      expect(res.status).toBe(403);
      expect(res.body.items).toBeUndefined();
      expect((await api('nonsense').get(path)).status).toBe(401);
    }
  });

  it('nothing changes or deletes a log', async () => {
    await moneyWorld();
    await newBuilding(await freshOwner(), { name: 'Second' });
    const row = await audit({});
    const owner = api(await freshOwner());
    expect((await owner.delete(`/audit-logs/${row.id}`)).status).toBe(404);
    expect((await owner.post('/audit-logs', {})).status).toBe(404);
  });
});
