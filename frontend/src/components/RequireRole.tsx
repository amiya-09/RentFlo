import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { FullPageMessage } from '@/components/FullPageMessage';
import { Button } from '@/components/ui/button';
import { homeOf, useAuth } from '@/lib/auth';
import type { Role } from '@/lib/session';

// The gate in front of one side of the app, the Owner's or the tenant's (a layout route in
// App.tsx: its child routes render in the <Outlet />). Until the session is known it shows a
// spinner, never the login form, so somebody logged in doesn't see the form flash on every
// page load.
//
// It decides what's shown, not what's allowed: the API refuses the wrong role by itself.
export function RequireRole({ role }: { role: Role }) {
  const { state, retry } = useAuth();
  const location = useLocation();

  switch (state.status) {
    case 'checking':
      return <FullPageMessage title="Checking your session…" />;
    case 'unreachable':
      return (
        <FullPageMessage title="Couldn't reach the server">
          <p>Your session couldn't be checked. Check your connection, then try again.</p>
          <Button onClick={retry}>Try again</Button>
        </FullPageMessage>
      );
    case 'signedOut': {
      // Back to this page after logging in, unless they logged out themselves: the next person to
      // log in here may be somebody else. `replace`: the Back button shouldn't return here.
      const here = `${location.pathname}${location.search}`;
      const plain = state.why === 'loggedOut' || here === '/' || here === '/my';
      return (
        <Navigate
          to={plain ? '/login' : `/login?from=${encodeURIComponent(here)}`}
          // With the address, so the login page can still say it after a full page load.
          state={state.why === 'sessionEnded' ? { sessionEnded: true } : null}
          replace
        />
      );
    }
    case 'signedIn':
      // The other side's address, typed or from an old link: to their own home.
      return state.user.role === role ? (
        <Outlet />
      ) : (
        <Navigate to={homeOf(state.user.role)} replace />
      );
    default: {
      // A new status won't compile until it's handled here.
      const unhandled: never = state;
      throw new Error(`Unhandled auth state ${JSON.stringify(unhandled)}`);
    }
  }
}
