import { randomUUID } from 'node:crypto';
import { addDays, addMonths, toDateOnly } from '../lib/dates.js';
import { prisma } from '../lib/prisma.js';
import { FLATS, type FlatNumber, type People, type PersonKey, type Places } from './people.js';
import type { Story, TenantAccount } from './story.js';

// Seven months of rent, one function per flat. Each shows something else, and its comment says
// what. `world` is filled by the first steps, so read it only inside a step.

export interface World {
  people: People;
  places: Places;
}

interface Terms {
  flat: FlatNumber;
  tenants: [PersonKey, ...PersonKey[]]; // the first is the primary tenant
  start: Date;
  end: Date;
}

const rupees = (amount: number) => amount * 100;
const rentOf = (flat: FlatNumber) => rupees(FLATS[flat].rent);
const monthsFrom = (start: Date, months: number) => addDays(addMonths(start, months), -1);

async function draft(s: Story, w: World, { flat, tenants, start, end }: Terms): Promise<string> {
  const [primary, ...others] = tenants;
  const { lease } = await s.post<{ lease: { id: string } }>(s.owner, '/leases', {
    flatId: w.places.flats[flat],
    primaryTenantId: w.people[primary].tenantId,
    coTenantIds: others.map((key) => w.people[key].tenantId),
    startDate: toDateOnly(start),
    endDate: toDateOnly(end),
    monthlyRentPaise: rentOf(flat),
    depositPaise: rentOf(flat) * 2,
    terms: 'No smoking in the flat. Pets only with written permission.',
  });
  return lease.id;
}

async function letTo(s: Story, w: World, terms: Terms): Promise<string> {
  const id = await draft(s, w, terms);
  await s.post(s.owner, `/leases/${id}/activate`);
  return id;
}

// What's still to pay on the lease's newest rent, handed to `pay`; nothing when it's paid.
async function payRent(
  s: Story,
  leaseId: string,
  pay: (invoiceId: string, leftPaise: number) => Promise<unknown>,
): Promise<void> {
  const { id, totalPaise, paidPaise } = await s.invoice(leaseId, 'RENT');
  if (totalPaise > paidPaise) {
    await pay(id, totalPaise - paidPaise);
  }
}

// All of the deposit, unless an amount is given.
async function payDeposit(s: Story, leaseId: string, from: TenantAccount, amountPaise?: number) {
  const { id, totalPaise } = await s.invoice(leaseId, 'DEPOSIT');
  await s.record(id, from, amountPaise ?? totalPaise, 'BANK_TRANSFER');
}

const charge = async (s: Story, leaseId: string, description: string, amount: number) =>
  (
    await s.post<{ invoice: { id: string } }>(s.owner, '/invoices', {
      requestId: randomUUID(),
      leaseId,
      lines: [{ kind: 'OTHER', description, amountPaise: rupees(amount) }],
    })
  ).invoice.id;

// 101: two roommates who share the rent, one online and one by UPI. An online try that failed
// first, a payment of ₹1,000 too much that became credit, a credit note, a charge, a void charge.
export function flat101(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(7);
  s.on(s.month(8, 25), 11, async () => {
    const end = monthsFrom(start, 11);
    leaseId = await letTo(s, w, { flat: '101', tenants: ['priya', 'rohan'], start, end });
  });
  s.on(s.month(8, 26), 12, () => payDeposit(s, leaseId, w.people.priya));

  for (let ago = 7; ago >= 0; ago -= 1) {
    s.on(s.month(ago, 3), 19, () =>
      payRent(s, leaseId, async (invoiceId, left) => {
        const orderId = await s.checkout(w.people.rohan, invoiceId, Math.min(left, rupees(9_000)));
        if (ago === 2) {
          await s.razorpaySays(orderId, {
            status: 'failed',
            errorDescription: 'Your payment was declined by the bank.',
          });
        }
        await s.razorpaySays(orderId);
      }),
    );
    s.on(s.month(ago, 4), 10, () =>
      payRent(s, leaseId, (invoiceId, left) =>
        s.record(invoiceId, w.people.priya, left + (ago === 4 ? rupees(1_000) : 0), 'UPI_DIRECT'),
      ),
    );
  }
  s.on(s.month(3, 12), 15, async () => {
    const { id } = await s.invoice(leaseId, 'RENT');
    await s.post(s.owner, `/invoices/${id}/credit-notes`, {
      requestId: randomUUID(),
      amountPaise: rupees(1_200),
      reason: 'No water for two days',
    });
  });
  let window = '';
  s.on(s.month(2, 14), 16, async () => {
    window = await charge(s, leaseId, 'New pane for the broken bedroom window', 1_500);
  });
  s.on(s.month(2, 20), 18, () => s.record(window, w.people.priya, rupees(1_500), 'CASH'));
  s.on(s.month(1, 10), 11, async () => {
    const id = await charge(s, leaseId, 'Parking space', 800);
    await s.post(s.owner, `/invoices/${id}/void`, { reason: 'Raised for the wrong flat' });
  });
}

