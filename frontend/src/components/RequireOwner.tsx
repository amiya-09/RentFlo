import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { FullPageMessage } from '@/components/FullPageMessage';
import { NotOwnerNotice } from '@/components/NotOwnerNotice';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';

// The gate in front of every Owner screen (a layout route in App.tsx: its child routes
// render in the <Outlet />). Until the session is known it shows a spinner, never the
// login form, so a logged-in Owner doesn't see the form flash on every page load.
export function RequireOwner() {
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
      // Back to this page after logging in. `replace`: the Back button shouldn't return here.
      const here = `${location.pathname}${location.search}`;
      const to = here === '/' ? '/login' : `/login?from=${encodeURIComponent(here)}`;
      return <Navigate to={to} replace />;
    }
    case 'signedIn':
      return state.user.role === 'OWNER' ? <Outlet /> : <NotOwnerNotice />;
    default: {
      // A new status won't compile until it's handled here.
      const unhandled: never = state;
      throw new Error(`Unhandled auth state ${JSON.stringify(unhandled)}`);
    }
  }
}
