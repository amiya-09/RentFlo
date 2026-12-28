import { fetchMyReceipt, type MyPayment } from '@/api/myPayments';
import { DownloadButton } from '@/components/DownloadButton';

// Shows nothing for a payment without a receipt: one that hasn't arrived, or money that only moved
// from credit or the deposit. An undone one keeps its receipt, with "reversed" across the page.
export function ReceiptButton({
  payment,
}: {
  payment: Pick<MyPayment, 'id' | 'status' | 'receiptNumber'>;
}) {
  const { id, status, receiptNumber } = payment;
  if (receiptNumber === null) {
    return null;
  }
  const undone = status === 'REVERSED' || status === 'REFUNDED';
  return (
    <DownloadButton fetchFile={() => fetchMyReceipt(id)} name={`${receiptNumber}.pdf`}>
      {undone ? 'Download receipt (reversed)' : 'Download receipt'}
    </DownloadButton>
  );
}
