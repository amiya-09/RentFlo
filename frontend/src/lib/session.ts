import { ApiError, sendRequest } from './http';

// The browser's half of the session (ARCHITECTURE §5 Auth, §8 Frontend):
// - the access token, a 15-minute JWT, lives in this module's memory and nowhere else:
//   not localStorage, sessionStorage or a cookie, so an injected script finds nothing stored;
// - the refresh token is the HttpOnly cookie `rf_rt`. Page JavaScript can't read it; the
//   browser sends it with requests to /api/v1/auth/* (its Path), and only those.
// A page load has no access token, so the app's first call is POST /auth/refresh: the
// cookie proves the session, and the answer carries a new access token and the user.

export type Role = 'OWNER' | 'TENANT';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

// What login, refresh and invite accept answer (auth.controller.ts).
interface SessionResponse {
  accessToken: string;
  expiresIn: number; // seconds; not used: the client refreshes when the API says the token expired
  user: AuthUser;
}

let accessToken: string | null = null;

export function getAccessToken(): string | null {
  return accessToken;
}

// Drops the token from memory. Used after logout, when the session is found to have ended,
// and by tests between cases. It doesn't call the server: see logout() for that.
export function forgetSession(): void {
  accessToken = null;
}

// ---------------------------------------------------------------------------------------
// "The session has ended" (a refresh in the middle of using the app was refused)
// ---------------------------------------------------------------------------------------

type Listener = () => void;
const sessionEndedListeners = new Set<Listener>();

// AuthProvider subscribes, to show the login page. Returns the function that unsubscribes,
// the shape a React effect's cleanup wants.
export function onSessionEnded(listener: Listener): () => void {
  sessionEndedListeners.add(listener);
  return () => {
    sessionEndedListeners.delete(listener);
  };
}

export function endSession(): void {
  forgetSession();
  for (const listener of sessionEndedListeners) {
    listener();
  }
}

// ---------------------------------------------------------------------------------------
// Refresh: one at a time
// ---------------------------------------------------------------------------------------

// How long to wait before the one retry after 409 REFRESH_CONFLICT. That answer means
// another request (another tab, usually) rotated the cookie a moment ago; the rotated cookie
// arrives with *that* request's answer, which may not have reached the browser yet. Sending
// at once could carry the old cookie again. Exported for the tests.
export const REFRESH_RETRY_DELAY_MS = 500;

let refreshInFlight: Promise<AuthUser | null> | null = null;

// Gets a new access token with the refresh cookie. Resolves to the user, or null when there
// is no session (401: no cookie, expired, revoked). Throws when the server couldn't answer
// (NetworkError, a 5xx), because "couldn't check" isn't "logged out".
//
// Single-flight: everyone who asks while a refresh is running gets the same promise, so
// StrictMode's double effect, or five queries that all got 401 at once, send one request.
// A second request with the same cookie would be answered 409 (the cookie was just rotated)
// or, after the server's 10-second grace, treated as a stolen cookie and the session revoked.
export function refreshSession(): Promise<AuthUser | null> {
  refreshInFlight ??= refreshOnce().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function refreshOnce(): Promise<AuthUser | null> {
  try {
    return await postRefresh();
  } catch (err) {
    if (err instanceof ApiError && err.code === 'REFRESH_CONFLICT') {
      await new Promise((resolve) => setTimeout(resolve, REFRESH_RETRY_DELAY_MS));
      return postRefresh(); // once: a second conflict is thrown to the caller
    }
    throw err;
  }
}

async function postRefresh(): Promise<AuthUser | null> {
  try {
    const session = await sendRequest<SessionResponse>('/auth/refresh', { method: 'POST' });
    accessToken = session.accessToken;
    return session.user;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      forgetSession();
      return null;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------------------
// Log in and out
// ---------------------------------------------------------------------------------------

// Throws the API's refusal as it is: 401 INVALID_CREDENTIALS, 403 LOGIN_DISABLED, 429 with
// Retry-After, 400 with field details. Never refreshes: a wrong password is not an
// expired token (apiFetch's rule for /auth/*, applied here by calling sendRequest).
export async function login(email: string, password: string): Promise<AuthUser> {
  const session = await sendRequest<SessionResponse>('/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  accessToken = session.accessToken;
  return session.user;
}

// A tenant's first password, set with the token from their invite email. The server answers
// like a login: it sets the refresh cookie, replacing whatever session this browser had.
// The access token isn't kept here: AuthProvider ends the new session at once (below).
export async function acceptInvite(token: string, password: string): Promise<AuthUser> {
  const session = await sendRequest<SessionResponse>('/auth/invite/accept', {
    method: 'POST',
    body: { token, password },
  });
  return session.user;
}

// Ends this browser's session: the server deletes it and clears the cookie (204). Only then
// is the token dropped. If the server failed (500, no answer) the cookie still works, and
// dropping the token would only *look* logged out until the next page load, so the error
// is thrown and the caller says logging out didn't work.
export async function logout(): Promise<void> {
  await sendRequest<void>('/auth/logout', { method: 'POST' });
  forgetSession();
}

// Ends every session of this user, on every device. The route needs a valid access token,
// and after a quiet quarter of an hour this one has expired, so it refreshes first, on
// purpose rather than by apiFetch's retry. No session left (null): nothing to end elsewhere
// from here, so it only forgets this one.
export async function logoutEverywhere(): Promise<void> {
  const user = await refreshSession();
  if (user !== null) {
    await sendRequest<void>('/auth/logout-all', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken ?? ''}` },
    });
  }
  forgetSession();
}
