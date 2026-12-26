import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_STATUSES,
  DEPOSIT_STATUSES,
  INVOICE_STATUSES,
  LEASE_STATUSES,
  PAYMENT_STATUSES,
  RAZORPAY_REFUND_STATES,
} from '@/api/statuses';
import { StatusBadge } from './StatusBadge';
import type { StatusOf } from './statusLabels';

describe('StatusBadge', () => {
  it.each<[StatusOf, string]>([
    [{ kind: 'lease', status: 'NOTICE' }, 'On notice'],
    [{ kind: 'invoice', status: 'PARTIALLY_PAID' }, 'Part paid'],
    [{ kind: 'invoice', status: 'ISSUED' }, 'Unpaid'],
    // The same value, a different meaning: the kind decides the word.
    [{ kind: 'payment', status: 'PENDING' }, 'Awaiting payment'],
    [{ kind: 'deposit', status: 'PENDING' }, 'Not fully collected'],
    [{ kind: 'refund', status: 'PENDING' }, 'With Razorpay'],
    [{ kind: 'deposit', status: 'IN_SETTLEMENT' }, 'Being settled'],
  ])('%j reads "%s"', (props, label) => {
    render(<StatusBadge {...props} />);
    expect(screen.getByText(label)).toBeVisible();
  });

  it('has a word for every status the API sends', () => {
    const all: StatusOf[] = [
      ...LEASE_STATUSES.map((status) => ({ kind: 'lease', status }) as const),
      ...INVOICE_STATUSES.map((status) => ({ kind: 'invoice', status }) as const),
      ...PAYMENT_STATUSES.map((status) => ({ kind: 'payment', status }) as const),
      ...DEPOSIT_STATUSES.map((status) => ({ kind: 'deposit', status }) as const),
      ...RAZORPAY_REFUND_STATES.map((status) => ({ kind: 'refund', status }) as const),
      ...ACCOUNT_STATUSES.map((status) => ({ kind: 'account', status }) as const),
    ];
    for (const props of all) {
      const { container, unmount } = render(<StatusBadge {...props} />);
      expect(container.textContent).toMatch(/^[A-Z][a-z]/); // a word, not 'SUCCEEDED'
      unmount();
    }
  });

  it('a failure is red', () => {
    render(<StatusBadge kind="payment" status="FAILED" />);
    expect(screen.getByText('Failed')).toHaveClass('text-destructive');
  });
});
