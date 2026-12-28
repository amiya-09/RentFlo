import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { LogOutButtons } from '@/components/LogOutButtons';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
  const { state } = useAuth();
  const [error, setError] = useState<string | null>(null);

  // Only rendered under RequireRole, so the user is there; the check satisfies the type.
  const name = state.status === 'signedIn' ? state.user.name : '';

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
          <LogOutButtons onError={setError} />
        </div>
      </header>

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
