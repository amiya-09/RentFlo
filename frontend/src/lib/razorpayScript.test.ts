import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blockByPolicy, checkout, fakeRazorpay } from '@/test/fakeRazorpay';
import {
  SCRIPT_WAIT_MS,
  SETTLE_MS,
  ScriptBlockedError,
  ScriptNotLoadedError,
  loadRazorpay,
  openRazorpay,
  scriptAddedOn,
} from './razorpayScript';

const PATH = '/my/invoices/1/pay';
const FRAME = 'https://api.razorpay.com/v1/checkout/public?x=secret#y';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// The promise's end, with the timers it waits for run.
async function settled(promise: Promise<unknown>, ms = SETTLE_MS): Promise<unknown> {
  const end = promise.then(
    () => 'loaded',
    (err: unknown) => err,
  );
  await vi.advanceTimersByTimeAsync(ms);
  return end;
}

describe('loading the script', () => {
  it('adds it once, from the only address Razorpay documents, and remembers the page', async () => {
    const razorpay = fakeRazorpay();
    expect(scriptAddedOn()).toBeNull();
    const both = Promise.all([loadRazorpay(PATH), loadRazorpay(PATH)]);
    expect(await settled(both)).toBe('loaded');
    expect(await settled(loadRazorpay(PATH))).toBe('loaded');
    expect(razorpay.scripts).toEqual(['https://checkout.razorpay.com/v1/checkout.js']);
    expect(scriptAddedOn()).toBe(PATH);
  });

  it("says it didn't load, leaves nothing behind, and can be tried again", async () => {
    const razorpay = fakeRazorpay({ script: 'refused' });
    expect(await settled(loadRazorpay(PATH))).toBeInstanceOf(ScriptNotLoadedError);
    expect(document.querySelector('script')).toBeNull();
    expect(scriptAddedOn()).toBeNull();

    razorpay.control.script = 'loads';
    expect(await settled(loadRazorpay(PATH))).toBe('loaded');
  });

  it('gives up on a silent one, but stays on its guard: it may still run', async () => {
    fakeRazorpay({ script: 'silent' });
    const end = await settled(loadRazorpay(PATH), SCRIPT_WAIT_MS + SETTLE_MS);
    expect(end).toBeInstanceOf(ScriptNotLoadedError);
    expect(scriptAddedOn()).toBe(PATH);
  });

  it('tells a script our own policy refused from one that is only unreachable', async () => {
    fakeRazorpay({ script: 'refused' });
    const loading = loadRazorpay(PATH);
    blockByPolicy('script-src-elem', 'https://checkout.razorpay.com/v1/checkout.js');
    const end = await settled(loading);
    expect(end).toBeInstanceOf(ScriptBlockedError);
    expect(end).toHaveProperty(
      'what',
      'script-src-elem: https://checkout.razorpay.com/v1/checkout.js',
    );
  });

  it('refuses while the policy blocks their frame, every time, without the address query', async () => {
    fakeRazorpay();
    const loading = loadRazorpay(PATH);
    blockByPolicy('frame-src', FRAME);
    const end = await settled(loading);
    expect(end).toHaveProperty('what', 'frame-src: https://api.razorpay.com/v1/checkout/public');
    expect(await settled(loadRazorpay(PATH))).toBeInstanceOf(ScriptBlockedError);
  });

  it('counts what their script tried elsewhere, and not what an extension tried', async () => {
    fakeRazorpay();
    const loading = loadRazorpay(PATH);
    blockByPolicy('script-src-elem', 'https://extension.example/x.js', 'https://notrazorpay.com/a');
    expect(await settled(loading)).toBe('loaded');
    blockByPolicy('img-src', 'https://cdn.example/x.png', 'https://checkout.razorpay.com/v1/a.js');
    expect(await settled(loadRazorpay(PATH))).toBeInstanceOf(ScriptBlockedError);
  });
});

describe('the window', () => {
  async function openOne(overrides = {}) {
    const razorpay = fakeRazorpay();
    const loading = loadRazorpay(PATH);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    const ends = { paid: vi.fn(), closed: vi.fn(), blocked: vi.fn() };
    openRazorpay(await loading, checkout(overrides), ends);
    return { razorpay, ends };
  }
  const paid = { razorpay_payment_id: 'pay_1', razorpay_signature: 'sig' };

  it('gets our order and amount, and never saves a card', async () => {
    const { razorpay } = await openOne();
    expect(razorpay.open).toHaveBeenCalledTimes(1);
    expect(razorpay.window()).toMatchObject({
      key: 'rzp_test_key',
      order_id: 'order_TEST1',
      amount: 1_500_000,
      currency: 'INR',
      name: 'Sharma Homes',
      description: 'INV-2026-000012',
      prefill: { name: 'Priya Sharma', email: 'priya@example.com' },
      timeout: 1800,
      remember_customer: false,
    });
    expect(razorpay.window().prefill).not.toHaveProperty('contact');
  });

  it('hands over the proof of a payment', async () => {
    const { razorpay, ends } = await openOne();
    razorpay.window().handler(paid);
    expect(ends.paid).toHaveBeenCalledWith({
      razorpayPaymentId: 'pay_1',
      razorpaySignature: 'sig',
    });
    razorpay.window().modal.ondismiss();
    expect(ends.closed).not.toHaveBeenCalled();
  });

  it('keeps the reason of the last declined try for when it is closed', async () => {
    const { razorpay, ends } = await openOne();
    razorpay.decline('Card declined.');
    razorpay.decline('OTP was wrong.');
    expect(ends.closed).not.toHaveBeenCalled(); // they can try again in it
    razorpay.window().modal.ondismiss();
    expect(ends.closed).toHaveBeenCalledWith('OTP was wrong.', false);
  });

  it("closes it itself shortly after Razorpay's time limit", async () => {
    const { razorpay, ends } = await openOne({ timeoutSeconds: 60 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(razorpay.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(razorpay.close).toHaveBeenCalledTimes(1);
    expect(ends.closed).toHaveBeenCalledExactlyOnceWith(null, false);
  });

  it('says so when it does not close', async () => {
    const { ends } = await openOne({ timeoutSeconds: 60 });
    const overlay = document.createElement('div');
    overlay.className = 'razorpay-container';
    document.body.append(overlay);
    await vi.advanceTimersByTimeAsync(66_000);
    overlay.remove();
    expect(ends.closed).toHaveBeenCalledWith(null, true);
  });

  it('counts a payment that comes after the end', async () => {
    const { razorpay, ends } = await openOne({ timeoutSeconds: 60 });
    await vi.advanceTimersByTimeAsync(66_000);
    razorpay.window().handler(paid);
    expect(ends.paid).toHaveBeenCalledTimes(1);
  });

  it('ends when the policy blocks something in it', async () => {
    const { ends, razorpay } = await openOne();
    blockByPolicy('connect-src', 'https://lumberjack.razorpay.com/v1/track');
    expect(ends.blocked).toHaveBeenCalledWith(
      'connect-src: https://lumberjack.razorpay.com/v1/track',
    );
    razorpay.window().modal.ondismiss();
    expect(ends.closed).not.toHaveBeenCalled();
  });
});
