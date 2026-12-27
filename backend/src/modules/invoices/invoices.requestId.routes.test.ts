import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { freshOwner, moneyWorld } from '../../test/analyticsHelpers.js';
import { addInvoice, expectLedgerConsistent } from '../../test/invoiceHelpers.js';
import { addLeaseWithRoster } from '../../test/leaseHelpers.js';
import { primary } from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { pauseAfter, track } from '../../test/raceHelpers.js';
import { findChargeReplay, findCreditNoteReplay } from './invoices.requestId.js';

// Request ids on charges and credit notes (group H): the same form sent twice makes one, and
// the same id with other details is refused. NOW is 12:00 on 17 Dec 2026 in India.

// Wrapped in vi.fn, so a race can hold one request right after it found nothing.
vi.mock('./invoices.requestId.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./invoices.requestId.js')>();
  return {
    ...actual,
    findChargeReplay: vi.fn(actual.findChargeReplay),
    findCreditNoteReplay: vi.fn(actual.findCreditNoteReplay),
  };
});
const real =
  await vi.importActual<typeof import('./invoices.requestId.js')>('./invoices.requestId.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T12:00:00+05:30'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const LINES = [
  { kind: 'OTHER', description: 'Broken window', amountPaise: 50_000 },
  { kind: 'UTILITY', description: 'Water', amountPaise: 20_000 },
];

async function setup() {
  const world = await moneyWorld();
  const otherLeaseId = await addLeaseWithRoster(world.emptyFlatId, 'ACTIVE', [
    primary(world.priya),
  ]);
  const owner = api(await freshOwner());
  return {
    ...world,
    otherLeaseId,
    chargeWith: (body: object) =>
      owner.post('/invoices', { leaseId: world.leaseId, lines: LINES, ...body }),
    noteWith: (invoiceId: string, body: object) =>
      owner.post(`/invoices/${invoiceId}/credit-notes`, {
        amountPaise: 100_000,
        reason: 'No water',
        ...body,
      }),
  };
}

function expectUsed(res: { status: number; body: { error: { details: unknown } } }) {
  expect(res.status).toBe(400);
  expect(res.body.error.details).toEqual([
    {
      path: ['requestId'],
      message: 'This request was already used for something else. Reload the form and try again.',
    },
  ]);
}

describe('POST /invoices with a requestId', () => {
  it('sent again, answers 200 with the first invoice and raises nothing', async () => {
    const { chargeWith } = await setup();
    const requestId = randomUUID();
    const first = await chargeWith({ requestId });
    const again = await chargeWith({ requestId: requestId.toUpperCase() });
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toEqual(first.body);
    expect(await prisma.invoice.count()).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'INVOICE_ISSUED' } })).toBe(1);
    expect((await prisma.counter.findFirstOrThrow({ where: { key: 'INVOICE:2026' } })).value).toBe(
      1,
    );
  });

  it('the same id with anything different is refused at the field', async () => {
    const { chargeWith, otherLeaseId } = await setup();
    const requestId = randomUUID();
    expect((await chargeWith({ requestId })).status).toBe(201);
    const [window, water] = LINES;
    for (const change of [
      { leaseId: otherLeaseId },
      { lines: [window] },
      { lines: [...LINES, water] },
      { lines: [water, window] },
      { lines: [{ ...window, amountPaise: 50_001 }, water] },
      { lines: [{ ...window, description: 'Broken door' }, water] },
      { lines: [{ ...window, kind: 'UTILITY' }, water] },
    ]) {
      expectUsed(await chargeWith({ requestId, ...change }));
    }
    expect(await prisma.invoice.count()).toBe(1);
  });

  it('a retry gets its invoice even if a new charge would be refused by now', async () => {
    const { chargeWith, priya } = await setup();
    const requestId = randomUUID();
    const first = await chargeWith({ requestId });
    await prisma.tenant.update({ where: { id: priya }, data: { archivedAt: new Date() } });
    expect((await chargeWith({ requestId: randomUUID() })).status).toBe(409);
    const again = await chargeWith({ requestId });
    expect(again.status).toBe(200);
    expect(again.body.invoice.id).toBe(first.body.invoice.id);
  });

  it('without an id, two charges are two charges', async () => {
    const { chargeWith } = await setup();
    expect((await chargeWith({})).status).toBe(201);
    expect((await chargeWith({})).status).toBe(201);
    expect((await chargeWith({ requestId: 'abc' })).status).toBe(400);
    expect(await prisma.invoice.count()).toBe(2);
  });
});

