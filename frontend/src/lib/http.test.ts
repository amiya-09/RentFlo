import { describe, expect, it, vi } from 'vitest';
import { mockApi } from '@/test/mockApi';
import { ApiError, NetworkError, apiUrl, sendRequest } from './http';

// Runs `promise`, which must reject, and returns what it rejected with, so a test can look
// at the error's fields. `expect(…).rejects` checks one property at a time; this gets all.
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('Expected the promise to reject, but it resolved');
}

describe('sendRequest: requests', () => {
  it('GETs under /api/v1 with cookies allowed, and returns the JSON body', async () => {
    const api = mockApi({ 'GET /api/v1/buildings': { body: { items: [], nextCursor: null } } });

    const page = await sendRequest<{ items: unknown[]; nextCursor: string | null }>('/buildings');

    expect(page).toEqual({ items: [], nextCursor: null });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]).toMatchObject({
      method: 'GET',
      path: '/api/v1/buildings',
      credentials: 'include',
      body: undefined,
    });
    expect(api.requests[0]?.headers).toEqual({ accept: 'application/json' });
  });

  it('sends a body as JSON, with its Content-Type, and extra headers', async () => {
    const api = mockApi({ 'POST /api/v1/buildings': { status: 201, body: { id: 'b1' } } });

    const created = await sendRequest<{ id: string }>('/buildings', {
      method: 'POST',
      body: { name: 'Sunrise', addressLine2: null },
      headers: { Authorization: 'Bearer t' },
    });

    expect(created).toEqual({ id: 'b1' });
    expect(api.requests[0]?.body).toEqual({ name: 'Sunrise', addressLine2: null });
    expect(api.requests[0]?.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: 'Bearer t',
    });
  });

  it('builds the query string, leaving out null and undefined', async () => {
    const api = mockApi({ 'GET /api/v1/leases': { body: { items: [], nextCursor: null } } });

    await sendRequest('/leases', {
      query: { status: 'ACTIVE', needsEnding: true, limit: 50, flatId: undefined, cursor: null },
    });

    expect(api.requests[0]?.query).toEqual({ status: 'ACTIVE', needsEnding: 'true', limit: '50' });
  });

  it('apiUrl encodes values and has no "?" without a query', () => {
    expect(apiUrl('/tenants')).toBe('/api/v1/tenants');
    expect(apiUrl('/tenants', { search: 'a b&c' })).toBe('/api/v1/tenants?search=a+b%26c');
  });

  it('a 204 resolves to undefined', async () => {
    mockApi({ 'DELETE /api/v1/flats/f1': { status: 204 } });

    await expect(sendRequest<void>('/flats/f1', { method: 'DELETE' })).resolves.toBeUndefined();
  });
});

describe('sendRequest: refusals become ApiError', () => {
  it('keeps status, code, message and the field details', async () => {
    const details = [
      { path: ['endDate'], message: 'End date must be after the start date' },
      { path: ['coTenantIds', 1], message: 'This tenant is archived.' },
    ];
    mockApi({
      'POST /api/v1/leases': {
        status: 400,
        body: { error: { message: 'Validation failed', code: 'VALIDATION', details } },
      },
    });

    const err = await rejectionOf(sendRequest('/leases', { method: 'POST', body: {} }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({
      name: 'ApiError',
      status: 400,
      code: 'VALIDATION',
      message: 'Validation failed',
      details,
      retryAfterSeconds: undefined,
    });
  });

  it('a refusal without details has details [], and one without a code has code undefined', async () => {
    mockApi({
      'POST /api/v1/leases/l1/end': {
        status: 409,
        body: { error: { message: 'A payment is in progress.', code: 'PAYMENT_IN_PROGRESS' } },
      },
      'GET /api/v1/nowhere': {
        status: 404,
        body: { error: { message: 'Route not found: GET /api/v1/nowhere' } },
      },
    });

    const conflict = await rejectionOf(sendRequest('/leases/l1/end', { method: 'POST', body: {} }));
    expect(conflict).toMatchObject({ status: 409, code: 'PAYMENT_IN_PROGRESS', details: [] });

    const notFound = await rejectionOf(sendRequest('/nowhere'));
    expect(notFound).toMatchObject({ status: 404, code: undefined, details: [] });
  });

  it.each([
    ['45', 45],
    [' 30 ', 30],
    ['0', 0],
    ['Wed, 23 Dec 2026 10:00:00 GMT', undefined], // an HTTP date: not guessed at
    ['soon', undefined],
    ['-5', undefined],
    ['1.5', undefined],
  ])('Retry-After %j → retryAfterSeconds %s', async (header, seconds) => {
    mockApi({
      'POST /api/v1/razorpay-refunds/r1/check': {
        status: 503,
        headers: { 'Retry-After': header },
        body: { error: { message: 'Razorpay is busy.', code: 'GATEWAY_BUSY' } },
      },
    });

    const err = await rejectionOf(sendRequest('/razorpay-refunds/r1/check', { method: 'POST' }));

    expect(err).toMatchObject({ status: 503, code: 'GATEWAY_BUSY', retryAfterSeconds: seconds });
  });

  it('no Retry-After header → retryAfterSeconds undefined', async () => {
    mockApi({
      'POST /api/v1/auth/login': {
        status: 429,
        body: { error: { message: 'Too many attempts.', code: 'RATE_LIMITED' } },
      },
    });

    const err = await rejectionOf(sendRequest('/auth/login', { method: 'POST', body: {} }));

    expect(err).toMatchObject({ status: 429, retryAfterSeconds: undefined });
  });

  it('a body that is not JSON (a proxy page) gets a general message with the status', async () => {
    mockApi({ 'GET /api/v1/tenants': { status: 502, text: '<html>Bad Gateway</html>' } });

    const err = await rejectionOf(sendRequest('/tenants'));

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 502,
      code: undefined,
      details: [],
      message: 'The server gave an unexpected answer (HTTP 502). Try again in a minute.',
    });
  });

  it('JSON that is not our error shape gets the same general message', async () => {
    mockApi({ 'GET /api/v1/tenants': { status: 500, body: { message: 'boom' } } });

    const err = await rejectionOf(sendRequest('/tenants'));

    expect(err).toMatchObject({
      status: 500,
      message: 'The server gave an unexpected answer (HTTP 500). Try again in a minute.',
    });
  });
});

describe('sendRequest: no answer, and cancelled requests', () => {
  it('no answer at all is a NetworkError that keeps the cause', async () => {
    mockApi({ 'POST /api/v1/invoices/i1/payments': { networkError: true } });

    const err = await rejectionOf(
      sendRequest('/invoices/i1/payments', { method: 'POST', body: {} }),
    );

    expect(err).toBeInstanceOf(NetworkError);
    expect(err).not.toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      name: 'NetworkError',
      message: "Couldn't reach the server. Check your connection and try again.",
    });
    expect((err as NetworkError).cause).toBeInstanceOf(TypeError);
  });

  it('a cancelled request rejects with the AbortError itself, not a NetworkError', async () => {
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort));

    const err = await rejectionOf(sendRequest('/buildings', { signal: AbortSignal.abort() }));

    expect(err).toBe(abort);
  });

  it('any other error from fetch (a bug) passes through unchanged', async () => {
    mockApi({}); // no routes: the fake throws a plain Error naming the call

    const err = await rejectionOf(sendRequest('/buildings'));

    expect(err).not.toBeInstanceOf(NetworkError);
    expect(err).toMatchObject({ message: 'mockApi: no reply for GET /api/v1/buildings (call 1)' });
  });
});
