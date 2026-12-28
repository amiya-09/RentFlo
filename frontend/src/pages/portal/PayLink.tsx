import type { MyInvoice } from '@/api/myInvoices';
import { ButtonLink } from '@/components/ButtonLink';
import { payPath, usePaymentConfirmation } from '@/lib/paymentConfirmation';

// To the payment screen, where the invoice can be paid online. Gone while a payment is being
// confirmed: nobody should start another one then.
export function PayLink({
  invoice,
  carryOn = false,
}: {
  invoice: Pick<MyInvoice, 'id' | 'number' | 'canPay'>;
  carryOn?: boolean; // they started a payment and it isn't finished
}) {
  const { confirmation } = usePaymentConfirmation();
  if (!invoice.canPay || confirmation?.phase === 'asking') {
    return null;
  }
  const label = carryOn ? 'Continue paying' : 'Pay';
  return (
    // The number, for a screen reader that lists the links of a page: "Pay" five times says nothing.
    <ButtonLink to={payPath(invoice.id)} aria-label={`${label} ${invoice.number}`}>
      {label}
    </ButtonLink>
  );
}
