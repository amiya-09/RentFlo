import { expect, it } from 'vitest';
import { nextEmailTime } from '../modules/notifications/notifications.queue.js';
import { fromDateOnly, instantAt } from './dates.js';

it.each([
  ['Asia/Kolkata', '2026-12-05', '2026-12-05T03:30:00.000Z'],
  ['UTC', '2026-12-05', '2026-12-05T09:00:00.000Z'],
  ['America/New_York', '2026-12-05', '2026-12-05T14:00:00.000Z'],
  ['America/New_York', '2026-03-08', '2026-03-08T13:00:00.000Z'], // clocks went forward at 2:00
  ['America/New_York', '2026-11-01', '2026-11-01T14:00:00.000Z'], // and back
  ['Pacific/Kiritimati', '2026-12-05', '2026-12-04T19:00:00.000Z'], // UTC+14
])('09:00 in %s on %s is %s', (zone, day, instant) => {
  expect(instantAt(zone, fromDateOnly(day), 9).toISOString()).toBe(instant);
});

it.each([
  ['just after midnight', '2026-12-04T19:00:00Z', '2026-12-05T03:30:00.000Z'],
  ['at 09:00 exactly', '2026-12-05T03:30:00Z', '2026-12-05T03:30:00.000Z'],
  ['a minute later', '2026-12-05T03:31:00Z', '2026-12-06T03:30:00.000Z'],
])('the next 09:00 in India, %s', (_name, now, next) => {
  expect(nextEmailTime('Asia/Kolkata', new Date(now)).toISOString()).toBe(next);
});
