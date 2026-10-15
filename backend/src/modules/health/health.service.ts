import { prisma } from '../../lib/prisma.js';
import { redis } from '../../lib/redis.js';

export type ServiceStatus = 'up' | 'down';

export interface HealthReport {
  status: 'ok' | 'degraded';
  postgres: ServiceStatus;
  redis: ServiceStatus;
}

const CHECK_TIMEOUT_MS = 2000;

// Resolves to 'up' if the check succeeds in time, otherwise 'down'. Never throws.
async function check(probe: () => Promise<unknown>): Promise<ServiceStatus> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([probe(), timeout]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export async function getHealth(): Promise<HealthReport> {
  const [postgres, redisStatus] = await Promise.all([
    check(() => prisma.$queryRaw`SELECT 1`),
    check(() => redis.ping()),
  ]);

  return {
    status: postgres === 'up' && redisStatus === 'up' ? 'ok' : 'degraded',
    postgres,
    redis: redisStatus,
  };
}
