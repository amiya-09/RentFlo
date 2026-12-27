import type { MaintenanceStatus } from '../../../generated/prisma/enums.js';
import { AppError } from '../../lib/AppError.js';

// SPEC rule 4, ARCHITECTURE §3.5. OPEN → IN_PROGRESS → RESOLVED → CLOSED, with OPEN → RESOLVED for
// quick fixes, OPEN → CANCELLED, and RESOLVED → OPEN when the tenant says it isn't fixed.

export const AUTO_CLOSE_DAYS = 7;

// A resolved request closes by itself at this moment, and until then a tenant may reopen it.
export function closesAt(resolvedAt: Date): Date {
  return new Date(resolvedAt.getTime() + AUTO_CLOSE_DAYS * 86_400_000);
}

export const NOT_FINISHED_STATUSES = [
  'OPEN',
  'IN_PROGRESS',
] as const satisfies readonly MaintenanceStatus[];

export function isOver(status: MaintenanceStatus): boolean {
  return status === 'CLOSED' || status === 'CANCELLED';
}

export type OwnerAction = 'EDIT' | 'START' | 'RESOLVE' | 'CANCEL' | 'CLOSE' | 'COMMENT';
export type TenantAction = 'CANCEL' | 'CONFIRM' | 'REOPEN' | 'COMMENT';

export interface RequestState {
  number: number;
  status: MaintenanceStatus;
  resolvedAt: Date | null;
  raisedByTenantId: string | null;
}

// The one place that says what may be done with a request. The views send it as `allowedActions`
// (which buttons to show), and every write asks it again under the row lock.
export function ownerActions({ status, raisedByTenantId }: RequestState): OwnerAction[] {
  switch (status) {
    case 'OPEN':
      return ['EDIT', 'START', 'RESOLVE', 'CANCEL', 'COMMENT'];
    case 'IN_PROGRESS':
      return ['EDIT', 'RESOLVE', 'COMMENT'];
    case 'RESOLVED':
      // Whether a tenant's request is really fixed is theirs to say, or it closes by itself.
      return raisedByTenantId === null ? ['CLOSE', 'COMMENT'] : ['COMMENT'];
    case 'CLOSED':
    case 'CANCELLED':
      return [];
  }
}

// `lives`: they're on the household's lease now. Somebody who has moved out can only read.
export function tenantActions(
  { status, resolvedAt }: RequestState,
  lives: boolean,
  now: Date,
): TenantAction[] {
  if (!lives) {
    return [];
  }
  switch (status) {
    case 'OPEN':
      return ['CANCEL', 'COMMENT'];
    case 'IN_PROGRESS':
      return ['COMMENT'];
    case 'RESOLVED':
      return resolvedAt !== null && now < closesAt(resolvedAt)
        ? ['CONFIRM', 'REOPEN', 'COMMENT']
        : ['CONFIRM', 'COMMENT'];
    case 'CLOSED':
    case 'CANCELLED':
      return [];
  }
}

const CANT: Record<OwnerAction | TenantAction, string> = {
  EDIT: 'be changed',
  START: 'be started',
  RESOLVE: 'be resolved',
  CANCEL: 'be cancelled',
  CLOSE: 'be closed by you',
  CONFIRM: 'be confirmed',
  REOPEN: 'be reopened',
  COMMENT: 'take comments',
};

export function notAllowed(
  request: RequestState,
  action: OwnerAction | TenantAction,
  why?: string,
): AppError {
  return new AppError(
    409,
    why ?? `Request #${request.number} is ${request.status}, so it can't ${CANT[action]}.`,
    'INVALID_STATUS',
  );
}
