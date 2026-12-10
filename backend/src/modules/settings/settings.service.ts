import type { Prisma } from '../../../generated/prisma/client.js';
import { notFound, validationFailed } from '../../lib/AppError.js';
import { recordAudit } from '../../lib/audit.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { prisma } from '../../lib/prisma.js';
import { lockSettings } from './settings.locks.js';
import type { UpdateSettingsBody } from './settings.schemas.js';

// The single settings row (id 1), created by the seed. Not cached: it's one primary-key read.

const SETTINGS_ID = 1;

const settingsSelect = {
  businessName: true,
  businessAddress: true,
  invoiceGenerationDay: true,
  invoiceDueDay: true,
  timezone: true,
  updatedAt: true,
} as const satisfies Prisma.AppSettingsSelect;

export type SettingsView = Prisma.AppSettingsGetPayload<{ select: typeof settingsSelect }>;

// The fields PATCH may change, for the "what changed" diff.
const SETTINGS_KEYS = [
  'businessName',
  'businessAddress',
  'invoiceGenerationDay',
  'invoiceDueDay',
  'timezone',
] as const satisfies readonly (keyof UpdateSettingsBody)[];

// GET /settings. No row only on an unseeded database.
export async function getSettings(): Promise<SettingsView> {
  const settings = await prisma.appSettings.findUnique({
    where: { id: SETTINGS_ID },
    select: settingsSelect,
  });
  if (!settings) {
    throw notFound('Settings');
  }
  return settings;
}

// PATCH /settings, one transaction: lock the row, check the days against what is stored
// now, then write and audit only what changed. Issued invoices keep their due dates
// (invoices are immutable); new billing days apply to invoices issued from now on.
export async function updateSettings(
  body: UpdateSettingsBody,
  claims: AccessTokenClaims,
  ip: string,
): Promise<SettingsView> {
  return prisma.$transaction(async (tx) => {
    // Read and locked in one statement, so a PATCH that waited sees the one before it.
    const stored = await lockSettings(tx);
    if (!stored) {
      throw notFound('Settings');
    }
    checkDaysAgainstStored(body, stored);

    // Sending the stored values back is a no-op: no write (updatedAt stays), no audit row.
    const before: Record<string, string | number> = {};
    const after: Record<string, string | number> = {};
    for (const key of SETTINGS_KEYS) {
      const sent = body[key];
      if (sent !== undefined && sent !== stored[key]) {
        before[key] = stored[key];
        after[key] = sent;
      }
    }
    if (Object.keys(after).length === 0) {
      return stored;
    }
    const updated = await tx.appSettings.update({
      where: { id: SETTINGS_ID },
      data: body,
      select: settingsSelect,
    });
    await recordAudit(tx, {
      actorType: claims.role,
      actorUserId: claims.userId,
      action: 'SETTINGS_UPDATED',
      entityType: 'SETTINGS',
      entityId: String(SETTINGS_ID),
      before,
      after,
      ip,
    });
    return updated;
  });
}

// Only one of the two days sent: compare it with the stored other day. (Both sent is
// checked by the schema.) The same 400 shape as a Zod failure, on the field that was sent.
function checkDaysAgainstStored(
  body: UpdateSettingsBody,
  stored: { invoiceGenerationDay: number; invoiceDueDay: number },
): void {
  const { invoiceGenerationDay: generation, invoiceDueDay: due } = body;
  if (generation !== undefined && due !== undefined) {
    return;
  }
  if (due !== undefined && due < stored.invoiceGenerationDay) {
    throw validationFailed([
      {
        path: ['invoiceDueDay'],
        message: `The due day (${due}) must be on or after the generation day (${stored.invoiceGenerationDay})`,
      },
    ]);
  }
  if (generation !== undefined && generation > stored.invoiceDueDay) {
    throw validationFailed([
      {
        path: ['invoiceGenerationDay'],
        message: `The generation day (${generation}) must be on or before the due day (${stored.invoiceDueDay})`,
      },
    ]);
  }
}
