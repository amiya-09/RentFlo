# RentFlo: Handoff

Attach this at the start of a new Claude Code or claude.ai session. It says where the project stands and how I work. The repo is the source of truth: `CLAUDE.md` (rules), `docs/SPEC.md` (product), `docs/ARCHITECTURE.md` (technical design, the authority on anything technical). Notion holds the narrative and interview layer.

---

## 1. Who I am and how I work

I'm Amiya Singh. RentFlo is my **resume project**: a property-management app for one landlord (Owner) and their Tenants, replacing Excel, WhatsApp, notebooks and paper agreements. I must understand every line and defend it in interviews. I know Express and React but I'm rusty, and I'm **new to TypeScript**.

**Rules (from `CLAUDE.md`):**
1. Plan before coding: approach and edge cases, then wait for my OK.
2. One small piece at a time. Explain key decisions and list likely interview questions.
3. The first time a TypeScript feature appears, explain it in 2–3 lines and why it's used here (see section 6 for what's already taught). Avoid `any`. On a type error, explain it before fixing.
4. No new libraries without asking me. Follow the existing folder structure.
5. Never delete financial records (Invoice, Payment, Lease, Deposit); archive them.
6. Money is integer paise. Payment webhooks are idempotent. Billing, proration and payment logic get tests.
7. Never commit secrets; keep `.env.example` current.
8. After each task, say what to commit and suggest a commit message. **No `Co-Authored-By` or any attribution trailer.** I commit under my own name.
9. After each piece, update the seven Notion sections (section 8).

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

## 3. Status

**Phase 1 (Auth) is complete. Phase 2 (Property and tenants, backend only) is complete. Tests: 233.**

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

**Next:**
- **Owner UI track (decided 2026-12-09): the backend goes through Phase 5 (leases, billing, payments) first, then the Owner UI for the MVP demo in one pass.**
- Phase 3 is leases without money, pieces 13–17: create and read drafts (13), edit and cancel drafts (14), notice and withdraw-notice (15), renewal drafts (16), leases on the flat and tenant pages and the tenant portal's `/me/leases` (17). Activate, end (move-out), renewal activation and the agreement PDF move to Phase 4, built on invoice issuance.
- Settings moved to Phase 4. Tenant email change is a later piece.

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

### Lock order and the Phase 3 rules (read this first)
**One global order for row locks: Building → Floor → Flat → Tenant → Lease**, then rows that belong to those (User, AuthToken).
- **How locks are taken:**
  - Rows of one level are locked in id order (`ORDER BY id FOR …`).
  - All locks are taken at the start of the transaction, and the clock is read after them.
  - Ancestors get `FOR SHARE`; the row being changed and everything under it get `FOR UPDATE`.
  - **Take the strongest lock first:** share-locking a row and then updating it deadlocked in 10a's mutation test (Postgres `40P01`).
- **Every tenant change locks the Tenant row first** (`lockTenantById` / `lockTenantByUserId` in `src/lib/tenantLocks.ts`). That covers re-send, accept, PATCH, disable, enable, archive and unarchive.
- **Phase 3 rules:**
  1. **Child rows under property:** every new row under a building, floor or flat (lease, maintenance request, document, expense) needs its phase's plan to decide whether it may attach to an *archived* parent. If not, the create share-locks the parent and checks `archivedAt` under that lock, as flat creation does.
     - A new lease or maintenance request may not.
     - An expense for an archived building may (recording past costs).
  2. **Adding a tenant to a lease roster** (lease create, the DRAFT roster replace, renewal): after the Flat lock, lock each Tenant `FOR SHARE` in id order and refuse an archived one (409 `ARCHIVED`). A foreign key alone isn't enough: `LeaseTenant`'s FK takes only KEY SHARE on the Tenant, which doesn't block tenant archive's update of `archivedAt`.
  3. **Any action that touches both a lease and its tenants** (activate, renew, roster replace, end) locks **the Flat, then the Tenants in id order, then the Lease**, even when the lease is the thing being changed.
     - Locking the Lease first and a Tenant second would deadlock against tenant archive, which holds the Tenant and then wants the Lease. That is the same reversed-order deadlock as piece 7.
  4. **Anything that can leave a lease owing money or holding an unsettled deposit** (issuing an invoice, reversing a payment, deposit transitions) locks that Lease `FOR UPDATE` first.
     - Tenant archive holds the tenant's leases `FOR SHARE` while its guard reads, so such a change either commits before the guard reads or waits for the archive.
     - This is untested until Phase 3's first such code path, which must get a pause test against tenant archive.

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

