import { describe, expect, it } from 'vitest';
import { assertTestDatabaseUrl, assertTestRedisUrl } from './guard.js';

describe('assertTestDatabaseUrl', () => {
  it('accepts a database whose name ends in _test', () => {
    const url = 'postgresql://rentflo:rentflo@localhost:5433/rentflo_test?schema=public';
    expect(assertTestDatabaseUrl(url)).toBe(url);
  });

  it('rejects the dev database', () => {
    expect(() =>
      assertTestDatabaseUrl('postgresql://rentflo:rentflo@localhost:5433/rentflo?schema=public'),
    ).toThrow(/must end in "_test"/);
  });

  it('rejects a dev URL where only the query string ends in _test', () => {
    expect(() =>
      assertTestDatabaseUrl('postgresql://rentflo:rentflo@localhost:5433/rentflo?schema=x_test'),
    ).toThrow(/must end in "_test"/);
  });

  it('rejects a missing URL', () => {
    expect(() => assertTestDatabaseUrl(undefined)).toThrow(/not set/);
    expect(() => assertTestDatabaseUrl('')).toThrow(/not set/);
  });
});

describe('assertTestRedisUrl', () => {
  it('accepts database 1', () => {
    expect(assertTestRedisUrl('redis://localhost:6379/1')).toBe('redis://localhost:6379/1');
  });

  it('rejects database 0 and a URL with no database number', () => {
    expect(() => assertTestRedisUrl('redis://localhost:6379/0')).toThrow(/database 1/);
    expect(() => assertTestRedisUrl('redis://localhost:6379')).toThrow(/database 1/);
  });

  it('rejects a missing URL', () => {
    expect(() => assertTestRedisUrl(undefined)).toThrow(/not set/);
  });
});
