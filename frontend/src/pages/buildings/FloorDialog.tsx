import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useCreateFloor, useUpdateFloor, type Floor, type FloorChanges } from '@/api/property';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { SubmitButton } from '@/components/SubmitButton';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ApiError } from '@/lib/api';
import { applyApiError } from '@/lib/forms';
import { useRetryAfter } from '@/lib/useRetryAfter';
import { floorName } from './names';

const NUMBER_RANGE = 'Use a number from -5 to 200.';

// The backend's rules (floors.schemas.ts). An empty number input gives NaN (valueAsNumber),
// which z.number() refuses as "not a number": `error` words that case.
const floorSchema = z.object({
  number: z
    .number({ error: 'Enter the floor number: 0 for the ground floor, -1 for a basement.' })
    .int('Use a whole number.')
    .min(-5, NUMBER_RANGE)
    .max(200, NUMBER_RANGE),
  label: z.string().trim().max(50, 'At most 50 characters.'), // '' = none
});

type FloorValues = z.infer<typeof floorSchema>;
const FLOOR_FIELDS = ['number', 'label'] as const;

// Adding a floor (`floor` null) or editing one. The parent renders it only while it's open,
// so each opening is a new form starting from `floor` (useForm reads its defaults once).
export function FloorDialog({
  buildingId,
  floor,
  suggestedNumber,
  onClose,
}: {
  buildingId: string;
  floor: Floor | null;
  suggestedNumber: number; // for a new floor: one above the highest
  onClose: () => void;
}) {
  const create = useCreateFloor(buildingId);
  const update = useUpdateFloor();
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const waitSeconds = useRetryAfter(submitError);

  const form = useForm<FloorValues>({
    resolver: zodResolver(floorSchema),
    defaultValues:
      floor === null
        ? { number: suggestedNumber, label: '' }
        : { number: floor.number, label: floor.label ?? '' },
  });
  const { errors, dirtyFields, isDirty, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    setSubmitError(null);
    setBanner(null);
    try {
      if (floor === null) {
        await create.mutateAsync(values.label === '' ? { number: values.number } : values);
      } else {
        const changes: FloorChanges = {};
        if (dirtyFields.number === true) {
          changes.number = values.number;
        }
        if (dirtyFields.label === true) {
          changes.label = values.label === '' ? null : values.label; // null clears it
        }
        await update.mutateAsync({ id: floor.id, changes });
      }
      onClose();
    } catch (err) {
      setSubmitError(err);
      // The number is taken (perhaps by an archived floor): a 409 without `details`, but
      // about one field, so it goes under that field rather than in the banner.
      if (err instanceof ApiError && err.code === 'FLOOR_NUMBER_TAKEN') {
        form.setError('number', { type: 'server', message: err.message });
      } else {
        setBanner(applyApiError(err, form.setError, FLOOR_FIELDS));
      }
    }
  });

  return (
    <Dialog
      open
      // Not while saving: the answer must not arrive at a dialog nobody sees.
      onOpenChange={(open) => {
        if (!open && !isSubmitting) {
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{floor === null ? 'Add a floor' : `Edit ${floorName(floor)}`}</DialogTitle>
          <DialogDescription>
            Floors are numbered: 0 for the ground floor, 1 above it, -1 for a basement.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void onSubmit(e)} noValidate>
          <FieldGroup>
            <FormErrorBanner message={banner} />
            <Field data-invalid={errors.number !== undefined}>
              <FieldLabel htmlFor="floor-number">Floor number</FieldLabel>
              <Input
                id="floor-number"
                type="number"
                step={1}
                aria-invalid={errors.number !== undefined}
                {...form.register('number', { valueAsNumber: true })}
              />
              <FieldError errors={[errors.number]} />
            </Field>
            <Field data-invalid={errors.label !== undefined}>
              <FieldLabel htmlFor="floor-label">Name (optional)</FieldLabel>
              <Input
                id="floor-label"
                autoComplete="off"
                aria-invalid={errors.label !== undefined}
                {...form.register('label')}
              />
              <FieldDescription>Such as Ground, Basement or Terrace.</FieldDescription>
              <FieldError errors={[errors.label]} />
            </Field>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={isSubmitting} onClick={onClose}>
                Cancel
              </Button>
              <SubmitButton
                pending={isSubmitting}
                pendingText="Saving…"
                waitSeconds={waitSeconds}
                disabled={floor !== null && !isDirty}
              >
                {floor === null ? 'Add floor' : 'Save changes'}
              </SubmitButton>
            </DialogFooter>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}
