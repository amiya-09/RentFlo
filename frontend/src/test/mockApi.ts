import { vi } from 'vitest';

// A fake `fetch` for tests, so no test reaches a real server. Built from a table of
// "METHOD /path" → reply. It records every request, so a test can check what was sent (the
// body, the headers, the same requestId on a retry), not only what the screen showed.
//
//   const api = mockApi({
//     'GET /api/v1/buildings': { body: { items: [], nextCursor: null } },
//     'POST /api/v1/buildings': [{ status: 400, body: { error: … } }, { status: 201, body: … }],
//   });
//   …
//   expect(api.requests[0]?.body).toEqual({ name: 'Sunrise' });
//
// One reply answers every call to its route; a list answers the calls in order; a function
// is called with each request and may wait before replying (to hold a request "in flight"
// while the test does something else). A call past the end of a list, or to a route not in
// the table, fails the test with a message naming it. vite.config.ts restores the real `fetch`
// after each test (`unstubGlobals`).

export type Reply =
  | {
      status?: number; // 200 if left out
      body?: unknown; // sent as JSON; leave out for an empty body (a 204)
      text?: string; // a body that isn't JSON (a proxy's HTML error page)
      headers?: Record<string, string>;
    }
  | { networkError: true }; // fetch rejects with a TypeError, as a browser does offline

export interface RecordedRequest {
  method: string;
  path: string; // without the query string
  query: Record<string, string>;
  headers: Record<string, string>; // names in lower case
  body: unknown; // parsed JSON, or undefined
  credentials: RequestCredentials | undefined;
}

export type ReplyFn = (request: RecordedRequest) => Reply | Promise<Reply>;

export function mockApi(routes: Record<string, Reply | Reply[] | ReplyFn>) {
  const requests: RecordedRequest[] = [];
  const used = new Map<string, number>();

  const fakeFetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init.method ?? 'GET';
    const key = `${method} ${url.pathname}`;
    const request: RecordedRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(new Headers(init.headers)),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      credentials: init.credentials,
    };
    requests.push(request);

    const route = routes[key];
    const count = used.get(key) ?? 0;
    used.set(key, count + 1);
    // A single reply answers every call to its route; a list answers one call each.
    const reply =
      typeof route === 'function'
        ? await route(request)
        : Array.isArray(route)
          ? route[count]
          : route;
    if (reply === undefined) {
      // Not a TypeError on purpose: apiFetch would report that as "no connection".
      throw new Error(`mockApi: no reply for ${key} (call ${count + 1})`);
    }
    if ('networkError' in reply) {
      throw new TypeError('Failed to fetch');
    }
    const status = reply.status ?? 200;
    const payload = reply.text ?? (reply.body === undefined ? null : JSON.stringify(reply.body));
    return new Response(payload, {
      status,
      headers: {
        ...(reply.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...reply.headers,
      },
    });
  });

  vi.stubGlobal('fetch', fakeFetch);
  return { requests, fetch: fakeFetch };
}
