// Seeds the single Owner account and the AppSettings row.
// Safe to run repeatedly: it creates what is missing and never overwrites existing data.
// Run with: npm run db:seed
import 'dotenv/config';
import { z } from 'zod';
import { hashPassword } from '../src/lib/password.js';
import { prisma } from '../src/lib/prisma.js';

const seedEnvSchema = z.object({
  // Stored lowercased so the unique index on User.email is effectively case-insensitive.
  OWNER_EMAIL: z.string().trim().toLowerCase().pipe(z.email()),
  OWNER_NAME: z.string().trim().min(1),
  OWNER_PASSWORD: z.string().min(12, 'OWNER_PASSWORD must be at least 12 characters'),
  BUSINESS_NAME: z.string().trim().min(1),
  BUSINESS_ADDRESS: z.string().trim().min(1),
});

async function main(): Promise<void> {
  const parsed = seedEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error('Seed: invalid environment variables:');
    console.error(z.prettifyError(parsed.error));
    process.exitCode = 1;
    return;
  }
  const config = parsed.data;

  // upsert with an empty `update` means "create if missing, otherwise leave alone",
  // so re-seeding never undoes settings the Owner later changed in the app.
  await prisma.appSettings.upsert({
    where: { id: 1 },
    update: {},
    create: {
      id: 1,
      businessName: config.BUSINESS_NAME,
      businessAddress: config.BUSINESS_ADDRESS,
    },
  });
  console.log('AppSettings: ready.');

  // The partial unique index "User_single_owner" guarantees there can only ever be one.
  const existingOwner = await prisma.user.findFirst({ where: { role: 'OWNER' } });
  if (existingOwner) {
    console.log(`Owner: already exists (${existingOwner.email}); left unchanged.`);
    return;
  }

  await prisma.user.create({
    data: {
      role: 'OWNER',
      email: config.OWNER_EMAIL,
      name: config.OWNER_NAME,
      passwordHash: await hashPassword(config.OWNER_PASSWORD),
    },
  });
  console.log(`Owner: created (${config.OWNER_EMAIL}).`);
}

main()
  .catch((error: unknown) => {
    console.error('Seed failed:', error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
