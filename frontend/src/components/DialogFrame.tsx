import type { ReactNode } from 'react';
import type { Warning } from '@/api/common';
import { DoneNotice } from '@/components/DoneNotice';
import { WarningsNotice } from '@/components/WarningsNotice';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

// What an action did, in words, shown in the dialog it was done in.
export interface ActionResult {
  notice: string;
  warnings?: Warning[];
}

// The frame of a dialog that changes money: the question (`children`, a form), then what happened,
// in the same place, because the row it was about may have changed or left the list by then.
//
// The parent renders it only while it's open, so each opening starts clean.
export function DialogFrame({
  title,
  description,
  result,
  busy,
  leaseId,
  onClose,
  children,
}: {
  title: string;
  description: ReactNode;
  result: ActionResult | null;
  busy: boolean;
  leaseId?: string; // for the warnings' buttons
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      // Not while it's being done: the answer must not arrive at a dialog nobody sees.
      onOpenChange={(open) => {
        if (!open && !busy) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{result === null ? description : 'Done.'}</DialogDescription>
        </DialogHeader>
        {result === null ? (
          children
        ) : (
          <>
            <DoneNotice message={result.notice} />
            <WarningsNotice warnings={result.warnings ?? []} leaseId={leaseId} />
            <DialogFooter>
              <Button onClick={onClose}>Close</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
