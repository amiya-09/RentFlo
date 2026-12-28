import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  addDays,
  daysInMonth,
  firstDayOfMonth,
  lastDayOfMonth,
  toDateOnly,
  toMonthString,
} from '../lib/dates.js';
import { agreementContent } from '../modules/leases/leases.agreement.content.js';

// Fills an empty database with years of one landlord's history, for the speed script (piece 78).
// Everything is made in memory, oldest first, and inserted with plain SQL, because going through
// the API would take an hour. The database's own rules stay on, so a row that breaks a CHECK, a
// UNIQUE or a foreign key stops the run, and checkLedgers() adds the money up afterwards.
//
// The same size always gives the same data: the "random" numbers come from a fixed seed.

export interface Size {
  buildings: number;
  floors: number; // per building
  flatsPerFloor: number;
  years: number;
  requests: number;
  expenses: number;
  documents: number;
  announcements: number;
}

export const SIZES = {
  A: {
    buildings: 5,
    floors: 8,
    flatsPerFloor: 5,
    years: 5,
    requests: 2500,
    expenses: 3000,
    documents: 2000,
    announcements: 120,
  },
  B: {
    buildings: 1,
    floors: 8,
    flatsPerFloor: 5,
    years: 5,
    requests: 500,
    expenses: 600,
    documents: 400,
    announcements: 24,
  },
} satisfies Record<string, Size>;

type Row = Record<string, unknown> & { createdAt?: string };

const FIRST = 'Aarav Asha Bilal Chitra Dev Esha Farhan Gauri Hari Isha Jai Kavya Laila Meera'.split(
  ' ',
);
const LAST = 'Bose Das Fernandes Gupta Iyer Joshi Khan Mehta Nair Patel Rao Sharma Singh'.split(
  ' ',
);
const HOUR = 3_600_000;
const SETTINGS = {
  businessName: 'Bench Properties',
  businessAddress: '1 Test Road, Pune 411001',
  invoiceGenerationDay: 1,
  invoiceDueDay: 5,
  timezone: 'Asia/Kolkata',
};

