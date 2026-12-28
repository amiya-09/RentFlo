import { prisma } from '../../lib/prisma.js';
import { errorMessage } from '../../lib/safeError.js';
import { AUTO_CLOSE_DAYS, closesAt } from './maintenance.rules.js';
import { lockRequest, moveRequest } from './maintenance.write.js';

// Closes what was resolved 7 days ago and nobody reopened (SPEC rule 4). The worker runs it every
// night at 02:00 and when it starts; a night missed is caught up by the next run. No email: the
// one that said "resolved" gave the date.

export interface AutoCloseRun {
  closed: number;
  failed: number;
}

export async function closeResolvedRequests(now: Date): Promise<AutoCloseRun> {
  const run: AutoCloseRun = { closed: 0, failed: 0 };
  const due = await prisma.maintenanceRequest.findMany({
    where: {
      status: 'RESOLVED',
      resolvedAt: { lte: new Date(now.getTime() - AUTO_CLOSE_DAYS * 86_400_000) },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const { id } of due) {
    try {
      const closed = await prisma.$transaction(async (tx) => {
        // Read again under the lock: a tenant may have confirmed or reopened it since.
        const request = await lockRequest(tx, id);
        if (
          request.status !== 'RESOLVED' ||
          request.resolvedAt === null ||
          now < closesAt(request.resolvedAt)
        ) {
          return false;
        }
        const system = { type: 'SYSTEM', userId: null } as const;
        await moveRequest(tx, request, 'CLOSED', system, null, { closedAt: now });
        return true;
      });
      run.closed += closed ? 1 : 0;
    } catch (err) {
      // One that fails doesn't stop the others; it's still due tomorrow.
      run.failed += 1;
      console.error("Couldn't close a resolved request", { id, error: errorMessage(err) });
    }
  }
  if (run.closed + run.failed > 0) {
    console.log('Resolved requests closed', run);
  }
  return run;
}
