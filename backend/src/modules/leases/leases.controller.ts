import type { Request, Response } from 'express';
import { clientIp } from '../../lib/clientIp.js';
import { parseIdParam } from '../../lib/validation.js';
import { getTenantId } from '../../middleware/requireActiveTenant.js';
import { getAuth } from '../../middleware/requireAuth.js';
import {
  createLeaseBodySchema,
  backOutBodySchema,
  changeDepositBodySchema,
  endLeaseBodySchema,
  endPreviewQuerySchema,
  listLeasesQuerySchema,
  cancelLeaseBodySchema,
  recordNoticeBodySchema,
  renewLeaseBodySchema,
  replaceLeaseTenantsBodySchema,
  updateLeaseBodySchema,
} from './leases.schemas.js';
import {
  cancelLease,
  changeMoveOutDate,
  createLease,
  getLease,
  listLeases,
  recordNotice,
  renewLease,
  replaceLeaseTenants,
  updateLease,
  withdrawNotice,
} from './leases.service.js';
import { activateLease } from './leases.activate.js';
import { getAgreement, getMyAgreement, type Agreement } from './leases.agreement.js';
import { previewActivation } from './leases.renew.activate.js';
import { backOutLease, previewBackOut } from './leases.backOut.js';
import { changeDepositAmount } from './leases.depositAmount.js';
import { endLease, previewEnd } from './leases.end.js';
import { getMyLease, listMyLeases } from './myLeases.service.js';

// ZodErrors from .parse() become 400 "Validation failed" with details (errorHandler).

// 201 { lease, warnings }
export async function createLeaseHandler(req: Request, res: Response): Promise<void> {
  const body = createLeaseBodySchema.parse(req.body);
  res.status(201).json(await createLease(body, getAuth(req), clientIp(req)));
}

export async function listLeasesHandler(req: Request, res: Response): Promise<void> {
  const query = listLeasesQuerySchema.parse(req.query);
  res.status(200).json(await listLeases(query));
}

export async function getLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease'); // malformed or unknown → 404
  res.status(200).json({ lease: await getLease(leaseId) });
}

// The whole PDF, as for receipts: no link to pass on, and nothing kept by the browser.
function sendAgreement(res: Response, { filename, pdf }: Agreement): void {
  res
    .status(200)
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    })
    .send(pdf);
}

// GET /leases/:id/agreement. A draft's is stamped DRAFT; a cancelled lease has none (409).
export async function getAgreementHandler(req: Request, res: Response): Promise<void> {
  sendAgreement(res, await getAgreement(parseIdParam(req.params, 'Lease')));
}

// 200 { lease, warnings }. The id is parsed first (malformed → 404), then the body.
export async function updateLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = updateLeaseBodySchema.parse(req.body);
  res.status(200).json(await updateLease(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lease, warnings }
export async function replaceLeaseTenantsHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = replaceLeaseTenantsBodySchema.parse(req.body);
  res.status(200).json(await replaceLeaseTenants(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { previousLease, deposit, credit, rent, warnings }. Writes nothing (piece 28b).
export async function activatePreviewHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  res.status(200).json(await previewActivation(leaseId));
}

// 200 { lease, invites, warnings, previousLease, transfer } (the last two null unless it was a
// renewal). No body (like cancel).
export async function activateLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  res.status(200).json(await activateLease(leaseId, getAuth(req), clientIp(req)));
}

// 200 { lease }. Body { reason? }, or none at all.
export async function cancelLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = cancelLeaseBodySchema.parse(req.body ?? {});
  res.status(200).json(await cancelLease(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lease, warnings }
export async function recordNoticeHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = recordNoticeBodySchema.parse(req.body);
  res.status(200).json(await recordNotice(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lease, warnings }. The same body as the notice itself.
export async function changeMoveOutDateHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = recordNoticeBodySchema.parse(req.body);
  res.status(200).json(await changeMoveOutDate(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lease, warnings }. No body.
export async function withdrawNoticeHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  res.status(200).json(await withdrawNotice(leaseId, getAuth(req), clientIp(req)));
}

// 200 { creditNotes, newInvoices, depositInvoiceToClose, deposit, creditBalancePaise, warnings }:
// what ending on ?moveOutDate= would do. Refused with the same errors as ending.
export async function endPreviewHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const { moveOutDate } = endPreviewQuerySchema.parse(req.query);
  res.status(200).json(await previewEnd(leaseId, moveOutDate));
}

// 200 { lease, moveOut, warnings }
export async function endLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = endLeaseBodySchema.parse(req.body);
  res.status(200).json(await endLease(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lastDay, creditNotes, newInvoices, depositInvoiceToClose, deposit, creditBalancePaise,
// warnings }: what backing out would do (piece 28d). Refused with the same errors.
export async function backOutPreviewHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  res.status(200).json(await previewBackOut(leaseId));
}

// 200 { lease, moveOut, warnings }, as `end`. Body optional: { note? }.
export async function backOutHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = backOutBodySchema.parse(req.body);
  res.status(200).json(await backOutLease(leaseId, body, getAuth(req), clientIp(req)));
}

// 200 { lease, depositChange }: the lease as it now stands, and what changed (piece 28e).
// Body: { depositPaise, reason }.
export async function changeDepositHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  const body = changeDepositBodySchema.parse(req.body);
  res.status(200).json(await changeDepositAmount(leaseId, body, getAuth(req), clientIp(req)));
}

// 201 { lease, warnings }: the new renewal draft. No body (any key is a 400).
export async function renewLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  renewLeaseBodySchema.parse(req.body);
  res.status(201).json(await renewLease(leaseId, getAuth(req), clientIp(req)));
}

// ── Tenant portal (/me, me.routes.ts) ──

// 200 { items }: the logged-in tenant's leases.
export async function listMyLeasesHandler(req: Request, res: Response): Promise<void> {
  res.status(200).json(await listMyLeases(getTenantId(req)));
}

// 200 { lease }. A malformed id is a 404, like any lease the tenant can't see.
export async function getMyLeaseHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  res.status(200).json({ lease: await getMyLease(getTenantId(req), leaseId) });
}

// GET /me/leases/:id/agreement. The same PDF as the Owner's, for anybody on the lease.
export async function getMyAgreementHandler(req: Request, res: Response): Promise<void> {
  const leaseId = parseIdParam(req.params, 'Lease');
  sendAgreement(res, await getMyAgreement(getTenantId(req), leaseId));
}
