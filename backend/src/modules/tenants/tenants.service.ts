import type { Prisma } from '../../../generated/prisma/client.js';
import type { LeaseStatus, LeaseTenantRole } from '../../../generated/prisma/enums.js';
import { env } from '../../config/env.js';
import { AppError, notFound, RateLimitedError } from '../../lib/AppError.js';
import { tenantArchivedError } from '../../lib/archivalErrors.js';
import { recordAudit } from '../../lib/audit.js';
import { expireLiveInvites, issueInvite, type IssuedInvite } from '../../lib/inviteTokens.js';
import type { AccessTokenClaims } from '../../lib/jwt.js';
import { mailer } from '../../lib/mailer.js';
import { liveLeaseWhere } from '../../lib/occupancy.js';
import { pageWhere, toPage, type Page } from '../../lib/pagination.js';
import { prisma } from '../../lib/prisma.js';
import { uniqueViolationIndex } from '../../lib/prismaErrors.js';
import { createFixedWindowLimiter } from '../../lib/rateLimiter.js';
import { redis } from '../../lib/redis.js';
import { lockTenantById } from '../../lib/tenantLocks.js';
import {
  flatSelect,
  leaseListInclude,
  toLeaseView,
  type LeaseView,
} from '../leases/leases.views.js';
import type { CreateTenantBody, ListTenantsQuery, UpdateTenantBody } from './tenants.schemas.js';

// Tenants and their invites (ARCHITECTURE.md §5 "Tenants and invites").
// Hotel terms: creating a tenant books a guest in advance; the invite is a sealed envelope
// with a one-time code they use to set their password (accepting it is piece 7).

export const INVITE_RESEND_LIMIT = 5;
export const INVITE_RESEND_WINDOW_SECONDS = 60 * 60;

// Re-sends per tenant. Only the Owner can call this, so it isn't about attackers guessing;
// it stops a stuck button or a hijacked Owner session from flooding a tenant's inbox.
const resendLimiter = createFixedWindowLimiter(redis, {
  prefix: 'tenants:rl:invite',
  limit: INVITE_RESEND_LIMIT,
  windowSeconds: INVITE_RESEND_WINDOW_SECONDS,
});

// Where a tenant's account stands, derived on every read (never stored, so never stale).
// The first rule that matches wins:
//   DISABLED        the Owner disabled login
//   ACTIVE          the tenant has set a password (accepted an invite)
//   INVITE_PENDING  the latest invite can still be used
//   INVITE_EXPIRED  invites were sent, none is usable now (re-send one)
//   NO_INVITE       never invited
export type AccountStatus =
  'DISABLED' | 'ACTIVE' | 'INVITE_PENDING' | 'INVITE_EXPIRED' | 'NO_INVITE';

