import type { Checkout, CheckoutProof } from '@/api/myPayments';

// Razorpay's window (their "Standard Checkout"). Their script runs with our page's rights: while
// it's loaded it could read what's on the page and send requests as the tenant. So it's kept to one
// screen: added only when somebody presses Pay, never in index.html, and gone after a full page
// load when they leave (PaymentConfirmation.tsx).
//
// The Content-Security-Policy (deploy/Caddyfile) names what it may load. If the policy blocks any
// of it, nobody pays: a window that only half works could take money and not tell us.

const SRC = 'https://checkout.razorpay.com/v1/checkout.js'; // the only address they document
export const SCRIPT_WAIT_MS = 15_000;
// The script opens its own frame as soon as it runs, and the browser reports a block a moment
// later. Waiting for that means it's noticed before our server makes an order.
export const SETTLE_MS = 300;

// The part of their script we use (their docs, "Standard Checkout").
interface RazorpayOptions {
  key: string;
  order_id: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  prefill: { name: string; email: string; contact?: string };
  timeout: number;
  remember_customer: boolean;
  handler: (response: { razorpay_payment_id: string; razorpay_signature: string }) => void;
  modal: { ondismiss: () => void; confirm_close: boolean };
}

interface RazorpayCheckout {
  open: () => void;
  close: () => void;
  on: (
    event: 'payment.failed',
    handler: (response: { error?: { description?: string } }) => void,
  ) => void;
}

type RazorpayConstructor = new (options: RazorpayOptions) => RazorpayCheckout;

// `declare global` adds to the browser's own Window type: their script puts its class there.
declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

// Didn't load: offline, an ad blocker, or no answer in time.
export class ScriptNotLoadedError extends Error {}

// Our own Content-Security-Policy refused something of Razorpay's. `what`: the rule and the
// address, for whoever has to fix the policy.
export class ScriptBlockedError extends Error {
  readonly what: string;
  constructor(what: string) {
    super(`Blocked by the page's security policy: ${what}`);
    this.what = what;
  }
}

// ── What the policy refused ──

let blocked: string | null = null;
const blockListeners = new Set<(what: string) => void>();

const isRazorpay = (address: string) =>
  /^https:\/\/([a-z0-9-]+\.)*razorpay\.com([/:]|$)/i.test(address);

function onViolation(event: SecurityPolicyViolationEvent) {
  const { blockedURI, sourceFile, effectiveDirective } = event;
  // Their address, or something their script tried. Not a browser extension's.
  if (blocked !== null || !(isRazorpay(blockedURI) || isRazorpay(sourceFile))) {
    return;
  }
  blocked = `${effectiveDirective}: ${blockedURI.replace(/[?#].*$/, '')}`;
  for (const listener of blockListeners) {
    listener(blocked);
  }
}

// ── Loading ──

let loading: Promise<RazorpayConstructor> | null = null;
let addedOn: string | null = null;

// The page the script was added on, or null while there is none in memory.
export function scriptAddedOn(): string | null {
  return addedOn;
}

// Forgets a load that didn't work, so the next try starts clean. `ran`: the script may have run, or
// still will (only slow). Then it stays noted: nothing but a page load takes it out of memory.
function forgetLoad(ran: boolean): void {
  document.querySelector(`script[src="${SRC}"]`)?.remove();
  loading = null;
  blocked = null;
  if (!ran) {
    addedOn = null;
  }
}

// For tests, where it stands in for the page load that really clears all this.
export function forgetRazorpay(): void {
  forgetLoad(false);
  blockListeners.clear();
  delete window.Razorpay;
}

// Loads it once. Throws ScriptBlockedError or ScriptNotLoadedError; in both cases nothing has been
// started anywhere.
export async function loadRazorpay(path: string): Promise<RazorpayConstructor> {
  loading ??= load(path);
  const Razorpay = await loading;
  if (blocked !== null) {
    throw new ScriptBlockedError(blocked);
  }
  return Razorpay;
}

async function load(path: string): Promise<RazorpayConstructor> {
  // Added again on a second try, which does nothing: the same function is only kept once.
  document.addEventListener('securitypolicyviolation', onViolation);
  addedOn = path;
  const script = document.createElement('script');
  script.src = SRC;
  const result = await new Promise<'loaded' | 'refused' | 'slow'>((resolve) => {
    script.onload = () => resolve('loaded');
    script.onerror = () => resolve('refused');
    setTimeout(() => resolve('slow'), SCRIPT_WAIT_MS);
    document.head.append(script);
  });
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  if (result === 'loaded' && window.Razorpay !== undefined) {
    return window.Razorpay;
  }
  const what = blocked;
  forgetLoad(result !== 'refused');
  throw what === null ? new ScriptNotLoadedError() : new ScriptBlockedError(what);
}

// ── The window ──

// How the window ended. `closed` or `blocked` comes once. `paid` can also come after one of them: a
// payment approved in the last second still counts.
interface WindowEnds {
  paid: (proof: CheckoutProof) => void;
  // `reason`: why the last try in it was declined, in Razorpay's words. `stuck`: it was told to
  // close and is still over the page.
  closed: (reason: string | null, stuck: boolean) => void;
  // The policy refused something while it was open.
  blocked: (what: string) => void;
}

// A moment after Razorpay's own time limit, for the case that their window doesn't close itself.
const GRACE_MS = 5_000;
const CLOSING_MS = 1_000; // they fade it out

export function openRazorpay(
  Razorpay: RazorpayConstructor,
  checkout: Checkout,
  ends: WindowEnds,
): void {
  let lastReason: string | null = null;
  let ended = false;
  // True for the first ending only.
  const end = () => {
    const first = !ended;
    ended = true;
    clearTimeout(timer);
    blockListeners.delete(onBlocked);
    return first;
  };
  const onBlocked = (what: string) => {
    if (end()) {
      ends.blocked(what);
    }
  };

  const { payer } = checkout;
  const checkoutWindow = new Razorpay({
    key: checkout.keyId,
    order_id: checkout.orderId,
    amount: checkout.amountPaise,
    currency: checkout.currency,
    name: checkout.businessName,
    description: checkout.invoiceNumber,
    prefill: {
      name: payer.name,
      email: payer.email,
      ...(payer.phone === null ? {} : { contact: payer.phone }),
    },
    timeout: checkout.timeoutSeconds,
    remember_customer: false, // no "save this card"
    handler: ({ razorpay_payment_id, razorpay_signature }) => {
      end();
      ends.paid({
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
      });
    },
    modal: {
      ondismiss: () => {
        if (end()) {
          ends.closed(lastReason, false);
        }
      },
      confirm_close: true, // closing asks first
    },
  });
  // Not the end: their window says so itself and lets them try again.
  checkoutWindow.on('payment.failed', ({ error }) => {
    lastReason = error?.description ?? null;
  });
  const timer = setTimeout(
    () => {
      if (end()) {
        checkoutWindow.close();
        setTimeout(() => ends.closed(lastReason, overlayLeft()), CLOSING_MS);
      }
    },
    checkout.timeoutSeconds * 1000 + GRACE_MS,
  );
  blockListeners.add(onBlocked);
  checkoutWindow.open();
}

// Their overlay lies over the whole page. When the frame inside it is broken, closing doesn't take
// it away, and nothing under it can be read or clicked.
function overlayLeft(): boolean {
  const overlay = document.querySelector<HTMLElement>('.razorpay-container');
  return overlay !== null && overlay.style.display !== 'none';
}
