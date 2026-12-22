import { GatewayError } from '../lib/AppError.js';
import type {
  GatewayPayment,
  GatewayRefund,
  PaymentGateway,
  RefundAnswer,
} from '../lib/razorpay.js';

// How the fake answers the next refund request: accepted in this status, refused with these
// words, or no answer (an Error to throw).
export type FakeRefundAnswer = GatewayRefund['status'] | { refuse: string } | Error;

// Razorpay for tests, in memory. `implements PaymentGateway` keeps it in step with the real
// client, as FakeMailer does. Test files swap it in with vi.mock('.../lib/razorpay.js').
export class FakeRazorpay implements PaymentGateway {
  // Every order created, in order.
  readonly orders: { orderId: string; amountPaise: number; receipt: string }[] = [];
  // Every order it was asked about, so a test can tell whether a payment was looked up.
  readonly asked: string[] = [];
  private payments: GatewayPayment[] = [];
  // Every refund it made, and the answers waiting for the next requests.
  readonly refunds: GatewayRefund[] = [];
  // The key of every refund request, and the payment of every refund list asked for, so a test
  // can tell whether the code looked first and whether it sent.
  readonly refundRequests: string[] = [];
  readonly refundLists: string[] = [];
  private refundAnswers: FakeRefundAnswer[] = [];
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

  // The next refund requests get these answers, in order; after that, 'processed'.
  answerRefunds(...answers: FakeRefundAnswer[]): void {
    this.refundAnswers.push(...answers);
  }

  // A refund changes, as Razorpay finishes it, or one made in its dashboard appears.
  setRefund(refundId: string, change: Partial<GatewayRefund>): GatewayRefund {
    const refund = this.refunds.find((row) => row.id === refundId);
    if (refund === undefined) {
      throw new Error(`FakeRazorpay has no refund ${refundId}`);
    }
    Object.assign(refund, change);
    return refund;
  }

  addRefund(change: Partial<GatewayRefund> & { paymentId: string }): GatewayRefund {
    const refund: GatewayRefund = {
      id: `rfnd_fake${++this.lastId}`,
      amountPaise: 100,
      status: 'processed',
      ourRefundId: null,
      createdAt: new Date(),
      ...change,
    };
    this.refunds.push(refund);
    return refund;
  }

  async refundPayment({
    razorpayPaymentId,
    amountPaise,
    idempotencyKey,
  }: {
    razorpayPaymentId: string;
    amountPaise: number;
    idempotencyKey: string;
  }): Promise<RefundAnswer> {
    this.refundRequests.push(idempotencyKey);
    this.throwIfAsked();
    // The same key again: Razorpay makes no second refund.
    const made = this.refunds.find((row) => row.ourRefundId === idempotencyKey);
    if (made !== undefined) {
      return { outcome: 'ACCEPTED', refund: { ...made } };
    }
    const answer = this.refundAnswers.shift() ?? 'processed';
    if (answer instanceof Error) {
      throw answer;
    }
    if (typeof answer === 'object') {
      return { outcome: 'REFUSED', reason: answer.refuse };
    }
    const refund = this.addRefund({
      paymentId: razorpayPaymentId,
      amountPaise,
      status: answer,
      ourRefundId: idempotencyKey,
    });
    return { outcome: 'ACCEPTED', refund: { ...refund } };
  }

  async fetchPaymentRefunds(razorpayPaymentId: string): Promise<GatewayRefund[]> {
    this.refundLists.push(razorpayPaymentId);
    this.throwIfAsked();
    return this.refunds
      .filter((row) => row.paymentId === razorpayPaymentId)
      .map((row) => ({ ...row }));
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
    this.refunds.length = 0;
    this.refundRequests.length = 0;
    this.refundLists.length = 0;
    this.refundAnswers = [];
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