// Every tenant read loads the user and the user's *latest* invite (a re-send expires the
// older ones, so the latest is the one that matters). For a list page, Prisma fetches the
// invites in one extra batched query, not one per tenant.
export const tenantInclude = {
  user: {
    include: {
      authTokens: {
        where: { type: 'INVITE' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 1,
      },
    },
  },
} satisfies Prisma.TenantInclude;

export type TenantRow = Prisma.TenantGetPayload<{ include: typeof tenantInclude }>;

function isLiveInvite(invite: { usedAt: Date | null; expiresAt: Date }, now: Date): boolean {
  return invite.usedAt === null && invite.expiresAt > now;
}

export function accountStatus(row: TenantRow, now: Date): AccountStatus {
  if (!row.user.loginEnabled) return 'DISABLED';
  if (row.user.passwordHash !== null) return 'ACTIVE';
  const latest = row.user.authTokens[0];
  if (latest === undefined) return 'NO_INVITE';
  return isLiveInvite(latest, now) ? 'INVITE_PENDING' : 'INVITE_EXPIRED';
}

// What the API returns for a tenant in a list: name, email and phone live on User.
export interface TenantView {
  id: string;
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  loginEnabled: boolean;
  hasPassword: boolean; // false = invite not accepted yet. The hash itself never leaves.
  accountStatus: AccountStatus;
  archivedAt: Date | null;
  createdAt: Date;
}

// `interface TenantDetail extends TenantView`: every TenantView field, plus the ones listed
// here. A function that accepts a TenantView also accepts a TenantDetail, and a field
// added to TenantView appears in both without being written twice.
// Phase 3 adds `leases` (this tenant's lease memberships) as a new key.
export interface TenantDetail extends TenantView {
  alternatePhone: string | null;
  permanentAddress: string | null;
  occupation: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  notes: string | null; // Owner-only
  lastLoginAt: Date | null;
  updatedAt: Date;
  invite: { expiresAt: Date } | null; // the live invite, if any
}

export interface InviteView {
  expiresAt: Date;
  emailSent: boolean;
}

// Explicit copies, like toPublicUser: a new column (or the password hash) is never sent
// by accident.
function toTenantView(row: TenantRow, now: Date): TenantView {
  return {
    id: row.id,
    userId: row.userId,
    name: row.user.name,
    email: row.user.email,
    phone: row.user.phone,
    loginEnabled: row.user.loginEnabled,
    hasPassword: row.user.passwordHash !== null,
    accountStatus: accountStatus(row, now),
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
  };
}

function toTenantDetail(row: TenantRow, now: Date): TenantDetail {
  const latest = row.user.authTokens[0];
  return {
    ...toTenantView(row, now),
    alternatePhone: row.alternatePhone,
    permanentAddress: row.permanentAddress,
    occupation: row.occupation,
    emergencyContactName: row.emergencyContactName,
    emergencyContactPhone: row.emergencyContactPhone,
    notes: row.notes,
    lastLoginAt: row.user.lastLoginAt,
    updatedAt: row.updatedAt,
    invite:
      latest !== undefined && isLiveInvite(latest, now) ? { expiresAt: latest.expiresAt } : null,
  };
}

// The token goes in the fragment (#...), which browsers never send to any server: it stays
// out of access logs and Referer headers, and link scanners that prefetch GET URLs can't
// use it up. The accept page (piece 7) reads it from location.hash and POSTs it.
export function inviteLink(rawToken: string): string {
  const url = new URL('/accept-invite', env.APP_URL);
  url.hash = `token=${rawToken}`;
  return url.toString();
}

// Called only after the transaction has committed, so no email ever goes out for a tenant
// or token that was rolled back. Returns whether the email went out. On failure it logs
// without the link, even if the provider's error message repeats it.
async function deliverInvite(tenant: TenantView, invite: IssuedInvite): Promise<boolean> {
  try {
    await mailer.sendInvite({
      to: tenant.email,
      name: tenant.name,
      link: inviteLink(invite.rawToken),
      expiresAt: invite.expiresAt,
    });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Invite email failed', {
      tenantId: tenant.id,
      error: message.replaceAll(invite.rawToken, '[redacted]'),
    });
    return false;
  }
}

function inviteNotAllowed(reason: string): AppError {
  return new AppError(409, reason, 'INVITE_NOT_ALLOWED');
}

// The list hides archived tenants, so "already exists" alone would leave the Owner
// wondering where. A read after the failed insert (outside the rolled-back transaction):
// if the email belongs to an archived tenant, say so and point to unarchive, the way back.
async function emailTakenError(email: string): Promise<AppError> {
  const holder = await prisma.user.findUnique({
    where: { email },
    select: { tenant: { select: { archivedAt: true } } },
  });
  // archivedAt is a Date (archived), null (live), or undefined (the Owner: no tenant row).
  const archived = Boolean(holder?.tenant?.archivedAt);
  const message = archived
    ? 'This email belongs to an archived tenant. Unarchive them instead.'
    : 'A user with this email already exists';
  return new AppError(409, message, 'EMAIL_TAKEN');
}

