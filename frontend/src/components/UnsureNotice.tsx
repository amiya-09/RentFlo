import type { ReactNode } from 'react';
import { ButtonLink } from '@/components/ButtonLink';
import { FormErrorBanner } from '@/components/FormErrorBanner';
import { Button } from '@/components/ui/button';

// After an unknown answer to a write that is sent once (useSentOnce): the details are locked, and
// there are two ways on. Send the same again, which is safe, or look, and say that it isn't there.
// The link opens a new tab, which keeps what was typed here.
export function UnsureNotice({
  look,
  lookLabel,
  onNotThere,
  busy,
  children,
}: {
  look: string;
  lookLabel: string;
  onNotThere: () => void;
  busy: boolean; // it's being sent again right now
  children: ReactNode;
}) {
  return (
    <FormErrorBanner message="We couldn't tell if that was saved.">
      <p className="text-sm">{children}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <ButtonLink to={look} target="_blank" variant="outline" size="sm">
          {lookLabel}
        </ButtonLink>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onNotThere}>
          It isn't there: let me change it
        </Button>
      </div>
    </FormErrorBanner>
  );
}
