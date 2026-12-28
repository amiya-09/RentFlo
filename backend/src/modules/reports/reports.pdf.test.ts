import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBreather } from '../../lib/breather.js';
import type { Cell, ReportDocument } from './reportDocument.js';
import { renderReportPdf } from './reports.pdf.js';

// A long report is drawn with pauses, so the rest of the app goes on meanwhile. The file must not
// show it.

vi.mock('../../lib/breather.js', { spy: true });

beforeEach(() => {
  // The file carries the time it was made at.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T10:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(createBreather).mockRestore();
});

const text = (value: string): Cell => ({ kind: 'text', text: value });
const long = (rows: number): ReportDocument => ({
  title: 'Collections',
  period: '1 Jan 2026 to 31 Dec 2026',
  business: 'शर्मा Homes',
  prepared: 'Prepared on 28 Dec 2026.',
  notes: ['One note.'],
  tables: [
    {
      title: 'Payments',
      columns: [
        { header: 'Invoice', width: 10, right: false },
        { header: 'Tenant', width: 20, right: false },
        { header: 'Amount', width: 10, right: true },
      ],
      rows: Array.from({ length: rows }, (_, i) => [
        text(`INV-${i}`),
        text(i % 5 === 0 ? 'Priya प्रिया' : 'Rohan Mehta'),
        { kind: 'money', paise: i * 100 },
      ]),
      totals: [text('Total'), null, { kind: 'money', paise: 100 }],
    },
  ],
});

it('other work gets its turn while a long report is drawn', async () => {
  let turns = 0;
  let drawing = true;
  const another = () => {
    turns += 1;
    if (drawing) setImmediate(another);
  };
  setImmediate(another);
  await renderReportPdf(long(3000));
  drawing = false;
  expect(turns).toBeGreaterThan(4);
});

it('the file is the same with a pause at every row as with none', async () => {
  vi.mocked(createBreather).mockReturnValue(() => undefined);
  const inOneGo = await renderReportPdf(long(120));
  const pause = vi.fn(() => new Promise<void>((resolve) => setImmediate(resolve)));
  vi.mocked(createBreather).mockReturnValue(pause);
  const withPauses = await renderReportPdf(long(120));
  expect(pause).toHaveBeenCalledTimes(120);
  expect(withPauses.equals(inOneGo)).toBe(true);
});

it('an error in the middle of the drawing reaches the caller', async () => {
  vi.mocked(createBreather).mockReturnValue(() => Promise.reject(new Error('no more')));
  await expect(renderReportPdf(long(3))).rejects.toThrow('no more');
});
