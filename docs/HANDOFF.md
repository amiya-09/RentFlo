# RentFlo: Handoff

Attach this at the start of a new Claude Code or claude.ai session. It says where the project stands and how I work. The repo is the source of truth: `CLAUDE.md` (rules), `docs/SPEC.md` (product), `docs/ARCHITECTURE.md` (technical design, the authority on anything technical). Notion holds the narrative and interview layer.

---

## 1. Who I am and how I work

I'm Amiya Singh. RentFlo is my **resume project**: a property-management app for one landlord (Owner) and their Tenants, replacing Excel, WhatsApp, notebooks and paper agreements. I must understand every line and defend it in interviews. I know Express and React but I'm rusty, and I'm **new to TypeScript**.

**Rules (from `CLAUDE.md`):**
1. Plan before coding: approach and edge cases, then wait for my OK.
2. One small piece at a time. Explain key decisions and list likely interview questions.
3. The first time a TypeScript feature appears, explain it in 2–3 lines and why it's used here (see section 7 for what's already taught). Avoid `any`. On a type error, explain it before fixing.
4. No new libraries without asking me. Follow the existing folder structure.
5. Never delete financial records (Invoice, Payment, Lease, Deposit); archive them.
6. Money is integer paise. Payment webhooks are idempotent. Billing, proration and payment logic get tests.
7. Never commit secrets; keep `.env.example` current.
8. After each task, say what to commit and suggest a commit message. **No `Co-Authored-By` or any attribution trailer.** I commit under my own name.
9. After each piece, update the seven Notion sections (section 9).

**Current workflow:**
- **Claude Code** plans each piece and waits for my OK, then builds it. After every piece it runs, from `backend/`:
  - `npm run typecheck`, `npm run lint` and **`npm run format:check`** (Prettier, `prettier --check .`).
  - Vitest **with the reset step skipped**, because Prisma blocks `migrate reset` when an AI agent runs it. It uses a temporary `backend/vitest.noreset.config.ts`, deleted after use. **The file is in `.gitignore`**, so it can never be committed. Its content:
    ```ts
    // TEMPORARY: same config without globalSetup (Prisma blocks migrate reset for agents). Deleted after use.
    import { defineConfig } from 'vitest/config';
    import base from './vitest.config.js';
    export default defineConfig({ ...base, test: { ...base.test, globalSetup: [] } });
    ```
    Run it with `npx vitest run -c vitest.noreset.config.ts`.
  - **Every Vitest run is in IST:** `vitest.config.ts` sets `TZ=Asia/Kolkata` for the whole suite (normal and no-reset runs alike), and `src/test/setup.ts` refuses to run if the offset isn't +05:30. A date built from local time (`new Date(y, m - 1, d)`, or a `YYYY-MM-DDT00:00:00` string without the `Z`) lands a day early in IST, so it fails the normal tests instead of only showing up on an Indian server (ARCHITECTURE §1 Calendar dates).
  - **"Today" in route tests:** fake only `Date` (`vi.useFakeTimers({ toFake: ['Date'] })` + `vi.setSystemTime`), so `setTimeout`, the database driver and the race pauses run normally. Move the clock **before** signing a token: an access token lives 15 minutes, so jumping the clock hours ahead afterwards expires it (401).
  - **Mutation checks:** for each guard or race it changes one thing in the source, shows the test fails, then restores the file from a scratchpad backup and checks it is byte-identical (`cmp`). Race tests run 10 times on the real code (control) and 10 times on each mutant.
- **I** run the full `npm test` from my own terminal and do **every commit and push** myself.
- **claude.ai** reviews the plans and reports, explains them with the hotel analogy (below), and updates Notion. **Claude Code has no Notion connection.**
- **Refactors go in their own commit before the feature** that needs them. Claude Code stops after the refactor with the git commands, and builds the feature after I commit.
- Each report covers: what was built, differences from the plan, mutation results (with control runs), the expected test total, the files to commit and the commit message.

**Hotel analogy:**
- The access token is the **room key card** (short-lived). The refresh token is a **voucher** exchanged at the front desk for a new key; a **family** is one stay on one device. Reusing a used voucher means someone copied it, so the desk cancels the whole stay.
- An invite is a **sealed envelope with a one-time code**: the guest shows it once, picks their own key (password) and walks in.
- Phase 2: the tenant list is the **guest register**; disabling login is **banning a guest at the front desk**; archiving moves the card to the **"former guests" drawer**.

## 2. Git habits

- Run git **from the repo root** with full `backend/...` paths, and join steps with `&&`.
- End every commit command with `git --no-pager show --stat --oneline HEAD && git status --short` (the status should print nothing).
- **When a file moves**, Claude Code uses plain `mv`. The commit's `git add` then lists both the old path (which stages the deletion) and the new one, so git records a rename.
- **Blame ignores the formatting commit:**
  - `.git-blame-ignore-revs` at the repo root lists `b34ae9c` (the Prettier commit, formatting only).
  - This clone has `git config blame.ignoreRevsFile .git-blame-ignore-revs`. **A fresh clone must run that line once.** GitHub reads the file on its own.
- Remote: **https://github.com/amiya-09/RentFlo.git**, branch `main`.
- Local path `~/Developer/RentFlo`. Never put the repo in iCloud Drive or a synced folder (iCloud eviction once hung npm, tsc and node).
- Docker Desktop must be running for `npm test` (Postgres on host port 5433, Redis).
- **Two processes since piece 23:** `npm run dev` (the API) and **`npm run worker`** (the BullMQ billing worker, `src/worker.ts`), each in its own terminal from `backend/`. The worker needs only `NODE_ENV`, `DATABASE_URL` and `REDIS_URL` (`src/config/coreEnv.ts`); the rest of `.env` is API-only. It registers one hourly schedule (:30 IST) in Redis and bills the current month once the Owner's generation day has come (ARCHITECTURE §4.5).

