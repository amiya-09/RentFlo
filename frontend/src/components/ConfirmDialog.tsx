import { useState, type ReactNode } from 'react';
import { FormErrorBanner } from '@/components/FormErrorBanner';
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
import { errorText } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';

// "Are you sure?" before an action that can't simply be undone: archive, void, cancel a
// lease, log out everywhere. The parent decides when it's open (`open`, `onOpenChange`),
// and `onConfirm` does the work and returns its promise.
// - While the request is out: both buttons are disabled and Escape is ignored, so the
//   dialog can't close on an answer nobody would then see.
// - It worked: the dialog closes. Anything to show afterwards (warnings) is the parent's.
// - It failed: the dialog stays open with the reason, so the Owner can try again or cancel.
//   A 429 or 503 counts down on the button.
// `children` sits between the question and the buttons: a preview's numbers or warnings.
// `errorAction` adds a button under a refusal that has its own way out: DELETE_BLOCKED →
// "Archive instead". Given the error, it returns the button, or null for none.
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  pendingLabel = 'Working…',
  cancelLabel = 'Cancel',
  destructive = false,
  onConfirm,
  errorAction,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  cancelLabel?: string; // for an action that is itself called "Cancel …"
  destructive?: boolean;
  onConfirm: () => Promise<unknown>;
  errorAction?: (error: unknown) => ReactNode;
  children?: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const waitSeconds = useRetryAfter(error);

  // Each opening starts clean: last time's error isn't this time's. Set while rendering
  // (React's pattern for "adjust state when a prop changes"), so it never shows for a frame.
  const [openedBefore, setOpenedBefore] = useState(open);
  if (open !== openedBefore) {
    setOpenedBefore(open);
    if (open) {
      setError(null);
    }
  }

  function handleOpenChange(next: boolean) {
    if (!pending) {
      onOpenChange(next);
    }
  }

  async function confirm() {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (err) {
      setError(err);
    } finally {
      setPending(false);
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <FormErrorBanner message={error === null ? null : errorText(error)}>
          {error !== null && errorAction?.(error)}
        </FormErrorBanner>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? 'destructive' : 'default'}
            disabled={pending || waitSeconds > 0}
            onClick={() => void confirm()}
          >
            {waitSeconds > 0
              ? `Try again in ${waitSeconds} s`
              : pending
                ? pendingLabel
                : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
