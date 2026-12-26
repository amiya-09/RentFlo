import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useGenerateRent, useRentInvoices } from '@/api/invoices';
import type { LeaseDetail } from '@/api/leases';
import { useSettings } from '@/api/settings';
import { ButtonLink } from '@/components/ButtonLink';
import { LoadError } from '@/components/LoadError';
import { SubmitButton } from '@/components/SubmitButton';
import { WriteRefusal } from '@/components/WriteRefusal';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { formatMonth, todayIn } from '@/lib/dates';
import { formatPaise } from '@/lib/money';
import type { NoticeState } from '@/lib/routeNotice';
import { useFormError } from '@/lib/useFormError';
import { LeaseActionPage } from '@/pages/leases/LeaseActionPage';
import { generatedText } from './invoiceText';
import { rentMonths } from './rentMonths';

// POST /invoices/generate: rent for a month the monthly job never billed (a lease activated
// after it had started). The server works out the amount, a part month by the day, and bills a
// month only once however often it's asked.
export default function GenerateRentPage() {
  return (
    <LeaseActionPage title="Generate rent" action="GENERATE_RENT">
      {(lease) => <Months lease={lease} />}
    </LeaseActionPage>
  );
}

function Months({ lease }: { lease: LeaseDetail }) {
  const settings = useSettings();
  const billed = useRentInvoices(lease.id);
  const failed = settings.isError ? settings : billed.isError ? billed : null;

  if (settings.data === undefined || billed.data === undefined) {
    return failed === null ? (
      <p className="text-muted-foreground">Looking for months with no rent invoice…</p>
    ) : (
      <LoadError
        what="the months already billed"
        error={failed.error}
        onRetry={() => void failed.refetch()}
        retrying={failed.isFetching}
      />
    );
  }

  const months = rentMonths(lease, todayIn(settings.data.timezone), billed.data);
  const unbilled = months.filter(({ invoice }) => invoice === null).map(({ month }) => month);
  const waived = months.flatMap(({ month, invoice }) =>
    invoice?.status === 'VOID' ? [{ month, id: invoice.id, number: invoice.number }] : [],
  );

  return (
    <div className="max-w-2xl space-y-4">
      {months.length === 0 ? (
        <p>This lease hasn't started, so there's no month to bill yet.</p>
      ) : (
        <GenerateForm lease={lease} unbilled={unbilled} />
      )}
      {waived.length > 0 && (
        <div className="text-sm">
          <p>
            These months were waived when their invoice was voided, so they can't be billed again.
            If one is owed after all,{' '}
            <Link to={`/leases/${lease.id}/charge`} className="underline">
              raise a charge
            </Link>
            .
          </p>
          <ul className="list-disc pl-5">
            {waived.map(({ month, id, number }) => (
              <li key={id}>
                {formatMonth(month)} (
                <Link to={`/invoices/${id}`} className="underline">
                  {number}
                </Link>
                )
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function GenerateForm({ lease, unbilled }: { lease: LeaseDetail; unbilled: string[] }) {
  const navigate = useNavigate();
  const generate = useGenerateRent(lease.id);
  // One select that's never wrong: there are no fields to put messages under.
  const { banner, error, waitSeconds, submit } = useFormError(() => undefined, []);
  const [chosen, setChosen] = useState<string | null>(null);
  // The oldest one until another is chosen, also when the list is read again.
  const month = chosen !== null && unbilled.includes(chosen) ? chosen : unbilled[0];

  if (month === undefined) {
    return (
      <p>
        Every month so far has its rent invoice.{' '}
        <Link to={`/invoices?leaseId=${lease.id}`} className="underline">
          See the invoices
        </Link>
      </p>
    );
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (month !== undefined) {
      void submit(
        async () => {
          const result = await generate.mutateAsync(month);
          const state: NoticeState = { notice: generatedText(result), warnings: result.warnings };
          navigate(`/invoices/${result.invoice.id}`, { state });
        },
        { once: true },
      );
    }
  }

  return (
    <form onSubmit={onSubmit}>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="month">Month with no rent invoice</FieldLabel>
          <NativeSelect id="month" value={month} onChange={(e) => setChosen(e.target.value)}>
            {unbilled.map((value) => (
              <NativeSelectOption key={value} value={value}>
                {formatMonth(value)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription>
            The rent is {formatPaise(lease.monthlyRentPaise)} a month. A month they didn't live
            there from start to end is billed by the day.
          </FieldDescription>
        </Field>
        <WriteRefusal
          error={error}
          message={banner}
          unsure="We couldn't tell if that was saved. Try again: a month is only ever billed once."
        />
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={generate.isPending}
            pendingText="Billing…"
            waitSeconds={waitSeconds}
          >
            Bill {formatMonth(month)}
          </SubmitButton>
          <ButtonLink to={`/leases/${lease.id}`} variant="outline">
            Cancel
          </ButtonLink>
        </div>
      </FieldGroup>
    </form>
  );
}
