import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { z } from 'zod';
import { useMyInvoice, type MyInvoiceDetail } from '@/api/myInvoices';
import { startCheckout } from '@/api/myPayments';
import { ButtonLink } from '@/components/ButtonLink';
import { MoneyInput } from '@/components/MoneyInput';
import { PortalRecord } from '@/components/PortalRecord';
import { SubmitButton } from '@/components/SubmitButton';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { ApiError } from '@/lib/api';
import { formatDate, formatLocalDateTime } from '@/lib/dates';
import { errorText, isGatewayTrouble, isServerBusy, isUnsure, rupeesSchema } from '@/lib/forms';
import { formatPaise, paiseToRupeesInput } from '@/lib/money';
import { usePaymentConfirmation, type Confirmation } from '@/lib/paymentConfirmation';
import {
  ScriptBlockedError,
  ScriptNotLoadedError,
  loadRazorpay,
  openRazorpay,
} from '@/lib/razorpayScript';
import { reloadPage } from '@/lib/reloadPage';
import { useFormError } from '@/lib/useFormError';
import { invoiceFor } from '@/pages/invoices/invoiceText';
import { PayNotice } from './PayNotice';
import { ReceiptButton } from './ReceiptButton';
import {
  PROBLEM_TONE,
  problemFrom,
  problemMessage,
  resultMessage,
  stageMessage,
  type PayProblem,
} from './payText';
import { invoiceNote, placeText } from './portalText';

// POST /me/invoices/:id/pay, Razorpay's window, then verify (ARCHITECTURE §8 "Paying").
export default function PayInvoicePage() {
  const { id = '' } = useParams();
  return (
    <PortalRecord
      reading={useMyInvoice(id)}
      what="invoice"
      title={(invoice) => `Pay: ${invoiceFor(invoice)}`}
      back={{ to: `/my/invoices/${id}`, label: 'Back to the invoice' }}
    >
      {(invoice) => <PayView key={invoice.id} invoice={invoice} />}
    </PortalRecord>
  );
}

const paySchema = z.object({ amountPaise: rupeesSchema() });
type PayInputs = z.input<typeof paySchema>; // the text as typed
type PayValues = z.output<typeof paySchema>; // paise

// 'starting': the script and our order. 'open': Razorpay's window is over the page.
type Phase = 'idle' | 'starting' | 'open';

