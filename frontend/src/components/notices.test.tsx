import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FormErrorBanner } from './FormErrorBanner';
import { WarningsNotice } from './WarningsNotice';

describe('FormErrorBanner', () => {
  it('shows nothing without a message', () => {
    const { container } = render(<FormErrorBanner message={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the message as an alert', () => {
    render(<FormErrorBanner message="This building is archived." />);
    expect(screen.getByRole('alert')).toHaveTextContent('This building is archived.');
  });
});

describe('WarningsNotice', () => {
  it('shows nothing when there are no warnings', () => {
    const { container } = render(<WarningsNotice warnings={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists each warning as the server wrote it, politely (status, not alert)', () => {
    render(
      <WarningsNotice
        warnings={[
          { code: 'UNBILLED_MONTHS', message: 'November 2026 was never billed.' },
          { code: 'MOVE_OUT_DIFFERS_FROM_NOTICE', message: 'The notice said 30 Nov 2026.' },
        ]}
      />,
    );

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent('Please note');
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'November 2026 was never billed.',
      'The notice said 30 Nov 2026.',
    ]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('stays until dismissed', async () => {
    const onDismiss = vi.fn();
    render(
      <WarningsNotice
        warnings={[{ code: 'FLAT_OCCUPIED', message: 'Flat 101 already has a lease.' }]}
        onDismiss={onDismiss}
      />,
    );

    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