export async function createTenant(
  body: CreateTenantBody,
  actor: AccessTokenClaims,
  ip: string,
): Promise<{ tenant: TenantView; invite: InviteView | null }> {
  let created: { tenant: TenantView; invite: IssuedInvite | null };
  try {
    // One transaction: user, profile, token and audit row are saved together or not at all.
    created = await prisma.$transaction(async (tx) => {
      const now = new Date();
      // Created from the Tenant side with the User nested, so `user` is always included.
      const tenant = await tx.tenant.create({
        data: {
          user: {
            create: {
              role: 'TENANT',
              email: body.email,
              name: body.name,
              phone: body.phone ?? null,
              passwordHash: null, // set when the invite is accepted (piece 7)
              loginEnabled: true,
            },
          },
        },
        include: tenantInclude,
      });
      if (!body.sendInvite) {
        return { tenant: toTenantView(tenant, now), invite: null };
      }

      const invite = await issueInvite(tx, tenant.userId, now);
      // Audited only when an invite is issued: SPEC rule 8 lists "tenant invite", not
      // "tenant created". Never the token or its hash.
      await recordAudit(tx, {
        actorType: actor.role,
        actorUserId: actor.userId,
        action: 'TENANT_INVITED',
        entityType: 'TENANT',
        entityId: tenant.id,
        after: {
          email: tenant.user.email,
          expiresAt: invite.expiresAt.toISOString(),
          replacedInvites: 0,
        },
        ip,
      });
      // Re-read so the view includes the invite just issued (accountStatus INVITE_PENDING).
      const withInvite = await tx.tenant.findUniqueOrThrow({
        where: { id: tenant.id },
        include: tenantInclude,
      });
      return { tenant: toTenantView(withInvite, now), invite };
    });
  } catch (err) {
    // No "does this email exist?" query first: two requests could both see "no" and both
    // insert. The unique index decides. Postgres makes the second INSERT wait for the
    // first transaction, then fails it, and Prisma reports that as P2002. The Owner's own
    // email hits the same index.
    if (uniqueViolationIndex(err) === 'User_email_key') {
      throw await emailTakenError(body.email);
    }
    throw err;
  }

  if (!created.invite) {
    return { tenant: created.tenant, invite: null };
  }
  // The tenant exists even if the email fails: answer 201 with emailSent false, so the
  // Owner re-sends instead of creating again (which would be a 409).
  const emailSent = await deliverInvite(created.tenant, created.invite);
  return { tenant: created.tenant, invite: { expiresAt: created.invite.expiresAt, emailSent } };
}

export async function resendInvite(
  tenantId: string,
  actor: AccessTokenClaims,
  ip: string,
): Promise<InviteView> {
  const limit = await resendLimiter.hit(tenantId);
  if (!limit.allowed) {
    throw new RateLimitedError(limit.retryAfterSeconds);
  }

  const { tenant, invite } = await prisma.$transaction(async (tx) => {
    // Lock this tenant's row until commit. A second re-send (or, later, an archive or a
    // disable) for the same tenant waits here, then sees this one's result, so exactly one
    // invite is live afterwards. Convention: tenant state changes lock the Tenant row first.
    if (!(await lockTenantById(tx, tenantId))) {
      throw notFound('Tenant');
    }
    const row = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      include: tenantInclude,
    });
    if (row.archivedAt) {
      throw inviteNotAllowed('This tenant is archived. Unarchive them before sending an invite.');
    }
    if (!row.user.loginEnabled) {
      throw inviteNotAllowed(
        'Login is disabled for this tenant. Enable it before sending an invite.',
      );
    }
    if (row.user.passwordHash !== null) {
      throw inviteNotAllowed('This tenant has already accepted an invite and set a password.');
    }

    // Read the clock after taking the lock, so a re-send that waited sees the earlier
    // token as live and expires it.
    const now = new Date();
    // Expire, don't delete: the rows stay as history. Only live tokens are touched;
    // used and already-expired ones are left as they are.
    const replacedInvites = await expireLiveInvites(tx, row.userId, now);
    const issued = await issueInvite(tx, row.userId, now);
    await recordAudit(tx, {
      actorType: actor.role,
      actorUserId: actor.userId,
      action: 'TENANT_INVITED',
      entityType: 'TENANT',
      entityId: row.id,
      after: {
        email: row.user.email,
        expiresAt: issued.expiresAt.toISOString(),
        replacedInvites,
      },
      ip,
    });
    return { tenant: toTenantView(row, now), invite: issued }; // for the email: name, address
  });

  // Sending is the whole point of this request, so a failure is an error (502). The new
  // token exists, and retrying simply replaces it.
  if (!(await deliverInvite(tenant, invite))) {
    throw new AppError(
      502,
      'The invite was saved but the email could not be sent. Please try again.',
      'EMAIL_SEND_FAILED',
    );
  }
  return { expiresAt: invite.expiresAt, emailSent: true };
}

