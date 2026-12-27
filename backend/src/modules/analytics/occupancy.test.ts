import { describe, expect, it } from 'vitest';
import { fromDateOnly } from '../../lib/dates.js';
import { flatDays, percentLet, sumDays, type FlatHistory } from './occupancy.js';

// Days let ÷ days available (group H). The period is December 2026 (31 days) and today is 31
// December, unless a test says otherwise.

const day = fromDateOnly;
const DECEMBER = { from: day('2026-12-01'), to: day('2026-12-31') };

function days(
  leases: [from: string, to: string | null][],
  { firstDay = '2026-01-01', lastDay = null as string | null, today = '2026-12-31' } = {},
): [daysLet: number, daysAvailable: number] {
  const flat: FlatHistory = {
    firstDay: day(firstDay),
    lastDay: lastDay === null ? null : day(lastDay),
    leases: leases.map(([from, to]) => ({ from: day(from), to: to === null ? null : day(to) })),
  };
  const { daysLet, daysAvailable } = flatDays(flat, DECEMBER, day(today));
  return [daysLet, daysAvailable];
}

describe('flatDays', () => {
  it.each<[string, [string, string | null][], number]>([
    ['nobody', [], 0],
    ['all month and on', [['2026-01-01', null]], 31],
    ['from the 11th, that day included', [['2026-12-11', null]], 21],
    ['to the 10th, that day included', [['2026-01-01', '2026-12-10']], 10],
    ['one day', [['2026-12-10', '2026-12-10']], 1],
    ['only the first day', [['2026-01-01', '2026-12-01']], 1],
    ['only the last day', [['2026-12-31', null]], 1],
    ['ended the day before', [['2026-01-01', '2026-11-30']], 0],
    ['starting the day after', [['2027-01-01', null]], 0],
    ['backed out: their last day is before their first', [['2026-12-10', '2026-12-09']], 0],
    [
      'a renewal the next day',
      [
        ['2026-01-01', '2026-12-10'],
        ['2026-12-11', null],
      ],
      31,
    ],
    [
      'three empty days between two',
      [
        ['2026-01-01', '2026-12-10'],
        ['2026-12-14', null],
      ],
      28,
    ],
    [
      'given in any order',
      [
        ['2026-12-14', null],
        ['2026-01-01', '2026-12-10'],
      ],
      28,
    ],
    // The database allows one live lease per flat, but ended ones could overlap by a mistake.
    [
      'two on the same days',
      [
        ['2026-12-01', '2026-12-20'],
        ['2026-12-05', '2026-12-10'],
      ],
      20,
    ],
    [
      'two that overlap',
      [
        ['2026-12-01', '2026-12-10'],
        ['2026-12-05', '2026-12-12'],
      ],
      12,
    ],
  ])('%s', (_what, leases, daysLet) => {
    expect(days(leases)).toEqual([daysLet, 31]);
  });

  it('days to come count for nothing', () => {
    expect(days([['2026-01-01', null]], { today: '2026-12-17' })).toEqual([17, 17]);
    expect(days([['2026-01-01', '2026-12-25']], { today: '2026-12-17' })).toEqual([17, 17]);
    expect(days([], { today: '2026-11-30' })).toEqual([0, 0]);
  });

  it('available from the day it was entered to the day it was archived', () => {
    expect(days([], { firstDay: '2026-12-11' })).toEqual([0, 21]);
    expect(days([], { lastDay: '2026-12-10' })).toEqual([0, 10]);
    expect(days([], { lastDay: '2026-11-30' })).toEqual([0, 0]);
    expect(days([], { firstDay: '2027-01-01' })).toEqual([0, 0]);
  });

  it('but a day it was let was available, whatever those say', () => {
    // Entered on the 11th with a lease that began in January; on the 11th with one to the 5th.
    expect(days([['2026-01-01', null]], { firstDay: '2026-12-11' })).toEqual([31, 31]);
    expect(days([['2026-01-01', '2026-12-05']], { firstDay: '2026-12-11' })).toEqual([5, 26]);
  });
});

describe('percentLet and sumDays', () => {
  it('one decimal, and null rather than 0% when nothing could be let', () => {
    expect(percentLet({ daysLet: 20, daysAvailable: 31 })).toBe(64.5);
    expect(percentLet({ daysLet: 0, daysAvailable: 31 })).toBe(0);
    expect(percentLet({ daysLet: 31, daysAvailable: 31 })).toBe(100);
    expect(percentLet({ daysLet: 0, daysAvailable: 0 })).toBeNull();
  });

  it('a total is its days, not the average of percentages', () => {
    const total = sumDays([
      { daysLet: 1, daysAvailable: 1 },
      { daysLet: 0, daysAvailable: 31 },
    ]);
    expect(total).toEqual({ daysLet: 1, daysAvailable: 32 });
    expect(percentLet(total)).toBe(3.1);
  });
});