## 3. Status

**Phase 1 (Auth), Phase 2 (Property and tenants) and Phase 3 (Leases without money) are complete, backend only. Tests: 305.**

**Phase 1:**

| Piece | What | Commit | Tests after |
|---|---|---|---|
| Setup | Monorepo scaffold, Express API, React app, docker-compose | `8fb627a` | — |
| DB init | Prisma schema, hand-written constraints, Owner seed | `1757005` | — |
| (CLAUDE.md) | Notion instructions added | `b27b4a3` | — |
| 1 | JWT access tokens, `requireAuth` / `requireRole`, error codes | `33a70d1` | 15 |
| 2 | Redis session store, atomic Lua rotation, real test DB setup | `1a3cbe4` | 35 |
| 3 | Login and `/auth/me`, refresh cookie, Origin check | `4dc57da` | 52 |
| 4 | Login rate limit per IP and per email | `1238ff4` | 67 |
| (docs) | First handoff file | `f83edc9` | — |
| (docs) | Planned per-(email+IP) fix for login lockout | `150bc43` | — |
| 5 | Refresh, logout, logout-all, re-login revoke | `de6145e` | 89 |
| Refactor | Token, client-IP and audit helpers moved into `lib` | `697bb2c` | 89 |
| 6 | Create tenant, send and re-send invite | `65028f8` | 113 |
| Refactor | Invite-token helpers and `startSession` extracted | `2694e7b` | 113 |
| 7 | Accept invite: one-time claim, set password, log in | `ca70322` | 131 |
| (docs) | Handoff brought up to date after Phase 1 | `0b7572e` | 131 |

**Phase 2:**

| Piece | What | Commit | Tests after |
|---|---|---|---|
| Refactor | Shared id parsing, not-found errors, cursor pagination | `66d6a4d` | 136 (counted from source, not run) |
| 8 | Buildings and floors, cursor pagination, archived filter | `f897a5d` | 152 |
| Refactor | Shared property test helpers | `d155543` | 152 |
| 9 | Flats: derived occupancy, filters, duplicate-number warnings | `165e80a` | 169 |
| Refactor | Shared flat and lease test helpers | `8681b27` | 169 |
| (style) | Backend formatted with Prettier; `format:check` script added | `b34ae9c` | 169 |
| (chore) | `.git-blame-ignore-revs` for the formatting commit | `ba65383` | 169 |
| 10a | Guarded cascade archive, timestamp-matched unarchive | `f5b3271` | 187 |
| Refactor | Shared constraint-name lookup for P2002 and P2003 | `9eacc85` | 187 |
| 10b | Hard delete with cascade of empty children, blocked by history | `5463883` | 198 |
| Refactor | Shared Tenant row lock and invite test helpers | `5b5e355` | 198 |
| 11 | Tenant register: search, detail, PATCH, login disable/enable | `22a1e23` | 215 |
| Refactor | Shared archive errors and the login-off steps | `191b264` | 215 |
| 12 | Guarded tenant archive and unarchive | `b6faa6e` | 233 |
| (docs) | Handoff brought up to date after Phase 2 | `e817a22` | 233 |

**Phase 3:**

| Piece | What | Commit | Tests after |
|---|---|---|---|
| (docs) | Owner UI track decision; "UI fit" section required in every plan | `657f056` | 233 |
| Refactor | Shared warning types and lease test helpers | `a01630b` | 233 |
| 13 | Create and read lease drafts: roster locks, `FLAT_OCCUPIED`, field-level error details | `6138d0f` | 246 |
| Refactor | Shared roster schema, roster locking and lease test helpers | `666ce9b` | 246 |
| 14 | Edit terms, replace the roster, cancel a draft; `allowedActions` | `770b80e` | 263 |
| Refactor | Realistic test leases and `fromDateOnly` | `53d5397` | 263 |
| 15 | Notice and withdraw-notice, "today" in the Owner's time zone, `?expiringWithinDays` | `f34fc96` | 278 |
| (db) | Partial unique index: one renewal per lease, not counting cancelled drafts | `accc228` | 279 |
| 16 | Renewal drafts that copy the roster and terms | `e5df992` | 293 |
| Refactor | Lease list view moved into `leases.views.ts` | `26da02d` | 293 |
| 17a | Leases on the flat and tenant pages (detail and list) | `0becf9d` | 298 |
| 17b | Tenant portal: the `/me` router, `/me/leases` and `/me/leases/:id` | `57fce2f` | 305 |

**Next:**
- **Owner UI track (decided 2026-12-09): the backend goes through Phase 5 (leases, billing, payments) first, then the Owner UI for the MVP demo in one pass.**
- **Phase 4** builds the money side of leases on top of invoice issuance: settings, activate (deposit, first invoices, agreement PDF, invites), end (move-out) and renewal activation. Every obligation already known is listed in section 8, "Phase 4 obligations". Plan it piece by piece, as with Phase 3.
- Tenant email change is a later piece.

## 4. Auth design, pieces 1–7 (short)

Details and reasons are in ARCHITECTURE §5 (Auth, Tenants) and §6.

- **Access token:** HS256 JWT via `jose`, algorithm pinned, issuer `rentflo-api`, **audience `rentflo-app`**, claims re-parsed with Zod, 15 minutes, kept in memory only on the frontend. `TOKEN_EXPIRED` vs `INVALID_TOKEN`.
- **Refresh token:** opaque 32 random bytes; only the SHA-256 is stored in Redis. Cookie `rf_rt`: HttpOnly, SameSite=Strict, Path `/api/v1/auth`, 30 days, Secure in production. `cookie-parser` is mounted on the auth router only.
- **Families and rotation:** one family per device login. An atomic Lua script returns OK / RACE / REUSE / INVALID / REVOKED, with a 10-second grace window for double-submits; reuse outside it revokes the family.
- **Login:** scrypt (N=2^15), a dummy hash for unknown emails so timing matches, uniform 401 `INVALID_CREDENTIALS`, 403 `LOGIN_DISABLED` only after a correct password, `Cache-Control: no-store` on token responses.
- **Rate limits** (Redis fixed windows: `MULTI INCR` + `EXPIRE NX` + `TTL`, 429 `RATE_LIMITED` with `Retry-After`):
  - login: 20 per IP and 10 per email per 15 minutes (the email count resets on success);
  - invite accept: 10 per IP per 15 minutes;
  - invite re-send: 5 per tenant per hour;
  - `/refresh` is not limited (recorded in ARCHITECTURE).
