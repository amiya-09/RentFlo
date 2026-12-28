import { API_BASE_URL, ApiError, sendForFile, sendRequest, type ApiRequestOptions } from './http';
import {
  SessionChangedError,
  endSession,
  getAccessToken,
  getSessionUserId,
  refreshSession,
} from './session';

// What screens use. One import for the call and the errors they catch.
export { ApiError, NetworkError, type ErrorDetail, type QueryValue } from './http';

// /auth and anything under it. These never trigger a refresh: login, refresh, logout and
// invite accept work by password, invite token or cookie, so their 401 means "wrong
// password" or "no session", which a refresh can't fix (a wrong password would otherwise
// rotate the cookie for nothing). logout-all refreshes deliberately, in session.ts.
const AUTH_ROUTE = /^\/auth(\/|$)/;

// The 401s a refresh can fix: the token ran out, or isn't one the server accepts any more.
// Not UNAUTHENTICATED (no token was sent): AuthProvider refreshes before any screen runs, so
// sending none is a bug that another refresh wouldn't explain away.
const REFRESHABLE = new Set(['TOKEN_EXPIRED', 'INVALID_TOKEN']);

function withToken(options: ApiRequestOptions, token: string | null): ApiRequestOptions {
  if (token === null) {
    return options;
  }
  return { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } };
}

// Calls the API as the logged-in user (http.ts's sendRequest, plus the access token).
//
// On 401 TOKEN_EXPIRED or INVALID_TOKEN (never for /auth/*): get a new token, then send the
// request again, once. Safe even for a POST: requireAuth refused it before any handler ran,
// so nothing was written. If the token changed while this request was out (another request
// already refreshed), it's simply sent again with the new one. If the session is over, the
// app goes to the login page (endSession) and the 401 is thrown.
//
// A request belongs to the person who was logged in when it was sent. If that has changed by the
// time it's answered (a logout, or another tab's login), it's neither sent again nor answered:
// SessionChangedError.
export function apiFetch<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  return asUser((withAuth) => sendRequest<T>(path, withAuth), path, options);
}

// A file, such as a receipt. A plain link can't send the access token, so the page fetches the
// bytes and saves them itself (saveFile.ts).
export function apiFile(path: string, options: ApiRequestOptions = {}): Promise<Blob> {
  return asUser((withAuth) => sendForFile(path, withAuth), path, options);
}

async function asUser<T>(
  send: (options: ApiRequestOptions) => Promise<T>,
  path: string,
  options: ApiRequestOptions,
): Promise<T> {
  const sentToken = getAccessToken();
  const sentAs = getSessionUserId();
  const checkStillThem = () => {
    if (sentAs !== null && getSessionUserId() !== sentAs) {
      throw new SessionChangedError();
    }
  };
  try {
    const answer = await send(withToken(options, sentToken));
    checkStillThem();
    return answer;
  } catch (err) {
    const refreshable =
      err instanceof ApiError &&
      err.status === 401 &&
      err.code !== undefined &&
      REFRESHABLE.has(err.code) &&
      !AUTH_ROUTE.test(path);
    if (!refreshable) {
      throw err;
    }

    const current = getAccessToken();
    if (current === null || current === sentToken) {
      // A failed refresh (no answer, 5xx) is thrown as it is: the session may be fine.
      const user = await refreshSession();
      if (user === null) {
        endSession();
        throw err;
      }
    }
    checkStillThem();
    // The second answer is final, whatever it is: no loop.
    const answer = await send(withToken(options, getAccessToken()));
    checkStillThem();
    return answer;
  }
}

// ---------------------------------------------------------------------------------------
// Health (outside /api/v1, no login)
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
