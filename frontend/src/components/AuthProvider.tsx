import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AuthContext,
  homeOf,
  type AuthContextValue,
  type AuthState,
  type SignedOutWhy,
} from '@/lib/auth';
import { reloadPage } from '@/lib/reloadPage';
import type { NoticeState } from '@/lib/routeNotice';
import {
  acceptInvite as acceptInviteRequest,
  login as loginRequest,
  logout as logoutRequest,
  logoutEverywhere as logoutEverywhereRequest,
  onOtherUser,
  onSessionEnded,
  refreshSession,
  resetPassword as resetPasswordRequest,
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
  const navigate = useNavigate();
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
              ? { status: 'signedOut', why: 'noSession' }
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

  // Whoever comes or goes, the cache goes: it holds what the last person was allowed to read.
  // It's emptied before the state changes, so nothing renders for the next one with it.
  const signedIn = useCallback(
    (user: AuthUser) => {
      queryClient.clear();
      setState({ status: 'signedIn', user });
    },
    [queryClient],
  );
  const signedOut = useCallback(
    (why: SignedOutWhy) => {
      queryClient.clear();
      setState({ status: 'signedOut', why });
    },
    [queryClient],
  );

  // A refresh in the middle of using the app was refused (apiFetch → endSession).
  useEffect(() => onSessionEnded(() => signedOut('sessionEnded')), [signedOut]);

  // A refresh came back as somebody else: they logged in in another tab. This tab starts again at
  // their home with a real page load, so that nothing of the first person's is left in it: not on
  // the screen, in the cache, or in what a form was holding.
  useEffect(
    () =>
      onOtherUser((user) => {
        queryClient.clear();
        setState({ status: 'checking' });
        const notice = `You're now logged in as ${user.name}, from another tab.`;
        navigate(homeOf(user.role), { replace: true, state: { notice } satisfies NoticeState });
        reloadPage();
      }),
    [queryClient, navigate],
  );

  const login = useCallback(
    async (email: string, password: string) => signedIn(await loginRequest(email, password)),
    [signedIn],
  );

  // Accepting an invite logs the tenant in, and replaces the session this browser had: if the
  // Owner was logged in here, they no longer are.
  const acceptInvite = useCallback(
    async (token: string, password: string) => signedIn(await acceptInviteRequest(token, password)),
    [signedIn],
  );

  const resetPassword = useCallback(
    async (token: string, password: string) => {
      await resetPasswordRequest(token, password);
      signedOut('loggedOut');
    },
    [signedOut],
  );

  // Both throw when the server couldn't end the session; the screen says so and stays.
  const logout = useCallback(async () => {
    await logoutRequest();
    signedOut('loggedOut');
  }, [signedOut]);

  const logoutEverywhere = useCallback(async () => {
    await logoutEverywhereRequest();
    signedOut('loggedOut');
  }, [signedOut]);

  const retry = useCallback(() => {
    setState({ status: 'checking' });
    setAttempt((n) => n + 1);
  }, []);

  // useMemo: a new object every render would re-render every component that reads the
  // context, even when nothing in it changed.
  const value = useMemo<AuthContextValue>(
    () => ({ state, login, acceptInvite, resetPassword, logout, logoutEverywhere, retry }),
    [state, login, acceptInvite, resetPassword, logout, logoutEverywhere, retry],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