- **Refresh / logout / logout-all:** refresh rotates and returns `user`; logout is 204 whatever the cookie; logout-all revokes every family and writes an audit row. Logging in again on the same browser revokes that browser's previous session.
- **CSRF:** router-level `requireTrustedOrigin` on the auth router: rejects `null` and foreign Origins with 403 `UNTRUSTED_ORIGIN`.
- **Tenants and invites (piece 6):**
  - Owner-only. A tenant and its user are created in one transaction; a duplicate email gives 409 `EMAIL_TAKEN`.
  - Invite token: 32 bytes base64url, only the SHA-256 stored, 7-day expiry, single use. The link puts the token in the URL fragment (`/accept-invite#token=…`).
  - A re-send runs under the Tenant row lock and expires older links.
  - Email is sent after the commit through a Mailer strategy: console in dev; production refuses to start until Resend exists.
- **Accept invite (piece 7):**
  - A cheap read-only pre-check first, so junk tokens never reach scrypt. scrypt runs outside the transaction.
  - Then one transaction: lock the Tenant, conditional claim (`usedAt IS NULL AND expiresAt > now`), checks, set the password, expire other live invites. Then `startSession`, the same as login.
  - One generic 400 `INVALID_INVITE` for every bad token. 403 `LOGIN_DISABLED` for a disabled or archived tenant, rolled back so the link still works after a re-enable.
  - Three layers stop a double accept: the lock, the conditional claim, and the password-already-set check.
  - Reversing the lock order caused a real deadlock in testing (Prisma `P2034`).
- **Testing:**
  - Vitest + Supertest against the real app, a real `rentflo_test` database and Redis db 1, with a guard refusing anything else.
  - Races are tested deterministically by pausing one request inside its transaction (a `vi.mock` or `vi.spyOn` wrapper around a lock or store function).
  - Each race runs 10 times on the real code and 10 times on a mutant.

## 5. Phase 2 design, pieces 8–12 (short)

Details and reasons are in ARCHITECTURE §1 (conventions, lock order), §5 (Buildings/floors/flats, Tenants) and §6.

### Lock order and the lease rules (read this first)
**One global order for row locks: Building → Floor → Flat → Tenant → Lease**, then rows that belong to those (User, AuthToken).
- **How locks are taken:**
  - Rows of one level are locked in id order (`ORDER BY id FOR …`).
  - All locks are taken at the start of the transaction, and the clock is read after them.
  - Ancestors get `FOR SHARE`; the row being changed and everything under it get `FOR UPDATE`.
  - **Take the strongest lock first:** share-locking a row and then updating it deadlocked in 10a's mutation test (Postgres `40P01`).
- **Every tenant change locks the Tenant row first** (`lockTenantById` / `lockTenantByUserId` in `src/lib/tenantLocks.ts`). That covers re-send, accept, PATCH, disable, enable, archive and unarchive.
- **Lease rules** (written in Phase 2; every Phase 3 write follows them; ARCHITECTURE §1 numbers the tenant ones (1)–(4)):
  1. **Child rows under property:** every new row under a building, floor or flat (lease, maintenance request, document, expense) needs its phase's plan to decide whether it may attach to an *archived* parent. If not, the create share-locks the parent and checks `archivedAt` under that lock, as flat creation does.
     - A new lease or maintenance request may not.
     - An expense for an archived building may (recording past costs).
  2. **Adding a tenant to a lease roster** (lease create, the DRAFT roster replace, renewal): after the Flat lock, lock each Tenant `FOR SHARE` in id order and refuse an archived one (409 `ARCHIVED`). A foreign key alone isn't enough: `LeaseTenant`'s FK takes only KEY SHARE on the Tenant, which doesn't block tenant archive's update of `archivedAt`.
  3. **Any action that touches both a lease and its tenants** (activate, renew, roster replace) locks **the Flat, then the Tenants in id order, then the Lease**, even when the lease is the thing being changed.
     - Locking the Lease first and a Tenant second would deadlock against tenant archive, which holds the Tenant and then wants the Lease. That is the same reversed-order deadlock as piece 7.
     - `end` takes only the Lease (piece 26b): it writes nothing that refers to a Flat or a Tenant.
  4. **Anything that can leave a lease owing money or holding an unsettled deposit** (issuing an invoice, reversing a payment, deposit transitions) locks that Lease `FOR UPDATE` first.
     - Tenant archive holds the tenant's leases `FOR SHARE` while its guard reads, so such a change either commits before the guard reads or waits for the archive.
     - **Tested in piece 20** (the CHARGE invoice): pause tests against tenant archive in both orders, 10/10 on the real code and 10/10 failing without the Lease lock (ARCHITECTURE §5 "Invoices (piece 20)").
  5. **Edits that change only the Lease row** (PATCH terms, cancel, notice, withdraw-notice) take only the Lease `FOR UPDATE` (`lockLeaseForUpdate` in `src/modules/leases/leases.locks.ts`), then check the status. A single lock can't be part of a deadlock cycle.

