import { randomUUID } from 'node:crypto';
import type {
  DocumentCategory,
  ExpenseCategory,
  MaintenanceCategory,
  MaintenancePriority,
} from '../../generated/prisma/enums.js';
import { addDays } from '../lib/dates.js';
import { prisma } from '../lib/prisma.js';
import type { World } from './households.js';
import type { FlatNumber, PersonKey } from './people.js';
import type { Story } from './story.js';

// What isn't rent: repairs, expenses, announcements, files, and the messages from Razorpay that
// need a look.

const VENDOR = { vendorName: 'Example Repairs', vendorPhone: '90000 00001' };

interface Problem {
  title: string;
  description: string;
  category: MaintenanceCategory;
  priority?: MaintenancePriority;
}

export function repairs(s: Story, w: World): void {
  const at = (id: string, action: string) => `/maintenance/${id}/${action}`;
  // Raised by a tenant about the flat they live in now.
  const raise = async (who: PersonKey, problem: Problem) => {
    const { tenantId } = w.people[who];
    const { id: leaseId } = await prisma.lease.findFirstOrThrow({
      where: { status: { in: ['ACTIVE', 'NOTICE'] }, tenants: { some: { tenantId } } },
    });
    const { request } = await s.post<{ request: { id: string } }>(
      w.people[who],
      '/me/maintenance',
      { requestId: randomUUID(), leaseId, ...problem },
    );
    return request.id;
  };

  // Done, confirmed by the tenant, and its cost entered.
  let tap = '';
  s.on(s.month(5, 10), 9.5, async () => {
    tap = await raise('rohan', {
      title: 'Kitchen tap leaks',
      description: 'It drips all night, and there is water under the sink.',
      category: 'PLUMBING',
      priority: 'HIGH',
    });
  });
  s.on(s.month(5, 11), 10, () => s.post(s.owner, at(tap, 'start'), VENDOR));
  s.on(s.month(5, 12), 16, async () => {
    await s.post(s.owner, at(tap, 'resolve'), { note: 'Washer and pipe replaced.' });
    await s.post(s.owner, '/expenses', {
      requestId: randomUUID(),
      category: 'REPAIRS',
      amountPaise: 85_000,
      incurredOn: s.dayNow(),
      description: 'Kitchen tap: new washer and pipe',
      payee: VENDOR.vendorName,
      paymentMethod: 'UPI',
      buildingId: w.places.sunrise,
      flatId: w.places.flats['101'],
      maintenanceRequestId: tap,
    });
  });
  s.on(s.month(5, 13), 20, () => s.post(w.people.rohan, `/me/maintenance/${tap}/confirm`));

  // Done, and closed by itself a week later.
  s.on(s.month(3, 7), 12, async () => {
    const id = await raise('arjun', {
      title: 'Ceiling fan wobbles',
      description: 'The fan in the living room shakes at full speed.',
      category: 'ELECTRICAL',
    });
    await s.post(s.owner, at(id, 'start'), VENDOR);
    await s.post(s.owner, at(id, 'resolve'), { note: 'Fan tightened and balanced.' });
  });

  // Turned down by the Owner, and taken back by the tenant.
  s.on(s.month(2, 9), 12, async () => {
    const id = await raise('priya', {
      title: 'Paint the balcony',
      description: 'We would like it in light blue.',
      category: 'PAINTING',
      priority: 'LOW',
    });
    await s.post(s.owner, at(id, 'cancel'), { reason: 'The outside keeps one colour' });
  });
  s.on(s.month(3, 19), 12, async () => {
    const id = await raise('vikram', {
      title: 'No hot water',
      description: 'The geyser stays cold.',
      category: 'APPLIANCE',
    });
    await s.post(w.people.vikram, `/me/maintenance/${id}/cancel`, { reason: 'It was the switch' });
  });

  // Open again: the first repair didn't hold.
  let bathroom = '';
  s.on(s.daysAgo(7), 12, async () => {
    bathroom = await raise('anita', {
      title: 'बाथरूम में पानी टपक रहा है',
      description: 'शॉवर बंद करने के बाद भी पानी टपकता रहता है।',
      category: 'PLUMBING',
      priority: 'HIGH',
    });
  });
  s.on(s.daysAgo(6), 11, () => s.post(s.owner, at(bathroom, 'start'), VENDOR));
  s.on(s.daysAgo(5), 11, () =>
    s.post(s.owner, at(bathroom, 'resolve'), { note: 'Shower valve cleaned.' }),
  );
  s.on(s.daysAgo(3), 19, () =>
    s.post(w.people.anita, `/me/maintenance/${bathroom}/reopen`, { reason: 'फिर से टपक रहा है' }),
  );

  // Done two days ago: the tenant can still reopen it.
  let ants = '';
  s.on(s.daysAgo(6), 12, async () => {
    ants = await raise('kabir', {
      title: 'Ants in the kitchen',
      description: 'They come in from behind the shelf.',
      category: 'PEST_CONTROL',
    });
  });
  s.on(s.daysAgo(2), 12, () =>
    s.post(s.owner, at(ants, 'resolve'), { note: 'Treated. Keep the shelf dry for a day.' }),
  );

  // Nobody has looked at it yet, only written.
  s.on(s.daysAgo(1), 20, async () => {
    const id = await raise('vikram', {
      title: 'Power trips when the oven is on',
      description: 'The main switch falls every time.',
      category: 'ELECTRICAL',
      priority: 'URGENT',
    });
    const note = 'Please leave the oven off. An electrician comes tomorrow.';
    await s.post(s.owner, at(id, 'comments'), { note });
  });

  // A shared part of the building, raised by the Owner.
  s.on(s.daysAgo(9), 10, async () => {
    const { request } = await s.post<{ request: { id: string } }>(s.owner, '/maintenance', {
      requestId: randomUUID(),
      buildingId: w.places.sunrise,
      title: 'Lift stops between floors',
      description: 'Twice this week, between the first and the second floor.',
      category: 'OTHER',
      priority: 'HIGH',
    });
    await s.post(s.owner, at(request.id, 'start'), {
      vendorName: 'Sample Lifts',
      vendorPhone: '90000 00002',
      scheduledFor: addDays(new Date(), 11).toISOString(),
    });
  });
}

