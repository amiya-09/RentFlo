import { beforeEach, describe, expect, it } from 'vitest';
import { GatewayError } from '../lib/AppError.js';
import { fakeRazorpay } from './fakeRazorpay.js';

// The fake stands in for Razorpay in every later payment test, so what it promises is checked.
beforeEach(() => {
  fakeRazorpay.reset();
});

describe('FakeRazorpay', () => {
  it('keeps the orders it was asked for, and lists only an order`s own payments', async () => {
    const first = await fakeRazorpay.createOrder({ amountPaise: 1_500_000, receipt: 'a' });
    const second = await fakeRazorpay.createOrder({ amountPaise: 400_000, receipt: 'b' });
    expect(fakeRazorpay.orders).toEqual([
      { orderId: first.orderId, amountPaise: 1_500_000, receipt: 'a' },
      { orderId: second.orderId, amountPaise: 400_000, receipt: 'b' },
    ]);

    const failed = fakeRazorpay.addPayment(first.orderId, { status: 'failed' });
    const paid = fakeRazorpay.addPayment(first.orderId);
    fakeRazorpay.addPayment(second.orderId);
    expect(paid).toMatchObject({ status: 'captured', amountPaise: 1_500_000, currency: 'INR' });
    expect(await fakeRazorpay.fetchOrderPayments(first.orderId)).toEqual([failed, paid]);
    expect(fakeRazorpay.asked).toEqual([first.orderId]);
  });

  it('knows an order a test added itself', async () => {
    fakeRazorpay.addOrder('order_x', 700);
    const paid = fakeRazorpay.addPayment('order_x');
    expect(paid.amountPaise).toBe(700);
    expect(await fakeRazorpay.fetchOrderPayments('order_x')).toEqual([paid]);
  });

  it('fails the next call only, as if Razorpay didn`t answer', async () => {
    const order = { amountPaise: 100, receipt: 'a' };
    fakeRazorpay.failNext();
    await expect(fakeRazorpay.createOrder(order)).rejects.toBeInstanceOf(GatewayError);
    expect(fakeRazorpay.orders).toEqual([]);
    const { orderId } = await fakeRazorpay.createOrder(order);
    fakeRazorpay.failNext(new Error('HTTP 401'));
    await expect(fakeRazorpay.fetchOrderPayments(orderId)).rejects.toThrow('HTTP 401');
    expect(await fakeRazorpay.fetchOrderPayments(orderId)).toEqual([]);
  });

  it('doesn`t know an order nobody created, or one from before a reset', async () => {
    const { orderId } = await fakeRazorpay.createOrder({ amountPaise: 100, receipt: 'a' });
    fakeRazorpay.reset();
    await expect(fakeRazorpay.fetchOrderPayments(orderId)).rejects.toThrow('has no order');
    const next = await fakeRazorpay.createOrder({ amountPaise: 100, receipt: 'a' });
    expect(next.orderId).not.toBe(orderId); // so a stale id is never mistaken for a new order
  });
});
