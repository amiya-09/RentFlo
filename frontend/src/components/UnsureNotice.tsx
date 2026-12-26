import type { ReactNode } from 'react';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { Button } from '@/components/ui/button';

// After no answer to a write that has no requestId (a charge, a credit note): sending it again
// could make a second one, so the form's button stays off until the Owner has looked. The link
// opens a new tab, which keeps what was typed here.
export function UnsureNotice({
  look,
  lookLabel,
  onNotThere,
  children,
}: {
  look: string;
  lookLabel: string;
  onNotThere: () => void;
  children: ReactNode;
}) {
  return (
    <FormErrorBanner message="We couldn't tell if that was saved.">
      <p className="text-sm">{children}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <ButtonLink to={look} target="_blank" variant="outline" size="sm">
          {lookLabel}
        </ButtonLink>
        <Button type="button" variant="outline" size="sm" onClick={onNotThere}>
          It isn't there: let me send it again
        </Button>
      </div>
    </FormErrorBanner>
  );
}
