import { expect, it } from 'vitest';
import { joinList, plural } from './text';

it('counts things', () => {
  expect(plural(1, 'flat')).toBe('1 flat');
  expect(plural(0, 'flat')).toBe('0 flats');
});

it('joins names as a sentence does', () => {
  expect(joinList([])).toBe('');
  expect(joinList(['Priya'])).toBe('Priya');
  expect(joinList(['Priya', 'Ravi'])).toBe('Priya and Ravi');
  expect(joinList(['Priya', 'Ravi', 'Meera'])).toBe('Priya, Ravi and Meera');
});
