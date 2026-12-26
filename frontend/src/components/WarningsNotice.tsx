import type { Warning, WarningCode } from '@/api/common';
import { ButtonLink } from '@/components/ButtonLink';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

// The page a warning's own words send the Owner to ("generate it from the lease page", "raise a
// charge"), for the lease it's about. `Partial<Record<…>>`: only some codes have one.
const WAY_FORWARD: Partial<Record<WarningCode, { page: string; label: string }>> = {
  UNBILLED_MONTHS: { page: 'rent', label: 'Generate rent' },
  BACKDATED_START: { page: 'rent', label: 'Generate rent' },
  MONTH_BILLED_SHORT: { page: 'charge', label: 'Raise a charge' },
  RENT_MONTH_WAIVED: { page: 'charge', label: 'Raise a charge' },
};

// The warnings a successful write (or a preview) came back with, each as the server wrote
// it. Not an error: the action happened, or will. It stays until the Owner dismisses it,
// because a warning such as "these months were never billed" is something to act on, and a
// notice that faded away could be missed. Shows nothing when there are none.
//
// `leaseId`: the lease the page is about, so a warning that asks for something has a button for
// it. Left out where the action isn't possible yet (a draft's activation preview).
//
// role="status" rather than shadcn's default "alert": a screen reader announces it politely,
// after what it's reading, as befits advice rather than a failure.
export function WarningsNotice({
  warnings,
  title = 'Please note',
  leaseId,
  onDismiss,
}: {
  warnings: readonly Warning[];
  title?: string;
  leaseId?: string;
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
          {warnings.map((warning, index) => {
            const forward = WAY_FORWARD[warning.code];
            const about = warning.leaseId ?? leaseId;
            return (
              // The code alone could repeat; the position makes the key unique.
              <li key={`${warning.code}-${index}`}>
                {warning.message}
                {forward !== undefined && about !== undefined && (
                  <span className="mt-1 block">
                    <ButtonLink to={`/leases/${about}/${forward.page}`} variant="outline" size="sm">
                      {forward.label}
                    </ButtonLink>
                  </span>
                )}
              </li>
            );
          })}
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
