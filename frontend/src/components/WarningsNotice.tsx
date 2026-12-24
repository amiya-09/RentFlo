import type { Warning } from '@/api/common';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

// The warnings a successful write (or a preview) came back with, each as the server wrote
// it. Not an error: the action happened, or will. It stays until the Owner dismisses it,
// because a warning such as "these months were never billed" is something to act on, and a
// notice that faded away could be missed. Shows nothing when there are none.
//
// role="status" rather than shadcn's default "alert": a screen reader announces it politely,
// after what it's reading, as befits advice rather than a failure.
export function WarningsNotice({
  warnings,
  title = 'Please note',
  onDismiss,
}: {
  warnings: readonly Warning[];
  title?: string;
  onDismiss?: () => void;
}) {
  if (warnings.length === 0) {
    return null;
  }
  return (
    <Alert role="status" className="border-amber-300 bg-amber-50 dark:bg-amber-950/30">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-1 pl-4">
          {warnings.map((warning, index) => (
            // The code alone could repeat; the position makes the key unique.
            <li key={`${warning.code}-${index}`}>{warning.message}</li>
          ))}
        </ul>
        {onDismiss !== undefined && (
          <Button variant="outline" size="sm" className="mt-2" onClick={onDismiss}>
            Dismiss
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
