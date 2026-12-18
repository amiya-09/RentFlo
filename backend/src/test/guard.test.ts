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
  it('accepts any database but 0: 1 for npm test, 2 for a second run beside it', () => {
    for (const url of [
      'redis://localhost:6379/1',
      'redis://localhost:6379/2',
      'redis://h:6379/15',
    ]) {
      expect(assertTestRedisUrl(url)).toBe(url);
    }
  });

  it('rejects database 0, a URL with no database number, and anything not a plain number', () => {
    for (const url of [
      'redis://localhost:6379/0',
      'redis://localhost:6379',
      'redis://localhost:6379/',
      'redis://localhost:6379/00',
      'redis://localhost:6379/01',
      'redis://localhost:6379/1a',
      'redis://localhost:6379/-1',
    ]) {
      expect(() => assertTestRedisUrl(url), url).toThrow(/other than 0/);
    }
  });

  it('rejects a missing URL', () => {
    expect(() => assertTestRedisUrl(undefined)).toThrow(/not set/);
  });
});
