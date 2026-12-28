import { addDays, lastDayOfMonth } from '../lib/dates.js';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { runMonthlyBilling } from '../modules/billing/monthlyBilling.js';

// One run of the billing job, for the speed script: next month's, so every live lease is billed.
const nextMonth = addDays(lastDayOfMonth(new Date()), 1);
await runMonthlyBilling(new Date(nextMonth.getTime() + 12 * 3_600_000));
await Promise.all([prisma.$disconnect(), redis.quit()]);
