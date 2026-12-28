import { createContext, useContext } from 'react';
import type { AuthUser, Role } from './session';

// Where the app is with the session. A discriminated union on `status`: `user` exists only
// when signed in, `error` only when the server couldn't be asked, so a screen can't read
// a user that isn't there.
export type AuthState =
  | { status: 'checking' } // the page just loaded; the refresh hasn't answered yet
  | { status: 'unreachable'; error: unknown } // the refresh got no answer, or a 5xx
  | { status: 'signedOut'; why: SignedOutWhy }
  | { status: 'signedIn'; user: AuthUser };

// Nobody was logged in when the page loaded; they logged out; or the session ran out while in use.
export type SignedOutWhy = 'noSession' | 'loggedOut' | 'sessionEnded';

export interface AuthContextValue {
  state: AuthState;
  login: (email: string, password: string) => Promise<void>;
  acceptInvite: (token: string, password: string) => Promise<void>;
  resetPassword: (token: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  logoutEverywhere: () => Promise<void>;
  retry: () => void; // ask again after 'unreachable'
}

// null outside an AuthProvider, which useAuth turns into an error naming the mistake.
export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return value;
}

// ── One app, two sides ──
//
// The tenant portal is everything under /my; every other screen is the Owner's. This only decides
// what is shown. What each person may read or do is decided by the API, on every request.

const TENANT_SIDE = /^\/my(?=[/?#]|$)/i; // the router ignores upper and lower case too

export function homeOf(role: Role): string {
  return role === 'OWNER' ? '/' : '/my';
}

// Where to go after logging in: the page that sent us here, if it's a page of this app.
// "//evil.example" and "https://evil.example" are refused: otherwise a crafted link to the
// login page could send somebody, freshly logged in, to another site (an open redirect).
export function safeFrom(from: string | null): string {
  if (from === null || !from.startsWith('/') || from.startsWith('//') || from.startsWith('/\\')) {
    return '/';
  }
  return from.startsWith('/login') ? '/' : from;
}

// The same, and only within this person's side of the app; otherwise their home. A tenant who
// logs in where the Owner was sent to the login page mustn't be taken to an Owner's address.
export function landingFor(role: Role, from: string | null): string {
  const path = safeFrom(from);
  return TENANT_SIDE.test(path) === (role === 'TENANT') ? path : homeOf(role);
}