// 102: moved in on the 12th, so the first rent is for part of a month. Six months later the
// lease was renewed at a higher rent, and the deposit moved over with a top-up.
export function flat102(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(7, 12);
  s.on(s.month(7, 8), 12, async () => {
    const end = monthsFrom(start, 6);
    leaseId = await letTo(s, w, { flat: '102', tenants: ['arjun'], start, end });
  });
  s.on(s.month(7, 9), 12, () => payDeposit(s, leaseId, w.people.arjun));
  s.on(s.month(7, 14), 12, () => pay());
  for (let ago = 6; ago >= 0; ago -= 1) {
    s.on(s.month(ago, 5), 9.5, () => pay());
  }
  const pay = () =>
    payRent(s, leaseId, (id, left) => s.record(id, w.people.arjun, left, 'BANK_TRANSFER'));

  s.on(s.month(1, 6), 12, async () => {
    const { lease } = await s.post<{ lease: { id: string } }>(s.owner, `/leases/${leaseId}/renew`);
    await s.patch(s.owner, `/leases/${lease.id}`, {
      monthlyRentPaise: rupees(16_000),
      depositPaise: rupees(32_000),
      endDate: toDateOnly(monthsFrom(s.month(1, 12), 11)),
    });
    await s.post(s.owner, `/leases/${lease.id}/activate`);
    leaseId = lease.id;
  });
  s.on(s.month(1, 14), 12, async () => {
    const topUp = await s.invoice(leaseId, 'DEPOSIT');
    if (topUp.totalPaise > topUp.paidPaise) {
      await s.record(topUp.id, w.people.arjun, topUp.totalPaise - topUp.paidPaise, 'UPI_DIRECT');
    }
    await pay();
  });
}

// 201: always late. One bank transfer came back and was entered again; last month's rent is
// still unpaid, so there are reminders and something overdue.
export function flat201(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(6);
  s.on(s.month(7, 24), 11, async () => {
    const end = monthsFrom(start, 11);
    leaseId = await letTo(s, w, { flat: '201', tenants: ['anita'], start, end });
  });
  s.on(s.month(7, 27), 11, () => payDeposit(s, leaseId, w.people.anita));
  const pay = () =>
    payRent(s, leaseId, (id, left) => s.record(id, w.people.anita, left, 'BANK_TRANSFER'));

  for (let ago = 6; ago >= 2; ago -= 1) {
    if (ago !== 3) {
      s.on(s.month(ago, 18), 17, pay);
    }
  }
  let returned = '';
  s.on(s.month(3, 18), 17, () =>
    payRent(s, leaseId, async (id, left) => {
      returned = (await s.record(id, w.people.anita, left, 'BANK_TRANSFER')).payment.id;
    }),
  );
  s.on(s.month(3, 20), 11, () =>
    s.post(s.owner, `/payments/${returned}/reverse`, { reason: 'The bank returned the transfer' }),
  );
  s.on(s.month(3, 22), 17, pay);
  s.on(s.month(1, 20), 12, async () => {
    await s.post(s.owner, `/invoices/${(await s.invoice(leaseId, 'RENT')).id}/remind`);
  });
}

// 202: the deposit was lowered, and what was held above it paid the next rent. Now under notice,
// with a last day that moved forward.
export function flat202(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(5);
  s.on(s.month(6, 20), 11, async () => {
    const end = monthsFrom(start, 11);
    leaseId = await letTo(s, w, { flat: '202', tenants: ['vikram'], start, end });
  });
  s.on(s.month(6, 21), 11, () => payDeposit(s, leaseId, w.people.vikram));
  for (let ago = 5; ago >= 0; ago -= 1) {
    s.on(s.month(ago, 5), 18, () =>
      payRent(s, leaseId, (id, left) => s.record(id, w.people.vikram, left, 'CASH')),
    );
  }
  s.on(s.month(4, 10), 12, () =>
    s.post(s.owner, `/leases/${leaseId}/deposit-amount`, {
      depositPaise: rupees(30_000),
      reason: 'Agreed on a month and a half of rent',
    }),
  );
  s.on(s.daysAgo(10), 12, () =>
    s.post(s.owner, `/leases/${leaseId}/notice`, {
      moveOutDate: toDateOnly(addDays(s.today, 20)),
    }),
  );
  s.on(s.daysAgo(4), 12, () =>
    s.post(s.owner, `/leases/${leaseId}/move-out-date`, {
      moveOutDate: toDateOnly(addDays(s.today, 14)),
    }),
  );
}

