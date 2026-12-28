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
// Whose token it is. The refresh cookie belongs to the browser, not to this tab: when somebody
// else logs in in another tab, this tab's next refresh comes back as them.
let userId: string | null = null;

export function getAccessToken(): string | null {
  return accessToken;
}

export function getSessionUserId(): string | null {
  return userId;
}

function keepSession(session: SessionResponse): AuthUser {
  accessToken = session.accessToken;
  userId = session.user.id;
  return session.user;
}

// Drops the token from memory. Used after logout, when the session is found to have ended,
// and by tests between cases. It doesn't call the server: see logout() for that.
export function forgetSession(): void {
  accessToken = null;
  userId = null;
}

// A request was sent as one person, and by the time it was answered the app had logged out or
// belonged to another. Its answer is thrown away: it must not reach the next person's screen.
export class SessionChangedError extends Error {
  constructor() {
    super('Somebody else is logged in now.');
    this.name = 'SessionChangedError';
  }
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

// A refresh came back as another person (see `userId`). AuthProvider subscribes, to empty the
// cache and start again as them.
type OtherUserListener = (user: AuthUser) => void;
const otherUserListeners = new Set<OtherUserListener>();

export function onOtherUser(listener: OtherUserListener): () => void {
  otherUserListeners.add(listener);
  return () => {
    otherUserListeners.delete(listener);
  };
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
  if (leaving) {
    return new Promise(() => undefined); // never: this page is going, and the next one asks itself
  }
  refreshInFlight ??= refreshOnce().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

// Before a page load of our own (reloadPage.ts). A load cuts off what's on its way, and a refresh cut
// off loses its answer: the server has changed the cookie, the browser still has the old one, and
// that counts as a stolen one soon after. So one that's out may finish, and no new one starts.
let leaving = false;

export async function finishRefresh(): Promise<void> {
  leaving = true;
  await refreshInFlight?.catch(() => undefined);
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
    const before = userId;
    const user = keepSession(session);
    if (before !== null && before !== user.id) {
      for (const listener of otherUserListeners) {
        listener(user);
      }
    }
    return user;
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
  return keepSession(session);
}

// A tenant's first password, set with the token from their invite email. The server answers
// like a login: it sets the refresh cookie, replacing whatever session this browser had.
export async function acceptInvite(token: string, password: string): Promise<AuthUser> {
  const session = await sendRequest<SessionResponse>('/auth/invite/accept', {
    method: 'POST',
    body: { token, password },
  });
  return keepSession(session);
}

// A new password, with the token from a "forgot password" email. The server ends every session
// of that account and clears this browser's cookie, whoever's it was (204), so the token here
// goes too.
export async function resetPassword(token: string, password: string): Promise<void> {
  await sendRequest<void>('/auth/password/reset', { method: 'POST', body: { token, password } });
  forgetSession();
}

// Asks for a "choose a new password" email. The answer is a sentence to show, the same whether the
// address has an account or not.
export async function requestPasswordReset(email: string): Promise<string> {
  const { message } = await sendRequest<{ message: string }>('/auth/password/forgot', {
    method: 'POST',
    body: { email },
  });
  return message;
}

// The link sent to a tenant's new address, with their current password. Their sessions carry on.
export async function confirmEmail(token: string, password: string): Promise<void> {
  await sendRequest<void>('/auth/email/confirm', { method: 'POST', body: { token, password } });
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
// from here, so it only forgets this one. Somebody else by now: their sessions aren't ours to end.
export async function logoutEverywhere(): Promise<void> {
  const askedBy = userId;
  const user = await refreshSession();
  if (user !== null && askedBy !== null && user.id !== askedBy) {
    throw new SessionChangedError();
  }
  if (user !== null) {
    await sendRequest<void>('/auth/logout-all', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken ?? ''}` },
    });
  }
  forgetSession();
}
