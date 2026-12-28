import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from '@/lib/api';
import { FormErrorBanner } from './FormErrorBanner';
import { WarningsNotice } from './WarningsNotice';
import { WriteRefusal } from './WriteRefusal';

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

  it("a warning that asks for something has a button for it, on the lease it's about", () => {
    const { rerender } = render(<WarningsNotice warnings={[]} />, { wrapper: MemoryRouter });
    const hrefs = () => screen.queryAllByRole('link').map((a) => a.getAttribute('href'));
    const warnings = [
      { code: 'UNBILLED_MONTHS', message: 'a', leaseId: 'old' },
      { code: 'BACKDATED_START', message: 'b' },
      { code: 'MONTH_BILLED_SHORT', message: 'c' },
      { code: 'RENT_MONTH_WAIVED', message: 'd' },
      { code: 'FLAT_OCCUPIED', message: 'e' },
    ] as const;
    rerender(<WarningsNotice warnings={warnings} leaseId="new" />);
    expect(hrefs()).toEqual([
      '/leases/old/rent',
      '/leases/new/rent',
      '/leases/new/charge',
      '/leases/new/charge',
    ]);
    rerender(<WarningsNotice warnings={warnings.slice(1)} />); // no lease to go to
    expect(hrefs()).toEqual([]);
  });
});

describe('WriteRefusal', () => {
  const show = (error: unknown) =>
    render(<WriteRefusal error={error} message="The server's words" unsure="Couldn't tell" />);

  it.each(['GATEWAY_BUSY', 'GATEWAY_ERROR'])('%s is "try again later", never a failure', (code) => {
    show(new ApiError(code === 'GATEWAY_BUSY' ? 503 : 502, 'Nothing changed.', code));
    expect(screen.getByRole('status')).toHaveTextContent('Try again laterNothing changed.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText("Couldn't tell")).not.toBeInTheDocument();
  });

  it.each([new NetworkError(null), new ApiError(500, 'Oops'), new ApiError(502, 'A proxy')])(
    'no clear answer (%s): it may have happened',
    (error) => {
      show(error);
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't tell");
    },
  );

  it('our own server was busy: certain that nothing was saved, so "try again later" too', () => {
    show(new ApiError(503, 'Nothing was changed.', 'SERVER_BUSY'));
    expect(screen.getByRole('status')).toHaveTextContent('Try again laterNothing was changed.');
    expect(screen.queryByText("Couldn't tell")).not.toBeInTheDocument();
  });

  it('a refusal in its own words, and nothing without an error', () => {
    show(new ApiError(409, 'x', 'INVALID_STATUS'));
    expect(screen.getByRole('alert')).toHaveTextContent("The server's words");
  });
});