### Conventions (ARCHITECTURE §1)
- **Pagination:** keyset paging on every growing list.
  - `?limit` (1–100, default 50) and `?cursor` (the last id of the previous page); rows ordered by id ascending (UUIDv7, so oldest first).
  - The response is `{ items, nextCursor }`, with `nextCursor` null on the last page.
  - Filters, search and the cursor are conditions inside one `where: { AND: [...] }`, so the cursor walks the filtered set.
  - The code is in `src/lib/pagination.ts`; short bounded lists (a building's floors) are not paginated.
- **Archived filter:** archived rows are hidden unless `?archived=true`. Query flags accept exactly `true`, `false`, `1` or `0`, else 400 (`queryFlagSchema`).
- **Strict PATCH:**
  - A missing field is left alone; `null` clears an optional field.
  - `{}` and unknown keys are 400 (Zod `strictObject`). Create bodies strip unknown keys instead.
  - A malformed or unknown id is 404 (`parseIdParam`).
- **Archived records are read-only:** PATCH on them, or creating under them, gives 409 `ARCHIVED`.
- **Warnings:** a write that succeeds but deserves a second look returns `warnings: [{ code, message }]`. The key is always present, `[]` when there's nothing to say.
- **Duplicates are decided by unique indexes, not pre-checks.** P2002 gives 409, and P2003 gives `DELETE_BLOCKED`; the constraint name is read by `violatedConstraint` in `src/lib/prismaErrors.ts`.

### Buildings, floors and flats (pieces 8–9)
- **Building:** PIN code is 6 digits, not starting with 0, stored as a string.
- **Floor:** number −5…200; a duplicate is 409 `FLOOR_NUMBER_TAKEN`. Creating a floor share-locks its building and checks `archivedAt`.
- **Flat numbers:** trimmed and uppercased, letters and digits in groups joined by `-` or `/` (`101`, `A-2`, `B/12`).
  - The same number on the same floor is 409 `FLAT_NUMBER_TAKEN`. An archived flat keeps its number.
  - The same number on another floor of the building is allowed, with warning `FLAT_NUMBER_IN_BUILDING`. Archived flats count, since unarchiving brings the clash back.
- **Derived occupancy** (`src/lib/occupancy.ts`): a flat is occupied while it has an ACTIVE or NOTICE lease. Nothing is stored.
  - `?occupancy=occupied` / `vacant` is `leases: { some | none: live }`.
  - `none` also matches flats that never had a lease.
- **Creating a flat** locks the building, then the floor, both `FOR SHARE`.

### Property archival and hard delete (piece 10)
- **Guarded cascade archive:** refused with 409 `ARCHIVE_BLOCKED` while any flat in scope has an ACTIVE, NOTICE or DRAFT lease. The message names up to 10, then "and N more".
- **One timestamp:** a single `Date` is written to the parent and every child not already archived.
- **Exact-match unarchive:** only children whose `archivedAt` equals the parent's are restored.
  - Equality is exact because the columns are `TIMESTAMP(3)` and the stamp is a JS `Date`, never SQL `now()`.
  - A child can't be unarchived under an archived parent.
- **Already in that state:** archiving something archived gives 409 `ARCHIVED`; unarchiving something live gives 409 `NOT_ARCHIVED`. No audit row either way.
- **Audit:** one row per entity changed, written with `recordAudits` (`createMany`). Child rows carry `cascadeFrom`.
- **Hard delete** (`DELETE`, 204) via FK `Restrict`, with no history pre-check:
  - A building or floor deletes its empty children in the same transaction.
  - If any row has history, Postgres refuses (P2003), everything rolls back, and the answer is 409 `DELETE_BLOCKED` naming the history.

### Tenants (pieces 11–12)
- **Search** (`?search=`, ≤ 100 characters, trimmed):
  - name or email ignoring case (`ILIKE`), or phone with spaces and dashes removed;
  - full local phone forms (`09876543210`, `919876543210`) also match the 10 digits;
  - **Prisma's `contains` does not escape `%` and `_`**, so `escapeLike` does.
- **`accountStatus`** is derived, first match wins: DISABLED → ACTIVE (has a password) → INVITE_PENDING → INVITE_EXPIRED → NO_INVITE. Archived is the separate `archivedAt` flag.
- **PATCH:** name, phone and profile fields. Not email, `loginEnabled` or `archivedAt`. Not audited (SPEC rule 8).
- **Disable login:**
  - One transaction: Tenant lock, `turnOffAccess` (login off, live invites expired), audit. Then revoke all sessions after the commit.
  - If Redis fails, the answer is still 200 with `sessionsRevoked: false`. The ban holds because refresh re-reads `loginEnabled`.
- **Enable login:** revokes leftover sessions *before* committing, and sends no invite. Repeats give 409 `LOGIN_ALREADY_DISABLED` / `LOGIN_ALREADY_ENABLED`.
- **The write-then-read login check:** `startSession` creates the Redis session first, then records the login with `updateMany({ where: { id, loginEnabled: true } })`. A count of 0 revokes the new session and answers 403.
  - Login writes its session and then reads `loginEnabled`; disable writes `loginEnabled` and then reads the session list.
  - So whichever order they run in, no session outlives a ban, with no lock needed.
- **Tenant archive:**
  - The guard, after the Tenant lock and a `FOR SHARE` on the tenant's leases, refuses while the tenant has (as primary or co-tenant):
    - an ACTIVE, NOTICE or DRAFT lease;
    - an ISSUED or PARTIALLY_PAID invoice on any lease they're on (**joint liability**: a roommate's shared invoice and ended leases count);
    - any deposit that isn't SETTLED.
  - Then it sets `archivedAt`, runs `turnOffAccess` and writes the audit rows: `ENTITY_ARCHIVED`, plus `TENANT_LOGIN_DISABLED` with `cause: 'ARCHIVED'` only if it turned login off.
  - After the commit it revokes sessions, the same way as disable.
- **Unarchive** leaves login off; enabling it is a separate step.
- **Email of an archived tenant:** it stays taken, and `EMAIL_TAKEN` then says to unarchive them.
- **No tenant hard delete** (a decision, ARCHITECTURE §6).