export function expenses(s: Story, w: World): void {
  const spend = async (
    category: ExpenseCategory,
    description: string,
    amount: number,
    where: { buildingId?: string; flatId?: string } = {},
    paymentMethod: 'UPI' | 'BANK_TRANSFER' | 'CHEQUE' | 'CARD' | 'CASH' = 'UPI',
  ) =>
    (
      await s.post<{ expense: { id: string } }>(s.owner, '/expenses', {
        requestId: randomUUID(),
        category,
        description,
        amountPaise: amount * 100,
        incurredOn: s.dayNow(),
        paymentMethod,
        ...where,
      })
    ).expense.id;
  const sunrise = () => ({ buildingId: w.places.sunrise });
  const lakeview = () => ({ buildingId: w.places.lakeview });

  for (let ago = 7; ago >= 0; ago -= 1) {
    s.on(s.month(ago, 7), 9.75, async () => {
      await spend('CLEANING', 'Stairs and yard, monthly', 4_000, sunrise(), 'CASH');
      await spend('SECURITY', 'Night guard, monthly', 6_500, lakeview(), 'BANK_TRANSFER');
    });
    // Differs from month to month, as a bill does.
    s.on(s.month(ago, 9), 9.75, () =>
      spend('UTILITIES', 'Electricity for the lift and stairs', 1_900 + ago * 130, sunrise()),
    );
  }
  s.on(s.month(6, 15), 12, () =>
    spend('PROPERTY_TAX', 'Property tax, half a year', 18_500, sunrise(), 'BANK_TRANSFER'),
  );
  s.on(s.month(5, 3), 12, () =>
    spend('INSURANCE', 'Building insurance, one year', 9_600, lakeview(), 'CARD'),
  );
  s.on(s.month(4, 20), 12, () => spend('LEGAL', 'Accountant, yearly return', 5_000, {}, 'CHEQUE'));
  s.on(s.month(3, 11), 12, async () => {
    const id = await spend('MAINTENANCE', 'Water pump service', 2_200, sunrise());
    const twice = await spend('MAINTENANCE', 'Water pump service', 2_200, sunrise());
    await s.post(s.owner, `/expenses/${twice}/void`, { reason: 'Entered twice' });
    await s.patch(s.owner, `/expenses/${id}`, { payee: 'Sample Pumps' });
  });
  s.on(s.month(1, 8), 12, () =>
    spend('REPAIRS', 'Painting between tenants', 6_000, {
      ...lakeview(),
      flatId: w.places.flats['A-101'],
    }),
  );
}

