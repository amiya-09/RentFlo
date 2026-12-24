import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/forms';

// The foot of a cursor-paged list (usePagedList in api/common.ts): "Load more" while the API
// says there's another page, nothing on the last one. Pass the infinite query's result
// straight in: <LoadMore {...list} />. A failed next page keeps the rows already shown and
// says why, with the same button to try again.
export function LoadMore({
  hasNextPage,
  isFetchingNextPage,
  isFetchNextPageError,
  error,
  fetchNextPage,
}: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  error: unknown;
  fetchNextPage: () => Promise<unknown>;
}) {
  if (!hasNextPage) {
    return null;
  }
  return (
    <div className="flex flex-col items-center gap-2 py-3">
      {isFetchNextPageError && !isFetchingNextPage && (
        <p role="alert" className="text-sm text-destructive">
          Couldn't load more. {errorText(error)}
        </p>
      )}
      <Button variant="outline" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
        {isFetchingNextPage ? 'Loading…' : isFetchNextPageError ? 'Try again' : 'Load more'}
      </Button>
    </div>
  );
}