## 6. Phase 3 design, pieces 13–17 (short)

Details and reasons are in ARCHITECTURE §1 (lock order, "today", warnings, error details), §2.6 (roommates), §3.1 (lease states), §5 (Leases, Flats, Tenants, the `/me` routes) and §6.

### What exists
- **Lease writes:**
  - DRAFT create (13);
  - edit terms, replace the roster, cancel (14);
  - notice and withdraw-notice (15);
  - renewal drafts (16).
- **Lease reads:**
  - the Owner's list and detail (13);
  - leases on the flat and tenant pages (17a);
  - the tenant portal (17b).
- **Not built until Phase 4:** activate, end (move-out) and renewal activation, because each creates or settles money.
- **Endpoints:**
  - `GET`/`POST /leases`, `GET`/`PATCH /leases/:id`, `PUT /leases/:id/tenants`;
  - `POST /leases/:id/cancel`, `/notice`, `/withdraw-notice` and `/renew`;
  - `GET /me/leases` and `GET /me/leases/:id`;
  - new lease keys on `GET /flats`, `GET /flats/:id`, `GET /tenants` and `GET /tenants/:id`.

### Writes
- **Locks:** they follow section 5.
  - Create, roster replace and renew: Flat `FOR SHARE` → the roster's Tenants `FOR SHARE` in id order (archived → 409 `ARCHIVED`) → Lease `FOR UPDATE`.
  - Renew locks its source lease, which it doesn't change, so that two renews of one lease queue.
  - PATCH, cancel, notice and withdraw take only the Lease lock (rule 5).
- **Status is checked under the lock:** a wrong status gives 409 `INVALID_STATUS`, naming the status.
  - An unlocked early check may refuse cheaply, but the check under the lock decides.
  - Race tests proved why: with the status read before the lock, a PATCH that waited for a cancel edited a cancelled lease.
- **"Today":** `ownerToday(tx)` (`src/lib/today.ts`) returns the day in the Owner's time zone and is **read after the locks**.
  - Notice needs `today ≤ moveOutDate` and `startDate ≤ moveOutDate`.
  - Withdraw is refused once the move-out day has passed (409 `MOVE_OUT_PASSED`; the move-out day itself is allowed).
  - `?expiringWithinDays=N` (0–365) lists live leases whose last day is within N days.
- **Warnings vs errors:**
  - Advice that must not block the save is a warning:
    - `FLAT_OCCUPIED`: a draft on a flat with a live lease. It doesn't count a renewal draft's own source, and PATCH and PUT recompute it.
    - `NOTICE_SHORTER_THAN_AGREED`.
  - A rule whose breach would leave bad data is a 4xx error.
  - Errors about a field carry `error.details: [{ path, message }]` (`atField`), so a form can show them next to the input.
- **`allowedActions`** on the lease detail comes from the status only (`ALLOWED_ACTIONS`):

  | Status | Actions |
  |---|---|
  | DRAFT | `UPDATE`, `REPLACE_TENANTS`, `CANCEL` |
  | ACTIVE | `RECORD_NOTICE`, `RENEW` |
  | NOTICE | `WITHDRAW_NOTICE`, `RENEW` |
  | ENDED, CANCELLED | none |

  It's a hint for buttons. Every endpoint still checks under its lock.
- **Renewal** (`POST /leases/:id/renew`, no body):
  - It copies the roster and terms into a DRAFT with `previousLeaseId`.
  - **Start:** the day after the source's last day (`moveOutDate` for a NOTICE lease, else `endDate`).
  - **End:** the same length as the source's term, month-aware (`renewalEnd`).
  - **One renewal per lease:** the partial unique index `Lease_one_renewal_per_lease` (`WHERE status <> 'CANCELLED'`) decides, so cancelling a renewal frees the slot.
    - The check under the source lock answers 409 `ALREADY_RENEWED`.
    - P2002 is the backstop, with the same code but its own message.
  - A PATCH on a renewal draft must keep its start after the source's start.
- **Audit:** `LEASE_CREATED`, `LEASE_UPDATED`, `LEASE_CANCELLED`, `LEASE_NOTICE_RECORDED`, `LEASE_NOTICE_WITHDRAWN`.

### Owner views (17a)
- **Flat detail:**
  - `currentLease`: the ACTIVE or NOTICE lease, or null. Drafts don't count, the same rule as `occupied`.
  - `leaseHistory`: every lease in every status, newest first, not paginated (a flat gets about one lease a year).
- **Flat list:** a `currentLease` summary per row: id, status, `moveOutDate`, members.
- **Tenant detail:** **`{ tenant, leases }`**, changed from `{ tenant }`.
  - Each lease carries this tenant's `role`.
  - Write responses (PATCH, login, archive) still return only `{ tenant }`, so they don't load leases. The UI keeps `leases` from the GET.
- **Tenant list:** `liveLeases` per row (ACTIVE and NOTICE).
- **No N+1:** each endpoint is one Prisma query with nested includes. A scratchpad check showed the same query count for 1 and for 10 leases.
- **Shared view code:** in `leases.views.ts`, which imports nothing from tenants, so there's no import cycle.

### Tenant portal (17b)
- **The `/me` router:** `requireAuth` → `requireRole('TENANT')` → **`requireActiveTenant`**.
  - `requireActiveTenant` finds the Tenant by `userId` on every request. No row, or login turned off, gives 401 `UNAUTHENTICATED` (archive also turns login off).
  - That closes the 15-minute access-token window for every `/me` route.
  - It sets `req.tenantId`. Handlers read it through `getTenantId(req)`, which **fails closed** (401) if a route forgot the middleware.
  - A tenant id never comes from the URL, body or query.