// A-101: a whole tenancy, from move-in to the settled deposit, less the last rent and the
// painting. The tenant is archived. A new lease is drafted for somebody who hasn't accepted
// their invite yet.
export function flatA101(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(6);
  s.on(s.month(7, 22), 11, async () => {
    const end = monthsFrom(start, 11);
    leaseId = await letTo(s, w, { flat: 'A-101', tenants: ['fatima'], start, end });
  });
  s.on(s.month(7, 23), 11, () => payDeposit(s, leaseId, w.people.fatima));
  for (let ago = 6; ago >= 3; ago -= 1) {
    s.on(s.month(ago, 4), 13, () =>
      payRent(s, leaseId, (id, left) => s.record(id, w.people.fatima, left, 'UPI_DIRECT')),
    );
  }
  const lastDay = toDateOnly(addDays(s.month(1), -1));
  s.on(s.month(3, 28), 12, () =>
    s.post(s.owner, `/leases/${leaseId}/notice`, { moveOutDate: lastDay }),
  );
  s.on(s.month(1, 2), 11, () =>
    s.post(s.owner, `/leases/${leaseId}/end`, {
      moveOutDate: lastDay,
      note: 'Moved to another city',
    }),
  );
  s.on(s.month(1, 9), 11, async () => {
    const rent = await s.invoice(leaseId, 'RENT');
    const painting = await charge(s, leaseId, 'Painting the bedroom', 3_500);
    const { id: depositId, balancePaise } = await prisma.deposit.findUniqueOrThrow({
      where: { leaseId },
    });
    const owed = [
      { invoiceId: rent.id, amountPaise: rent.totalPaise - rent.paidPaise },
      { invoiceId: painting, amountPaise: rupees(3_500) },
    ];
    for (const deduction of owed) {
      await s.post(s.owner, `/deposits/${depositId}/deductions`, {
        requestId: randomUUID(),
        ...deduction,
      });
    }
    await s.post(s.owner, `/deposits/${depositId}/refunds`, {
      requestId: randomUUID(),
      amountPaise: balancePaise - owed.reduce((sum, { amountPaise }) => sum + amountPaise, 0),
      method: 'BANK_TRANSFER',
      paidOn: s.dayNow(),
      payeeTenantId: w.people.fatima.tenantId,
      reference: s.reference(),
    });
    await s.post(s.owner, `/deposits/${depositId}/settle`);
  });
  s.on(s.month(1, 20), 11, () => s.post(s.owner, `/tenants/${w.people.fatima.tenantId}/archive`));
  s.on(s.daysAgo(3), 12, () => {
    const from = s.month(-1);
    return draft(s, w, {
      flat: 'A-101',
      tenants: ['meera'],
      start: from,
      end: monthsFrom(from, 11),
    });
  });
}