export function announcements(s: Story, w: World): void {
  const add = async (body: object) =>
    (await s.post<{ announcement: { id: string } }>(s.owner, '/announcements', body)).announcement
      .id;
  let festival = '';
  s.on(s.month(6, 2), 10, async () => {
    const id = await add({
      buildingId: null,
      title: 'Rent is due on the 5th',
      body: 'You can pay online, or by UPI, bank transfer or cash. Your receipt appears in the app.',
      isPinned: true,
    });
    await s.post(s.owner, `/announcements/${id}/publish`);
  });
  s.on(s.month(2, 10), 10, async () => {
    festival = await add({
      buildingId: null,
      title: 'Festival lights on the terrace',
      body: 'Please keep the terrace door closed while the lights are up.',
    });
    await s.post(s.owner, `/announcements/${festival}/publish`);
  });
  s.on(s.month(2, 25), 10, () => s.post(s.owner, `/announcements/${festival}/archive`));
  s.on(s.daysAgo(3), 10, async () => {
    const id = await add({
      buildingId: w.places.sunrise,
      title: 'Water tank cleaning',
      body: 'No water between 10:00 and 13:00 next Sunday. Please store what you need.',
      expiresAt: addDays(new Date(), 14).toISOString(),
    });
    await s.post(s.owner, `/announcements/${id}/publish`);
  });
  // A draft: tenants don't see it.
  s.on(s.daysAgo(1), 10, () =>
    add({
      buildingId: w.places.sunrise,
      title: 'Lift out of service',
      body: 'The lift will be repaired this week. The day follows.',
    }),
  );
}

// Entries only. The files themselves would be at Cloudinary, which the demo never talks to, so
// opening one fails; the lists and who may see what are real.
export function files(s: Story, w: World): void {
  const leaseOn = (flat: FlatNumber) =>
    prisma.lease.findFirstOrThrow({
      where: { flatId: w.places.flats[flat], status: { in: ['ACTIVE', 'NOTICE'] } },
    });
  const add = (
    originalFilename: string,
    category: DocumentCategory,
    parent: { leaseId?: string; tenantId?: string; expenseId?: string; buildingId?: string },
    visibleToTenant = false,
  ) =>
    prisma.document.create({
      data: {
        cloudinaryPublicId: `demo/${randomUUID()}`,
        resourceType: 'RAW',
        mimeType: 'application/pdf',
        sizeBytes: 182_400,
        uploadedByUserId: s.owner.userId,
        originalFilename,
        category,
        visibleToTenant,
        ...parent,
      },
    });
  s.on(s.month(7, 2), 12, async () => {
    const { id } = await leaseOn('101');
    await add('signed-agreement-101.pdf', 'SIGNED_AGREEMENT', { leaseId: id }, true);
    await add('id-proof-priya.pdf', 'ID_PROOF', { tenantId: w.people.priya.tenantId });
    await add('property-papers.pdf', 'OTHER', { buildingId: w.places.sunrise });
  });
  s.on(s.month(5, 4), 12, async () => {
    const { id } = await prisma.expense.findFirstOrThrow({ where: { category: 'INSURANCE' } });
    await add('insurance-receipt.pdf', 'EXPENSE_RECEIPT', { expenseId: id });
  });
}

// Refunds made in Razorpay's own dashboard: the app can't know what they were for, so it asks
// the Owner. One dealt with, one open.
export function razorpayMessages(s: Story): void {
  const refundedElsewhere = (paymentId: string) =>
    s.webhook({ event: 'refund.created', refund: { paymentId, amountPaise: 50_000 } });
  s.on(s.month(2, 21), 15, async () => {
    await refundedElsewhere('pay_demoElsewhere1');
    const { id } = await prisma.webhookEvent.findFirstOrThrow({ where: { error: { not: null } } });
    await s.post(s.owner, `/webhook-events/${id}/resolve`, {
      note: 'A test refund I made in the dashboard',
    });
  });
  s.on(s.daysAgo(8), 15, () => refundedElsewhere('pay_demoElsewhere2'));
}