describe('POST /invoices/:id/credit-notes with a requestId', () => {
  it('sent again, answers 200 with the first note and moves no money', async () => {
    const { rent, noteWith, leaseId } = await setup();
    const invoiceId = await rent('2026-12');
    const requestId = randomUUID();
    const first = await noteWith(invoiceId, { requestId });
    vi.setSystemTime(new Date('2026-12-17T12:05:00+05:30'));
    const again = await noteWith(invoiceId, { requestId });
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toEqual({ ...first.body, credit: null }); // the note's own day, too
    expect(first.body.credit.applied).toHaveLength(1);
    expect(await prisma.creditTransaction.count({ where: { type: 'CREDIT_NOTE' } })).toBe(1);
    await expectLedgerConsistent(leaseId);
  });

  it('a retry is answered even when the invoice is credited in full by it', async () => {
    const { rent, noteWith } = await setup();
    const invoiceId = await rent('2026-12');
    const body = { requestId: randomUUID(), amountPaise: 1_500_000 };
    expect((await noteWith(invoiceId, body)).status).toBe(201);
    expect((await noteWith(invoiceId, body)).status).toBe(200);
    expect((await noteWith(invoiceId, { ...body, requestId: randomUUID() })).status).toBe(400);
  });

  it('the same id with anything different, or used by a refund, is refused', async () => {
    const { rent, noteWith, leaseId, priya } = await setup();
    const [december, november] = [await rent('2026-12'), await rent('2026-11')];
    const requestId = randomUUID();
    await noteWith(december, { requestId });
    expectUsed(await noteWith(november, { requestId }));
    expectUsed(await noteWith(december, { requestId, amountPaise: 100_001 }));
    expectUsed(await noteWith(december, { requestId, reason: 'No light' }));
    const refundId = randomUUID();
    await prisma.creditTransaction.create({
      data: {
        leaseId,
        type: 'REFUND',
        amountPaise: -1,
        number: 'RFD-2026-000001',
        requestId: refundId,
        payeeTenantId: priya,
        refundMethod: 'CASH',
        occurredOn: new Date('2026-12-17'),
      },
    });
    expectUsed(await noteWith(december, { requestId: refundId }));
    expect(await prisma.creditTransaction.count({ where: { type: 'CREDIT_NOTE' } })).toBe(1);
  });
});

describe('two at once', () => {
  it('R-reqcharge: one charge sent twice at the same moment is raised once', async () => {
    const { chargeWith } = await setup();
    const requestId = randomUUID();
    // Held right after it found no earlier one, under the Lease lock.
    const looked = pauseAfter(vi.mocked(findChargeReplay), real.findChargeReplay);
    const first = track(chargeWith({ requestId }));
    await looked;
    const second = track(chargeWith({ requestId }));
    const [a, b] = [await first.promise, await second.promise];
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.invoice.id).toBe(a.body.invoice.id);
    expect(await prisma.invoice.count()).toBe(1);
  });

  it('R-reqnote: one credit note sent twice at the same moment is made once', async () => {
    const { rent, noteWith, leaseId } = await setup();
    const invoiceId = await rent('2026-12');
    const requestId = randomUUID();
    const looked = pauseAfter(vi.mocked(findCreditNoteReplay), real.findCreditNoteReplay);
    const first = track(noteWith(invoiceId, { requestId }));
    await looked;
    const second = track(noteWith(invoiceId, { requestId }));
    const [a, b] = [await first.promise, await second.promise];
    expect([a.status, b.status]).toEqual([201, 200]);
    expect(b.body.creditNote).toEqual(a.body.creditNote);
    expect(await prisma.creditTransaction.count({ where: { type: 'CREDIT_NOTE' } })).toBe(1);
    await expectLedgerConsistent(leaseId);
  });

  // Two leases, so two Lease locks: neither sees the other, and the unique index decides.
  it('R-reqleases: one id for two leases at once: one is made, the other refused at the field', async () => {
    const { chargeWith, noteWith, rent, otherLeaseId, leaseId } = await setup();
    const chargeId = randomUUID();
    const looked = pauseAfter(vi.mocked(findChargeReplay), real.findChargeReplay);
    const one = track(chargeWith({ requestId: chargeId }));
    await looked;
    const two = await chargeWith({ requestId: chargeId, leaseId: otherLeaseId });
    expect(two.status).toBe(201);
    expectUsed(await one.promise);
    expect(await prisma.invoice.count()).toBe(1);

    const noteId = randomUUID();
    const mine = await rent('2026-12');
    const theirs = await addInvoice(otherLeaseId, 950, { totalPaise: 1_500_000 });
    const lookedToo = pauseAfter(vi.mocked(findCreditNoteReplay), real.findCreditNoteReplay);
    const note = track(noteWith(mine, { requestId: noteId }));
    await lookedToo;
    expect((await noteWith(theirs, { requestId: noteId })).status).toBe(201);
    expectUsed(await note.promise);
    await expectLedgerConsistent(leaseId, { creditWaits: true });
  });
});

describe('Invoice_request_id (the database itself)', () => {
  it('only a charge has one, and never the same one twice', async () => {
    const { rent, charge } = await setup();
    const requestId = randomUUID();
    const rentId = await rent('2026-12');
    await expect(
      prisma.invoice.update({ where: { id: rentId }, data: { requestId } }),
    ).rejects.toThrow('Invoice_request_id');
    const [a, b] = [await charge(100), await charge(200)];
    await prisma.invoice.update({ where: { id: a }, data: { requestId } });
    const twice: unknown = await prisma.invoice
      .update({ where: { id: b }, data: { requestId } })
      .catch((err: unknown) => err);
    expect(uniqueViolationIndex(twice)).toBe('Invoice_requestId_key');
  });
});
