import { createContext, useContext } from 'react';
import type { ConfirmResult, ConfirmStage, PaidInWindow } from './confirmPayment';

// A payment made in Razorpay's window, from then until our server is certain about it. Kept above
// the pages (PaymentConfirmation.tsx), so that going to another page doesn't stop the asking.
export type Confirmation =
  | { phase: 'asking'; paid: PaidInWindow; stage: ConfirmStage }
  | { phase: 'done'; paid: PaidInWindow; result: ConfirmResult };

export interface PaymentConfirmation {
  confirmation: Confirmation | null;
  confirm: (paid: PaidInWindow) => void;
  dismiss: () => void; // the result was read
}

export const PaymentConfirmationContext = createContext<PaymentConfirmation>({
  confirmation: null,
  confirm: () => undefined,
  dismiss: () => undefined,
});

export function usePaymentConfirmation(): PaymentConfirmation {
  return useContext(PaymentConfirmationContext);
}

export const payPath = (invoiceId: string) => `/my/invoices/${invoiceId}/pay`;
