import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/forms';

// A page whose data couldn't be read: what failed, why, and a way to ask again. Reads are
// already retried twice on no answer or a 5xx (lib/queryClient.ts), so by the time this
// shows, asking again is the Owner's call.
export function LoadError({
  what,
  error,
  onRetry,
  retrying = false,
}: {
  what: string; // "the settings", "this lease"
  error: unknown;
  onRetry: () => void;
  retrying?: boolean;
}) {
  return (
    <Alert variant="destructive">
      <AlertTitle>Couldn't load {what}</AlertTitle>
      <AlertDescription>
        <p>{errorText(error)}</p>
        <Button variant="outline" size="sm" className="mt-2" disabled={retrying} onClick={onRetry}>
          {retrying ? 'Trying again…' : 'Try again'}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