// A small generator with a seed (mulberry32), because Math.random() can't be given one.
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// The app's ids start with the moment they were made (UUIDv7), and its lists page by them, so the
// ids here must carry the moment the row pretends to be from.
function idAt(at: Date): string {
  const hex = at.getTime().toString(16).padStart(12, '0') + randomBytes(10).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function fill(db: pg.Client, size: Size, now: Date): Promise<void> {
  const random = seeded(78);
  const chance = (share: number) => random() < share;
  const between = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const at = (day: Date, hour: number) =>
    new Date(Math.min(day.getTime() + hour * HOUR + between(0, HOUR - 1), now.getTime()));
  const today = new Date(`${toDateOnly(now)}T00:00:00Z`);

  const tables: Record<string, Row[]> = {};
  const add = (table: string, row: Row) => void (tables[table] ??= []).push(row);

  const { rows: owners } = await db.query<{ id: string }>(
    `SELECT id FROM "User" WHERE role = 'OWNER'`,
  );
  const ownerId = owners[0]?.id;
  if (ownerId === undefined) {
    throw new Error('Run the seed first: there is no Owner');
  }

  // Emails and audit rows, written beside whatever caused them, as the app does.
  const audit = (action: string, entityType: string, entityId: string, when: Date, after: object) =>
    add('AuditLog', {
      id: idAt(when),
      actorType: action === 'INVOICE_ISSUED' ? 'SYSTEM' : 'OWNER',
      actorUserId: action === 'INVOICE_ISSUED' ? null : ownerId,
      action,
      entityType,
      entityId,
      after,
      createdAt: when.toISOString(),
    });
  const email = (
    type: string,
    userId: string,
    key: string,
    when: Date,
    invoiceId: string | null = null,
    data: object | null = null,
  ) =>
    add('NotificationLog', {
      id: idAt(when),
      userId,
      type,
      status: 'SENT',
      dedupeKey: `${key}:${type}:${userId}`,
      invoiceId,
      toEmail: `${userId}@example.com`,
      data,
      attempts: 1,
      nextAttemptAt: when.toISOString(),
      providerMessageId: randomUUID(),
      createdAt: when.toISOString(),
      sentAt: when.toISOString(),
    });

  // ── The property ──
  const start = addDays(today, -Math.round(size.years * 365.25));
  const opened = start.toISOString();
  const flats: { id: string; number: string; building: number; rentPaise: number }[] = [];
  const buildings = Array.from({ length: size.buildings }, (_, i) => ({
    id: idAt(start),
    name: `Building ${i + 1}`,
    addressLine1: `${i + 1} Test Road`,
    addressLine2: null,
    city: 'Pune',
    state: 'MH',
    pincode: '411001',
    createdAt: opened,
    updatedAt: opened,
  }));
  buildings.forEach((building, b) => {
    add('Building', building);
    for (let number = 1; number <= size.floors; number += 1) {
      const floorId = idAt(start);
      add('Floor', {
        id: floorId,
        buildingId: building.id,
        number,
        createdAt: opened,
        updatedAt: opened,
      });
      for (let n = 1; n <= size.flatsPerFloor; n += 1) {
        const flat = {
          id: idAt(start),
          number: `${String.fromCharCode(65 + b)}-${number}0${n}`,
          building: b,
          rentPaise: between(12, 45) * 100_000,
        };
        flats.push(flat);
        add('Flat', {
          id: flat.id,
          floorId,
          number: flat.number,
          bedrooms: between(1, 3),
          defaultRentPaise: flat.rentPaise,
          createdAt: opened,
          updatedAt: opened,
        });
      }
    }
  });

  // ── The people, the leases and the money ──
  interface Member {
    tenantId: string;
    userId: string;
    name: string;
  }
  // The lease a renewal takes over from.
  interface Previous {
    leaseId: string;
    depositId: string;
    members: Member[];
    start: Date;
  }
  const households: { leaseId: string; flat: (typeof flats)[number]; members: Member[] }[] = [];
  const live: typeof households = [];

  const newMember = (when: Date): Member => {
    const n = (tables['Tenant']?.length ?? 0) + 1;
    const member = {
      tenantId: idAt(when),
      userId: idAt(when),
      name: `${pick(FIRST)} ${pick(LAST)}`,
    };
    const stamps = { createdAt: when.toISOString(), updatedAt: when.toISOString() };
    add('User', {
      id: member.userId,
      email: `tenant${n}@example.com`,
      role: 'TENANT',
      name: member.name,
      phone: `90000${String(n).padStart(5, '0')}`,
      ...stamps,
    });
    add('Tenant', { id: member.tenantId, userId: member.userId, ...stamps });
    email('TENANT_INVITE', member.userId, `USER:${member.userId}`, when);
    return member;
  };

  interface Billed {
    leaseId: string;
    members: Member[];
    type: 'RENT' | 'DEPOSIT' | 'CHARGE';
    day: Date;
    lines: { kind: string; description: string; amountPaise: number }[];
    period?: { start: Date; end: Date; days: number; daysInMonth: number };
  }
  const invoice = (billed: Billed) => {
    const { leaseId, members, type, day, lines, period } = billed;
    const issued = at(day, 1);
    const row = {
      id: idAt(issued),
      number: '', // given at the end, in order of time
      leaseId,
      type,
      status: 'ISSUED',
      periodStart: period === undefined ? null : toDateOnly(period.start),
      periodEnd: period === undefined ? null : toDateOnly(period.end),
      daysBilled: period?.days ?? null,
      daysInMonth: period?.daysInMonth ?? null,
      totalPaise: lines.reduce((sum, line) => sum + line.amountPaise, 0),
      paidPaise: 0,
      issueDate: toDateOnly(day),
      dueDate: toDateOnly(addDays(day, 4)),
      createdAt: issued.toISOString(),
      updatedAt: issued.toISOString(),
    };
    add('Invoice', row);
    lines.forEach((line, sortOrder) =>
      add('InvoiceLine', {
        id: idAt(issued),
        invoiceId: row.id,
        ...line,
        sortOrder,
        createdAt: issued.toISOString(),
      }),
    );
    audit('INVOICE_ISSUED', 'INVOICE', row.id, issued, { type, totalPaise: row.totalPaise });
    for (const { userId } of members) {
      email('INVOICE_ISSUED', userId, `INVOICE:${row.id}`, at(day, 4), row.id);
      if (chance(0.4)) {
        email('PAYMENT_DUE_TODAY', userId, `INVOICE:${row.id}`, at(addDays(day, 4), 4), row.id);
      }
    }
    return row;
  };

  // Money received. `amountPaise` above what's owed becomes credit; the caller writes its ledger.
  const pay = (
    owed: ReturnType<typeof invoice>,
    members: Member[],
    day: Date,
    amountPaise: number,
    method: string = pick(['RAZORPAY', 'RAZORPAY', 'UPI_DIRECT', 'BANK_TRANSFER', 'CASH']),
  ) => {
    const when = at(day, between(5, 14));
    const id = idAt(when);
    const appliedPaise = Math.min(amountPaise, owed.totalPaise - owed.paidPaise);
    const internal = method === 'CREDIT' || method === 'DEPOSIT_ADJUSTMENT';
    const online = method === 'RAZORPAY';
    const payer = internal ? null : pick(members);
    const code = randomBytes(7).toString('hex');
    add('Payment', {
      id,
      invoiceId: owed.id,
      paidByTenantId: payer?.tenantId ?? null,
      method,
      status: 'SUCCEEDED',
      amountPaise,
      appliedPaise,
      receiptNumber: internal ? null : '', // as for invoices
      razorpayOrderId: online ? `order_${code}` : null,
      razorpayPaymentId: online ? `pay_${code}` : null,
      reference: method === 'BANK_TRANSFER' ? `UTR${code}` : null,
      requestId: internal || online ? null : randomUUID(),
      paidOn: toDateOnly(day),
      paidAt: online || method === 'CREDIT' ? when.toISOString() : null,
      createdAt: when.toISOString(),
      updatedAt: when.toISOString(),
    });
    owed.paidPaise += appliedPaise;
    owed.status = owed.paidPaise === owed.totalPaise ? 'PAID' : 'PARTIALLY_PAID';
    if (payer !== null) {
      const action = online ? 'PAYMENT_SUCCEEDED' : 'PAYMENT_RECORDED_OFFLINE';
      audit(action, 'PAYMENT', id, when, { amountPaise, appliedPaise, method });
      email('PAYMENT_RECEIVED', payer.userId, `PAYMENT:${id}`, when, owed.id, { paymentId: id });
    }
    if (online) {
      const said = { id: `pay_${code}`, order_id: `order_${code}`, status: 'captured' };
      add('WebhookEvent', {
        id: idAt(when),
        provider: 'RAZORPAY',
        eventId: `evt_${code}`,
        eventType: 'payment.captured',
        payload: { message: { event: 'payment.captured' }, payment: said, order: null },
        receivedAt: when.toISOString(),
        processedAt: when.toISOString(),
      });
    }
    return id;
  };

  const ledger = (table: 'DepositTransaction' | 'CreditTransaction', day: Date, row: Row) => {
    const when = at(day, 15);
    add(table, {
      id: idAt(when),
      reason: null,
      paymentId: null,
      number: null,
      requestId: null,
      payeeTenantId: null,
      refundMethod: null,
      occurredOn: toDateOnly(day),
      createdAt: when.toISOString(),
      ...row,
    });
    if (table === 'DepositTransaction') {
      audit('DEPOSIT_TRANSACTION_CREATED', 'DEPOSIT', String(row['depositId']), when, {
        type: row['type'],
        amountPaise: row['amountPaise'],
      });
    }
  };

  // One flat from the first day to today: households of 11-month leases, half of them renewed
  // once or more, with a few empty weeks between them.
  for (const flat of flats) {
    let day = addDays(start, between(0, 300));
    let previous = null as Previous | null;
    const newest = addDays(today, -3);
    while (day < newest) {
      const members: Member[] = previous?.members ?? [newMember(addDays(day, -10))];
      if (previous === null) {
        while (members.length < 4 && chance(0.35)) members.push(newMember(addDays(day, -9)));
      }
      const signed = at(addDays(day, -3), 6);
      const leaseId = idAt(signed);
      const endDate = addDays(day, 334);
      const over = endDate < today;
      const renewed = over && addDays(endDate, 1) < newest && chance(0.5);
      const noticeGiven = !over && chance(0.08);
      const depositPaise = flat.rentPaise * 2;
      const lease = {
        id: leaseId,
        flatId: flat.id,
        status: over ? 'ENDED' : noticeGiven ? 'NOTICE' : 'ACTIVE',
        startDate: toDateOnly(day),
        endDate: toDateOnly(endDate),
        moveOutDate: over
          ? toDateOnly(endDate)
          : noticeGiven
            ? toDateOnly(addDays(today, 20))
            : null,
        monthlyRentPaise: flat.rentPaise,
        depositPaise,
        creditBalancePaise: 0,
        previousLeaseId: previous?.leaseId ?? null,
        endReason: over ? (renewed ? 'RENEWED' : 'MOVED_OUT') : null,
        activatedAt: at(day, 5).toISOString(),
        endedAt: over ? at(endDate, 12).toISOString() : null,
        createdAt: signed.toISOString(),
        updatedAt: signed.toISOString(),
      };
      add('Lease', lease);
      members.forEach(({ tenantId }, i) =>
        add('LeaseTenant', {
          leaseId,
          tenantId,
          role: i === 0 ? 'PRIMARY' : 'CO_TENANT',
          addedAt: signed.toISOString(),
        }),
      );
      const { building, number } = flat;
      add('LeaseAgreement', {
        leaseId,
        content: agreementContent(
          {
            startDate: day,
            endDate,
            monthlyRentPaise: flat.rentPaise,
            depositPaise,
            noticePeriodDays: 30,
            terms: null,
            activatedAt: at(day, 5),
            previousLease: previous === null ? null : { startDate: previous.start },
            tenants: members.map((m, i) => ({
              tenantId: m.tenantId,
              role: i === 0 ? 'PRIMARY' : 'CO_TENANT',
              tenant: { user: { name: m.name } },
            })),
            flat: { number, floor: { number: 1, label: null, building: buildings[building]! } },
          },
          SETTINGS,
          'ACTIVATION',
          at(day, 5),
        ),
        atActivation: true,
        createdAt: at(day, 5).toISOString(),
      });
      audit('LEASE_CREATED', 'LEASE', leaseId, signed, { status: 'DRAFT' });
      audit('LEASE_ACTIVATED', 'LEASE', leaseId, at(day, 5), { status: 'ACTIVE' });

      // The deposit: collected from a new household, carried over by a renewal.
      const depositId = idAt(at(day, 5));
      const deposit = {
        id: depositId,
        leaseId,
        invoiceId: null as string | null,
        balancePaise: depositPaise,
        status: 'HELD',
        settledAt: null as string | null,
        createdAt: at(day, 5).toISOString(),
        updatedAt: at(day, 5).toISOString(),
      };
      if (previous === null) {
        const lines = [
          { kind: 'DEPOSIT', description: 'Security deposit', amountPaise: depositPaise },
        ];
        const owed = invoice({ leaseId, members, type: 'DEPOSIT', day, lines });
        deposit.invoiceId = owed.id;
        const paymentId = pay(owed, members, day, depositPaise);
        ledger('DepositTransaction', day, {
          depositId,
          type: 'COLLECTION',
          amountPaise: depositPaise,
          paymentId,
        });
      } else {
        ledger('DepositTransaction', day, {
          depositId: previous.depositId,
          type: 'TRANSFER_OUT',
          amountPaise: -depositPaise,
        });
        ledger('DepositTransaction', day, {
          depositId,
          type: 'TRANSFER_IN',
          amountPaise: depositPaise,
        });
      }
      add('Deposit', deposit);

      // Rent, a month at a time, and now and then something else.
      const lastBilled = over ? endDate : today;
      let creditPaise = 0;
      for (
        let month = firstDayOfMonth(day);
        month <= lastBilled;
        month = addDays(lastDayOfMonth(month), 1)
      ) {
        const from = month < day ? day : month;
        const to = over && endDate < lastDayOfMonth(month) ? endDate : lastDayOfMonth(month);
        const total = daysInMonth(month);
        const billedDays = to.getUTCDate() - from.getUTCDate() + 1;
        const cut = flat.rentPaise - Math.round((flat.rentPaise * billedDays) / total);
        const owed = invoice({
          leaseId,
          members,
          type: 'RENT',
          day: from,
          lines: [
            {
              kind: 'RENT',
              description: `Rent ${toMonthString(month)}`,
              amountPaise: flat.rentPaise,
            },
            ...(cut > 0
              ? [
                  {
                    kind: 'PRORATION_ADJUSTMENT',
                    description: `${billedDays} of ${total} days`,
                    amountPaise: -cut,
                  },
                ]
              : []),
          ],
          period: { start: from, end: to, days: billedDays, daysInMonth: total },
        });
        if (creditPaise > 0) {
          const paymentId = pay(owed, members, from, creditPaise, 'CREDIT');
          ledger('CreditTransaction', from, {
            leaseId,
            type: 'APPLIED',
            amountPaise: -creditPaise,
            paymentId,
          });
          creditPaise = 0;
        }
        const thisMonth = firstDayOfMonth(today) <= month;
        const payDay = addDays(from, between(0, 12));
        const rest = owed.totalPaise - owed.paidPaise;
        const lastOne = over && lastDayOfMonth(month) >= endDate;
        if (payDay > today || (thisMonth && chance(0.35))) {
          continue; // still owed
        }
        if (chance(0.12) && rest > 200_000) {
          const part = Math.floor(rest / 200_000) * 100_000;
          pay(owed, members, payDay, part);
          if (!thisMonth) pay(owed, members, addDays(payDay, 5), rest - part);
        } else if (!lastOne && !thisMonth && chance(0.04)) {
          creditPaise = 30_000; // ₹300 too much: next month's rent uses it
          const paymentId = pay(owed, members, payDay, rest + creditPaise, 'BANK_TRANSFER');
          ledger('CreditTransaction', payDay, {
            leaseId,
            type: 'OVERPAYMENT',
            amountPaise: creditPaise,
            paymentId,
          });
        } else {
          pay(owed, members, payDay, rest);
        }
        if (chance(0.12)) {
          const lines = [
            { kind: 'OTHER', description: 'Repairs', amountPaise: between(3, 40) * 10_000 },
          ];
          const charge = invoice({ leaseId, members, type: 'CHARGE', day: payDay, lines });
          pay(charge, members, payDay, charge.totalPaise);
        }
      }
      lease.creditBalancePaise = creditPaise;

      households.push({ leaseId, flat, members });
      if (!over) {
        live.push({ leaseId, flat, members });
        break;
      }
      audit('LEASE_ENDED', 'LEASE', leaseId, at(endDate, 12), { endReason: lease.endReason });
      if (renewed) {
        deposit.balancePaise = 0;
        deposit.status = 'SETTLED';
        deposit.settledAt = lease.endedAt;
        previous = { leaseId, depositId, members, start: day };
        day = addDays(endDate, 1);
        continue;
      }
      // Moved out: sometimes a repair is taken out of the deposit, and the rest goes back.
      const settledOn = addDays(endDate, 5) > today ? today : addDays(endDate, 5);
      let left = depositPaise;
      if (chance(0.3)) {
        const lines = [
          { kind: 'OTHER', description: 'Damages', amountPaise: between(5, 60) * 10_000 },
        ];
        const damages = invoice({ leaseId, members, type: 'CHARGE', day: settledOn, lines });
        const paymentId = pay(
          damages,
          members,
          settledOn,
          damages.totalPaise,
          'DEPOSIT_ADJUSTMENT',
        );
        left -= damages.totalPaise;
        ledger('DepositTransaction', settledOn, {
          depositId,
          type: 'DEDUCTION',
          amountPaise: -damages.totalPaise,
          paymentId,
        });
      }
      ledger('DepositTransaction', settledOn, {
        depositId,
        type: 'REFUND',
        amountPaise: -left,
        number: '',
        requestId: randomUUID(),
        payeeTenantId: members[0]!.tenantId,
        refundMethod: 'BANK_TRANSFER',
      });
      deposit.balancePaise = 0;
      deposit.status = 'SETTLED';
      deposit.settledAt = at(settledOn, 16).toISOString();
      previous = null;
      day = addDays(endDate, between(6, 50));
    }
  }

  // ── Everyday things ──
  const someDay = () => addDays(start, between(300, Math.round(size.years * 365.25) - 1));
  const requestIds: { id: string; flat: (typeof flats)[number] }[] = [];
  for (let i = 0; i < size.requests; i += 1) {
    const { leaseId, flat, members } = pick(households);
    const raiser = pick(members);
    const raised = at(someDay(), 6);
    const id = idAt(raised);
    requestIds.push({ id, flat });
    const recent = raised > addDays(today, -20);
    const status = recent ? pick(['OPEN', 'IN_PROGRESS', 'RESOLVED']) : 'CLOSED';
    const later = (days: number) =>
      new Date(Math.min(raised.getTime() + days * 24 * HOUR, now.getTime()));
    add('MaintenanceRequest', {
      id,
      buildingId: buildings[flat.building]!.id,
      flatId: flat.id,
      leaseId,
      raisedByTenantId: raiser.tenantId,
      title: 'The kitchen tap leaks',
      description: 'It drips all night, and the cupboard under it is wet.',
      category: pick(['PLUMBING', 'ELECTRICAL', 'APPLIANCE', 'CLEANING']),
      priority: pick(['LOW', 'MEDIUM', 'HIGH']),
      status,
      resolvedAt: status === 'RESOLVED' || status === 'CLOSED' ? later(4).toISOString() : null,
      closedAt: status === 'CLOSED' ? later(11).toISOString() : null,
      createdAt: raised.toISOString(),
      updatedAt: raised.toISOString(),
    });
    const steps = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
    steps.slice(0, steps.indexOf(status) + 1).forEach((toStatus, step) => {
      const when = later([0, 1, 4, 11][step]!);
      const actorType = ['TENANT', 'OWNER', 'OWNER', 'SYSTEM'][step]!;
      add('MaintenanceEvent', {
        id: idAt(when),
        requestId: id,
        kind: 'STATUS_CHANGE',
        fromStatus: steps[step - 1] ?? null,
        toStatus,
        actorType,
        actorUserId:
          actorType === 'TENANT' ? raiser.userId : actorType === 'OWNER' ? ownerId : null,
        createdAt: when.toISOString(),
      });
    });
  }
  for (let i = 0; i < size.expenses; i += 1) {
    const day = someDay();
    const when = at(day, 8);
    const id = idAt(when);
    const flat = pick(flats);
    add('Expense', {
      id,
      category: pick(['REPAIRS', 'MAINTENANCE', 'UTILITIES', 'CLEANING', 'SECURITY']),
      amountPaise: between(5, 300) * 10_000,
      incurredOn: toDateOnly(day),
      description: 'Bench expense',
      payee: 'Sharma Plumbing',
      paymentMethod: pick(['CASH', 'UPI', 'BANK_TRANSFER']),
      buildingId: buildings[flat.building]!.id,
      flatId: chance(0.5) ? flat.id : null,
      requestId: randomUUID(),
      createdAt: when.toISOString(),
      updatedAt: when.toISOString(),
    });
    audit('EXPENSE_CREATED', 'EXPENSE', id, when, { category: 'REPAIRS' });
  }
  for (let i = 0; i < size.documents; i += 1) {
    const when = at(someDay(), 9);
    const photo = i % 2 === 0;
    const { members } = pick(households);
    add('Document', {
      id: idAt(when),
      cloudinaryPublicId: `bench/${i}`,
      resourceType: photo ? 'IMAGE' : 'RAW',
      originalFilename: photo ? 'tap.jpg' : 'id.pdf',
      mimeType: photo ? 'image/jpeg' : 'application/pdf',
      sizeBytes: 500_000,
      category: photo ? 'MAINTENANCE_PHOTO' : 'ID_PROOF',
      visibleToTenant: true,
      uploadedByUserId: ownerId,
      tenantId: photo ? null : members[0]!.tenantId,
      maintenanceRequestId: photo ? pick(requestIds).id : null,
      createdAt: when.toISOString(),
    });
  }
  for (let i = 0; i < size.announcements; i += 1) {
    const when = at(someDay(), 7);
    const id = idAt(when);
    const building = pick(buildings);
    add('Announcement', {
      id,
      buildingId: chance(0.3) ? null : building.id,
      title: 'Water off on Sunday',
      body: 'The tank is being cleaned from 10:00 to 14:00.',
      publishedAt: when.toISOString(),
      createdAt: when.toISOString(),
      updatedAt: when.toISOString(),
    });
    for (const { members } of live) {
      email('ANNOUNCEMENT', members[0]!.userId, `ANNOUNCEMENT:${id}`, when, null, {
        announcementId: id,
      });
    }
  }

  // Oldest first, as the app would have written them. Then the numbers, with no gap.
  const byAge = (a: Row, b: Row) => String(a.createdAt).localeCompare(String(b.createdAt));
  for (const rows of Object.values(tables)) {
    if (rows[0]?.createdAt !== undefined) rows.sort(byAge);
  }
  const counters: Record<string, number> = {};
  const numberIn = (rows: Row[], field: string, kind: string, prefix: string) => {
    for (const row of rows) {
      if (row[field] !== '') continue;
      const year = String(row.createdAt).slice(0, 4);
      const value = (counters[`${kind}:${year}`] ?? 0) + 1;
      counters[`${kind}:${year}`] = value;
      row[field] = `${prefix}-${year}-${String(value).padStart(6, '0')}`;
    }
  };
  numberIn(tables['Invoice']!, 'number', 'INVOICE', 'INV');
  numberIn(tables['Payment']!, 'receiptNumber', 'RECEIPT', 'RCPT');
  numberIn(tables['DepositTransaction']!, 'number', 'REFUND', 'RFD');
  for (const [key, value] of Object.entries(counters)) add('Counter', { key, value });

  await db.query(`UPDATE "User" SET "createdAt" = $1 WHERE id = $2`, [opened, ownerId]);
  const parentsFirst = [
    ...['Building', 'Floor', 'Flat', 'User', 'Tenant', 'Lease', 'LeaseTenant', 'LeaseAgreement'],
    ...['Invoice', 'InvoiceLine', 'Payment', 'Deposit', 'DepositTransaction', 'CreditTransaction'],
    ...['MaintenanceRequest', 'MaintenanceEvent', 'Expense', 'Document', 'Announcement'],
    ...['NotificationLog', 'WebhookEvent', 'Counter', 'AuditLog'],
  ];
  for (const table of parentsFirst) {
    await insert(db, table, tables[table] ?? []);
  }
  // Postgres does this by itself within minutes of such a change; the run can't wait for it.
  await db.query('VACUUM ANALYZE');
}

// Postgres turns each JSON object into a row of the table's own type, enums and dates included.
async function insert(db: pg.Client, table: string, rows: Row[]): Promise<void> {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]!)
    .map((name) => `"${name}"`)
    .join(', ');
  for (let from = 0; from < rows.length; from += 2000) {
    await db.query(
      `INSERT INTO "${table}" (${columns})
       SELECT ${columns} FROM json_populate_recordset(null::"${table}", $1)`,
      [JSON.stringify(rows.slice(from, from + 2000))],
    );
  }
}

