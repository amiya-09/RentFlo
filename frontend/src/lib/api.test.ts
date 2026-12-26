import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockApi } from '@/test/mockApi';
import { TEST_OWNER } from '@/test/renderWithApp';
import { refusal, sessionReply } from '@/test/replies';
import { ApiError, NetworkError, apiFetch, apiFile } from './api';
import { forgetSession, getAccessToken, login, onSessionEnded, refreshSession } from './session';

const PAGE = { items: [], nextCursor: null };

// Logs in through the fake API, so the module holds `token`.
async function loggedInWith(token: string) {
  mockApi({ 'POST /api/v1/auth/login': sessionReply(TEST_OWNER, token) });
  await login('owner@example.com', 'pw');
}

beforeEach(() => {
  forgetSession();
});

describe('apiFetch: the access token', () => {
  it('sends the token as a Bearer header', async () => {
    await loggedInWith('token-A');
    const api = mockApi({ 'GET /api/v1/buildings': { body: PAGE } });

    await expect(apiFetch('/buildings')).resolves.toEqual(PAGE);
    expect(api.requests[0]?.headers['authorization']).toBe('Bearer token-A');
  });

  it('sends no Authorization header when there is no token', async () => {
    const api = mockApi({ 'GET /api/v1/buildings': { body: PAGE } });

    await apiFetch('/buildings');
    expect(api.requests[0]?.headers['authorization']).toBeUndefined();
  });
});

