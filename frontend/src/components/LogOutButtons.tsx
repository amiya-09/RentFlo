import { useState } from 'react';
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

// "Log out" and "Log out everywhere", the same on both sides of the app. `onError` gets the
// message when the server couldn't end the session, and null when it's asked again.
export function LogOutButtons({ onError }: { onError: (message: string | null) => void }) {
  const { logout, logoutEverywhere } = useAuth();
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  async function run(action: () => Promise<void>, failure: string) {
    setBusy(true);
    onError(null);
    try {
      await action(); // on success AuthProvider signs out, and RequireRole leaves this page
    } catch {
      onError(failure);
      setBusy(false);
      setConfirmOpen(false);
    }
  }

  return (
    <>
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
    </>
  );
}
