import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { apiFetch, type QueryValue } from '@/lib/api';

// Shapes every area of the API shares (ARCHITECTURE §1), written by hand like the rest of
// src/api/ (ARCHITECTURE §8: mirrored, not imported from the backend).

// One page of a list: GET /buildings, /leases, /invoices… `nextCursor` is the id to ask for
// the next page with, or null on the last page. A generic, as on the backend: Page<Lease>
// is a page whose items are leases.
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// Advice that rides along with a successful write (or a preview), never a refusal. The
// codes are the backend's WarningCode list (src/lib/warnings.ts there).
export type WarningCode =
  | 'FLAT_NUMBER_IN_BUILDING'
  | 'FLAT_OCCUPIED'
  | 'NOTICE_SHORTER_THAN_AGREED'
  | 'RENT_MONTH_WAIVED'
  | 'MONTH_BILLED_SHORT'
  | 'UNBILLED_MONTHS'
  | 'MOVE_OUT_DIFFERS_FROM_NOTICE'
  | 'BACKDATED_START'
  | 'UNPAID_INVOICES'
  | 'RAZORPAY_REFUSED'
  | 'RAZORPAY_NO_ANSWER'
  | 'RAZORPAY_BUSY';

export interface Warning {
  code: WarningCode;
  message: string;
  // Not the API's: added by a screen when the warning is about another lease than the page's
  // (activating a renewal warns about the lease it ends).
  leaseId?: string;
}

// A cursor-paged list as one TanStack Query "infinite query": page one first, then each
// fetchNextPage() asks for `?cursor=<the last page's nextCursor>`. `query` holds the list's
// filters; it's part of the cache key, so each filter keeps its own pages.
//
// `null as string | null`: the first page has no cursor. Written as plain `null`, TypeScript
// would decide the page parameter can only ever be null, and refuse the string cursors of
// later pages; `as` widens it to "a string, or null".
//
// `P`: a list whose pages carry something besides the rows (a balance). Left out, a plain Page.
export function usePagedList<T, P extends Page<T> = Page<T>>(
  queryKey: QueryKey,
  path: string,
  query: Record<string, QueryValue> = {},
) {
  return useInfiniteQuery({
    queryKey: [...queryKey, query],
    queryFn: ({ pageParam, signal }) =>
      apiFetch<P>(path, { query: { ...query, cursor: pageParam }, signal }),
    initialPageParam: null as string | null,
    // null means "no more pages", which is exactly what the API sends on the last one.
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });
}

// Every row of a list at once, for a <select>'s options: page after page, 100 at a time (the
// API's most), until there's no next one. For lists that stay short (buildings); a table
// uses usePagedList.
export async function fetchAllPages<T>(
  path: string,
  query: Record<string, QueryValue>,
  signal?: AbortSignal,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<T> = await apiFetch<Page<T>>(path, {
      query: { ...query, limit: 100, cursor },
      signal,
    });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

// A write, and one refresh rule for its area: afterwards every cached read under `areaKey` is
// out of date. What is on screen is fetched again; the rest when next shown.
//
// onSettled, not onSuccess: after a refusal too. A 409 such as "already archived" means
// this screen was out of date (another tab), and fetching shows how things are. The promise
// is returned, so mutateAsync resolves once the screen has the fresh data.
export function useAreaWrite<TInput, TResult>(
  areaKey: QueryKey,
  write: (input: TInput) => Promise<TResult>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSettled: () => queryClient.invalidateQueries({ queryKey: areaKey }),
  });
}

// Every page's items, in order, as one list for a table.
export function allItems<T>(data: InfiniteData<Page<T>> | undefined): T[] {
  return data?.pages.flatMap((page) => page.items) ?? [];
}
