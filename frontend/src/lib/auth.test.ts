import { describe, expect, it } from 'vitest';
import { safeFrom } from './auth';

describe('safeFrom: where to go after logging in', () => {
  it.each([
    ['/leases/l1', '/leases/l1'],
    ['/invoices?status=OVERDUE', '/invoices?status=OVERDUE'],
    ['/', '/'],
  ])('%s, a page of this app, is kept', (from, to) => {
    expect(safeFrom(from)).toBe(to);
  });

  it.each([
    [null],
    [''],
    ['leases'],
    ['//evil.example/x'], // a protocol-relative URL: another site
    ['/\\evil.example'], // browsers read "/\" like "//"
    ['https://evil.example'],
    ['javascript:alert(1)'],
    ['/login'],
    ['/login?from=/x'],
  ])('%j → "/"', (from) => {
    expect(safeFrom(from)).toBe('/');
  });
});
