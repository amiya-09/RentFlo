import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AuthContext, type AuthContextValue, type AuthState, type LoginOutcome } from '@/lib/auth';
import {
  acceptInvite as acceptInviteRequest,
  forgetSession,
  login as loginRequest,
  logout as logoutRequest,
  logoutEverywhere as logoutEverywhereRequest,
  onSessionEnded,
  refreshSession,
  type AuthUser,
} from '@/lib/session';

interface AuthProviderProps {
  children: ReactNode;
  // Tests only: start signed in as this user, without the refresh call on load.
  initialUser?: AuthUser;
}

// Holds the session for the whole app (ARCHITECTURE §8). On load it asks the server with
// the refresh cookie; until that answers, nothing that needs a login renders.
export function AuthProvider({ children, initialUser }: AuthProviderProps) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<AuthState>(
    initialUser === undefined ? { status: 'checking' } : { status: 'signedIn', user: initialUser },
  );
  // Bumped by retry() to run the refresh effect again.
  const [attempt, setAttempt] = useState(initialUser === undefined ? 1 : 0);

  useEffect(() => {
    if (attempt === 0) {
      return;
    }
    // StrictMode runs this effect twice in development; refreshSession is single-flight, so
    // both runs share one request. `active` keeps an answer for a cleaned-up run from
    // setting state.
    let active = true;
    refreshSession().then(
      (user) => {
        if (active) {
          setState(
            user === null
              ? { status: 'signedOut', sessionEnded: false }
              : { status: 'signedIn', user },
          );
        }
      },
      (error: unknown) => {
        if (active) {
          setState({ status: 'unreachable', error });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [attempt]);

  // A refresh in the middle of using the app was refused (apiFetch → endSession): the cache
  // holds the last user's data, so it goes before the login page shows.
  useEffect(
    () =>
      onSessionEnded(() => {
        queryClient.clear();
        setState({ status: 'signedOut', sessionEnded: true });
      }),
    [queryClient],
  );

  const login = useCallback(
    async (email: string, password: string): Promise<LoginOutcome> => {
      const user = await loginRequest(email, password);
      if (user.role !== 'OWNER') {
        // End the tenant's new session again. If the server can't, the token goes anyway:
        // nothing here will use it.
        await logoutRequest().catch(forgetSession);
        return 'NOT_OWNER';
      }
      queryClient.clear();
      setState({ status: 'signedIn', user });
      return 'SIGNED_IN';
    },
    [queryClient],
  );

  const signedOut = useCallback(() => {
    queryClient.clear();
    setState({ status: 'signedOut', sessionEnded: false });
  }, [queryClient]);

  // Accepting an invite logs the tenant in, and this is the Owner's app, so that session is
  // ended again, as in login. It has already replaced the one this browser had: if the Owner
  // was logged in here, they no longer are, and the app must not go on as if they were.
  const acceptInvite = useCallback(
    async (token: string, password: string) => {
      const user = await acceptInviteRequest(token, password);
      await logoutRequest().catch(forgetSession);
      signedOut();
      return user;
    },
    [signedOut],
  );

  // Both throw when the server couldn't end the session; the screen says so and stays.
  const logout = useCallback(async () => {
    await logoutRequest();
    signedOut();
  }, [signedOut]);

  const logoutEverywhere = useCallback(async () => {
    await logoutEverywhereRequest();
    signedOut();
  }, [signedOut]);

  const retry = useCallback(() => {
    setState({ status: 'checking' });
    setAttempt((n) => n + 1);
  }, []);

  // useMemo: a new object every render would re-render every component that reads the
  // context, even when nothing in it changed.
  const value = useMemo<AuthContextValue>(
    () => ({ state, login, acceptInvite, logout, logoutEverywhere, retry }),
    [state, login, acceptInvite, logout, logoutEverywhere, retry],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
