import type { ReactNode } from 'react';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { errorText, isGatewayTrouble, isServerBusy, isUnsure } from '@/lib/forms';

// Why a money write didn't give a plain "done". Three different things, never mixed up:
// - Razorpay is busy or didn't answer (GATEWAY_BUSY, GATEWAY_ERROR), or our own server had no room
//   for it (SERVER_BUSY): nothing changed, so it's "try again later" in the colour of a warning, not a failure;
// - no answer from our own server, or a 500: it may have happened. `unsure` says what to do,
//   which depends on whether sending it again is safe;
// - a refusal: the server's reason (`message`, what the fields didn't take).
// `children`: a button for the unsure case, such as "Check the invoices".
export function WriteRefusal({
  error,
  message,
  unsure,
  children,
}: {
  error: unknown;
  message: string | null;
  unsure: string;
  children?: ReactNode;
}) {
  if (isGatewayTrouble(error) || isServerBusy(error)) {
    return (
      <Alert role="status" className="border-amber-300 bg-amber-50 dark:bg-amber-950/30">
        <AlertTitle>Try again later</AlertTitle>
        <AlertDescription>{errorText(error)}</AlertDescription>
      </Alert>
    );
  }
  return isUnsure(error) ? (
    <FormErrorBanner message={unsure}>{children}</FormErrorBanner>
  ) : (
    <FormErrorBanner message={message} />
  );
}
