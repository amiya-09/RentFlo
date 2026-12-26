import { zodResolver } from '@hookform/resolvers/zod';
import { useState, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import type { Warning } from '@/api/common';
import { DoneNotice } from '@/components/DoneNotice';
import { SubmitButton } from '@/components/SubmitButton';
import { WarningsNotice } from '@/components/WarningsNotice';
import { WriteRefusal } from '@/components/WriteRefusal';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import { reasonSchema } from '@/lib/forms';
import { useFormError } from '@/lib/useFormError';

// What an action did, in words, shown in the dialog it was done in.
export interface ActionResult {
  notice: string;
  warnings?: Warning[];
}

// An action on one money record that takes at most a reason: void, reverse, settle, resolve.
// Two steps in one place: the question, then what happened. The result stays in the dialog
// because the row it was about may have changed, or left the list, by then.
//
// Only for writes the server refuses the second time ("already reversed"), since they have no
// requestId: after no answer, trying again is harmless and tells the Owner which it was.
//
// The parent renders it only while it's open, so each opening starts clean.
export function ActionDialog({
  title,
  description,
  reasonLabel,
  confirmLabel,
  pendingLabel,
  destructive = false,
  leaseId,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  description: ReactNode;
  reasonLabel?: string; // asks for a reason, with this label
  confirmLabel: string;
  pendingLabel: string;
  destructive?: boolean;
  leaseId?: string; // for the warnings' buttons
  onConfirm: (reason: string) => Promise<ActionResult>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [result, setResult] = useState<ActionResult | null>(null);
  const form = useForm<{ reason: string }>({
    resolver: zodResolver(
      z.object({ reason: reasonLabel === undefined ? z.string() : reasonSchema }),
    ),
    defaultValues: { reason: '' },
  });
  const { errors, isSubmitting } = form.formState;
  const { banner, error, waitSeconds, submit } = useFormError(form.setError, ['reason']);
  const onSubmit = form.handleSubmit(({ reason }) =>
    submit(async () => setResult(await onConfirm(reason)), { once: true }),
  );

  return (
    <Dialog
      open
      // Not while it's being done: the answer must not arrive at a dialog nobody sees.
      onOpenChange={(open) => {
        if (!open && !isSubmitting) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{result === null ? description : 'Done.'}</DialogDescription>
        </DialogHeader>
        {result !== null ? (
          <>
            <DoneNotice message={result.notice} />
            <WarningsNotice warnings={result.warnings ?? []} leaseId={leaseId} />
            <DialogFooter>
              <Button onClick={onClose}>Close</Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={(e) => void onSubmit(e)} noValidate className="grid gap-4">
            <FieldGroup>
              {children}
              <WriteRefusal
                error={error}
                message={banner}
                unsure="We couldn't tell if that was done. Try again: if it was, you'll be told so, and nothing happens twice."
              />
              {reasonLabel !== undefined && (
                <Field data-invalid={errors.reason !== undefined}>
                  <FieldLabel htmlFor="action-reason">{reasonLabel}</FieldLabel>
                  <Textarea
                    id="action-reason"
                    rows={2}
                    aria-invalid={errors.reason !== undefined}
                    {...form.register('reason')}
                  />
                  <FieldError errors={[errors.reason]} />
                </Field>
              )}
            </FieldGroup>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={isSubmitting} onClick={onClose}>
                Cancel
              </Button>
              <SubmitButton
                pending={isSubmitting}
                pendingText={pendingLabel}
                waitSeconds={waitSeconds}
                destructive={destructive}
              >
                {confirmLabel}
              </SubmitButton>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