function PayView({ invoice }: { invoice: MyInvoiceDetail }) {
  const { id, number, availablePaise, canPay } = invoice;
  const { confirmation, confirm, dismiss } = usePaymentConfirmation();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [phase, setPhase] = useState<Phase>('idle');
  const [problem, setProblem] = useState<PayProblem | null>(() => problemFrom(location.state));

  // They may leave while the script loads. No window may open on another page then.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      dismiss(); // a result shown here is read
    };
  }, [dismiss]);

  // My own payment that isn't finished: the same amount again continues it.
  const mine = invoice.payments.find(
    ({ status, payer }) => status === 'PENDING' && payer?.isMe === true,
  );
  const suggested = paiseToRupeesInput(mine?.amountPaise ?? availablePaise);
  const form = useForm<PayInputs, unknown, PayValues>({
    resolver: zodResolver(paySchema),
    // `values`, not `defaultValues`: after a payment the amount follows what's still due. What
    // somebody has typed stays.
    values: { amountPaise: suggested },
    resetOptions: { keepDirtyValues: true },
  });
  const { errors } = form.formState;
  const { waitSeconds, submit } = useFormError(form.setError, ['amountPaise'], (err) => {
    const found = problemOf(err);
    setProblem(found);
    return found !== null;
  });

  const reread = () => void queryClient.invalidateQueries({ queryKey: ['my'] });

  // The page is loaded again, with the message kept in the browser's history: for a window that
  // is broken and may not close, and it leaves nothing of it running.
  function startOver(kept: PayProblem) {
    navigate(location.pathname, { replace: true, state: { payProblem: kept } });
    reloadPage();
  }

  async function pay(amountPaise: number, confirmNeedsCheck: boolean) {
    setProblem(null);
    if (location.state !== null) {
      navigate(location.pathname, { replace: true, state: null }); // an old message isn't kept
    }
    setPhase('starting');
    try {
      // The script first: if it can't be loaded, no order is made and no amount is reserved.
      await loadRazorpay(location.pathname);
      if (!here.current) {
        return;
      }
      const checkout = await startCheckout(id, {
        amountPaise,
        ...(confirmNeedsCheck ? { confirmNeedsCheck: true as const } : {}),
      });
      // Asked again: the policy may have blocked something meanwhile.
      const Razorpay = await loadRazorpay(location.pathname);
      if (!here.current) {
        return;
      }
      if (!checkout.keyId.startsWith('rzp_test_')) {
        setPhase('idle');
        setProblem({ kind: 'NOT_A_TEST_KEY' });
        return;
      }
      openRazorpay(Razorpay, checkout, {
        paid: (proof) => {
          setPhase('idle');
          setProblem(null);
          confirm({
            paymentId: checkout.paymentId,
            invoiceId: id,
            invoiceNumber: number,
            amountPaise: checkout.amountPaise,
            proof,
          });
        },
        closed: (reason, stuck) => {
          const closed: PayProblem = { kind: 'CLOSED', reason };
          if (stuck) {
            startOver(closed);
            return;
          }
          setPhase('idle');
          setProblem(closed);
          reread();
        },
        blocked: (what) => startOver({ kind: 'BLOCKED_OPEN', what }),
      });
      setPhase('open');
    } catch (err) {
      setPhase('idle');
      reread(); // a refusal often means that something has changed
      throw err; // useFormError puts it under the amount, or hands it to problemOf
    }
  }

  // handleSubmit checks the amount and turns it into paise first.
  const start = (confirmNeedsCheck: boolean) =>
    form.handleSubmit(async ({ amountPaise }) => {
      await submit(() => pay(amountPaise, confirmNeedsCheck));
      if (form.getFieldState('amountPaise').invalid) {
        form.setFocus('amountPaise'); // refused by the API: to the message, as for our own check
      }
    })();

  const busy = phase !== 'idle';
  const note = invoiceNote(invoice);
  // Being asked about, or settled in a way that leaves nothing to do here.
  const over =
    confirmation !== null &&
    !(confirmation.phase === 'done' && confirmation.result.kind === 'NOT_COMPLETED' && !busy);

  return (
    <>
      <div className="space-y-1">
        <p>
          {number} · {placeText(invoice)}
        </p>
        {invoice.balancePaise > 0 && (
          <p className="text-lg">
            <strong className="tabular-nums">{formatPaise(invoice.balancePaise)}</strong> due{' '}
            {formatDate(invoice.dueDate)}
          </p>
        )}
      </div>

      {confirmation !== null && problem === null && !busy && (
        <ConfirmationNotice confirmation={confirmation} invoiceId={id} />
      )}
      {problem !== null && (
        <PayNotice
          key={problem.kind}
          message={problemMessage(problem)}
          tone={PROBLEM_TONE[problem.kind]}
        >
          {problem.kind === 'NEEDS_CHECK_FIRST' && (
            <>
              <Button variant="outline" onClick={() => void start(true)}>
                Pay anyway
              </Button>
              <ButtonLink to={`/my/invoices/${id}`}>Not now</ButtonLink>
            </>
          )}
          {problem.kind === 'ARRIVED' && <ToInvoice id={id} />}
        </PayNotice>
      )}

      {/* Not while they're asked something, and not where another try would end the same way. */}
      {!over &&
        problem?.kind !== 'NEEDS_CHECK_FIRST' &&
        (problem === null || PROBLEM_TONE[problem.kind] !== 'bad') &&
        (canPay ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void start(false);
            }}
            noValidate
            className="space-y-4"
          >
            <Field data-invalid={errors.amountPaise !== undefined}>
              <FieldLabel htmlFor="amount">Amount</FieldLabel>
              <MoneyInput
                control={form.control}
                name="amountPaise"
                id="amount"
                readOnly={busy}
                aria-describedby="amount-help amount-error"
              />
              <FieldDescription id="amount-help">
                You can pay all of it or a part: at most {formatPaise(availablePaise)} now.
              </FieldDescription>
              <FieldError id="amount-error" errors={[errors.amountPaise]} />
            </Field>
            {mine !== undefined && (
              <p className="text-sm">
                You started a payment of {formatPaise(mine.amountPaise)} on{' '}
                {formatLocalDateTime(mine.createdAt)}. Paying the same amount continues it; it
                doesn't start a second one.
              </p>
            )}
            <SubmitButton pending={busy} pendingText="Opening…" waitSeconds={waitSeconds}>
              Pay
            </SubmitButton>
            <p className="text-sm text-muted-foreground">
              You pay in Razorpay's own window: by UPI, card or netbanking.
            </p>
          </form>
        ) : problem !== null ? null : (
          <p>{note ?? 'There is nothing to pay online on this invoice.'}</p>
        ))}

      {/* Always there, so that a screen reader hears its text change. */}
      <p role="status" className="sr-only">
        {phase === 'starting' && "Opening Razorpay's payment window."}
        {phase === 'open' && "Razorpay's payment window is open."}
      </p>
    </>
  );
}

function ConfirmationNotice({
  confirmation,
  invoiceId,
}: {
  confirmation: Confirmation;
  invoiceId: string;
}) {
  if (confirmation.phase === 'asking') {
    // Another invoice's says which in the banner above the page (TenantShell).
    return confirmation.paid.invoiceId === invoiceId ? (
      <PayNotice key={confirmation.stage} message={stageMessage(confirmation.stage)} tone="wait" />
    ) : null;
  }
  const { result } = confirmation;
  return (
    <PayNotice
      key={result.kind}
      message={resultMessage(result)}
      tone={result.kind === 'PAID' ? 'good' : 'wait'}
    >
      {result.kind === 'PAID' && <ReceiptButton payment={result.payment} />}
      <ToInvoice id={invoiceId} />
    </PayNotice>
  );
}

// Where the payment and its receipt are.
function ToInvoice({ id }: { id: string }) {
  return (
    <ButtonLink to={`/my/invoices/${id}`} variant="outline" size="sm">
      See the invoice
    </ButtonLink>
  );
}

// What a refused try means. null: it's about the amount, and goes under it.
function problemOf(err: unknown): PayProblem | null {
  if (err instanceof ScriptBlockedError) {
    return { kind: 'BLOCKED', what: err.what };
  }
  if (err instanceof ScriptNotLoadedError) {
    return { kind: 'NOT_LOADED' };
  }
  if (isGatewayTrouble(err) || isServerBusy(err)) {
    return { kind: 'LATER', text: errorText(err) };
  }
  if (isUnsure(err)) {
    return { kind: 'UNSURE' };
  }
  if (err instanceof ApiError) {
    if (err.code === 'PAYMENT_NEEDS_CHECK') {
      return { kind: 'NEEDS_CHECK_FIRST', text: err.message };
    }
    if (err.code === 'PAYMENT_ARRIVED') {
      return { kind: 'ARRIVED', text: err.message };
    }
    if (err.status === 429) {
      return { kind: 'LATER', text: err.message };
    }
    if (err.details.some(({ path }) => path[0] === 'amountPaise')) {
      return null;
    }
  }
  return { kind: 'REFUSED', text: errorText(err) };
}
