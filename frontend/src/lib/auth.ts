import { createContext, useContext } from 'react';
import type { AuthUser } from './session';

// Where the app is with the session. A discriminated union on `status`: `user` exists only
// when signed in, `error` only when the server couldn't be asked, so a screen can't read
// a user that isn't there.
export type AuthState =
  | { status: 'checking' } // the page just loaded; the refresh hasn't answered yet
  | { status: 'unreachable'; error: unknown } // the refresh got no answer, or a 5xx
  | { status: 'signedOut'; sessionEnded: boolean } // sessionEnded: it ran out while in use
  | { status: 'signedIn'; user: AuthUser };

// A tenant's correct password logs them in, but this is the Owner's app (until the portal
// exists), so login ends that session again and says so.
export type LoginOutcome = 'SIGNED_IN' | 'NOT_OWNER';

export interface AuthContextValue {
  state: AuthState;
  login: (email: string, password: string) => Promise<LoginOutcome>;
  acceptInvite: (token: string, password: string) => Promise<AuthUser>;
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

// Where to go after logging in: the page that sent us here, if it's a page of this app.
// "//evil.example" and "https://evil.example" are refused: otherwise a crafted link to the
// login page could send the Owner, freshly logged in, to another site (an open redirect).
export function safeFrom(from: string | null): string {
  if (from === null || !from.startsWith('/') || from.startsWith('//') || from.startsWith('/\\')) {
    return '/';
  }
  return from.startsWith('/login') ? '/' : from;
}
