import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { ConfirmDialog } from './ConfirmDialog';

// A page with one button that asks first, as a screen will use it.
function ArchivePage({ onConfirm }: { onConfirm: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Archive</Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Archive Sunrise Apartments?"
        description="Its floors and flats are archived with it."
        confirmLabel="Archive building"
        pendingLabel="Archiving…"
        destructive
        onConfirm={onConfirm}
      />
    </>
  );
}

function setup(onConfirm: () => Promise<unknown>) {
  const user = userEvent.setup();
  render(<ArchivePage onConfirm={onConfirm} />);
  return { user, open: () => user.click(screen.getByRole('button', { name: 'Archive' })) };
}

const dialog = () => screen.queryByRole('alertdialog');

describe('ConfirmDialog', () => {
  it('asks first; Cancel closes it without doing anything', async () => {
    const onConfirm = vi.fn(() => Promise.resolve());
    const { user, open } = setup(onConfirm);

    await open();
    expect(screen.getByRole('alertdialog', { name: 'Archive Sunrise Apartments?' })).toBeVisible();
    expect(screen.getByText('Its floors and flats are archived with it.')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('confirming runs the action once and closes when it worked', async () => {
    const onConfirm = vi.fn(() => Promise.resolve());
    const { user, open } = setup(onConfirm);

    await open();
    await user.click(screen.getByRole('button', { name: 'Archive building' }));

    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('while the request is out: both buttons are disabled and Escape does not close it', async () => {
    let finish: () => void = () => undefined;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { user, open } = setup(onConfirm);

    await open();
    await user.click(screen.getByRole('button', { name: 'Archive building' }));

    expect(screen.getByRole('button', { name: 'Archiving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(dialog()).toBeInTheDocument();
    expect(onConfirm).toHaveBeenCalledTimes(1);

    finish();
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
  });

  it('a refusal keeps it open with the reason; the next opening starts clean', async () => {
    const onConfirm = vi.fn(() =>
      Promise.reject(
        new ApiError(
          409,
          'Flat 101 has an active lease, so it can’t be archived.',
          'ARCHIVE_BLOCKED',
        ),
      ),
    );
    const { user, open } = setup(onConfirm);

    await open();
    await user.click(screen.getByRole('button', { name: 'Archive building' }));

    expect(
      await screen.findByText('Flat 101 has an active lease, so it can’t be archived.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Archive building' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    await open();
    expect(screen.queryByText(/active lease/)).not.toBeInTheDocument();
  });

  it('429: the confirm button counts down instead of sending again', async () => {
    const onConfirm = vi.fn(() =>
      Promise.reject(
        new ApiError(429, 'Too many requests. Try again in a minute.', 'RATE_LIMITED', [], 30),
      ),
    );
    const { user, open } = setup(onConfirm);

    await open();
    await user.click(screen.getByRole('button', { name: 'Archive building' }));

    expect(await screen.findByRole('button', { name: 'Try again in 30 s' })).toBeDisabled();
  });

  it('errorAction: its button shows under the refusal it is for, and only then', async () => {
    const user = userEvent.setup();
    const onConfirm = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new ApiError(409, 'It has history.', 'DELETE_BLOCKED'))
      .mockRejectedValueOnce(new ApiError(409, 'Already gone.', 'NOT_FOUND'));
    render(
      <ConfirmDialog
        open
        onOpenChange={() => undefined}
        title="Delete Sunrise Apartments?"
        description="For good."
        confirmLabel="Delete building"
        destructive
        onConfirm={onConfirm}
        errorAction={(error) =>
          error instanceof ApiError && error.code === 'DELETE_BLOCKED' ? (
            <Button>Archive instead</Button>
          ) : null
        }
      />,
    );
    expect(screen.queryByRole('button', { name: 'Archive instead' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Delete building' }));
    expect(await screen.findByRole('button', { name: 'Archive instead' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Delete building' }));
    expect(await screen.findByText('Already gone.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Archive instead' })).not.toBeInTheDocument();
  });
});
