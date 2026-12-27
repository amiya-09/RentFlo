import { prisma } from './prisma.js';

// Who a receipt or an invoice comes from, and in whose time zone its days are.
export interface BusinessDetails {
  businessName: string;
  businessAddress: string;
  timezone: string;
}

export async function readBusinessDetails(document: 'receipt' | 'invoice') {
  const settings = await prisma.appSettings.findUnique({
    where: { id: 1 },
    select: { businessName: true, businessAddress: true, timezone: true },
  });
  if (!settings) {
    // Only before the seed has run. A document that doesn't say who it comes from is
    // worthless, so this is a 500, not a default.
    throw new Error(
      `No settings row, so the ${document} has no business name. Run npm run db:seed.`,
    );
  }
  return settings satisfies BusinessDetails;
}
