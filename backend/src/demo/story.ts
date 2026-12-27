import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Role } from '../../generated/prisma/enums.js';
import { app } from '../app.js';
import { addDays, addMonths, firstDayOfMonth, instantAt, todayIn } from '../lib/dates.js';
import { signAccessToken } from '../lib/jwt.js';
import { prisma } from '../lib/prisma.js';
import type { GatewayPayment } from '../lib/razorpay.js';
import { runMonthlyBilling } from '../modules/billing/monthlyBilling.js';
import { closeResolvedRequests } from '../modules/maintenance/maintenance.autoClose.js';
import { runDailyEmails } from '../modules/notifications/notifications.daily.js';
import { sendWaitingEmails } from '../modules/notifications/notifications.send.js';
import { reconcilePending } from '../modules/payments/payments.reconcile.js';
import { startClock } from './clock.js';
import { deliverWebhook, replaceOutside, type RazorpayMessage } from './outside.js';

// What the demo's stories (stories.ts) are told with: somebody does something on a day, through
// the real API, and between those days the worker's jobs run as they would have.

export const TIME_ZONE = 'Asia/Kolkata';

export interface Account {
  userId: string;
  role: Role;
}

export interface TenantAccount extends Account {
  tenantId: string;
}

type Step = () => Promise<unknown>;

export class Story {
  readonly today: Date;
  owner!: Account; // `!`: set by the first step, before anything reads it
  private readonly steps: { at: Date; run: Step }[] = [];
  private baseUrl = '';
  private readonly outside;

  constructor(private readonly now: Date) {
    this.today = todayIn(TIME_ZONE, now);
    this.outside = replaceOutside();
  }

  // ── Days ──

  // Day `day` of the month `monthsAgo` months back; 0 is this month.
  month(monthsAgo: number, day = 1): Date {
    return addDays(addMonths(firstDayOfMonth(this.today), -monthsAgo), day - 1);
  }

  daysAgo(days: number): Date {
    return addDays(this.today, -days);
  }

  // Something that happens on that day at that hour. A moment still to come doesn't happen: on
  // the 2nd of a month, nobody has paid on its 4th yet.
  on(day: Date, hour: number, run: Step): void {
    const at = instantAt(TIME_ZONE, day, hour);
    if (at < this.now) {
      this.steps.push({ at, run });
    }
  }

  // ── Doing things ──

  // What the API answers is whatever the caller says it is (`T`), as in the frontend's apiFetch.
  // Any refusal stops the script: a demo with a hole in it would only confuse.
  private async call<T>(who: Account, method: string, path: string, body: object): Promise<T> {
    const res = await fetch(`${this.baseUrl}/api/v1${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await signAccessToken({ userId: who.userId, role: who.role })}`,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      const day = new Date().toISOString();
      throw new Error(`Demo, at ${day}: ${method} ${path} got ${res.status}: ${text}`);
    }
    return JSON.parse(text) as T;
  }

  post = <T = unknown>(who: Account, path: string, body: object = {}) =>
    this.call<T>(who, 'POST', path, body);
  patch = <T = unknown>(who: Account, path: string, body: object) =>
    this.call<T>(who, 'PATCH', path, body);

  // Money the Owner received by hand.
  record(
    invoiceId: string,
    from: TenantAccount,
    amountPaise: number,
    method: 'CASH' | 'UPI_DIRECT' | 'BANK_TRANSFER',
  ) {
    return this.post<{ payment: { id: string } }>(this.owner, `/invoices/${invoiceId}/payments`, {
      requestId: randomUUID(),
      method,
      amountPaise,
      paidOn: this.dayNow(),
      payerTenantId: from.tenantId,
      ...(method !== 'CASH' && { reference: this.reference() }),
    });
  }

  // A tenant starts paying online. What Razorpay then reports is up to the caller.
  async checkout(who: TenantAccount, invoiceId: string, amountPaise: number): Promise<string> {
    const path = `/me/invoices/${invoiceId}/pay`;
    return (await this.post<{ orderId: string }>(who, path, { amountPaise })).orderId;
  }

  // A try on that order, and Razorpay's message about it. Captured unless `change` says not.
  async razorpaySays(orderId: string, change: Partial<GatewayPayment> = {}): Promise<void> {
    const payment = this.outside.razorpay.addPayment(orderId, change);
    await this.webhook({
      event: payment.status === 'failed' ? 'payment.failed' : 'payment.captured',
      payment,
    });
  }

  async payOnline(who: TenantAccount, invoiceId: string, amountPaise: number): Promise<void> {
    await this.razorpaySays(await this.checkout(who, invoiceId, amountPaise));
  }

  webhook(message: RazorpayMessage): Promise<void> {
    return deliverWebhook(this.baseUrl, message);
  }

  // ── Looking things up ──

  dayNow(): string {
    return todayIn(TIME_ZONE, new Date()).toISOString().slice(0, 10);
  }

  reference(): string {
    return `DEMO${Math.floor(Date.now() / 1000)}`;
  }

  // The newest invoice of that type on the lease that hasn't been cancelled.
  invoice(leaseId: string, type: 'RENT' | 'DEPOSIT' | 'CHARGE') {
    return prisma.invoice.findFirstOrThrow({
      where: { leaseId, type, status: { not: 'VOID' } },
      orderBy: { id: 'desc' },
    });
  }

  // ── Telling it ──

  // Every step in the order of its day, with the worker's jobs on each day between.
  async tell(): Promise<void> {
    const steps = this.steps.sort((a, b) => a.at.getTime() - b.at.getTime());
    const [first] = steps;
    if (first === undefined) {
      return;
    }
    const clock = startClock(first.at);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((resolve, reject) =>
        server.once('listening', resolve).once('error', reject),
      );
      this.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const jobs = this.jobsFrom(todayIn(TIME_ZONE, first.at));
      let job = jobs.next().value;
      for (const { at, run } of [...steps, { at: this.now, run: async () => {} }]) {
        for (; job.at <= at; job = jobs.next().value) {
          clock.goTo(job.at);
          await job.run();
        }
        clock.goTo(at);
        await run();
      }
    } finally {
      server.close();
      server.closeAllConnections();
      clock.restore();
      this.outside.restore();
    }
  }

  // What the worker does each night and each morning, for ever: a generator makes the next one
  // only when it's asked for.
  private *jobsFrom(first: Date): Generator<{ at: Date; run: Step }, never> {
    for (let day = first; ; day = addDays(day, 1)) {
      yield {
        at: instantAt(TIME_ZONE, day, 0.5),
        run: async () => {
          await runMonthlyBilling(new Date());
          await closeResolvedRequests(new Date());
        },
      };
      yield {
        at: instantAt(TIME_ZONE, day, 9.25),
        run: async () => {
          await reconcilePending(new Date());
          await runDailyEmails(new Date());
          await sendWaitingEmails(new Date());
        },
      };
    }
  }
}
