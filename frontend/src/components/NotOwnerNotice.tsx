import { useState } from 'react';
import { FullPageMessage } from '@/components/FullPageMessage';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';

// A tenant's session in the Owner's app (for example after accepting an invite in this
// browser). Not logged out automatically: it's their session, and the portal will use it.
export function NotOwnerNotice() {
  const { logout } = useAuth();
  const [error, setError] = useState<string | null>(null);

  return (
    <FullPageMessage title="This is the Owner's app">
      <p>You're logged in as a tenant. The tenant portal will be at its own address.</p>
      {error !== null && <p className="text-destructive">{error}</p>}
      <Button
        variant="outline"
        onClick={() => {
          logout().catch(() => setError("Couldn't log out. Try again."));
        }}
      >
        Log out
      </Button>
    </FullPageMessage>
  );
}
