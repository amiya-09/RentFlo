import { z } from 'zod';

// The API's origin, e.g. "https://api.example.com". Empty in development: requests go
// to the Vite dev server's own origin and its proxy forwards them (vite.config.ts).
// Versioned routes live under `${API_BASE_URL}/api/v1`; health is at `${API_BASE_URL}/health`.
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';
export const API_PREFIX = `${API_BASE_URL}/api/v1`;

// ---------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------

// One field the server refused: `path` is the field's place in the request body, e.g.
// ["endDate"] or ["coTenantIds", 1] (ARCHITECTURE §1 "Error details"). Zod refusals and
// service refusals use the same shape, so one function puts both next to their inputs.
export interface ErrorDetail {
  path: (string | number)[];
  message: string;
}

// The server answered, with a status that isn't 2xx. Every API refusal has the body
// { error: { message, code?, details? } } (errorHandler.ts); `message` was written to be
// shown to the user as it is.
export class ApiError extends Error {
  // Fields are declared and assigned by hand: this tsconfig has `erasableSyntaxOnly`, which
  // forbids the `constructor(public readonly status: number)` shorthand. That shorthand
  // generates code, and erasable-only TypeScript must run once its types are deleted.
  readonly status: number;
  readonly code: string | undefined; // e.g. 'PAYMENT_IN_PROGRESS'; absent on a few errors
  readonly details: ErrorDetail[]; // [] when the refusal isn't about particular fields
  readonly retryAfterSeconds: number | undefined; // from Retry-After, on 429 and 503

  constructor(
    status: number,
    message: string,
    code?: string,
    details: ErrorDetail[] = [],
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// No answer at all: offline, the API is down, DNS failed, or CORS blocked the response.
// For a write this means "we don't know whether it was saved", which the UI says (ARCHITECTURE
// §8). Kept apart from ApiError because the server never said anything.
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super("Couldn't reach the server. Check your connection and try again.", { cause });
    this.name = 'NetworkError';
  }
}

// The error body, checked at runtime: it's the one response shape the client reads without
// knowing the endpoint, and it may not come from our API at all (a proxy's HTML 502 page).
const errorBodySchema = z.object({
  error: z.object({
    message: z.string(),
    code: z.string().optional(),
    details: z
      .array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }))
      .optional(),
  }),
});

// Whole seconds only, as the API sends (Razorpay's and our own limiters). An HTTP date or
// anything else is ignored rather than guessed at: the UI then shows no countdown.
function retryAfterOf(header: string | null): number | undefined {
  const value = header?.trim();
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

async function toApiError(res: Response): Promise<ApiError> {
  const retryAfterSeconds = retryAfterOf(res.headers.get('retry-after'));
  // A body that isn't JSON makes res.json() reject; that's an answer we can't read, not
  // a missing answer, so it becomes `null` here and the general message below.
  const body: unknown = await res.json().catch(() => null);
  const parsed = errorBodySchema.safeParse(body);
  if (!parsed.success) {
    return new ApiError(
      res.status,
      `The server gave an unexpected answer (HTTP ${res.status}). Try again in a minute.`,
      undefined,
      [],
      retryAfterSeconds,
    );
  }
  const { message, code, details } = parsed.data.error;
  return new ApiError(res.status, message, code, details ?? [], retryAfterSeconds);
}

// ---------------------------------------------------------------------------------------
// apiFetch
// ---------------------------------------------------------------------------------------

export type QueryValue = string | number | boolean | null | undefined;

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown; // sent as JSON
  query?: Record<string, QueryValue>; // null and undefined are left out
  headers?: Record<string, string>;
  signal?: AbortSignal; // TanStack Query passes one, to cancel a query nobody needs any more
}

// `${API_PREFIX}${path}?query`. Values left out rather than sent as "undefined", so an
// unset filter is simply absent (the API reads an empty `?status=` as a 400).
export function apiUrl(path: string, query: Record<string, QueryValue> = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      params.append(key, String(value));
    }
  }
  const search = params.toString();
  return `${API_PREFIX}${path}${search === '' ? '' : `?${search}`}`;
}

// Calls the API and returns its JSON body as `T`. A generic: the caller names the type it
// expects, `apiFetch<Building>('/buildings/…')`, and gets a Promise<Building> back.
//
// `T` is trusted, not checked: the body is not validated at runtime, because the types are
// written to mirror the backend's views (ARCHITECTURE §8). Errors are the exception (above).
//
// Throws ApiError for any non-2xx answer, NetworkError when there was no answer, and lets an
// AbortError through unchanged so TanStack Query can tell a cancelled query from a failed one.
// Piece 39b adds the access token and the refresh after a 401 here.
export async function apiFetch<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const { method = 'GET', body, query, headers = {}, signal } = options;
  const init: RequestInit = {
    method,
    // Send cookies, and accept Set-Cookie, also when the API is on another origin in
    // production. In practice only /auth/* receives one: the refresh cookie's Path.
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  };

  let res: Response;
  try {
    res = await fetch(apiUrl(path, query), init);
  } catch (err) {
    // fetch rejects with a TypeError when no response arrived. Anything else (an AbortError,
    // a bug) is passed on as it is: calling it "no connection" would hide it.
    if (err instanceof TypeError) {
      throw new NetworkError(err);
    }
    throw err;
  }

  if (!res.ok) {
    throw await toApiError(res);
  }
  if (res.status === 204) {
    // No body. Callers of a 204 endpoint ask for `apiFetch<void>`, so this cast is honest
    // there; it's the one place `T` is chosen without a body to back it.
    return undefined as T;
  }
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------------------
// Health (outside /api/v1)
// ---------------------------------------------------------------------------------------

export type ServiceStatus = 'up' | 'down';

export interface HealthReport {
  status: 'ok' | 'degraded';
  postgres: ServiceStatus;
  redis: ServiceStatus;
}

// The API answers 503 with a valid report when a dependency is down, so we parse the
// body whatever the status code. Only an unreachable API is treated as an error.
export async function fetchHealth(): Promise<HealthReport> {
  const res = await fetch(`${API_BASE_URL}/health`);
  const body: unknown = await res.json().catch(() => null);
  if (!isHealthReport(body)) {
    throw new Error(`API unreachable or returned an unexpected response (HTTP ${res.status})`);
  }
  return body;
}

// Type guard: after it returns true, TypeScript treats `value` as a HealthReport.
function isHealthReport(value: unknown): value is HealthReport {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    'postgres' in value &&
    'redis' in value
  );
}
