import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockApi } from '@/test/mockApi';
import { TEST_OWNER } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';
import { ApiError, NetworkError } from './http';
import {
  REFRESH_RETRY_DELAY_MS,
  endSession,
  forgetSession,
  getAccessToken,
  login,
  logout,
  logoutEverywhere,
  onSessionEnded,
  refreshSession,
} from './session';

beforeEach(() => {
  forgetSession();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('refreshSession', () => {
  it('posts with the cookie only, stores the new token in memory and returns the user', async () => {
    const api = mockApi({ 'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-A') });

    await expect(refreshSession()).resolves.toEqual(TEST_OWNER);

    expect(getAccessToken()).toBe('token-A');
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.credentials).toBe('include');
    expect(api.requests[0]?.headers['authorization']).toBeUndefined();
    expect(api.requests[0]?.body).toBeUndefined();
  });

  it('a 401 (no session) resolves to null and forgets any token', async () => {
    mockApi({
      'POST /api/v1/auth/login': sessionReply(TEST_OWNER, 'token-A'),
      'POST /api/v1/auth/refresh': refusal(401, 'SESSION_EXPIRED'),
    });
    await login('owner@example.com', 'pw');

    await expect(refreshSession()).resolves.toBeNull();
    expect(getAccessToken()).toBeNull();
  });

  it('is single-flight: callers at the same time share one request', async () => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': [
        sessionReply(TEST_OWNER, 'token-A'),
        sessionReply(TEST_OWNER, 'token-B'),
      ],
    });

    const [a, b, c] = await Promise.all([refreshSession(), refreshSession(), refreshSession()]);

    expect([a, b, c]).toEqual([TEST_OWNER, TEST_OWNER, TEST_OWNER]);
    expect(api.requests).toHaveLength(1);
    expect(getAccessToken()).toBe('token-A');

    // Once it has settled, the next call is a new request.
    await refreshSession();
    expect(api.requests).toHaveLength(2);
    expect(getAccessToken()).toBe('token-B');
  });

  it('409 REFRESH_CONFLICT: waits, then tries once more', async () => {
    vi.useFakeTimers();
    const api = mockApi({
      'POST /api/v1/auth/refresh': [
        refusal(409, 'REFRESH_CONFLICT'),
        sessionReply(TEST_OWNER, 'token-B'),
      ],
    });

    const result = refreshSession();
    await vi.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS - 1);
    expect(api.requests).toHaveLength(1); // still waiting for the other tab's cookie

    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(TEST_OWNER);
    expect(api.requests).toHaveLength(2);
    expect(getAccessToken()).toBe('token-B');
  });

  it('a second 409 is thrown, not retried again', async () => {
    vi.useFakeTimers();
    const api = mockApi({ 'POST /api/v1/auth/refresh': refusal(409, 'REFRESH_CONFLICT') });

    const result = refreshSession();
    const settled = expect(result).rejects.toMatchObject({ status: 409, code: 'REFRESH_CONFLICT' });
    await vi.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS * 4);
    await settled;
    expect(api.requests).toHaveLength(2);
  });

  it('no answer, or a 5xx, is thrown: "couldn\'t check" is not "logged out"', async () => {
    mockApi({
      'POST /api/v1/auth/refresh': [{ networkError: true }, refusal(503, 'UNAVAILABLE')],
    });

    await expect(refreshSession()).rejects.toBeInstanceOf(NetworkError);
    await expect(refreshSession()).rejects.toBeInstanceOf(ApiError);
  });
});

describe('login and logout', () => {
  it('login sends the email and password and keeps the token', async () => {
    const api = mockApi({ 'POST /api/v1/auth/login': sessionReply(TEST_OWNER, 'token-A') });

    await expect(login('owner@example.com', 'secret')).resolves.toEqual(TEST_OWNER);

    expect(api.requests[0]?.body).toEqual({ email: 'owner@example.com', password: 'secret' });
    expect(getAccessToken()).toBe('token-A');
  });

  it('a wrong password is thrown as it is, and never triggers a refresh', async () => {
    const api = mockApi({
      'POST /api/v1/auth/login': refusal(401, 'INVALID_CREDENTIALS', 'Incorrect email or password'),
    });

    await expect(login('owner@example.com', 'wrong')).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
    });
    expect(api.requests.map((r) => r.path)).toEqual(['/api/v1/auth/login']);
  });

  it('logout forgets the token once the server has ended the session', async () => {
    mockApi({
      'POST /api/v1/auth/login': sessionReply(TEST_OWNER, 'token-A'),
      'POST /api/v1/auth/logout': { status: 204 },
    });
    await login('owner@example.com', 'pw');

    await logout();
    expect(getAccessToken()).toBeNull();
  });

  it('a failed logout is thrown and keeps the token: the cookie still works', async () => {
    mockApi({
      'POST /api/v1/auth/login': sessionReply(TEST_OWNER, 'token-A'),
      'POST /api/v1/auth/logout': refusal(500, 'INTERNAL'),
    });
    await login('owner@example.com', 'pw');

    await expect(logout()).rejects.toMatchObject({ status: 500 });
    expect(getAccessToken()).toBe('token-A');
  });

  it('logoutEverywhere refreshes first, then sends logout-all with the fresh token', async () => {
    const api = mockApi({
      'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-fresh'),
      'POST /api/v1/auth/logout-all': { status: 204 },
    });

    await logoutEverywhere();

    expect(api.requests.map((r) => r.path)).toEqual([
      '/api/v1/auth/refresh',
      '/api/v1/auth/logout-all',
    ]);
    expect(api.requests[1]?.headers['authorization']).toBe('Bearer token-fresh');
    expect(getAccessToken()).toBeNull();
  });

  it('logoutEverywhere with no session left sends nothing more and forgets the token', async () => {
    const api = mockApi({ 'POST /api/v1/auth/refresh': refusal(401, 'SESSION_EXPIRED') });

    await logoutEverywhere();

    expect(api.requests).toHaveLength(1);
    expect(getAccessToken()).toBeNull();
  });
});

describe('onSessionEnded', () => {
  it('endSession forgets the token and tells every listener until it unsubscribes', async () => {
    mockApi({ 'POST /api/v1/auth/login': sessionReply(TEST_OWNER, 'token-A') });
    await login('owner@example.com', 'pw');
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribe = onSessionEnded(first);
    onSessionEnded(second)();

    endSession();
    unsubscribe();
    endSession();

    expect(getAccessToken()).toBeNull();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });
});
