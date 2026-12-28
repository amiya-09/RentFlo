import { refusedRequestId } from '@/lib/requestIdRefusal';

// The 400 at `requestId`: an earlier try, which gave no answer, was saved after all, and what is
// in the form now is something else. `look`: where to find the earlier one.
export function SavedAfterAll({ error, look }: { error: unknown; look: string }) {
  return refusedRequestId(error) ? (
    <p className="text-sm">
      An earlier try was saved after all, with something different in it. {look}
    </p>
  ) : null;
}
