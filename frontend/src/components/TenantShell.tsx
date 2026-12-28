import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { LogOutButtons } from '@/components/LogOutButtons';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';

// Each piece adds its screens' links here when they exist, as in AppShell.
const NAV = [
  { to: '/my', label: 'Home', end: true },
  { to: '/my/invoices', label: 'Invoices', end: false },
  { to: '/my/payments', label: 'Payments', end: false },
] as const;

// The frame around every screen of the tenant portal. Made for a phone first: one column, links
// high enough for a thumb, nothing wider than 360 px.
export function TenantShell() {
  const { state } = useAuth();
  const [error, setError] = useState<string | null>(null);

  // Only rendered under RequireRole, so the user is there; the check satisfies the type.
  const name = state.status === 'signedIn' ? state.user.name : '';

  return (
    <div className="min-h-screen">
      {/* For the keyboard: the first Tab shows it, Enter jumps over the navigation. */}
      <a
        href="#content"
        className="sr-only rounded-md bg-background px-3 py-2 focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-10"
      >
        Skip to the content
      </a>
      <header className="border-b">
        <div className="mx-auto max-w-3xl px-4 pt-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-semibold">RentFlo</span>
            <span className="text-sm text-muted-foreground">{name}</span>
            <div className="ml-auto flex flex-wrap items-center gap-1">
              <LogOutButtons onError={setError} />
            </div>
          </div>
          <nav aria-label="Main" className="-mx-2 flex">
            {NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cn(
                    'border-b-2 px-3 py-3 text-sm',
                    isActive
                      ? 'border-foreground font-medium'
                      : 'border-transparent text-muted-foreground hover:text-foreground',
                  )
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        </div>
      </header>

      <main id="content" tabIndex={-1} className="mx-auto max-w-3xl p-4 outline-none">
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
