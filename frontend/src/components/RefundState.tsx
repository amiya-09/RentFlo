import type { RazorpayRefundInfo, RefundKind } from '@/api/refunds';
import { StatusBadge } from '@/components/StatusBadge';
import { stateText } from '@/pages/refunds/refundText';

// Where a refund through Razorpay stands: requested, pending, processed or failed, and what that
// means for the money. The id is what the Owner searches for in Razorpay's dashboard.
export function RefundState({ refund, kind }: { refund: RazorpayRefundInfo; kind: RefundKind }) {
  return (
    <div className="space-y-1 text-sm">
      <p>
        Refund: <StatusBadge kind="refund" status={refund.state} />
      </p>
      <p className="text-muted-foreground">{stateText(refund, kind)}</p>
      {refund.razorpayRefundId !== null && (
        <p className="font-mono text-xs text-muted-foreground">{refund.razorpayRefundId}</p>
      )}
    </div>
  );
}
