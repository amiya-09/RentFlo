import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { BillingSettings } from '../../lib/billingSettings.js';
import { dayLabel, todayIn } from '../../lib/dates.js';
import { formatRupees } from '../../lib/money.js';
import { rosterOrder } from './leases.views.js';

// What a lease agreement says (group G, SPEC rule 12), as plain text: no database and no PDF in
// here. The result is what gets frozen, so it holds every word that's printed, clauses included:
// changing a clause below changes future agreements and no earlier one.
//
// Drafted by a programmer, not a lawyer. The Owner reads it before using it.

export const agreementSelect = {
  startDate: true,
  endDate: true,
  monthlyRentPaise: true,
  depositPaise: true,
  noticePeriodDays: true,
  terms: true,
  activatedAt: true,
  previousLease: { select: { startDate: true } },
  tenants: {
    select: {
      tenantId: true,
      role: true,
      tenant: { select: { user: { select: { name: true } } } },
    },
  },
  flat: {
    select: {
      number: true,
      floor: {
        select: {
          number: true,
          label: true,
          building: {
            select: {
              name: true,
              addressLine1: true,
              addressLine2: true,
              city: true,
              state: true,
              pincode: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.LeaseSelect;

export type AgreementRow = Prisma.LeaseGetPayload<{ select: typeof agreementSelect }>;

export interface AgreementSettings extends BillingSettings {
  businessName: string;
  businessAddress: string;
}

// Checked when it's read back too: the database only knows it as JSON.
export const agreementContentSchema = z.object({
  owner: z.object({ name: z.string(), address: z.string() }),
  prepared: z.string(), // when, and what that says about the text
  facts: z.array(z.object({ label: z.string(), value: z.string() })),
  clauses: z.array(z.object({ heading: z.string(), paragraphs: z.array(z.string()) })),
  signatures: z.array(z.object({ role: z.string(), name: z.string() })),
});
export type AgreementContent = z.infer<typeof agreementContentSchema>;
type Clause = AgreementContent['clauses'][number];

// DRAFT: made for every download and never stored. ACTIVATION: frozen with the lease. LATER: the
// lease was already active when agreements were added, so it's frozen at the first download.
export type AgreementMoment = 'DRAFT' | 'ACTIVATION' | 'LATER';

function preparedLine(moment: AgreementMoment, today: string, activatedOn: string | null): string {
  switch (moment) {
    case 'DRAFT':
      return `Draft of ${today}. Not agreed yet: it can still change until the lease is activated.`;
    case 'ACTIVATION':
      return `Prepared on ${today}, when the lease was activated.`;
    case 'LATER': {
      const activated = activatedOn === null ? '' : ` (${activatedOn})`;
      return `Prepared on ${today}, from the records of that day. It is not the text from the day the lease was activated${activated}.`;
    }
  }
}

function oneLine(text: string): string {
  return text.replace(/,?\s*\n\s*/g, ', ');
}

function ordinal(day: number): string {
  const teen = day % 100 >= 11 && day % 100 <= 13;
  const ending = teen ? 'th' : (['th', 'st', 'nd', 'rd'][day % 10] ?? 'th');
  return `${day}${ending}`;
}

const days = (count: number) => (count === 1 ? '1 day' : `${count} days`);

// "Priya, Arjun and Meera"
function listOf(names: string[]): string {
  const last = names.at(-1) ?? '';
  return names.length < 2 ? last : `${names.slice(0, -1).join(', ')} and ${last}`;
}

export function agreementContent(
  lease: AgreementRow,
  settings: AgreementSettings,
  moment: AgreementMoment,
  now: Date,
): AgreementContent {
  const dayOf = (at: Date) => dayLabel(todayIn(settings.timezone, at));
  const { floor } = lease.flat;
  const { building } = floor;
  const flat = oneLine(`${lease.flat.number}, ${building.name}`);
  const street = [building.addressLine1, building.addressLine2].filter((part) => part !== null);
  const address = oneLine(
    `${street.join(', ')}, ${building.city}, ${building.state} ${building.pincode}`,
  );
  const owner = {
    name: oneLine(settings.businessName),
    address: oneLine(settings.businessAddress),
  };
  const members = lease.tenants
    .map((m) => ({ id: m.tenantId, name: oneLine(m.tenant.user.name), role: m.role }))
    .sort(rosterOrder);
  const names = members.map(({ name }) => name);
  const several = names.length > 1;
  const [start, end] = [dayLabel(lease.startDate), dayLabel(lease.endDate)];
  const rent = formatRupees(lease.monthlyRentPaise);
  const deposit = formatRupees(lease.depositPaise);
  const { noticePeriodDays: notice, previousLease } = lease;
  const dueAfter = settings.invoiceDueDay - settings.invoiceGenerationDay;

  // null: a clause this lease doesn't need.
  const clauses: (Clause | null)[] = [
    {
      heading: 'The parties',
      paragraphs: [
        `This agreement is between ${owner.name} (“the Owner”) and ${listOf(names)} (“the Tenant”).`,
        ...(several
          ? [
              'The Tenant means all of these people together, and each of them alone. Each one is responsible for the whole rent and for everything else the Tenant owes under this agreement, not only for a share.',
            ]
          : []),
      ],
    },
    {
      heading: 'The flat and its use',
      paragraphs: [
        `The Owner lets flat ${flat} (“the flat”) to the Tenant, as a home for the Tenant and their family.`,
        "Without the Owner's written consent, the Tenant will not sublet the flat or hand it over to anybody else, run a business from it that brings in customers or staff, or make structural changes to it.",
      ],
    },
    {
      heading: 'How long it lasts',
      paragraphs: [
        `The lease starts on ${start} and is agreed until ${end}.`,
        `If neither side ends it by ${end}, it carries on from month to month on these same terms, until one side gives notice or a new agreement replaces it.`,
        ...(previousLease === null
          ? []
          : [
              `This agreement renews the one that started on ${dayLabel(previousLease.startDate)}, and replaces it from ${start}. The deposit and any credit held under that agreement are carried over to this one. Whatever is still unpaid under it stays payable.`,
            ]),
      ],
    },
    {
      heading: 'Rent',
      paragraphs: [
        `The rent is ${rent} a month, due on the ${ordinal(settings.invoiceDueDay)} of that month. An invoice issued late or part-way through a month is due no earlier than ${dueAfter === 0 ? 'the day' : `${days(dueAfter)} after`} it is issued.`,
        'If the lease starts or ends part-way through a month, the rent for that month is charged by the day: the monthly rent divided by the days in that month, times the days the lease ran in it. The first and the last day both count.',
        'The Owner gives a receipt for every payment. There is no late fee.',
      ],
    },
    {
      heading: 'Security deposit',
      paragraphs:
        lease.depositPaise === 0
          ? ['No security deposit is payable.']
          : [
              `The Tenant pays a security deposit of ${deposit}. The Owner keeps it while the lease runs, and it earns no interest. The Tenant may not treat it as rent.`,
              'When the lease ends and the flat has been handed back, the Owner may take from the deposit any unpaid rent and charges, and the cost of repairing damage beyond normal wear. The Owner tells the Tenant what was taken and why, and returns the rest within 30 days of the flat being handed back.',
            ],
    },
    {
      heading: 'Ending the lease',
      paragraphs: [
        notice === 0
          ? 'Either side may end the lease by telling the other in writing. No notice period applies.'
          : `Either side may end the lease by giving the other at least ${notice === 1 ? "1 day's" : `${notice} days'`} notice in writing.`,
        'Rent is payable up to and including the last day of the lease.',
        lease.depositPaise === 0
          ? 'If the Tenant withdraws before the lease starts, no rent is due. A cancellation charge is payable only if the further terms name one.'
          : 'If the Tenant withdraws before the lease starts, no rent is due and the deposit is returned, less any cancellation charge written in the further terms.',
      ],
    },
    {
      heading: 'Bills',
      paragraphs: [
        'The Tenant pays for the electricity, water, gas, internet and similar services they use in the flat, unless the Owner has agreed in writing to pay for one of them. If the Owner pays such a bill for the Tenant, the Owner may add it to an invoice.',
      ],
    },
    {
      heading: 'Care and repairs',
      paragraphs: [
        'The Tenant keeps the flat clean and in good order, and tells the Owner soon about anything that breaks or leaks.',
        'The Owner keeps the structure, the plumbing and the electrical wiring in working order, and repairs what wears out through normal use. The Tenant pays for damage caused by carelessness or misuse, by them or by their guests.',
      ],
    },
    {
      heading: "The Owner's visits",
      paragraphs: [
        "The Owner, or somebody the Owner sends, may enter the flat to inspect it, repair it or show it to a future tenant, at a reasonable hour and with at least 24 hours' notice. In an emergency, such as a fire or a burst pipe, no notice is needed.",
      ],
    },
    {
      heading: 'Handing the flat back',
      paragraphs: [
        'On the last day of the lease the Tenant gives back the flat and all its keys, empty of their belongings, and in the condition they received it in, apart from normal wear.',
      ],
    },
    {
      heading: 'Changes',
      paragraphs: [
        'A change to this agreement counts only if both sides agree to it in writing. If somebody joins or leaves the people named as the Tenant, a new agreement is made.',
      ],
    },
    {
      heading: 'Law',
      paragraphs: [
        'The laws of India, and of the state the flat is in, apply to this agreement. Nothing in it takes away a right that the law gives to either side.',
      ],
    },
    lease.terms === null || lease.terms.trim() === ''
      ? null
      : {
          heading: 'Further terms',
          paragraphs: [
            'Where these further terms say something different from the clauses above, the further terms apply.',
            // As the Owner typed them, line by line.
            ...lease.terms
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line !== ''),
          ],
        },
  ];

  return {
    owner,
    prepared: preparedLine(
      moment,
      dayOf(now),
      lease.activatedAt === null ? null : dayOf(lease.activatedAt),
    ),
    facts: [
      { label: 'Flat', value: `${flat}\n${address}` },
      {
        label: 'Floor',
        value: floor.label === null ? String(floor.number) : oneLine(floor.label),
      },
      { label: several ? 'Tenants' : 'Tenant', value: names.join('\n') },
      { label: 'Term', value: `${start} to ${end}` },
      { label: 'Rent', value: `${rent} a month` },
      { label: 'Security deposit', value: lease.depositPaise === 0 ? 'None' : deposit },
      { label: 'Notice period', value: notice === 0 ? 'None' : days(notice) },
    ],
    clauses: clauses.filter((clause) => clause !== null),
    signatures: [
      { role: 'Owner', name: owner.name },
      ...names.map((name) => ({ role: 'Tenant', name })),
      { role: 'Witness 1', name: '' },
      { role: 'Witness 2', name: '' },
    ],
  };
}
