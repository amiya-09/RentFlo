import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client.js';
import { coreEnv } from '../config/coreEnv.js';

// Prisma 7 talks to Postgres through a driver adapter (the `pg` library).
const adapter = new PrismaPg({ connectionString: coreEnv.DATABASE_URL });

export const prisma = new PrismaClient({ adapter });
