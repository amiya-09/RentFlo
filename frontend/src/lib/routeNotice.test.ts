import { describe, expect, it } from 'vitest';
import { noticeFrom, warningsFrom } from './routeNotice';
import { plural } from './text';

describe('noticeFrom', () => {
  it('reads a notice handed over by the previous page', () => {
    expect(noticeFrom({ notice: 'Deleted Sunrise Apartments.' })).toBe(
      'Deleted Sunrise Apartments.',
    );
  });

  it.each([null, undefined, 'Deleted', {}, { notice: 42 }, { from: '/x' }])(
    'anything else is no notice: %j',
    (state) => {
      expect(noticeFrom(state)).toBeNull();
    },
  );
});

describe('plural', () => {
  it.each([
    [0, '0 flats'],
    [1, '1 flat'],
    [2, '2 flats'],
  ])('%i → %s', (count, text) => {
    expect(plural(count, 'flat')).toBe(text);
  });

  it('takes an irregular plural', () => {
    expect(plural(2, 'person', 'people')).toBe('2 people');
  });
});

describe('warningsFrom', () => {
  const warning = { code: 'FLAT_NUMBER_IN_BUILDING', message: 'Flat 101 also exists on floor 2.' };

  it('reads the warnings handed over, skipping anything that is not one', () => {
    expect(warningsFrom({ notice: 'Added.', warnings: [warning, { code: 1 }, null] })).toEqual([
      warning,
    ]);
  });

  it.each([null, {}, { warnings: 'x' }, 'x'])('none in %j', (state) => {
    expect(warningsFrom(state)).toEqual([]);
  });
});
