import { DoneNotice } from '@/components/DoneNotice';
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
import { errorText } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';

// "Check payment" and "Check refund": Razorpay is asked at the click that opens this, and the
// answer stays here, because the row it's about may change or leave the list. Razorpay being
// busy, or not answering, says nothing about the payment or the refund, so it's shown as "try
// again later" (WriteRefusal), with the button counting down.
export function CheckDialog({
  title,
  result,
  error,
  pending,
  onAgain,
  onClose,
}: {
  title: string;
  result: string | null;
  error: unknown;
  pending: boolean;
  onAgain: () => void;
  onClose: () => void;
}) {
  const waitSeconds = useRetryAfter(error);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {pending ? 'Asking Razorpay…' : 'What Razorpay says about it now.'}
          </DialogDescription>
        </DialogHeader>
        {!pending && (
          <>
            <DoneNotice message={result} />
            {error !== null && (
              <WriteRefusal
                error={error}
                message={errorText(error)}
                unsure="We couldn't get an answer. Checking again is safe: it only asks."
              />
            )}
          </>
        )}
        <DialogFooter>
          {error !== null && (
            <Button variant="outline" disabled={pending || waitSeconds > 0} onClick={onAgain}>
              {waitSeconds > 0 ? `Try again in ${waitSeconds} s` : 'Try again'}
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
