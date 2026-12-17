import { describe, expect, it } from 'vitest';
import { wait } from '../test/propertyHelpers.js';
import { track } from '../test/raceHelpers.js';
import { allocateNumber, formatNumber } from './counter.js';
import { prisma } from './prisma.js';

// Piece 20: gapless numbering (ARCHITECTURE §2.4), straight against the test database. The
// database is emptied before every test, so each starts with no Counter rows.

// One allocation in its own transaction, committed.
function allocate(year = 2026): Promise<string> {
  return prisma.$transaction((tx) => allocateNumber(tx, 'INVOICE', year));
}

// An allocation whose transaction then fails, after holding the number for `holdMs`.
async function allocateThenRollBack(
  onAllocated: (number: string) => void,
  holdMs = 0,
): Promise<void> {
  await expect(
    prisma.$transaction(async (tx) => {
      onAllocated(await allocateNumber(tx, 'INVOICE', 2026));
      await wait(holdMs);
      throw new Error('rolled back on purpose');
    }),
  ).rejects.toThrow('rolled back on purpose');
}

function counterRows() {
  return prisma.counter.findMany({ orderBy: { key: 'asc' } });
}

describe('allocateNumber', () => {
  it("creates the year's row on first use and counts up; each year counts on its own", async () => {
    expect(await allocate()).toBe('INV-2026-000001');
    expect(await allocate()).toBe('INV-2026-000002');
    expect(await allocate(2027)).toBe('INV-2027-000001');
    expect(await allocate()).toBe('INV-2026-000003');
    expect(await counterRows()).toEqual([
      { key: 'INVOICE:2026', value: 3 },
      { key: 'INVOICE:2027', value: 1 },
    ]);
  });

  it('pads to six digits and grows past them rather than cutting digits off', () => {
    expect(formatNumber('INVOICE', 2026, 123)).toBe('INV-2026-000123');
    expect(formatNumber('INVOICE', 2026, 999_999)).toBe('INV-2026-999999');
    expect(formatNumber('INVOICE', 2026, 1_234_567)).toBe('INV-2026-1234567');
  });

  it('gives the number back when the transaction rolls back', async () => {
    expect(await allocate()).toBe('INV-2026-000001');
    let rolledBack: string | undefined;
    await allocateThenRollBack((number) => (rolledBack = number));
    expect(rolledBack).toBe('INV-2026-000002');

    // No gap: 2 is handed out again.
    expect(await allocate()).toBe('INV-2026-000002');
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 2 }]);
  });

  it('makes a second allocation wait, and gives it the number a rollback returned', async () => {
    let reached!: () => void;
    const allocated = new Promise<void>((resolve) => (reached = resolve));
    let first: string | undefined;
    // A takes the first number of the year (creating the row) and holds it for 500 ms.
    const a = allocateThenRollBack((number) => {
      first = number;
      reached();
    }, 500);
    await allocated;

    // B asks meanwhile: it must wait on A's row lock, not take 2.
    const b = track(allocate());
    await wait(200);
    expect(b.isDone()).toBe(false);

    await a; // A rolls back
    expect(first).toBe('INV-2026-000001');
    expect(await b.promise).toBe('INV-2026-000001');
    expect(await counterRows()).toEqual([{ key: 'INVOICE:2026', value: 1 }]);
  });
});
