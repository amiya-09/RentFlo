import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import {
  useSettings,
  useUpdateSettings,
  type Settings,
  type SettingsChanges,
} from '@/api/settings';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { LoadError } from '@/components/LoadError';
import { SubmitButton } from '@/components/SubmitButton';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { formatDateTime, isTimeZoneName } from '@/lib/dates';
import { applyApiError } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';

// The backend's rules (settings.schemas.ts), checked before sending; the server checks again
// and its answer lands the same way (applyApiError).
const settingsSchema = z
  .object({
    businessName: z
      .string()
      .trim()
      .min(1, 'Enter the business name.')
      .max(200, 'At most 200 characters.'),
    businessAddress: z
      .string()
      .trim()
      .min(1, 'Enter the business address.')
      .max(500, 'At most 500 characters.'),
    invoiceGenerationDay: z.number().int().min(1).max(28, 'Choose a day from 1 to 28.'),
    invoiceDueDay: z.number().int().min(1).max(28, 'Choose a day from 1 to 28.'),
    timezone: z
      .string()
      .trim()
      .min(1, 'Enter a time zone.')
      .refine(isTimeZoneName, 'Unknown time zone. Use an IANA name such as Asia/Kolkata.'),
  })
  // SPEC rule 1, as the server words it. Shown under the due day, whichever day was changed:
  // the message names both.
  .superRefine((values, ctx) => {
    if (values.invoiceDueDay < values.invoiceGenerationDay) {
      ctx.addIssue({
        code: 'custom',
        path: ['invoiceDueDay'],
        message: `The due day (${values.invoiceDueDay}) must be on or after the generation day (${values.invoiceGenerationDay})`,
      });
    }
  });

type SettingsForm = z.infer<typeof settingsSchema>;

const FIELDS = [
  'businessName',
  'businessAddress',
  'invoiceGenerationDay',
  'invoiceDueDay',
  'timezone',
] as const;

const DAYS = Array.from({ length: 28 }, (_, i) => i + 1);

// Every zone this browser knows, offered as suggestions while typing (any name the browser
// accepts may still be typed).
const TIME_ZONES = Intl.supportedValuesOf('timeZone');

function formValuesOf(settings: Settings): SettingsForm {
  return {
    businessName: settings.businessName,
    businessAddress: settings.businessAddress,
    invoiceGenerationDay: settings.invoiceGenerationDay,
    invoiceDueDay: settings.invoiceDueDay,
    timezone: settings.timezone,
  };
}

export default function SettingsPage() {
  const settings = useSettings();

  return (
    <section className="max-w-xl space-y-4">
      <h1 className="text-xl font-semibold">Settings</h1>
      {settings.data !== undefined ? (
        <SettingsFormCard settings={settings.data} />
      ) : settings.isError ? (
        <LoadError
          what="the settings"
          error={settings.error}
          onRetry={() => void settings.refetch()}
          retrying={settings.isFetching}
        />
      ) : (
        <p className="text-muted-foreground">Loading settings…</p>
      )}
    </section>
  );
}

