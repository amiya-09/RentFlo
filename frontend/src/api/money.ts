import {
  useMutation,
  useQueryClient,
  type Query,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';

// One refresh rule for every write that moves money (ARCHITECTURE §8). A payment on one invoice
// can change its status, the lease's credit, other invoices that credit then pays, and the
// deposit, so nothing about money that was read before it can be trusted afterwards. One rule
// for all of it, rather than a list per action that could miss something.

const MONEY_AREAS: readonly unknown[] = [
  'leases',
  'invoices',
  'payments',
  'deposits',
  'credit',
  'refunds',
];

const isMoney = (query: Query) => MONEY_AREAS.includes(query.queryKey[0]);

// Forgets every money answer that isn't on screen, so no page opens on an amount from before
// the write, even for the moment it takes to read it again.
export function forgetMoney(queryClient: QueryClient) {
  queryClient.removeQueries({ predicate: isMoney, type: 'inactive' });
}

// `answers`: the records the server sent back with the write, as [their cache key, the record].
// They're put on screen at once; everything else about money that's on screen is read again,
// behind the "done" message rather than before it.
//
// A refusal, or no answer: what's on screen is read again too. A 409 often means it was out of
// date, and after no answer it shows whether the write went through. Never sent again by
// itself (queryClient.ts: mutations are never retried).
export function useMoneyWrite<TInput, TResult>(
  write: (input: TInput) => Promise<TResult>,
  answers: (result: TResult) => [QueryKey, unknown][] = () => [],
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSuccess: async (result) => {
      // A read still on its way was asked before the write, so it mustn't land after it.
      await queryClient.cancelQueries({ predicate: isMoney });
      forgetMoney(queryClient);
      await queryClient.invalidateQueries({ predicate: isMoney, refetchType: 'none' });
      for (const [key, record] of answers(result)) {
        queryClient.setQueryData(key, record); // up to date again
      }
      void queryClient.refetchQueries({
        predicate: (query) => isMoney(query) && query.state.isInvalidated,
        type: 'active',
      });
    },
    onError: () => {
      void queryClient.invalidateQueries({ predicate: isMoney });
    },
  });
}
