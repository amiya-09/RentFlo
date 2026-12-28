import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/forms';
import { saveFile } from '@/lib/saveFile';
import { useRetryAfter } from '@/lib/useRetryAfter';

// Fetches a PDF and saves it under `name`. A plain link can't: the request needs the access
// token. It says why when it didn't work, and counts down when the API says to wait.
export function DownloadButton({
  children,
  fetchFile,
  name,
}: {
  children: string;
  fetchFile: () => Promise<Blob>;
  name: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const waitSeconds = useRetryAfter(error);

  async function download() {
    setBusy(true);
    setError(null);
    try {
      saveFile(await fetchFile(), name);
    } catch (err) {
      setError(err);
    }
    setBusy(false);
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy || waitSeconds > 0}
        onClick={() => void download()}
      >
        {waitSeconds > 0 ? `Try again in ${waitSeconds} s` : busy ? 'Preparing…' : children}
      </Button>
      {error !== null && (
        <span role="alert" className="text-sm text-destructive">
          Couldn't download it. {errorText(error)}
        </span>
      )}
    </span>
  );
}