// A component of its own so the form starts from the loaded values: useForm reads
// defaultValues once, when it's created. A refetch in the background (the window regaining
// focus) then never overwrites what the Owner is typing.
function SettingsFormCard({ settings }: { settings: Settings }) {
  const update = useUpdateSettings();
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const waitSeconds = useRetryAfter(submitError);

  const form = useForm<SettingsForm>({
    resolver: zodResolver(settingsSchema),
    defaultValues: formValuesOf(settings),
  });
  // Read while rendering: React Hook Form only tracks the parts of formState a render reads.
  const { errors, dirtyFields, isDirty, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    setSubmitError(null);
    setBanner(null);
    setJustSaved(false);
    // Only the fields the Owner changed. Sending the rest too would write back this page's
    // copy of them, undoing a change saved meanwhile from another tab.
    const changes: SettingsChanges = {};
    if (dirtyFields.businessName) {
      changes.businessName = values.businessName;
    }
    if (dirtyFields.businessAddress) {
      changes.businessAddress = values.businessAddress;
    }
    if (dirtyFields.invoiceGenerationDay) {
      changes.invoiceGenerationDay = values.invoiceGenerationDay;
    }
    if (dirtyFields.invoiceDueDay) {
      changes.invoiceDueDay = values.invoiceDueDay;
    }
    if (dirtyFields.timezone) {
      changes.timezone = values.timezone;
    }

    try {
      const saved = await update.mutateAsync(changes);
      // The saved row becomes the form's starting point: nothing is "changed" any more, and
      // trimmed text shows as it was stored.
      form.reset(formValuesOf(saved));
      setJustSaved(true);
    } catch (err) {
      setSubmitError(err);
      setBanner(applyApiError(err, form.setError, FIELDS));
    }
  });

  return (
    <form onSubmit={(e) => void onSubmit(e)} noValidate>
      <FieldGroup>
        <FormErrorBanner message={banner} />

        <Field data-invalid={errors.businessName !== undefined}>
          <FieldLabel htmlFor="businessName">Business name</FieldLabel>
          <Input
            id="businessName"
            autoComplete="organization"
            aria-invalid={errors.businessName !== undefined}
            {...form.register('businessName')}
          />
          <FieldDescription>Printed on receipts and shown on the payment page.</FieldDescription>
          <FieldError errors={[errors.businessName]} />
        </Field>

        <Field data-invalid={errors.businessAddress !== undefined}>
          <FieldLabel htmlFor="businessAddress">Business address</FieldLabel>
          <Textarea
            id="businessAddress"
            rows={3}
            aria-invalid={errors.businessAddress !== undefined}
            {...form.register('businessAddress')}
          />
          <FieldError errors={[errors.businessAddress]} />
        </Field>

        <Field data-invalid={errors.invoiceGenerationDay !== undefined}>
          <FieldLabel htmlFor="invoiceGenerationDay">Rent invoices are issued on day</FieldLabel>
          <NativeSelect
            id="invoiceGenerationDay"
            aria-invalid={errors.invoiceGenerationDay !== undefined}
            // valueAsNumber: a <select>'s value is text ("5"); the form and the API want 5.
            // deps: changing this day checks the due day again, whose message names both.
            {...form.register('invoiceGenerationDay', {
              valueAsNumber: true,
              deps: ['invoiceDueDay'],
            })}
          >
            {DAYS.map((day) => (
              <NativeSelectOption key={day} value={day}>
                {day}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldError errors={[errors.invoiceGenerationDay]} />
        </Field>

        <Field data-invalid={errors.invoiceDueDay !== undefined}>
          <FieldLabel htmlFor="invoiceDueDay">Rent is due on day</FieldLabel>
          <NativeSelect
            id="invoiceDueDay"
            aria-invalid={errors.invoiceDueDay !== undefined}
            {...form.register('invoiceDueDay', { valueAsNumber: true })}
          >
            {DAYS.map((day) => (
              <NativeSelectOption key={day} value={day}>
                {day}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription>
            Days 1 to 28, so every month has them. A change applies to invoices issued from now on;
            invoices already issued keep their due dates.
          </FieldDescription>
          <FieldError errors={[errors.invoiceDueDay]} />
        </Field>

        <Field data-invalid={errors.timezone !== undefined}>
          <FieldLabel htmlFor="timezone">Time zone</FieldLabel>
          <Input
            id="timezone"
            list="time-zones"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={errors.timezone !== undefined}
            {...form.register('timezone')}
          />
          <datalist id="time-zones">
            {TIME_ZONES.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
          <FieldDescription>
            Decides which day is "today" for billing and payments, and the time shown on every
            screen.
          </FieldDescription>
          <FieldError errors={[errors.timezone]} />
        </Field>

        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton
            pending={isSubmitting}
            pendingText="Saving…"
            waitSeconds={waitSeconds}
            disabled={!isDirty}
          >
            Save changes
          </SubmitButton>
          {justSaved && !isDirty && (
            <p role="status" className="text-sm text-muted-foreground">
              Saved.
            </p>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Last changed {formatDateTime(settings.updatedAt, settings.timezone)}.
        </p>
      </FieldGroup>
    </form>
  );
}