// A-102: a couple who paid the deposit online and moved out a few days ago. The deposit is being
// settled: part went back through Razorpay, one refund was entered by mistake and undone, and a
// charge for damage waits.
export function flatA102(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(4);
  s.on(s.month(5, 24), 11, async () => {
    const end = monthsFrom(start, 11);
    leaseId = await letTo(s, w, { flat: 'A-102', tenants: ['sunil', 'kavita'], start, end });
  });
  s.on(s.month(5, 25), 20, async () => {
    const { id, totalPaise } = await s.invoice(leaseId, 'DEPOSIT');
    await s.payOnline(w.people.sunil, id, totalPaise);
  });
  for (let ago = 4; ago >= 0; ago -= 1) {
    s.on(s.month(ago, 2), 13, () =>
      payRent(s, leaseId, (id, left) => s.record(id, w.people.kavita, left, 'UPI_DIRECT')),
    );
  }
  const lastDay = toDateOnly(s.daysAgo(5));
  s.on(s.daysAgo(20), 12, () =>
    s.post(s.owner, `/leases/${leaseId}/notice`, { moveOutDate: lastDay }),
  );
  s.on(s.daysAgo(4), 14, () => s.post(s.owner, `/leases/${leaseId}/end`, { moveOutDate: lastDay }));
  s.on(s.daysAgo(3), 14, async () => {
    await charge(s, leaseId, 'Broken kitchen cupboard', 2_400);
    const { id: depositId } = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
    const source = await prisma.payment.findFirstOrThrow({
      where: { method: 'RAZORPAY', status: 'SUCCEEDED', invoice: { leaseId, type: 'DEPOSIT' } },
    });
    await s.post(s.owner, `/deposits/${depositId}/refunds`, {
      requestId: randomUUID(),
      amountPaise: rupees(10_000),
      method: 'RAZORPAY',
      sourcePaymentId: source.id,
    });
    const { refundId } = await s.post<{ refundId: string }>(
      s.owner,
      `/deposits/${depositId}/refunds`,
      {
        requestId: randomUUID(),
        amountPaise: rupees(5_000),
        method: 'CASH',
        paidOn: s.dayNow(),
        payeeTenantId: w.people.kavita.tenantId,
      },
    );
    await s.post(s.owner, `/deposits/${depositId}/refunds/${refundId}/reverse`, {
      reason: 'Entered by mistake: not paid out yet',
    });
  });
}

// A-201: half a deposit, and a lease that ends within the month. Online payments that went
// wrong: one given up on, one that arrived two days late, and one for the wrong amount, which
// waits for the Owner.
export function flatA201(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(4);
  s.on(s.month(5, 26), 11, async () => {
    const end = addDays(s.today, 21);
    leaseId = await letTo(s, w, { flat: 'A-201', tenants: ['kabir'], start, end });
  });
  s.on(s.month(5, 27), 11, () => payDeposit(s, leaseId, w.people.kabir, rupees(12_000)));
  const payCash = () =>
    payRent(s, leaseId, (id, left) => s.record(id, w.people.kabir, left, 'CASH'));

  s.on(s.month(4, 4), 12, payCash);
  s.on(s.month(3, 3), 21, () =>
    payRent(s, leaseId, (id, left) => s.checkout(w.people.kabir, id, left)),
  );
  s.on(s.month(3, 6), 12, payCash);
  let late = '';
  s.on(s.month(2, 3), 21, () =>
    payRent(s, leaseId, async (id, left) => {
      late = await s.checkout(w.people.kabir, id, left);
    }),
  );
  s.on(s.month(2, 5), 12, () => s.razorpaySays(late));
  s.on(s.month(1, 3), 21, () =>
    payRent(s, leaseId, async (id, left) => {
      const orderId = await s.checkout(w.people.kabir, id, left);
      await s.razorpaySays(orderId, { amountPaise: rupees(1_000) });
    }),
  );
}

// G-01: signed, paid part of the deposit, and backed out before moving in. Later another
// lease was drafted and cancelled. Empty now.
export function flatG01(s: Story, w: World): void {
  let leaseId = '';
  const start = s.month(3);
  s.on(s.month(4, 12), 11, async () => {
    const end = monthsFrom(start, 11);
    leaseId = await letTo(s, w, { flat: 'G-01', tenants: ['sneha'], start, end });
  });
  s.on(s.month(4, 15), 11, () => payDeposit(s, leaseId, w.people.sneha, rupees(5_000)));
  s.on(s.month(4, 24), 11, async () => {
    await s.post(s.owner, `/leases/${leaseId}/back-out`, { note: 'Took a job in another city' });
    const { id, balancePaise } = await prisma.deposit.findUniqueOrThrow({ where: { leaseId } });
    await s.post(s.owner, `/deposits/${id}/refunds`, {
      requestId: randomUUID(),
      amountPaise: balancePaise,
      method: 'UPI',
      paidOn: s.dayNow(),
      payeeTenantId: w.people.sneha.tenantId,
      reference: s.reference(),
    });
    await s.post(s.owner, `/deposits/${id}/settle`);
  });
  s.on(s.month(2, 5), 11, async () => {
    const from = s.month(1);
    const id = await draft(s, w, {
      flat: 'G-01',
      tenants: ['imran'],
      start: from,
      end: monthsFrom(from, 11),
    });
    await s.post(s.owner, `/leases/${id}/cancel`, { reason: 'Found a flat nearer to work' });
  });
  s.on(s.month(1, 15), 11, () =>
    s.post(s.owner, `/tenants/${w.people.imran.tenantId}/disable-login`),
  );
}
