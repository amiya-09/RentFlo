import { describe, expect, it } from 'vitest';
import { landingFor, safeFrom } from './auth';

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

describe('landingFor: only within your own side of the app', () => {
  it.each([
    ['OWNER', '/leases/l1', '/leases/l1'],
    ['OWNER', null, '/'],
    ['OWNER', '/my', '/'],
    ['OWNER', '/my/invoices/i1?x=1', '/'],
    ['OWNER', '/MY/invoices', '/'], // the router would match it
    ['OWNER', '/mystery', '/mystery'], // not the portal, only begins like it
    ['TENANT', '/my/invoices/i1?x=1', '/my/invoices/i1?x=1'],
    ['TENANT', '/my?x=1', '/my?x=1'],
    ['TENANT', null, '/my'],
    ['TENANT', '/', '/my'],
    ['TENANT', '/leases/l1', '/my'],
    ['TENANT', '//evil.example/my', '/my'],
  ] as const)('%s from %j → %s', (role, from, to) => {
    expect(landingFor(role, from)).toBe(to);
  });
});
