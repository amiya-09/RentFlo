import { GatewayError } from '../lib/AppError.js';
import type { GatewayPayment, PaymentGateway } from '../lib/razorpay.js';

// Razorpay for tests, in memory. `implements PaymentGateway` keeps it in step with the real
// client, as FakeMailer does. Test files swap it in with vi.mock('.../lib/razorpay.js').
export class FakeRazorpay implements PaymentGateway {
  // Every order created, in order.
  readonly orders: { orderId: string; amountPaise: number; receipt: string }[] = [];
  // Every order it was asked about, so a test can tell whether a payment was looked up.
  readonly asked: string[] = [];
  private payments: GatewayPayment[] = [];
  private nextError: Error | null = null;
  private lastId = 0; // not reset, so an id is never used twice

  // The next call throws this; by default, as when Razorpay doesn't answer.
  failNext(error: Error = new GatewayError()): void {
    this.nextError = error;
  }

  // An order that exists without createOrder, for payments a test wrote straight to the database.
  addOrder(orderId: string, amountPaise: number): void {
    this.orders.push({ orderId, amountPaise, receipt: 'added-by-test' });
  }

  // Somebody paid, or tried to. Captured, and for the order's amount, unless `change` says
  // otherwise.
  addPayment(orderId: string, change: Partial<GatewayPayment> = {}): GatewayPayment {
    const payment: GatewayPayment = {
      id: `pay_fake${++this.lastId}`,
      orderId,
      status: 'captured',
      amountPaise: this.orderOf(orderId).amountPaise,
      currency: 'INR',
      createdAt: new Date(),
      errorDescription: null,
      ...change,
    };
    this.payments.push(payment);
    return payment;
  }

  async createOrder(order: { amountPaise: number; receipt: string }): Promise<{ orderId: string }> {
    this.throwIfAsked();
    const orderId = `order_fake${++this.lastId}`;
    this.orders.push({ orderId, ...order });
    return { orderId };
  }

  async fetchOrderPayments(orderId: string): Promise<GatewayPayment[]> {
    this.asked.push(orderId);
    this.throwIfAsked();
    this.orderOf(orderId);
    return this.payments.filter((payment) => payment.orderId === orderId);
  }

  reset(): void {
    this.orders.length = 0;
    this.asked.length = 0;
    this.payments = [];
    this.nextError = null;
  }

  // An order it doesn't know is a plain Error, as the real client's 4xx.
  private orderOf(orderId: string) {
    const order = this.orders.find((row) => row.orderId === orderId);
    if (order === undefined) {
      throw new Error(`FakeRazorpay has no order ${orderId}`);
    }
    return order;
  }

  private throwIfAsked(): void {
    const error = this.nextError;
    this.nextError = null;
    if (error !== null) {
      throw error;
    }
  }
}

export const fakeRazorpay = new FakeRazorpay();
