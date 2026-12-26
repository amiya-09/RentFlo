import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';

// Each piece adds its screens' links here when they exist, so the app never shows a link
// to a screen that hasn't been built (as allowedActions never offers an action without its
// endpoint).
const NAV = [
  { to: '/', label: 'Home', end: true },
  { to: '/buildings', label: 'Buildings', end: false },
  { to: '/flats', label: 'Flats', end: false },
  { to: '/tenants', label: 'Tenants', end: false },
  { to: '/leases', label: 'Leases', end: false },
  { to: '/invoices', label: 'Invoices', end: false },
  { to: '/payments', label: 'Payments', end: false },
  { to: '/deposits', label: 'Deposits', end: false },
  { to: '/refunds', label: 'Refunds', end: false },
  { to: '/settings', label: 'Settings', end: false },
  { to: '/status', label: 'System status', end: false },
] as const;

// The frame around every Owner screen: navigation, who is logged in, and logging out. The
// screen itself renders in the <Outlet />.
export function AppShell() {
  const { state, logout, logoutEverywhere } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // Only rendered under RequireOwner, so the user is there; the check satisfies the type.
  const name = state.status === 'signedIn' ? state.user.name : '';

  async function run(action: () => Promise<void>, failure: string) {
    setBusy(true);
    setError(null);
    try {
      await action(); // on success AuthProvider signs out, and RequireOwner leaves this page
    } catch {
      setError(failure);
      setBusy(false);
      setConfirmOpen(false);
    }
  }

  return (
    <div className="min-h-screen">
      <header className="flex flex-wrap items-center gap-4 border-b px-4 py-3">
        <span className="font-semibold">RentFlo</span>
        <nav aria-label="Main" className="flex flex-wrap gap-1">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cn(
                  'rounded-md px-2 py-1 text-sm',
                  isActive ? 'bg-muted font-medium' : 'hover:bg-muted',
                )
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-sm text-muted-foreground">{name}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void run(logout, "Couldn't log out. Try again.")}
          >
            Log out
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmOpen(true)}>
            Log out everywhere
          </Button>
        </div>
      </header>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Log out on every device?</AlertDialogTitle>
            <AlertDialogDescription>
              Every browser where you're logged in will have to log in again, this one too. Pages
              already open elsewhere keep working for up to 15 minutes.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={() => void run(logoutEverywhere, "Couldn't log out everywhere. Try again.")}
            >
              Log out everywhere
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <main className="p-4">
        {error !== null && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Outlet />
      </main>
    </div>
  );
}
