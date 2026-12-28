import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@/lib/auth';
import { confirmPayment, type PaidInWindow } from '@/lib/confirmPayment';
import {
  PaymentConfirmationContext,
  payPath,
  type Confirmation,
  type PaymentConfirmation,
} from '@/lib/paymentConfirmation';
import { scriptAddedOn } from '@/lib/razorpayScript';
import { reloadPage } from '@/lib/reloadPage';
import type { NoticeState } from '@/lib/routeNotice';
import { resultNotice } from '@/pages/portal/payText';

// Two jobs that outlive the payment screen, for the whole app:
//
// 1. Asking our server about a payment until it's certain, whatever page they're on.
// 2. Getting rid of Razorpay's script. In a single-page app a script stays in memory when the page
//    that added it goes, and could read every later page. So leaving the payment screen loads the
//    page from the server again. Not while a payment is being confirmed: that would drop what
//    Razorpay's window told us. Then it happens as soon as that's done.
export function PaymentConfirmationProvider({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  const userId = state.status === 'signedIn' ? state.user.id : null;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const running = useRef<AbortController | null>(null);

  // The page they're on when the answer comes, not the one the asking began on.
  const here = useRef({ pathname, search });
  useEffect(() => {
    here.current = { pathname, search };
  }, [pathname, search]);

  // Whoever is logged in changed, or nobody is: it's not theirs to see.
  useEffect(
    () => () => {
      running.current?.abort();
      running.current = null;
      setConfirmation(null);
    },
    [userId],
  );

  const confirm = useCallback(
    (paid: PaidInWindow) => {
      running.current?.abort();
      const controller = new AbortController();
      running.current = controller;
      const { signal } = controller;
      setConfirmation({ phase: 'asking', paid, stage: 'CONFIRMING' });

      confirmPayment(
        paid,
        (stage) => {
          if (!signal.aborted) {
            setConfirmation({ phase: 'asking', paid, stage });
          }
        },
        signal,
      ).then(
        (result) => {
          if (signal.aborted) {
            return;
          }
          void queryClient.invalidateQueries({ queryKey: ['my'] });
          if (here.current.pathname === payPath(paid.invoiceId)) {
            setConfirmation({ phase: 'done', paid, result });
            return;
          }
          // They went on: say it where they are now. Before the reload below, which keeps it.
          navigate(`${here.current.pathname}${here.current.search}`, {
            replace: true,
            state: { notice: resultNotice(paid.invoiceNumber, result) } satisfies NoticeState,
          });
          setConfirmation(null);
        },
        () => {
          // Aborted, or the session is over: the server settles the payment without us.
          if (!signal.aborted) {
            setConfirmation(null);
          }
        },
      );
    },
    [navigate, queryClient],
  );

  // Only a result: what's still being asked about goes on.
  const dismiss = useCallback(
    () => setConfirmation((current) => (current?.phase === 'done' ? null : current)),
    [],
  );

  const asking = confirmation?.phase === 'asking' && userId !== null;
  useEffect(() => {
    const addedOn = scriptAddedOn();
    if (addedOn !== null && addedOn !== pathname && !asking) {
      reloadPage();
    }
  }, [pathname, asking]);

  const value = useMemo<PaymentConfirmation>(
    () => ({ confirmation, confirm, dismiss }),
    [confirmation, confirm, dismiss],
  );
  return (
    <PaymentConfirmationContext.Provider value={value}>
      {children}
    </PaymentConfirmationContext.Provider>
  );
}
