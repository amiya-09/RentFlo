import type { ConfirmResult, ConfirmStage } from '@/lib/confirmPayment';
import { formatPaise } from '@/lib/money';

// Every sentence of the payment screen, in one place (the table in ARCHITECTURE §8 "Paying").
// The rules: never "failed" unless it's certain, never "you haven't been charged" unless it's
// certain, and every unclear state says what to do and whether paying again is safe.

export interface PayMessage {
  title: string;
  text: string;
}

// How a problem looks: 'bad' only where trying again won't help.
export const PROBLEM_TONE: Record<PayProblem['kind'], 'good' | 'wait' | 'bad'> = {
  NOT_LOADED: 'wait',
  BLOCKED: 'bad',
  BLOCKED_OPEN: 'bad',
  NOT_A_TEST_KEY: 'bad',
  UNSURE: 'wait',
  CLOSED: 'wait',
  NEEDS_CHECK_FIRST: 'wait',
  LATER: 'wait',
  ARRIVED: 'good',
  REFUSED: 'wait',
};

// What came of a try in this page. `text`: the API's own words.
export type PayProblem =
  | { kind: 'NOT_LOADED' }
  | { kind: 'BLOCKED'; what: string } // before the window opened
  | { kind: 'BLOCKED_OPEN'; what: string } // while it was open
  | { kind: 'NOT_A_TEST_KEY' }
  | { kind: 'UNSURE' }
  | { kind: 'CLOSED'; reason: string | null }
  | { kind: 'NEEDS_CHECK_FIRST'; text: string }
  | { kind: 'LATER'; text: string } // Razorpay or our server is busy: nothing happened
  | { kind: 'ARRIVED'; text: string } // an earlier payment of theirs, just now
  | { kind: 'REFUSED'; text: string };

// Texts of a refusal come from the API as they are, under a short title of ours.
export function problemMessage(problem: PayProblem): PayMessage {
  switch (problem.kind) {
    case 'NOT_LOADED':
      return {
        title:
          "Razorpay's payment window couldn't be loaded, so nothing was started and you haven't been charged.",
        text: 'Check your connection or switch off your ad blocker for this page, then try again.',
      };
    case 'BLOCKED':
      return {
        title:
          "This page's security settings blocked Razorpay's payment window, so it wasn't opened and you haven't been charged.",
        text: `Trying again won't help. Please tell the Owner. (Blocked: ${problem.what})`,
      };
    case 'BLOCKED_OPEN':
      return {
        title: "This page's security settings blocked part of Razorpay's window, so we closed it.",
        text: `If you had already approved a payment, don't pay again: it shows here by itself, usually within 30 minutes. If you hadn't, you haven't been charged. Please tell the Owner. (Blocked: ${problem.what})`,
      };
    case 'NOT_A_TEST_KEY':
      return {
        title: "The payment window wasn't opened and you haven't been charged.",
        text: "This app takes test payments only, and its Razorpay key isn't a test key. Please tell the Owner.",
      };
    case 'UNSURE':
      return {
        title: "We couldn't tell whether the payment was started.",
        text: "No payment window opened, so this try can't have charged you. Press Pay again: it continues the same payment, not a second one.",
      };
    case 'CLOSED':
      return problem.reason === null
        ? {
            title: 'The payment window was closed. No payment has reached us yet.',
            text: "If you did pay, don't pay again: it shows here by itself, usually within 30 minutes. If you didn't, continue paying.",
          }
        : {
            title: `Razorpay says: ${sentence(problem.reason)} No payment has reached us.`,
            text: "You can continue paying. If your account was charged all the same, don't pay again: it will show here.",
          };
    case 'NEEDS_CHECK_FIRST':
      return { title: 'Before you pay', text: problem.text };
    case 'LATER':
      return { title: 'Try again later', text: problem.text };
    case 'ARRIVED':
      return { title: 'Your earlier payment has arrived', text: problem.text };
    case 'REFUSED':
      return { title: 'Nothing new was started', text: problem.text };
  }
}

export function stageMessage(stage: ConfirmStage): PayMessage {
  return stage === 'CONFIRMING'
    ? {
        title: "We're confirming your payment. Don't pay again.",
        text: 'This can take a few minutes. It carries on if you go to another page here.',
      }
    : {
        title: "Razorpay says you've paid. We couldn't confirm it yet. Don't pay again.",
        text: 'We keep asking by ourselves.',
      };
}

export function resultMessage(result: ConfirmResult): PayMessage {
  switch (result.kind) {
    case 'PAID': {
      const { amountPaise, creditedPaise, receiptNumber } = result.payment;
      return {
        title: `${formatPaise(amountPaise)} received.`,
        text: [
          ...(receiptNumber === null ? [] : [`Receipt ${receiptNumber}.`]),
          ...(creditedPaise === 0
            ? []
            : [`${formatPaise(creditedPaise)} was more than was still due and is kept as credit.`]),
        ].join(' '),
      };
    }
    case 'NEEDS_CHECK':
      return {
        title: 'Your payment reached Razorpay but needs a check by the Owner.',
        text: "Please don't pay again; they will contact you.",
      };
    case 'NOT_COMPLETED':
      return {
        title:
          result.reason === null
            ? "This payment wasn't completed."
            : `This payment wasn't completed: ${sentence(result.reason)}`,
        text: "If your account was charged, don't pay again: it will still show here when it arrives.",
      };
    case 'REFUSED':
      return { title: "Your payment isn't confirmed", text: result.text };
  }
}

// The same as one text, for the page they've gone on to meanwhile.
export function resultNotice(invoiceNumber: string, result: ConfirmResult): string {
  const { title, text } = resultMessage(result);
  return `${invoiceNumber}: ${title} ${text}`.trim();
}

const sentence = (text: string) => text.trim().replace(/\.?$/, '.');

// Handed over in the browser's history when the page has to be loaded again to get rid of a broken
// window, so the message is still there afterwards. Checked, as anything read from there.
export function problemFrom(state: unknown): PayProblem | null {
  if (typeof state !== 'object' || state === null || !('payProblem' in state)) {
    return null;
  }
  const { payProblem } = state;
  if (typeof payProblem !== 'object' || payProblem === null || !('kind' in payProblem)) {
    return null;
  }
  if (payProblem.kind === 'CLOSED') {
    const reason = 'reason' in payProblem ? payProblem.reason : null;
    return { kind: 'CLOSED', reason: typeof reason === 'string' ? reason : null };
  }
  if (payProblem.kind === 'BLOCKED_OPEN' && 'what' in payProblem) {
    return { kind: 'BLOCKED_OPEN', what: String(payProblem.what) };
  }
  return null;
}