// ── The register: list, search, detail, edit ──

// Prisma's `contains` becomes SQL LIKE/ILIKE without escaping (checked against Postgres:
// "a_b" matched "axb", "50%" matched "500"). So the user's text is escaped here: a
// backslash before \, % and _, which Postgres LIKE treats as its escape character, makes
// each one match only itself.
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

// A search that is all digits (ignoring spaces and dashes) may be a phone number typed in
// a local form: "09876543210" or "919876543210". Drop the 0 or 91 so the 10 digits match
// the stored "+919876543210". Only for full-length forms (11 digits starting 0, 12 starting
// 91): dropping them from a short partial number like "9123" would match far too much.
function phoneDigits(compact: string): string | undefined {
  if (!/^\d+$/.test(compact)) return undefined;
  if (compact.length === 11 && compact.startsWith('0')) return compact.slice(1);
  if (compact.length === 12 && compact.startsWith('91')) return compact.slice(2);
  return undefined;
}

// Name, email or phone contains the text, ignoring case (ILIKE). The phone is matched with
// spaces and dashes removed, so "98765 43210" finds "+919876543210".
function searchWhere(search: string | undefined): Prisma.TenantWhereInput {
  if (search === undefined || search === '') {
    return {};
  }
  const compact = search.replace(/[\s-]/g, '');
  const conditions: Prisma.UserWhereInput[] = [
    { name: { contains: escapeLike(search), mode: 'insensitive' } },
    { email: { contains: escapeLike(search), mode: 'insensitive' } },
  ];
  if (compact !== '') {
    conditions.push({ phone: { contains: escapeLike(compact) } });
  }
  const digits = phoneDigits(compact);
  if (digits !== undefined) {
    conditions.push({ phone: { contains: digits } });
  }
  return { user: { OR: conditions } };
}

// Oldest first (id order, the cursor). The search is one more condition next to the
// archived filter and the cursor, so the cursor walks the matching set.
// GET /tenants rows also say where the tenant lives, so the list can show "101 · Sunrise
// Apartments (NOTICE)" without a request per row. ACTIVE and NOTICE only; an array because
// nothing stops one person renting two flats. List only: other tenant responses keep the
// plain TenantView. One batched query per relation level for the whole page.
const tenantListInclude = {
  ...tenantInclude,
  leaseMemberships: {
    where: { lease: liveLeaseWhere },
    select: { lease: { select: { id: true, status: true, startDate: true, flat: flatSelect } } },
  },
} satisfies Prisma.TenantInclude;

type TenantListRow = Prisma.TenantGetPayload<{ include: typeof tenantListInclude }>;

export interface TenantLiveLease {
  id: string;
  status: LeaseStatus;
  flat: { id: string; number: string };
  building: { id: string; name: string };
}

export interface TenantListItem extends TenantView {
  liveLeases: TenantLiveLease[]; // newest first
}