## 6. TypeScript already taught (don't re-teach)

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

**Phase 3 (pieces 13–15):**
- `Map<K, V>`: a typed lookup from tenant id to its locked row (`byId` in `leases.service.ts` `lockRoster`)
- `Partial<T>`: every field optional, so `delete` is allowed (`noRent` / `noDeposit` in `leases.routes.test.ts`)
- `Set<T>`: unique values with a fast `has` check (`seen` in `leases.schemas.ts` `rosterDuplicates`; `wantedIds` in the roster diff, `replaceLeaseTenants`)
- `readonly T[]`: an array that can't be changed in place (`ALLOWED_ACTIONS` in `leases.service.ts`, a table shared by every response)
- `Intl.DateTimeFormatPartTypes` and narrowing `Array.prototype.find`'s `… | undefined` (`todayIn` in `src/lib/dates.ts`)
- Zod `.transform().pipe()`: a schema whose input type (string) differs from its output type (number) (`expiringWithinDaysSchema` in `leases.schemas.ts`)

## 7. Open items and known risks

From ARCHITECTURE §6 (read it for the full list):
- **Owner UI track (decided 2026-12-09): the backend goes through Phase 5 (leases, billing, payments) first, then the Owner UI for the MVP demo in one pass.**
- **Phase 3 obligations:**
  - follow the lock rules in section 5;
  - the flat and tenant detail views gain their lease keys then.
- **Phase 4 (activate / invoice issuance):**
  - DRAFT → ACTIVE also checks that no tenant on the roster is archived;
  - add a pause test for tenant archive vs the first invoice-issue code;
  - when `end` is built, extend the `MOVE_OUT_PASSED` message to point at recording the move-out;
  - the settings PATCH must validate `timezone` as a real IANA zone;
  - add the DB CHECK pairing NOTICE/ENDED with `moveOutDate` (ARCHITECTURE §6 open item 10);
  - renewal activation (ARCHITECTURE §6 open item 13): under the source's lock, refuse unless it is still ACTIVE or NOTICE; re-check that the renewal starts after the source's start; set the source's `moveOutDate` to the day before the renewal starts (replacing a notice date); credit-note and prorate a renewal that starts before today.
- **Resend must exist before the first deploy.** In production `createMailer` throws at startup, on purpose.
- **Login lockout:** anyone who knows an email can lock that login for 15 minutes. Planned fix: a stricter per-(email+IP) limit plus a higher per-email limit as the botnet cap.
- **IPv6 gap:** limits count per address, not per /64, so an IPv6 attacker can rotate addresses. Fix if needed: bucket by /64.
- **Breached-password check** (HaveIBeenPwned range API): open item 6. It needs my OK because it's an external call.
- **Tenant email change** is a later piece. It is also the fix for a typo'd email stuck on an archived tenant, since there is no tenant hard delete.
- **Tenant search scans the table** (`ILIKE '%x%'`). Fine at this scale; a `pg_trgm` index if it ever matters.
- **Test helpers:** older test files keep local copies of `track` / `pauseAfter`; move them to `src/test/raceHelpers.ts` in a later refactor (the lease tests already use it).
- **Cancel reason:** consider an optional reason in Phase 4, when owners cancel competing drafts (ARCHITECTURE §6 open item 8).
- **For the future frontend:**
  - show "existing sessions will end within 15 minutes" when disable or archive returns `sessionsRevoked: false`;
  - after a Redis failure on invite accept, tell the tenant to log in rather than retry the link;
  - show `warnings`;
  - offer "unarchive" on `EMAIL_TAKEN` for an archived tenant.
- **Smaller accepted risks:**
  - access tokens outlive logout or a ban by up to 15 minutes;
  - a lost refresh response forces a re-login;
  - logout-all can miss its audit row if Postgres fails after Redis;
  - an invite email can fail after the commit (the Owner re-sends);
  - accepts record when, not from which IP;
  - the duplicate-flat-number warning can miss a race;
  - flats can't move floors;
  - archive-guard messages list at most 10 of each blocker;
  - a cascade archive of a large building writes one audit row per entity.
- **Open product questions** (ARCHITECTURE §6 "Open"): Excel onboarding, GST, a departing roommate's deposit share, per-person rent split, utility billing.

## 8. Notion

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

**Notion is up to date through piece 12** (written from claude.ai on 2026-12-09). Future sessions must **search Notion before adding** a row or section, to avoid duplicates.