// Every total the app keeps beside its rows, compared with the rows. Run after filling, and again
// after measuring: the writes of the run must leave the books right too.
export async function checkLedgers(db: pg.Client): Promise<void> {
  const wrong = {
    'an invoice total that is not the sum of its lines': `
      SELECT i.id FROM "Invoice" i JOIN "InvoiceLine" l ON l."invoiceId" = i.id
      GROUP BY i.id HAVING i."totalPaise" <> sum(l."amountPaise")`,
    'an invoice paid by something else than its payments': `
      SELECT i.id FROM "Invoice" i LEFT JOIN "Payment" p
        ON p."invoiceId" = i.id AND p.status = 'SUCCEEDED'
      GROUP BY i.id HAVING i."paidPaise" <> coalesce(sum(p."appliedPaise"), 0)`,
    'a credit balance that is not its ledger': `
      SELECT l.id FROM "Lease" l LEFT JOIN "CreditTransaction" c ON c."leaseId" = l.id
      GROUP BY l.id HAVING l."creditBalancePaise" <> coalesce(sum(c."amountPaise"), 0)`,
    'a deposit that is not its ledger': `
      SELECT d.id FROM "Deposit" d LEFT JOIN "DepositTransaction" t ON t."depositId" = d.id
      GROUP BY d.id HAVING d."balancePaise" <> coalesce(sum(t."amountPaise"), 0)`,
    'a gap in the invoice numbers': `
      SELECT c.key FROM "Counter" c WHERE c.key LIKE 'INVOICE:%' AND c.value <>
        (SELECT count(*) FROM "Invoice" WHERE number LIKE 'INV-' || substr(c.key, 9) || '-%')`,
  };
  for (const [what, query] of Object.entries(wrong)) {
    const { rowCount } = await db.query(query);
    if (rowCount !== 0) {
      throw new Error(`The ledgers don't add up: ${rowCount} time(s) ${what}`);
    }
  }
}
