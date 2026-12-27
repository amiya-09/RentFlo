import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, notFound } from '../../lib/AppError.js';
import { DEFAULT_BILLING_SETTINGS } from '../../lib/billingSettings.js';
import { toDateOnly } from '../../lib/dates.js';
import { prisma } from '../../lib/prisma.js';
import {
  agreementContent,
  agreementContentSchema,
  agreementSelect,
  type AgreementContent,
  type AgreementMoment,
} from './leases.agreement.content.js';
import { renderAgreement } from './leases.agreement.draw.js';
import { myLeaseWhere } from './myLeases.service.js';

// The agreement of a lease (group G, SPEC rule 12). Its text is stored once, at activation, and
// the PDF is drawn from that text whenever somebody asks. So a tenant's new name, a corrected
// address or a changed due day never alters what was agreed, and there's no file to lose.

async function writeContent(
  db: Prisma.TransactionClient,
  leaseId: string,
  moment: AgreementMoment,
  now: Date,
): Promise<AgreementContent> {
  const lease = await db.lease.findUniqueOrThrow({
    where: { id: leaseId },
    select: agreementSelect,
  });
  const settings = await db.appSettings.findUnique({ where: { id: 1 } });
  // No row only before the seed has run, as for billing.
  const business = settings ?? {
    ...DEFAULT_BILLING_SETTINGS,
    businessName: 'The Owner',
    businessAddress: '',
  };
  return agreementContent(lease, business, moment, now);
}

// Inside the activation transaction, once the lease is ACTIVE: one insert into our own database,
// nothing else. If the activation is rolled back, so is this.
export async function freezeAgreement(
  tx: Prisma.TransactionClient,
  leaseId: string,
  now: Date,
): Promise<void> {
  const content = await writeContent(tx, leaseId, 'ACTIVATION', now);
  await tx.leaseAgreement.create({ data: { leaseId, content, atActivation: true } });
}

async function frozenContent(leaseId: string): Promise<AgreementContent | null> {
  const row = await prisma.leaseAgreement.findUnique({ where: { leaseId } });
  return row === null ? null : agreementContentSchema.parse(row.content);
}

// A lease activated before agreements existed: its text is frozen now, and says so.
async function freezeLate(leaseId: string): Promise<AgreementContent> {
  const content = await writeContent(prisma, leaseId, 'LATER', new Date());
  // Two first downloads at the same moment: the first one's text is kept, and both get it.
  await prisma.leaseAgreement.createMany({
    data: [{ leaseId, content, atActivation: false }],
    skipDuplicates: true,
  });
  const frozen = await frozenContent(leaseId);
  if (frozen === null) {
    throw new Error(`The agreement of lease ${leaseId} wasn't stored`);
  }
  return frozen;
}

export interface Agreement {
  filename: string;
  pdf: Buffer;
}

async function agreementOf(where: Prisma.LeaseWhereInput): Promise<Agreement> {
  const lease = await prisma.lease.findFirst({
    where,
    select: { id: true, status: true, startDate: true },
  });
  if (lease === null) {
    throw notFound('Lease');
  }
  if (lease.status === 'CANCELLED') {
    throw new AppError(
      409,
      'This lease was cancelled before it started, so it has no agreement.',
      'INVALID_STATUS',
    );
  }
  const draft = lease.status === 'DRAFT';
  const content = draft
    ? await writeContent(prisma, lease.id, 'DRAFT', new Date())
    : ((await frozenContent(lease.id)) ?? (await freezeLate(lease.id)));
  // Only the date: a flat's number may hold characters a header can't carry.
  const filename = `lease-agreement-${toDateOnly(lease.startDate)}${draft ? '-draft' : ''}.pdf`;
  return { filename, pdf: await renderAgreement(content, { draft }) };
}

export function getAgreement(leaseId: string): Promise<Agreement> {
  return agreementOf({ id: leaseId });
}

// Everybody on the lease, as every /me lease read: a draft or somebody else's is a 404.
export function getMyAgreement(tenantId: string, leaseId: string): Promise<Agreement> {
  return agreementOf({ AND: [{ id: leaseId }, myLeaseWhere(tenantId)] });
}