describe('apiFetch: 401 → refresh → send again, once', () => {
  it.each(['TOKEN_EXPIRED', 'INVALID_TOKEN'])(
    '%s: refreshes, then sends the same request with the new token',
    async (code) => {
      await loggedInWith('token-old');
      const api = mockApi({
        'POST /api/v1/leases/l1/notice': [refusal(401, code), { body: { lease: { id: 'l1' } } }],
        'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-new'),
      });

      const body = { moveOutDate: '2027-01-31' };
      await expect(apiFetch('/leases/l1/notice', { method: 'POST', body })).resolves.toEqual({
        lease: { id: 'l1' },
      });

      expect(api.requests.map((r) => [r.path, r.headers['authorization']])).toEqual([
        ['/api/v1/leases/l1/notice', 'Bearer token-old'],
        ['/api/v1/auth/refresh', undefined],
        ['/api/v1/leases/l1/notice', 'Bearer token-new'],
      ]);
      expect(api.requests[2]?.body).toEqual(body);
    },
  );

  it('a 401 on the second try is thrown: no second refresh, no loop', async () => {
    await loggedInWith('token-old');
    const api = mockApi({
      'GET /api/v1/buildings': refusal(401, 'INVALID_TOKEN'),
      // One reply only: a second refresh fails the test at once instead of looping for ever.
      'POST /api/v1/auth/refresh': [sessionReply(TEST_OWNER, 'token-new')],
    });

    await expect(apiFetch('/buildings')).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    expect(api.requests.map((r) => r.path)).toEqual([
      '/api/v1/buildings',
      '/api/v1/auth/refresh',
      '/api/v1/buildings',
    ]);
  });

  it.each([
    ['401 UNAUTHENTICATED (no token was sent)', refusal(401, 'UNAUTHENTICATED')],
    ['403 FORBIDDEN', refusal(403, 'FORBIDDEN')],
    ['400 with details', refusal(400, 'VALIDATION')],
  ])('%s is thrown without a refresh', async (_name, reply) => {
    const api = mockApi({ 'GET /api/v1/buildings': reply });

    await expect(apiFetch('/buildings')).rejects.toBeInstanceOf(ApiError);
    expect(api.requests).toHaveLength(1);
  });

  it('a wrong password on /auth/login never triggers a refresh', async () => {
    const api = mockApi({
      'POST /api/v1/auth/login': refusal(401, 'INVALID_CREDENTIALS', 'Incorrect email or password'),
    });

    await expect(
      apiFetch('/auth/login', { method: 'POST', body: { email: 'a@b.c', password: 'x' } }),
    ).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(api.requests.map((r) => r.path)).toEqual(['/api/v1/auth/login']);
  });

  it.each(['/auth/logout-all', '/auth/me', '/auth/invite/accept', '/auth'])(
    'no route under /auth refreshes, even on TOKEN_EXPIRED (%s)',
    async (path) => {
      const api = mockApi({ [`POST /api/v1${path}`]: refusal(401, 'TOKEN_EXPIRED') });

      await expect(apiFetch(path, { method: 'POST' })).rejects.toMatchObject({ status: 401 });
      expect(api.requests).toHaveLength(1);
    },
  );

  it('a path that only starts with "auth" is not an auth route', async () => {
    const api = mockApi({
      'GET /api/v1/authors': [refusal(401, 'TOKEN_EXPIRED'), { body: PAGE }],
      'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-new'),
    });

    await expect(apiFetch('/authors')).resolves.toEqual(PAGE);
    expect(api.requests).toHaveLength(3);
  });

  it('no session left: ends it (the app shows login) and throws the 401', async () => {
    await loggedInWith('token-old');
    const ended = vi.fn();
    const unsubscribe = onSessionEnded(ended);
    const api = mockApi({
      'GET /api/v1/buildings': refusal(401, 'TOKEN_EXPIRED'),
      'POST /api/v1/auth/refresh': refusal(401, 'SESSION_EXPIRED'),
    });

    await expect(apiFetch('/buildings')).rejects.toMatchObject({ code: 'TOKEN_EXPIRED' });

    expect(ended).toHaveBeenCalledTimes(1);
    expect(getAccessToken()).toBeNull();
    expect(api.requests).toHaveLength(2);
    unsubscribe();
  });

  it('a refresh that gets no answer is thrown as NetworkError, and the session is not ended', async () => {
    await loggedInWith('token-old');
    const ended = vi.fn();
    const unsubscribe = onSessionEnded(ended);
    mockApi({
      'GET /api/v1/buildings': refusal(401, 'TOKEN_EXPIRED'),
      'POST /api/v1/auth/refresh': { networkError: true },
    });

    await expect(apiFetch('/buildings')).rejects.toBeInstanceOf(NetworkError);
    expect(ended).not.toHaveBeenCalled();
    expect(getAccessToken()).toBe('token-old');
    unsubscribe();
  });

  it('several 401s at once share one refresh', async () => {
    await loggedInWith('token-old');
    const api = mockApi({
      'GET /api/v1/buildings': [refusal(401, 'TOKEN_EXPIRED'), { body: PAGE }],
      'GET /api/v1/tenants': [refusal(401, 'TOKEN_EXPIRED'), { body: PAGE }],
      'GET /api/v1/leases': [refusal(401, 'TOKEN_EXPIRED'), { body: PAGE }],
      'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-new'),
    });

    await Promise.all([apiFetch('/buildings'), apiFetch('/tenants'), apiFetch('/leases')]);

    expect(api.requests.filter((r) => r.path === '/api/v1/auth/refresh')).toHaveLength(1);
    const retries = api.requests.slice(-3).map((r) => r.headers['authorization']);
    expect(retries).toEqual(['Bearer token-new', 'Bearer token-new', 'Bearer token-new']);
  });

  it('a token already replaced while the request was out: sent again without another refresh', async () => {
    await loggedInWith('token-old');
    let answer!: () => void; // assigned inside the Promise below, before anything calls it
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const api = mockApi({
      'GET /api/v1/buildings': async (request) => {
        if (request.headers['authorization'] === 'Bearer token-old') {
          await held;
          return refusal(401, 'TOKEN_EXPIRED');
        }
        return { body: PAGE };
      },
      'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-new'),
    });

    const pending = apiFetch('/buildings');
    await refreshSession(); // another request refreshed meanwhile
    answer(); // now the first request's 401 arrives

    await expect(pending).resolves.toEqual(PAGE);
    expect(api.requests.map((r) => [r.path, r.headers['authorization']])).toEqual([
      ['/api/v1/buildings', 'Bearer token-old'],
      ['/api/v1/auth/refresh', undefined],
      ['/api/v1/buildings', 'Bearer token-new'],
    ]);
  });
});

describe('apiFile: a receipt', () => {
  it('sends the token, refreshes an old one, and gives the bytes', async () => {
    await loggedInWith('token-old');
    const api = mockApi({
      'GET /api/v1/payments/p1/receipt': [refusal(401, 'TOKEN_EXPIRED'), { text: '%PDF-1.7' }],
      'POST /api/v1/auth/refresh': sessionReply(TEST_OWNER, 'token-new'),
    });
    const file = await apiFile('/payments/p1/receipt');
    expect(await file.text()).toBe('%PDF-1.7');
    expect(api.requests.at(-1)?.headers).toMatchObject({
      authorization: 'Bearer token-new',
      accept: 'application/pdf, application/json',
    });
  });

  it('a refusal is still the API`s own error', async () => {
    mockApi({ 'GET /api/v1/payments/p1/receipt': refusal(404, 'NOT_FOUND', 'No receipt') });
    await expect(apiFile('/payments/p1/receipt')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
