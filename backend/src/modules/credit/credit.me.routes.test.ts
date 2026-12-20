import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { DEPOSIT, settledLease, settlementLease, TODAY } from '../../test/depositHelpers.js';
import { addCredit, addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { countStatements, me, portalWorld, primary, tokenOf } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { readMyLeases } from '../leases/myLeases.reads.js';
import type { MyCredit } from './myCredit.service.js';

// Piece 37: GET /me/leases/:id/credit. What the Owner's notes and other people's details must
// never do is in deposits.me.routes.test.ts, for both pages at once.

vi.mock('../../lib/mailer.js', async () => {
  const { fakeMailer: fake } = await import('../../test/fakeMailer.js');
  return { mailer: fake };
});
// The real read wrapped in vi.fn, so the race can pause a request right after it.
vi.mock('../leases/myLeases.reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../leases/myLeases.reads.js')>();
  return { ...actual, readMyLeases: vi.fn(actual.readMyLeases) };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T06:30:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

async function creditOf(tenantId: string, leaseId: string, query = ''): Promise<MyCredit> {
  const res = await me(await tokenOf(tenantId), `/leases/${leaseId}/credit${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

// Newest first, so from the last row up, the rows add up to each balance shown and the total.
function expectAddsUp({ balancePaise, items }: MyCredit): void {
  let running = 0;
  for (const row of items.toReversed()) {
    running += row.amountPaise;
    expect(row.balanceAfterPaise).toBe(running);
  }
  expect(balancePaise).toBe(running);
}

const row = {
  id: expect.any(String),
  occurredOn: TODAY,
  reason: null,
  creditNoteNumber: null,
  invoice: null,
  payment: null,
  refund: null,
};

describe('GET /me/leases/:id/credit', () => {
  it('shows where credit came from and where it went, newest first', async () => {
    const s = await settlementLease({ roommate: true });
    const november = { id: s.november, number: 'INV-2026-000911', type: 'RENT' };
    // Rahul pays ₹2,000 on a paid invoice; a credit note adds ₹3,000; a charge uses ₹4,000.
    const paid = await api(s.owner).post(`/invoices/${s.november}/payments`, {
      method: 'CASH',
      amountPaise: 200_000,
      paidOn: '2026-12-10',
      payerTenantId: s.rahul,
      requestId: randomUUID(),
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    await s.creditNote(s.november, 300_000);
    const painting = await s.charge(400_000);
    await s.reverseCreditOn(painting);
    await expectLedgerConsistent(s.leaseId, { creditWaits: true });

    const credit = await creditOf(s.priya, s.leaseId);
    const used = {
      ...row,
      invoice: { id: painting, number: expect.stringMatching(/^INV-2026-/), type: 'CHARGE' },
      payment: { id: expect.any(String), method: 'CREDIT', payer: null },
    };
    expect(credit).toEqual({
      balancePaise: 500_000,
      nextCursor: null,
      items: [
        // The Owner's reason for undoing it stays with the Owner.
        {
          ...used,
          type: 'APPLIED_REVERSAL',
          amountPaise: 400_000,
          balanceAfterPaise: 500_000,
        },
        { ...used, type: 'APPLIED', amountPaise: -400_000, balanceAfterPaise: 100_000 },
        {
          ...row,
          type: 'CREDIT_NOTE',
          amountPaise: 300_000,
          balanceAfterPaise: 500_000,
          reason: 'No water for a week',
          creditNoteNumber: 'CN-2026-000001',
          invoice: november,
        },
        {
          ...row,
          type: 'OVERPAYMENT',
          amountPaise: 200_000,
          balanceAfterPaise: 200_000,
          occurredOn: credit.items[3]!.occurredOn,
          invoice: november,
          payment: {
            id: paid.body.payment.id,
            method: 'CASH',
            payer: { name: 'Rahul Verma', isMe: false },
          },
        },
      ],
    });
    expectAddsUp(credit);
    const his = await creditOf(s.rahul!, s.leaseId);
    expect(his.items[3]!.payment!.payer).toEqual({ name: 'Rahul Verma', isMe: true });
  });

  it('a refund after the deposit is settled: the UTR only for who got it, and it can be undone', async () => {
    const s = await settledLease({ roommate: true });
    await s.creditNote(s.november, 300_000);
    const refund = await s.refundCredit(300_000, { payeeTenantId: s.rahul });
    expect(refund.status, JSON.stringify(refund.body)).toBe(201);

    const view = (isMe: boolean, undone: boolean) => ({
      number: 'RFD-2026-000002',
      method: 'UPI',
      reference: isMe ? 'UTR 4021 7788 1290' : null,
      payee: { name: 'Rahul Verma', isMe },
      undone,
    });
    const refundRow = { ...row, type: 'REFUND', amountPaise: -300_000, balanceAfterPaise: 0 };
    expect((await creditOf(s.priya, s.leaseId)).items[0]).toEqual({
      ...refundRow,
      refund: view(false, false),
    });
    expect((await creditOf(s.rahul!, s.leaseId)).items[0]!.refund).toEqual(view(true, false));

    expect((await s.reverseCreditRefund(refund.body.refundId)).status).toBe(200);
    const after = await creditOf(s.rahul!, s.leaseId);
    expect(after.items.slice(0, 2)).toEqual([
      {
        ...row,
        type: 'REFUND_REVERSAL',
        amountPaise: 300_000,
        balanceAfterPaise: 300_000,
        refund: view(true, true),
      },
      { ...refundRow, refund: view(true, true) },
    ]);
    expectAddsUp(after);
  });

  it('moves into the deposit at the end, and into a lowered deposit`s credit, without a reason', async () => {
    const s = await settlementLease();
    const lowered = await api(s.owner).post(`/leases/${s.leaseId}/deposit-amount`, {
      depositPaise: DEPOSIT - 1_000_000,
      reason: 'Agreed on the phone',
    });
    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    await s.end();
    expect(await creditOf(s.priya, s.leaseId)).toEqual({
      balancePaise: 0,
      nextCursor: null,
      items: [
        { ...row, type: 'SETTLEMENT_TRANSFER', amountPaise: -1_000_000, balanceAfterPaise: 0 },
        { ...row, type: 'DEPOSIT_RELEASE', amountPaise: 1_000_000, balanceAfterPaise: 1_000_000 },
      ],
    });
  });

  it('pages without losing the running balance; empty without credit', async () => {
    const world = await portalWorld();
    expect(await creditOf(world.priya, world.home)).toEqual({
      balancePaise: 0,
      items: [],
      nextCursor: null,
    });
    for (const paise of [100, 200, 300, 400, 500]) {
      await addCredit(world.home, paise);
    }
    await addCredit(world.other, 99_999); // not hers
    const whole = await creditOf(world.priya, world.home);
    expect(whole.items.map((entry) => entry.balanceAfterPaise)).toEqual([
      1500, 1000, 600, 300, 100,
    ]);
    const pages: MyCredit[] = [await creditOf(world.priya, world.home, '?limit=2')];
    while (pages.at(-1)!.nextCursor !== null) {
      const { nextCursor } = pages.at(-1)!;
      pages.push(await creditOf(world.priya, world.home, `?limit=2&cursor=${nextCursor}`));
    }
    expect(pages.map((page) => page.items.length)).toEqual([2, 2, 1]);
    expect(pages.flatMap((page) => page.items)).toEqual(whole.items);
    expect(pages.map((page) => page.balancePaise)).toEqual([1500, 1500, 1500]);
  });

  it('names the query value that is wrong', async () => {
    const world = await portalWorld();
    const token = await tokenOf(world.priya);
    for (const [query, field] of [
      ['?limit=0', 'limit'],
      ['?limit=101', 'limit'],
      ['?cursor=nope', 'cursor'],
    ] as const) {
      const res = await me(token, `/leases/${world.home}/credit${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error.details[0].path, query).toEqual([field]);
    }
  });
});

describe('whose credit', () => {
  it('is the same 404 for a lease I`m not on, can`t see yet, or that doesn`t exist', async () => {
    const world = await portalWorld();
    const draft = await addLeaseWithRoster(world.f103, 'DRAFT', [primary(world.priya)]);
    const cancelled = await addLeaseWithRoster(world.f104, 'CANCELLED', [primary(world.priya)]);
    const token = await tokenOf(world.priya);
    for (const id of [world.old, world.other, draft, cancelled, randomUUID(), 'not-a-uuid']) {
      const res = await me(token, `/leases/${id}/credit`);
      expect(res.status, id).toBe(404);
      expect(res.body.error, id).toEqual({ code: 'NOT_FOUND', message: 'Lease not found' });
    }
    // Arjun was on the lease before the renewal, which has ended.
    expect((await creditOf(world.arjun, world.old)).items).toEqual([]);
  });

  it('needs an active tenant: no token 401, an Owner 403, login disabled 401', async () => {
    const world = await portalWorld();
    const path = `/leases/${world.home}/credit`;
    const token = await tokenOf(world.priya);
    expect((await me(token, path)).status).toBe(200);
    expect((await request(app).get(`/api/v1/me${path}`)).status).toBe(401);
    expect((await me(world.owner, path)).status).toBe(403);
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
    await prisma.user.update({ where: { id: userId }, data: { loginEnabled: false } });
    expect((await me(token, path)).status).toBe(401);
  });

  it('runs the same number of statements for one row and for five', async () => {
    const s = await settlementLease();
    const token = await tokenOf(s.priya);
    const read = () => me(token, `/leases/${s.leaseId}/credit`);
    await s.creditNote(s.november, 1_000);
    const one = await countStatements(read);
    for (let i = 0; i < 4; i += 1) {
      await s.creditNote(s.november, 1_000);
    }
    expect(await countStatements(read)).toBe(one);
  });
});

// Run 10× on the real code and 10× without the snapshot (all fail) while building piece 37.
it('R-mycred: a credit note landing between the reads can`t unbalance the page', async () => {
  const world = await portalWorld();
  const paid = await addInvoice(world.home, 901, { status: 'PAID' });
  await addCredit(world.home, 500_000);
  const token = await tokenOf(world.priya);
  const real = await vi.importActual<typeof import('../leases/myLeases.reads.js')>(
    '../leases/myLeases.reads.js',
  );
  const leasesRead = pauseAfter(vi.mocked(readMyLeases), real.readMyLeases);

  const page = track(me(token, `/leases/${world.home}/credit`));
  await leasesRead;
  const note = await api(world.owner).post(`/invoices/${paid}/credit-notes`, {
    amountPaise: 200_000,
    reason: 'Billed twice',
  });
  expect(note.status, JSON.stringify(note.body)).toBe(201);
  expect(page.isDone()).toBe(false); // committed before the rows were read

  const credit: MyCredit = (await page.promise).body;
  expectAddsUp(credit);
  expect(credit.balancePaise).toBe(500_000); // the moment of the first read
  expect((await creditOf(world.priya, world.home)).balancePaise).toBe(700_000);
});