- **`myLeaseWhere(tenantId)`** (`myLeases.service.ts`) filters every portal lease read:
  - membership in any role, and status ACTIVE, NOTICE or ENDED (`TENANT_VISIBLE_LEASE_STATUSES`);
  - anything else is **404 "Lease not found"**: another tenant's lease, an unknown or malformed id, or the tenant's own DRAFT or CANCELLED one. So a tenant can't probe whether a lease exists.
- **Fields are copied by hand** (`toMyLeaseView`), so a new column can't leak.
  - Roommates are name, role and `isMe` only.
  - No ids, `allowedActions`, `endNote`, `cancelledAt` or renewal links.

### Testing
- **Claude never runs tests on `rentflo_test`** (the user's `npm test`) or the dev database: two runs on one database empty each other's tables. It uses a throwaway `*_test` database with `prisma migrate deploy`, and drops it afterwards (CLAUDE.md "Testing").
- **Fixtures** insert ACTIVE, NOTICE and ENDED leases directly, since activate doesn't exist yet. They already follow the move-out CHECK that Phase 4 adds.
- **Race tests** use `src/test/raceHelpers.ts` (`track`, `pauseAfter`) and run 10 times on the real code and 10 times on each mutant. They include the R10/R11 renewal races (two renews of one lease; a renew vs a tenant archive).
- **Cross-tenant tests** prove each portal 404 and the 401 after disable or archive.

## 7. TypeScript already taught (don't re-teach)

**Phase 1:**
- String-literal unions (`ErrorCode`)
- Declaration merging (`req.auth`)
- Optional-property narrowing
- Rest parameters returning middleware (`requireRole`)
- Discriminated unions (`RotateResult`)
- `Extract<T, U>`
- Module augmentation (`ioredis.d.ts`)
- `Pick` and `Omit`
- `in` type guards
- `typeof import` and `vi.mocked`
- Generics, including `$queryRaw<T>`
- Subclasses (`RateLimitedError extends AppError`)
- Tuple types
- `never` exhaustiveness checks
- Structural assignability
- `Record<string, unknown>` and `unknown`
- Contextual typing
- Optional parameters
- Namespace types (`Prisma.TransactionClient`)
- User-defined type guards (`v is Record<string, unknown>`)
- `implements`, `private` and `readonly` (Mailer strategy, `FakeMailer`)
- Indexed access types (`Env['NODE_ENV']`)
- `z.infer` and Zod's output vs input types

**Phase 2 (pieces 8–12):**
- Generic constraints: `toPage<T extends { id: string }>` (pagination)
- `?` (may be absent) vs `| null` (present but empty): the strict PATCH body types
- `as const` + `satisfies`: `LIVE_LEASE_STATUSES`, `ARCHIVE_BLOCKING_LEASE_STATUSES`, `UNPAID_INVOICE_STATUSES`, `tenantInclude`
- Prisma `GetPayload` types (`Prisma.TenantGetPayload<{ include: typeof tenantInclude }>`)
- `Record` with a union key (`Record<Level, AuditEntity>` in property archival)
- `interface … extends` (`TenantDetail extends TenantView`)
- Definite assignment `!` (`let reached!: () => void` in race tests)
- `Awaited<ReturnType<typeof fn>>` (`Blockers` in tenant archival)

**Phase 3 (pieces 13–17):**
- `Map<K, V>`: a typed lookup from tenant id to its locked row (`byId` in `leases.service.ts` `lockRoster`)
- `Partial<T>`: every field optional, so `delete` is allowed (`noRent` / `noDeposit` in `leases.routes.test.ts`)
- `Set<T>`: unique values with a fast `has` check (`seen` in `leases.schemas.ts` `rosterDuplicates`; `wantedIds` in the roster diff, `replaceLeaseTenants`)
- `readonly T[]`: an array that can't be changed in place (`ALLOWED_ACTIONS` in `leases.service.ts`, a table shared by every response)
- `Intl.DateTimeFormatPartTypes` and narrowing `Array.prototype.find`'s `… | undefined` (`todayIn` in `src/lib/dates.ts`)
- Zod `.transform().pipe()`: a schema whose input type (string) differs from its output type (number) (`expiringWithinDaysSchema` in `leases.schemas.ts`)
- Intersection types `A & B`: a value must satisfy both. `LeaseRowBase = Omit<LeaseListRow, 'tenants'> & { tenants: readonly unknown[] }` in `leases.views.ts` lets `baseView` take both list and detail rows, whatever their roster shape
- Indexed access on a tuple type, `(typeof TENANT_VISIBLE_LEASE_STATUSES)[number]`: the union `'ACTIVE' | 'NOTICE' | 'ENDED'` derived from the array, so the list and the type can't drift (`TenantVisibleLeaseStatus` in `src/lib/occupancy.ts`)
- `req.tenantId` declared through the existing `express.d.ts` declaration merging, set by `requireActiveTenant` and narrowed to `string` by `getTenantId` (the same pattern as `req.auth` / `getAuth`). The user-defined type guard pattern is reused in `isTenantVisible` (`status is TenantVisibleLeaseStatus`, `myLeases.service.ts`)

**Phase 4 (pieces 18–):**
- `noUncheckedIndexedAccess`: indexing an array gives `T | undefined` (`monthName` in `src/lib/dates.ts`)
- `Pick<Lease, …>` and `Parameters<typeof fn>` as safety tools (`RentInput` leaves `endDate` out, `invoices.rent.ts`)
- The `never` exhaustive check in a `switch` over a discriminated union (`resendInvite`, `ensureRentInvoice` callers)
- `Exclude<T, U>`, the opposite of `Extract`: `Record<Exclude<InviteSkipReason, 'ALREADY_INVITED'>, string>` (`SKIP_MESSAGES` in `tenants.service.ts`, piece 22a)
- Destructured options with defaults in the parameter list: `{ path, action = '…' }: ArchivedCheckOptions = {}` (`assertNoArchivedMember`, piece 22)
- `vi.mock` overriding a constant export with `importOriginal` (`ARCHIVE_BLOCKING_LEASE_STATUSES` in `leases.activate.layer2.routes.test.ts`, piece 22)
- Indexed access on a union's discriminant: `EnsureRentResult['outcome']` is `'CREATED' | 'EXISTS' | 'NOT_BILLABLE'`, used as the key of a `Record`, so a new outcome won't compile until it's counted (`monthlyBilling.ts`, piece 23)
- Top-level `await` in an ES module (`"module": "NodeNext"`): `src/worker.ts` awaits the scheduler upsert before starting the worker (piece 23)
- A generic function with a constraint: `loadEnv<S extends z.ZodType>(schema: S): z.infer<S>` returns the type of whichever schema it's given (`src/config/coreEnv.ts`, piece 23)
- A third-party generic class: `Worker<undefined, BillingRun>` (job data, job result), so the processor's return type is checked (`src/worker.ts`, piece 23)
- Template literal types: `` `${CounterKind}:${number}` `` accepts `INVOICE:2026` but not a mistyped kind or a missing year (`counter.ts`, piece 24)
- `type` vs `interface`: a type alias fits Prisma's JSON type ("any string key"), an interface doesn't (`CreditApplication` in `credit.apply.ts`, piece 24)
- Assertion functions: `asserts payment is T & { method: ReversibleMethod }`. The check throws, and after it TypeScript knows the narrower type (`assertReversible` in `payments.reverse.ts`, piece 25c)

## 8. Open items and known risks

From ARCHITECTURE §6 (read it for the full list).

### Phase 4 obligations (all in one place)
Sources: ARCHITECTURE §3.1 (the lease table) and §6 open items 7–13. Each is a promise made by an earlier piece.

- **Settings:**
  - the settings PATCH must validate `timezone` as a real IANA zone; an invalid one would make `Intl` throw, a 500, wherever "today" is read (§6 item 12).
- **Activate (DRAFT → ACTIVE): done in piece 22** (renewal drafts refused until piece 28):
  - locks: Flat `FOR UPDATE` (approved change from rule 3's `FOR SHARE`) → Tenants in id order → Lease;
  - exactly one PRIMARY; no other live lease on the flat (service check, index backstop); no archived member or flat;
  - side effects: Deposit (PENDING) + DEPOSIT invoice; the current month's RENT (D1); invites after the commit; audit `LEASE_ACTIVATED`;
  - `endDate` already past → refused, 409 `TERM_ENDED` (§6 item 7);
  - **moved:** the agreement PDF goes to Phase 8 (piece 29 was dropped).
- **Monthly billing job: done in piece 23** (ARCHITECTURE §4.5): BullMQ worker, hourly at :30 IST, current month only, one transaction per lease. Missed whole months show as `previousMonthUnbilled` in the log; the dashboard item is ARCHITECTURE §6 item 15. Credit waiting on a lease pays the new invoice (piece 24).
- **Credit notes, void and the lease credit ledger: done in piece 24** (ARCHITECTURE §5 "Credit notes, void and lease credit").
- **Offline payments, receipts and deposit collection: done in piece 25b** (ARCHITECTURE §5 "Offline payments"). Credit now pays DEPOSIT invoices too.
- **Reversals of offline and credit payments: done in piece 25c** (ARCHITECTURE §5 "Reversals").
- **Phase 5 obligations from pieces 24 and 25** (ARCHITECTURE §6 items 16 and 19): checkout, webhook and poll lock the payer's Tenant (when they insert a payment), then the Lease; a capture pays its invoice through `payInvoice`; a failed pending payment is followed by `applyLeaseCredit`.
- **Piece 26 obligation from piece 25:** apply credit before the deposit leaves PENDING or HELD, and decide what an unpaid DEPOSIT invoice means after that; `payInvoice` refuses to collect on it (ARCHITECTURE §6 item 19). **Decided in piece 26:** `end` closes it with the new status CLOSED; **done in piece 26b.**
- **Pieces 26 and 27 obligation from piece 25c (deposit reversals):** reversing a deposit collection is refused with a 409 unless the deposit is PENDING or HELD. The settlement pieces must give the Owner a way to undo a wrong deposit payment found after that, or say in the message what to do (ARCHITECTURE §6 item 19).
- **Pieces 26 to 28 obligation from piece 25c (`CREDIT_SPENT`):** name the sweep, refund or transfer that used the credit, not only CREDIT payments (**the sweep: done in piece 26c**; credit refunds: done in piece 27c; transfers in 28); piece 27 decides how a DEPOSIT_ADJUSTMENT payment is undone (**done in piece 27b**).
- **Piece 28 obligation from piece 25:** create the renewal's Deposit row before issuing its top-up invoice.
- **Piece 26 obligation from piece 24:** sweep or refund credit left on an ended lease (ARCHITECTURE §6 item 18). **Done:** `end` sweeps (26b), and so does credit that appears after the end (26c). Refunding credit left after SETTLED: **done in piece 27c.**
- **Piece 26 obligation from piece 22:** the `FLAT_OCCUPIED` message on activate should point at ending the live lease once `end` exists (ARCHITECTURE §6 item 14). **Done in piece 26b.**
- **First money code path:** lock the Lease `FOR UPDATE` first (section 5 rule 4), and add **a pause test against tenant archive** for it. **Done in piece 20.**
- **End (move-out), ACTIVE/NOTICE → ENDED: done in piece 26b** (ARCHITECTURE §5 "Ending a lease"), with its preview, `?needsEnding` and the new `MOVE_OUT_PASSED` wording.
- **Obligations from piece 26b** (ARCHITECTURE §6 item 20): Phase 5 decides what an online payment in progress means when `end` closes its deposit invoice; piece 27 settles and corrects the deposit; piece 28 may reuse `planMoveOut` and keeps the counter order (credit notes, then invoices).
- **Settlement (piece 27), in four commits:** 27a the ledger types, columns and CHECKs (ARCHITECTURE §2.5); 27b deductions and settle (**done in piece 27b**: ARCHITECTURE §5 "Deposits"; a DEPOSIT_ADJUSTMENT is undone by `reverse` while IN_SETTLEMENT); 27c refunds (**done in piece 27c**: deposit and credit refunds, `RFD-` numbers, undoing a refund, the archive guard on credit, and `ARCHIVED` on payments and credit notes; `CREDIT_SPENT` names credit refunds) and the archive guard; 27d corrections to payments found during settlement (**done in piece 27d**: ARCHITECTURE §2.7 and §5 "Payments"; a wrong deposit payment is reversed while IN_SETTLEMENT and its invoice CLOSED; a reversal takes swept credit back with `CREDIT_RETURN`/`SETTLEMENT_RETURN`; `DEPOSIT_SPENT`; both final once SETTLED). `RENT_ADJUSTMENT` is retired: a `DEDUCTION` pays any invoice.
- **Phase 5 obligation from piece 27's plan:** an online payment that succeeds on a lease with an archived member can't be refused. Accept it and leave a way out: unarchive and refund the credit, with a dashboard warning (ARCHITECTURE §6 item 20).
- **Piece 28, decided with piece 27's plan:** a tenant who backs out before an ACTIVE lease starts (§6 item 21), and changing a deposit billed wrongly (§6 item 17).
- **Renewal activation** (§6 item 13):
  - under the source's lock, refuse unless the source is still ACTIVE or NOTICE;
  - re-check that the renewal starts after the source's start;
  - set the source's `moveOutDate` to the day before the renewal starts, replacing a notice date;
  - the source → ENDED (RENEWED);
  - transfer the deposit and credit (TRANSFER_OUT → TRANSFER_IN), and bill any deposit increase as a top-up DEPOSIT invoice;
  - for a renewal that starts before today: a credit note for the source's billed days after its new `moveOutDate`, and a prorated first month for the renewal.
- **Smaller UX items to consider:**
  - an optional reason when cancelling a draft, once owners cancel competing drafts (§6 item 8);
  - changing the move-out date in one call instead of withdraw + notice (§6 item 9).

### Other open items
- **Owner UI track (decided 2026-12-09): the backend goes through Phase 5 (leases, billing, payments) first, then the Owner UI for the MVP demo in one pass.**
- **Resend must exist before the first deploy.** In production `createMailer` throws at startup, on purpose.
- **Login lockout:** anyone who knows an email can lock that login for 15 minutes. Planned fix: a stricter per-(email+IP) limit plus a higher per-email limit as the botnet cap.
- **IPv6 gap:** limits count per address, not per /64, so an IPv6 attacker can rotate addresses. Fix if needed: bucket by /64.
- **Breached-password check** (HaveIBeenPwned range API): open item 6. It needs my OK because it's an external call.
- **Tenant email change** is a later piece. It is also the fix for a typo'd email stuck on an archived tenant, since there is no tenant hard delete.
- **Tenant search scans the table** (`ILIKE '%x%'`). Fine at this scale; a `pg_trgm` index if it ever matters.
- **Test helpers:** older test files keep local copies of `track` / `pauseAfter`; move them to `src/test/raceHelpers.ts` in a later refactor (the lease tests already use it).
- **For the future frontend:**
  - show "existing sessions will end within 15 minutes" when disable or archive returns `sessionsRevoked: false`;
  - after a Redis failure on invite accept, tell the tenant to log in rather than retry the link;
  - show `warnings`, and show `error.details` next to their fields;
  - offer "unarchive" on `EMAIL_TAKEN` for an archived tenant;
  - drive lease buttons from `allowedActions`;
  - on the tenant page, keep `leases` from the GET; writes return only `tenant`;
  - in the portal, a 401 on `/me` means "log in again"; the first ACTIVE or NOTICE item of `/me/leases` is "my home".
- **Smaller accepted risks:**
  - access tokens outlive logout or a ban by up to 15 minutes;
  - a lost refresh response forces a re-login;
  - logout-all can miss its audit row if Postgres fails after Redis;
  - an invite email can fail after the commit (the Owner re-sends);
  - accepts record when, not from which IP;
  - the duplicate-flat-number warning can miss a race;
  - flats can't move floors;
  - archive-guard messages list at most 10 of each blocker;
  - a cascade archive of a large building writes one audit row per entity;
  - a flat's `leaseHistory` is not paginated (bounded in practice; the paged list is `GET /leases?flatId=`);
  - `requireActiveTenant` costs one indexed lookup per `/me` request;
  - no test mounts a `/me` route without `requireActiveTenant`; `getTenantId` failing closed (401) is known from the code.
- **Open product questions** (ARCHITECTURE §6 "Open"): Excel onboarding, GST, a departing roommate's deposit share, per-person rent split, utility billing.

## 9. Notion

Workspace **"Amiya Singh's Space"**, page **RentFlo**: https://app.notion.com/p/3ca9946c2b1b808ab1f2d0ca99500990. Before any write, confirm the connector is that workspace.

| Section | What it's for |
|---|---|
| Implementation Log (database) | One row per piece: what was built, key files, commit, how it was verified, status, phase |
| Decision Log (database) | One row per real decision: chosen, alternatives, why, trade-off; old rows marked Superseded |
| Problems & Solutions (database) | One row per bug, blocker or design flaw: symptom, root cause, fix, lesson; "Hardest" ticked for good interview stories |
| How It Works (page) | Plain-language explanation of each part |
| API Documentation (page) | Every endpoint built or changed |
| Design & Strategy Patterns (page) | Each pattern the first time it appears |
| Interview Prep (page) | Questions each piece raises, with short hints |

Notion is up to date through piece 17b (57fce2f), written from claude.ai on 2026-12-10; the 17c docs row is added after this commit. Search before adding.