function toTenantListItem(row: TenantListRow, now: Date): TenantListItem {
  const liveLeases = row.leaseMemberships
    .map(({ lease }) => lease)
    .sort((a, b) => b.startDate.getTime() - a.startDate.getTime() || (a.id < b.id ? 1 : -1))
    .map((lease) => ({
      id: lease.id,
      status: lease.status,
      flat: { id: lease.flat.id, number: lease.flat.number },
      building: { id: lease.flat.floor.building.id, name: lease.flat.floor.building.name },
    }));
  return { ...toTenantView(row, now), liveLeases };
}

export async function listTenants(query: ListTenantsQuery): Promise<Page<TenantListItem>> {
  const now = new Date();
  const rows = await prisma.tenant.findMany({
    where: {
      AND: [
        query.archived ? {} : { archivedAt: null },
        searchWhere(query.search),
        pageWhere(query.cursor),
      ],
    },
    orderBy: { id: 'asc' },
    take: query.limit + 1,
    include: tenantListInclude,
  });
  const page = toPage(rows, query.limit);
  return {
    items: page.items.map((row) => toTenantListItem(row, now)),
    nextCursor: page.nextCursor,
  };
}

// An archived tenant is still readable. The Owner's own user has no Tenant row, so it's a
// 404 here like any unknown id.
export async function getTenant(id: string): Promise<TenantDetail> {
  const row = await prisma.tenant.findUnique({ where: { id }, include: tenantInclude });
  if (!row) {
    throw notFound('Tenant');
  }
  return toTenantDetail(row, new Date());
}

// One lease on the tenant page: the list view plus this tenant's role on it.
export interface TenantLeaseView extends LeaseView {
  role: LeaseTenantRole;
}

// The tenant's leases for GET /tenants/:id, as primary or co-tenant, every status, newest
// first. Loaded with the tenant in one findUnique (one query per relation level). Not
// paginated: a person's leases are a short list.
const tenantPageInclude = {
  ...tenantInclude,
  leaseMemberships: {
    include: { lease: { include: leaseListInclude } },
    orderBy: [{ lease: { startDate: 'desc' } }, { lease: { id: 'desc' } }],
  },
} satisfies Prisma.TenantInclude;

// GET /tenants/:id: { tenant, leases }. The writes (PATCH, login, archive) still answer
// with { tenant } only, through getTenant: they don't change leases, so the page keeps the
// leases it loaded.
export async function getTenantPage(
  id: string,
): Promise<{ tenant: TenantDetail; leases: TenantLeaseView[] }> {
  const row = await prisma.tenant.findUnique({ where: { id }, include: tenantPageInclude });
  if (!row) {
    throw notFound('Tenant');
  }
  return {
    tenant: toTenantDetail(row, new Date()),
    leases: row.leaseMemberships.map(({ role, lease }) => ({ ...toLeaseView(lease), role })),
  };
}

// Not audited: SPEC rule 8 lists tenant invite and login disable/enable, not profile edits.
export async function updateTenant(id: string, body: UpdateTenantBody): Promise<TenantDetail> {
  const { name, phone, ...profile } = body; // name and phone live on User, the rest on Tenant
  await prisma.$transaction(async (tx) => {
    // The Tenant row first, like every tenant change (lib/tenantLocks.ts).
    const locked = await lockTenantById(tx, id);
    if (!locked) {
      throw notFound('Tenant');
    }
    const { archivedAt } = await tx.tenant.findUniqueOrThrow({
      where: { id },
      select: { archivedAt: true },
    });
    if (archivedAt !== null) {
      throw tenantArchivedError();
    }
    // Prisma skips fields that are undefined (absent from the body); null clears a field.
    await tx.user.update({ where: { id: locked.userId }, data: { name, phone } });
    await tx.tenant.update({ where: { id }, data: profile });
  });
  return getTenant(id);
}
