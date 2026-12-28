import { vi } from 'vitest';
import type { Checkout } from '@/api/myPayments';
import { forgetRazorpay } from '@/lib/razorpayScript';
import { MY_PAYMENT_ID } from './portalFixtures';

// Razorpay's window, for tests: jsdom runs no script it's given an address of, so this answers for
// the <script> element and keeps what the page asked the window for.
//
//   const razorpay = fakeRazorpay();            // or fakeRazorpay({ script: 'refused' })
//   …press Pay…
//   act(() => razorpay.window().handler({ razorpay_payment_id: 'pay_1', … }));

type Script = 'loads' | 'refused' | 'silent';
type Constructor = NonNullable<Window['Razorpay']>;
type Options = ConstructorParameters<Constructor>[0];

export function fakeRazorpay({ script = 'loads' as Script } = {}) {
  forgetRazorpay();
  const windows: Options[] = [];
  const scripts: string[] = [];
  const open = vi.fn();
  const close = vi.fn();
  let declined: ((response: { error?: { description?: string } }) => void) | undefined;
  const control = { script };

  class FakeRazorpay {
    open = open;
    close = close;
    constructor(options: Options) {
      windows.push(options);
    }
    on(_event: 'payment.failed', handler: NonNullable<typeof declined>) {
      declined = handler;
    }
  }

  vi.spyOn(document.head, 'append').mockImplementation((...nodes) => {
    const [node] = nodes;
    if (!(node instanceof HTMLScriptElement)) {
      throw new Error('fakeRazorpay: only a script is expected');
    }
    document.head.appendChild(node);
    scripts.push(node.src);
    queueMicrotask(() => {
      if (control.script === 'loads') {
        window.Razorpay = FakeRazorpay;
        node.onload?.(new Event('load'));
      } else if (control.script === 'refused') {
        node.onerror?.(new Event('error'));
      }
    });
  });

  return {
    control, // change `script` for the next try
    scripts,
    windows,
    open,
    close,
    // The last window's options: its `handler` is "paid", `modal.ondismiss` is "closed".
    window: () => windows.at(-1)!,
    decline: (description: string) => declined?.({ error: { description } }),
  };
}

// What the browser tells the page when the Content-Security-Policy refuses something. jsdom has
// neither the policy nor the event.
export function blockByPolicy(effectiveDirective: string, blockedURI: string, sourceFile = '') {
  const event = new Event('securitypolicyviolation');
  document.dispatchEvent(Object.assign(event, { effectiveDirective, blockedURI, sourceFile }));
}

export function checkout(overrides: Partial<Checkout> = {}): Checkout {
  return {
    created: true,
    paymentId: MY_PAYMENT_ID,
    orderId: 'order_TEST1',
    keyId: 'rzp_test_key',
    amountPaise: 1_500_000,
    currency: 'INR',
    businessName: 'Sharma Homes',
    invoiceNumber: 'INV-2026-000012',
    payer: { name: 'Priya Sharma', email: 'priya@example.com', phone: null },
    timeoutSeconds: 1800,
    ...overrides,
  };
}
