# RentFlo: Handoff

Attach this at the start of a new Claude Code or claude.ai session. It says where the project stands and how I work. The repo is the source of truth: `CLAUDE.md` (rules), `docs/SPEC.md` (product), `docs/ARCHITECTURE.md` (technical design, the authority on anything technical). Notion holds the narrative and interview layer.

---

## 1. Who I am and how I work

I'm Amiya Singh. RentFlo is my **resume project**: a property-management app for one landlord (Owner) and their Tenants, replacing Excel, WhatsApp, notebooks and paper agreements. I must understand every line and defend it in interviews. I know Express and React but I'm rusty, and I'm **new to TypeScript**.

**Rules (from `CLAUDE.md`):**
1. Plan before coding: approach and edge cases, then wait for my OK.
2. One small piece at a time. Explain key decisions and list likely interview questions.
3. The first time a TypeScript feature appears, explain it in 2–3 lines and why it's used here (see section 8 for what's already taught). Avoid `any`. On a type error, explain it before fixing.
4. No new libraries without asking me. Follow the existing folder structure.
5. Never delete financial records (Invoice, Payment, Lease, Deposit); archive them.
6. Money is integer paise. Payment webhooks are idempotent. Billing, proration and payment logic get tests.
7. Never commit secrets; keep `.env.example` current.
8. After each task, say what to commit and suggest a commit message. **No `Co-Authored-By` or any attribution trailer.** I commit under my own name.
9. After each piece, the seven Notion sections are updated (section 10). Claude Code lists what to log; claude.ai writes it.

**Current workflow:**
- **Claude Code** plans each piece and waits for my OK, then builds it. **Every plan includes a "UI fit" section** (since Phase 3): for each endpoint, does the response give a screen what it needs without extra calls, and are errors specific enough to show next to the right field. After every piece it runs, from `backend/`:
  - `npm run typecheck`, `npm run lint` and **`npm run format:check`** (Prettier, `prettier --check .`).
  - Vitest on **its own throwaway database and Redis db**, never mine (CLAUDE.md "Testing"):
    - it creates `rentflo_scratch<piece>_test` (`CREATE DATABASE` through `docker exec rentflo-postgres psql`), applies the migrations with `prisma migrate deploy`, and points `TEST_DATABASE_URL` at it; from `.env` it reads only the `TEST_*_URL` lines;
    - it sets `TEST_REDIS_URL=redis://localhost:6379/2` (my `npm test` uses db 1; the guard refuses db 0);
    - afterwards it drops the database, runs `FLUSHDB` on db 2 and deletes the temporary config.
    - Two runs on one database empty each other's tables (`setup.ts` TRUNCATEs before every test), which is why `rentflo_test` and the dev database `rentflo` are off limits.
  - The run skips the reset step, because Prisma blocks `migrate reset` when an AI agent runs it. It uses a temporary `backend/vitest.noreset.config.ts`, deleted after use. **The file is in `.gitignore`**, so it can never be committed. Its content:
    ```ts
    import { defineConfig, mergeConfig } from 'vitest/config';
    import base from './vitest.config.js';
    const merged = mergeConfig(base, defineConfig({ test: {} }));
    merged.test = { ...merged.test, globalSetup: [] };
    export default merged;
    ```
    Run it with `npx vitest run -c vitest.noreset.config.ts`.
  - **Every Vitest run is in IST:** `vitest.config.ts` sets `TZ=Asia/Kolkata` for the whole suite (normal and no-reset runs alike), and `src/test/setup.ts` refuses to run if the offset isn't +05:30. A date built from local time (`new Date(y, m - 1, d)`, or a `YYYY-MM-DDT00:00:00` string without the `Z`) lands a day early in IST, so it fails the normal tests instead of only showing up on an Indian server (ARCHITECTURE §1 Calendar dates).
  - **"Today" in route tests:** fake only `Date` (`vi.useFakeTimers({ toFake: ['Date'] })` + `vi.setSystemTime`), so `setTimeout`, the database driver and the race pauses run normally. Move the clock **before** signing a token: an access token lives 15 minutes, so jumping the clock hours ahead afterwards expires it (401).
  - **Mutation checks:** for each guard it changes one thing in the source (a scratchpad script applies a `perl` substitution, runs the test file, restores the file from a backup and checks it is byte-identical with `cmp`). Every mutant is reported: caught, or survived with the reason (a missing test, which then gets added, or an equivalent mutant that can't change any result).
  - **Races:** each race pauses one request right after it reads its rows under its lock (`pauseAfter` on a function in another module, since `vi.mock` only intercepts calls between modules), then starts the competing request. It runs **10 times on the real code and 10 times on a mutant without the lock** it's about; the mutant must fail 10/10, usually with the CHECK it would otherwise break (a 500), and the real code must pass 10/10.
  - **CHECK mutants** (migration pieces): the CHECK is swapped for a looser one on the scratch database, the constraint test must fail, then the CHECK is restored.
- **Frontend checks** (`frontend/`, since piece 39a): `npm test` (Vitest in jsdom; every test fakes `fetch` with `src/test/mockApi.ts`, so nothing reaches a server, a database or Redis), `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm run build`. Claude Code runs all of them itself, mutants included (copies of `frontend/` in the scratchpad with `node_modules` linked). It never runs the app against my dev API: each piece ends with a short click-through for me.
- **I** apply migrations to the dev database (`npx --no-install prisma migrate dev`, then `migrate diff` for drift), run the full `npm test` from my own terminal, and do **every commit and push** myself. Claude Code stops each piece with the git commands; commit messages have **no trailer**.
- **claude.ai** reviews the plans and reports, explains them with the hotel analogy (below), and updates Notion. **Claude Code doesn't write to Notion**; it lists what to log.
- **Refactors go in their own commit before the feature** that needs them. Claude Code stops after the refactor with the git commands, and builds the feature after I commit.
- Each report covers: what was built, differences from the plan, mutation results (with control runs), the expected test total, the files to commit and the commit message. **If the piece adds a migration, its steps also include "apply the migration to the dev database"**, with the command, before I start the app again. (34a's was missed: the first lease of the real run failed on a missing column.)

**Hotel analogy:**
- The access token is the **room key card** (short-lived). The refresh token is a **voucher** exchanged at the front desk for a new key; a **family** is one stay on one device. Reusing a used voucher means someone copied it, so the desk cancels the whole stay.
- An invite is a **sealed envelope with a one-time code**: the guest shows it once, picks their own key (password) and walks in.
- Phase 2: the tenant list is the **guest register**; disabling login is **banning a guest at the front desk**; archiving moves the card to the **"former guests" drawer**.

## 2. Git habits

- Run git **from the repo root** with full `backend/...` paths, and join steps with `&&`.
- End every commit command with `git --no-pager show --stat --oneline HEAD && git status --short` (the status should print nothing).
- **When a file moves**, Claude Code uses plain `mv`. The commit's `git add` then lists both the old path (which stages the deletion) and the new one, so git records a rename.
- **Blame ignores the formatting commit:**
  - `.git-blame-ignore-revs` at the repo root lists `b34ae9c` (the Prettier commit, formatting only) and the frontend's formatting commit (just before 39a).
  - This clone has `git config blame.ignoreRevsFile .git-blame-ignore-revs`. **A fresh clone must run that line once.** GitHub reads the file on its own.
- Remote: **https://github.com/amiya-09/RentFlo.git**, branch `main`.
- Local path `~/Developer/RentFlo`. Never put the repo in iCloud Drive or a synced folder (iCloud eviction once hung npm, tsc and node).
- Docker Desktop must be running for `npm test` (Postgres on host port 5433, Redis).
- **Two processes since piece 23:** `npm run dev` (the API) and **`npm run worker`** (the BullMQ worker for billing, online payments since 34b, emails since group E and closing resolved maintenance requests since group F; `src/worker.ts`), each in its own terminal from `backend/`. The worker needs only `NODE_ENV`, `DATABASE_URL`, `REDIS_URL` (`src/config/coreEnv.ts`), the two `RAZORPAY_KEY_…` values (`razorpayEnv.ts`) and, since group E, `APP_URL`, `SEND_REAL_EMAILS`, `RESEND_API_KEY` and `EMAIL_FROM` (`mailEnv.ts`; in development only `APP_URL` matters, and it has a default); the rest of `.env` is API-only. In development it prints every email it would send. For billing it registers one hourly schedule (:30 IST) in Redis and bills the current month once the Owner's generation day has come (ARCHITECTURE §4.5).

## 3. Status

**Phases 1 to 5 are complete, backend only: Auth, Property and tenants, Leases without money, Billing (pieces 18–28) and Online payments (pieces 30–38). Tests: 1362 (120 files), with 39b's, `captureRefund`'s and the dashboard's.**

**The rest of the backend (decided 2026-12-27) is built in five groups, E to I, before any more frontend.** The plan was approved once; each group ends with a report and one commit command per piece, and a **smoke script** takes the place of a click-through. **Group E is done** (emails, passwords, email change, login limits). **Group F is done** too (maintenance, expenses, announcements), after a fix: confirming a new email also asks for the current password. Tests with it: 1563 (139 files), `npm run smoke:e` (61 checks) and `npm run smoke:f` (70). **Group G is done** (documents and maintenance photos, the rental agreement, Hindi names on receipts and agreements), everything against a fake Cloudinary. Tests with it: 1660 (149 files), and `npm run smoke:g` (63 checks). **Group H is done** (analytics, reports, the two logs, Razorpay messages with a problem, request ids for charges and credit notes, the move-out date in one call), after a change to the agreement's text. Tests with it: 1777 (159 files), and `npm run smoke:h` (61 checks). **Group I is done** (an invoice as a PDF, demo data, the build and its images, the production setup with backups, GitHub Actions, README). Tests with it: 1804 (161 files), and `npm run smoke:i` (53 checks). **The backend is complete. Nothing has been deployed.** What's left is one list, in section 11. Prisma stays on 7: version 8 is a rewrite with a different client.

**The Owner UI track (frontend) is complete: 39a, 39b, 40, 41, group A (42 and 43), group B (44 to 46, leases), group C (47 to 49, money) and group D (50 and 51, the home page's counts). The whole Owner path can be shown, from login to refund (the demo script below).** Frontend tests: 750 (55 files).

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

**Phase 4:**

| Piece | What | Commit | Tests after |
|---|---|---|---|
| (docs) | Handoff brought up to date after Phase 3 | `1bc5e4f` | 305 |
| 18 | `getTenantId` fails closed without `requireActiveTenant` (test only) | `acb5091` | 306 |
| 19 | Settings: read and update, with a validated time zone | `616d8a4` | 316 |
| Refactor | One reader for the billing settings | `d730132` | 318 |
| 20 | Gapless numbering, CHARGE invoices and invoice reads | `1e308b5` | 345 |
| 21 | Rent invoices with proration | `6f6e57f` | 369 |
| Refactor | One invite path for resend and activation | `7b12ba1` | 371 |
| 22 | Activate a lease: deposit, first rent, invites | `74d126a` | 397 |
| 23 | Monthly rent job with a BullMQ worker | `fabfa2d` | 411 |
| 24a (db) | Credit note numbers and credit ledger links | `8b27869` | 416 |
| 24 | Credit notes, void and the lease credit ledger | `d4ace6e` | 467 |
| 25a (db) | Credit reversal type and payment dates | `2b4ea65` | 477 |
| 25b | Offline payments, receipts and deposit collection | `26a7e9d` | 511 |
| 25c | Reversing offline and credit payments | `ec99a02` | 537 |
| 26a (db) | Move-out, closed invoice and settled deposit checks | `8188cef` | 546 |
| 26b | End a lease and settle the final month | `6b160e2` | 591 |
| 26c | Sweep late credit into the deposit settlement | `0157bf7` | 604 |
| 27a (db) | Refund numbers, ledger reversals and settlement checks | `e77e2a9` | 620 |
| 27b | Deduct unpaid invoices and settle a deposit | `3844c22` | 656 |
| 27c | Refund deposits and leftover credit | `698e7b7` | 686 |
| (docs) | Claude's tests run on a throwaway database | `cae2468` | 686 |
| 27d | Correct payments while a deposit is settled | `92b98c9` | 692 |
| (test) | Claude's test runs get their own Redis db | `d33fc8f` | 692 |
| 28a (db) | Backed-out leases and deposit releases | `919f580` | 697 |
| 28b | Activate a renewal | `06a70f0` | 732 |
| 28c | Settle a renewed lease's deposit across the chain | `67976f9` | 743 |
| 28d | End a lease the tenants backed out of | `af720c8` | 757 |
| 28e | Change a live lease's deposit | `fa898a0` | 769 |

**Phase 4 complete.**

**The rental agreement PDF moved from Phase 4 (old piece 29) to group G, and is built (piece 63).** Only the number 29 is retired, so Phase 5 starts at piece 30.

**Phase 5 (online payments, in progress).** Overview approved 2026-12-19, pieces 30–38:

| Piece | What | Commit | Tests after |
|---|---|---|---|
| 30a (db) | Online payment CHECKs and `captureProblem` | `e0405cf` | 781 |
| 30b | The four actions refuse while their deposit invoice is being paid online | `f480a48` | 791 |
| 31a (refactor) | What a successful payment does, shared (`distributePayment`) | `87400c4` | 791 |
| 31b | Capture and fail an online payment; the Owner sees `captureProblem` and `failureReason` | `68a33d6` | 829 |
| 32a | The Razorpay client, signature checks, test-keys-only config, the fake | `e627a07` | 873 |
| 32b | The webhook, `POST /webhooks/razorpay` | `203a5b6` | 917 |
| 33 | Portal reads: `/me/invoices`, `/me/payments` and their details | `446a38b` | 948 |
| 34a (db) | The Owner resolves a capture problem; `lateCapture`; `GET /leases?creditToRefund` | `7783ade` | 966 |
| 34b | `syncOrder`, the poll, the daily re-check, the Owner's `POST /payments/:id/check`, the worker's second queue | `464e956` | 1009 |
| 35a | Checkout: `POST /me/invoices/:id/pay`; the portal's amounts leave out my own order | `de08ffb` | 1086 |
| 35b | `POST /me/payments/:id/verify`; the changed-amount and whole-story tests | `1f26d02` | 1105 |
| 36 | Receipt PDFs: `GET /payments/:id/receipt`, `GET /me/payments/:id/receipt` (`pdfkit`, Noto Sans) | `5e5924c` | 1151 |
| Security | `body-parser` 2.4.0 (one request could stop the API) and the other `npm audit` findings with a fix in range | `a41e027` | 1153 |
| 37 | Portal: `GET /me/leases/:id/deposit`, `GET /me/leases/:id/credit`; deposit and credit on `/me/leases` | `1a9e643` | 1180 |
| 38a (db) | Refunds through Razorpay, groundwork: `RazorpayRefund`, `Payment_not_refunded`, the client's `refundPayment` and `fetchPaymentRefunds`, `finishRazorpayRefund` (no endpoint yet) | `884dff8` | 1223 |
| 38b | Hearing back about refunds: the webhook's `refund.*` events, the `reconcile-refunds` poll, `POST /razorpay-refunds/:id/check` | `d489071` | 1251 |
| 38c | Refunds through Razorpay from the app: `method: 'RAZORPAY'` on deposit and credit refunds, `POST /payments/:id/refund-capture-problem`, the settle, resolve and archive guards, the views, the portal and the receipt line | `90e8d59` | 1278 |
| 38d | Razorpay's HTTP 429 as its own outcome (`GatewayBusyError`, 503 `GATEWAY_BUSY`, warning `RAZORPAY_BUSY`); both polls stop at a 429, the refund poll pauses 15/30/60 minutes; no answer and 429 no longer fail the job; error lines after an hour; log wording | `20a83c1` | 1293 |

**Owner UI (frontend, pieces 39–51; plan approved 2026-12-23):**

| Piece | What | Commit | Frontend tests after |
|---|---|---|---|
| (style) | Frontend formatted with Prettier, the backend's config; `src/components/ui` (shadcn's generated code) left as generated | `e070233` | — |
| 39a | Groundwork: React Hook Form, Zod 4, Vitest + Testing Library (jsdom), Prettier; `apiFetch`, `ApiError`, `NetworkError`; `money.ts`, `dates.ts`; `mockApi`, `renderWithApp` | `61c3e53` | 110 |
| Security | Frontend `npm audit` to 0: `vite` 8.4.4, `react-router-dom` 7.18.7, `shadcn` 4.24.1 (lockfile only, all at least 7 days old). Backend unchanged: its 4 high findings are all in the Prisma CLI (§9) | `8482052` | 110 |
| 39b | Auth in the browser: the token in memory (`session.ts`), single-flight refresh, 401 → refresh → send again once (never for `/auth/*`), `AuthProvider`, `RequireOwner`, the login page with the Retry-After countdown, log out and log out everywhere, `AppShell`; `applyApiError`, `useRetryAfter`. 39a's client moved to `http.ts`. TanStack Query: reads retried twice on no answer or a 5xx, writes never (`lib/queryClient.ts`). Backend: `Retry-After` exposed through CORS (+1 backend test: 1294) | `d6a5063` | 204 |
| 40 | The form kit: `FormErrorBanner`, `SubmitButton`, `WarningsNotice`, `MoneyInput` + `rupeesSchema`, `DateInput` + `isoDateSchema`, `ConfirmDialog`, `useRequestId`, `StatusBadge`, `usePagedList` + `LoadMore`, `LoadError`; the Settings page (only changed fields sent). shadcn `textarea` and `native-select` added | `c0a94b4` | 271 |
| 41 | Buildings and floors: the list (`?archived` in the address, paged), add and edit a building (only changed fields), the building's page with its floors (archived ones behind a tick box), add and edit a floor in a dialog, archive and unarchive with the `cascade` counts, `ARCHIVE_BLOCKED` in the dialog, delete with `DELETE_BLOCKED` → "Archive instead". `usePropertyWrite` refreshes the area on settle. Kit: `ConfirmDialog`'s `errorAction`, `DoneNotice`, `noticeFrom`; typed fixtures. shadcn `dialog` and `table` added | `054decd` | 329 |
| 42 | Flats: the list (building, floor, occupancy and archived in the address; who lives there), add under a floor, edit, archive, unarchive, delete; the flat's page with its leases. Kit: `useFormError`, optional fields (`optionalRupeesSchema`, `withoutNulls`, `pickChanged`), `BuildingFloorPicker`, `DetailList`, `LeaseTable`, `RecordNotFound`; warnings carried to the next page | `558de92` | 365 |
| 43 | Tenants: the list with search, add (with an invite), edit, the tenant's page with their leases, invites, login on and off, archive and unarchive; the public accept-invite page. `useAreaWrite` shared, `DateTime`, `ButtonLink`, account badges | `dfaa240` | 420 |
| 44 | Leases: the list with its views (needs ending, last day in 30 days, credit to refund), a new draft (flat, tenants, terms; the flat's usual amounts filled in), edit, change tenants, cancel; the lease's page with its money, invoices and payments. `useLeaseWrite`, `LeaseActionPage`, `RosterPicker`, date arithmetic (`termEnd`, `termLength`) | `33b5bae` | 457 |
| 45 | Activate with its preview (a renewal's too), what happened to each invite, record and withdraw notice, renew. `LeaseRefusal`, `MoveOutPlan` | `c2a11ef` | 478 |
| 46 | End a lease and back out, each with its preview; change the deposit; "Check payment" when one is in the way. `useCheckDepositPayments` | `6775509` | 509 |
| 47 | Invoices: the list (status, kind, month, building, overdue), the invoice's page, credit note, void; on a lease "Generate rent" and "Raise a charge", which the warnings now link to. `useMoneyWrite` (one refresh rule for money), `WriteRefusal`, `ActionDialog`, `useFormError`'s `once` | `38aa323` | 569 |
| Backend | `captureRefund` on the Owner's payment rows: where a capture problem's refund stands, and the id to check it with. Read-only, no migration (+1 backend test: 1295) | `b14c208` | 569 |
| 48 | Payments: record one received outside the app, the list with its views, reverse, Check payment, resolve or refund a capture problem, Check refund, receipts. Request ids kept in the tab until the write is known to be recorded | `7670b82` | 632 |
| 49 | Deposits: the list, the settlement, deduct, refund by hand or through Razorpay, undo, settle; a lease's credit with its statement and refund. One `RefundForm`, `StatementTable`, `RefundState` | `2700890` | 717 |
| 50a (backend) | Three lists for the dashboard: `GET /leases?rentUnbilled` (with the months) and `?renewalReady`, `GET /razorpay-refunds`. The job's billing rules moved, unchanged, to `billing.rules.ts`; the lease filters to `leases.filters.ts` | `feat(api): list unbilled rent, renewals to activate and refunds` | 717 |
| 50b (backend) | `GET /dashboard`: nine counts, each its list's own filter, from one snapshot | `feat(dashboard): count what needs the owner` | 717 |
| 51 | Home's "Needs attention", each count linked to its list; the Refunds page; the leases views "Rent not billed" and "Renewals to activate" | `feat(frontend): what needs attention, and all refunds` | 750 |

**The rest of the backend, group E (tests: 1495):**

| Piece | What | Commit |
|---|---|---|
| 52 | The email queue: NotificationLog rows written with the change, sent by the worker through Resend or the console, with retries; the morning's reminders and the Owner's alerts. Migration `20261227120000_email_queue` | `ed2d0cf` |
| 53 | Login limits per email and address, IPv6 by /64 | `4452e1f` |
| 54 | Reset links, reset, change password; breached passwords refused; a tenant's email change with a confirm link; `/me/profile`; `error.tenant` in `EMAIL_TAKEN` | `98b1b9a` |
| 55 | New-invoice emails, receipts, "an online payment needs you", and the manual reminder | `2670589` |
| 56 | The smoke script, docs | `d68afb9` |

**The rest of the backend, group F (tests: 1563):**

| Piece | What | Commit |
|---|---|---|
| Fix | Confirming a tenant's new email also needs their current password, counted against the login limits | `3aa78c7` |
| 57 | Maintenance requests from both sides, their timeline, emails and the 7-day close. Migration `20261227150000_maintenance_and_expenses` | `c305936` |
| 58 | Expenses: create once, edit and void with an audit trail, tied to a building, flat or request | `931d65c` |
| 59 | Announcements to one building or all, emailed once | `de83c42` |
| 60 | The smoke script, docs | `f495e8d` |
| Fix | A test that failed one run in 16 | `562b9a1` |

**The rest of the backend, group G (tests: 1660):**

| Piece | What | Commit |
|---|---|---|
| 61 | Hindi in PDFs, used by receipts | `cc571c8` |
| 62 | Documents and maintenance photos: signed uploads, checks with Cloudinary, links that last 5 minutes. Migration `20261227180000_documents_and_agreements` | `172c5e1` |
| 63 | The rental agreement, its text frozen at activation | `f28a21c` |
| 64 | The smoke script, docs | `16af365` |

**The rest of the backend, group H (tests: 1777):**

| Piece | What | Commit |
|---|---|---|
| Change | The agreement says what happens on backing out, and that the deposit goes back within 30 days | `3cbd172` |
| 65 | Analytics: cash, income, expenses, occupancy, cached and cleared after each commit | `be1595f` |
| 66 | Request ids on charges and credit notes. Migration `20261227210000_analytics_and_open_items` (all of group H's) | `e3b31f2` |
| 67 | The move-out date in one call; a reason when cancelling a draft | `9ee8bff` |
| 68 | Razorpay messages with a problem, and dealing with them; two more dashboard counts | `cbc672c` |
| (deps) | `exceljs`; four packages pinned; backend `npm audit` 0 | `17a3200` |
| 69 | Five reports, as PDF and Excel | `150a061` |
| 70 | The audit log and the email log, with secrets hidden | `c0562f8` |
| 71 | The smoke script, docs | `25dd2b0` |

**The rest of the backend, group I (tests: 1804):**

| Piece | What | Commit |
|---|---|---|
| 72 | An invoice as a PDF, for the Owner and the lease's tenants; void, closed and credited ones say so | `feat(invoices): download an invoice as a pdf` |
| (test) | The two logs never show passwords or confirm links; two failed tries are two messages; live keys refused in production too | `test: cover the logs, two failed tries and live keys` |
| 73 | Demo data: `npm run db:demo` | `feat(demo): fill an empty database with eight made-up months` |
| 74 | `npm run build`, and the Docker images | `build: compile the backend and make two docker images` |
| 75 | The production setup in `deploy/`, with backups and restoring; the worker shows that it's alive | `feat(deploy): run everything with docker compose, with daily backups` |
| 76 | The smoke script: the real images, started, crashed, backed up and restored | `test(smoke): start the real images and restore a backup` |
| 77 | GitHub Actions | `ci: run every check on github without a secret` |
| (docs) | README, and what's left in one list | `docs: write the readme, and list what is left` |
| Refactor | One copy of the race tests' helpers | `refactor(test): share the race helpers` |
| (test) | A race test that failed some runs | `d81dac6` |

**Hardening, group R (tests: 1918, and 27 with a frozen Postgres or Redis):** ARCHITECTURE §10.

| Piece | What | Commit |
|---|---|---|
| 78 | `npm run bench`: five years of made-up data, every main route measured | `test(bench): measure the api with five years of made-up data` |
| 79 | Time limits for Postgres and Redis. "Try again" only when nothing was saved, "we can't tell" otherwise. `npm run test:frozen` | `feat(reliability): time limits for postgres and redis, and honest answers` |
| 80 | One id from the request to the email it caused. Migration `20261228120000_email_trace_id` | `feat(logs): one id from the request to the email it caused` |
| 81 | Circuit breakers for Razorpay, Cloudinary, Resend and the breached-password check | `feat(reliability): stop asking an outside service that doesn't answer` |
| 82 | Limits per person on PDFs, reports, checks and uploads | `feat(limits): per person, for pdfs, reports, checks and uploads` |
| 83 | The smoke script, docs, the measurements | `test(smoke): freeze postgres and redis, and silence razorpay` |
| 84 | One report at a time, the others wait their turn. Ten yearly PDFs at once no longer fail | `feat(reports): make one at a time, the others wait` |
| 84b | A report's PDF is drawn with pauses, so Home and payments go on meanwhile (Home's p95 beside a yearly PDF: 509 → 75 ms) | `perf(reports): draw a pdf with pauses, so other requests go on` |

**The measurements** are in ARCHITECTURE §10, "Speed". No other speed fix is justified by them.

**Smoke scripts** (`backend/src/smoke/`): `npm run smoke:e`, `smoke:f`, `smoke:g` and `smoke:h` each start the real API and worker on a new database, its own Redis container and a fake Resend, Have I Been Pwned, Razorpay and Cloudinary, walk the group's main flows over HTTP and print pass or fail (about a minute). They need Docker with `docker compose up`, read no `.env`, and clean up after themselves. `harness.ts` is shared by them. **`npm run smoke:i`** is different: it builds the real images and starts `deploy/compose.yml` under a name of its own, then checks what's in the images, the start order, users, restarts, and a restore (about a minute; the first build takes longer). **`npm run smoke:r`** freezes its own Postgres and Redis and silences the fake Razorpay while the real API and worker run (a minute and a half).

**Two more scripts, both with containers of their own:** `npm run test:frozen` (half a minute, also on GitHub) and `npm run bench` (minutes; run it with nothing else running, or the numbers mean nothing).

**Demo script (the Owner's path):** log in → add a building, a floor and a flat → add a tenant with an invite → new lease for the flat → activate (deposit and first rent are billed) → open the rent invoice, record a payment, download the receipt → raise a charge → end the lease → settle the deposit: deduct the charge, refund the rest by hand, settle.

**Next:**
- **Phase 5 is complete with 38d,** and the real refund run is done (2026-12-23, §9). Its one finding, Razorpay's HTTP 429, is fixed in 38d.
- **Owner UI track (decided 2026-12-09, planned 2026-12-23):** the Owner UI for the MVP demo, driven by `allowedActions`, `warnings` and `error.details`. The design is in ARCHITECTURE §8.
- **How the UI is built since 42 (fast mode, decided 2026-12-24):** one plan per area, approved once, then the whole group is built. Claude runs the frontend tests, typecheck, lint, format:check and build, and never commits: the report at the end of a group has the test counts, the decisions needed, one click-through list and one commit command per piece. Mutants and race tests only for logic and money. HANDOFF is updated once per group. Claude stops early only for a new library, a backend change, an API gap or anything that could cost money.
- **UI groups:** A = 42–43 (done); B = 44–46, leases (done); C = 47–49, invoices, payments, deposits and refunds (done); D = 50–51, dashboard counts (done). **The tenant portal's screens come next, after the backend groups E to I** (order in section 11) (the real Razorpay runs in §9 wait for them). Nothing moves to "future work": Phases 6–10 and every open item will be built.

## 4. Auth design, pieces 1–7 (short)

Details and reasons are in ARCHITECTURE §5 (Auth, Tenants) and §6.

- **Access token:** HS256 JWT via `jose`, algorithm pinned, issuer `rentflo-api`, **audience `rentflo-app`**, claims re-parsed with Zod, 15 minutes, kept in memory only on the frontend. `TOKEN_EXPIRED` vs `INVALID_TOKEN`.
- **Refresh token:** opaque 32 random bytes; only the SHA-256 is stored in Redis. Cookie `rf_rt`: HttpOnly, SameSite=Strict, Path `/api/v1/auth`, 30 days, Secure in production. `cookie-parser` is mounted on the auth router only.
- **Families and rotation:** one family per device login. An atomic Lua script returns OK / RACE / REUSE / INVALID / REVOKED, with a 10-second grace window for double-submits; reuse outside it revokes the family.
- **Login:** scrypt (N=2^15), a dummy hash for unknown emails so timing matches, uniform 401 `INVALID_CREDENTIALS`, 403 `LOGIN_DISABLED` only after a correct password, `Cache-Control: no-store` on token responses.
- **Rate limits** (Redis fixed windows: `MULTI INCR` + `EXPIRE NX` + `TTL`, 429 `RATE_LIMITED` with `Retry-After`):
  - login, per 15 minutes: 20 per IP, 10 per email from one IP, 100 per email overall (the two email counts reset on success). An IPv6 address counts as its /64, everywhere;
  - password reset requests: 10 per IP and 3 per email per hour; links 10 per IP, password changes 10 per user, per 15 minutes; email changes 5 per tenant per hour (group E);
  - invite accept: 10 per IP per 15 minutes;
  - invite re-send: 5 per tenant per hour;
  - maintenance requests raised: 10 per tenant per hour (group F);
  - photo uploads signed: 20 per tenant per hour (group G);
  - checkout: 10 per tenant per 15 minutes, counted only when it reaches Razorpay (piece 35a);
  - per person (group R): 30 PDFs a minute, 10 reports a minute, 30 checks with Razorpay in 5 minutes, saving uploads 20 an hour for a tenant and 100 for the Owner. These let a request through when Redis is down; all the others refuse;
  - `/refresh` is not limited (recorded in ARCHITECTURE).
- **Refresh / logout / logout-all:** refresh rotates and returns `user`; logout is 204 whatever the cookie; logout-all revokes every family and writes an audit row. Logging in again on the same browser revokes that browser's previous session.
- **CSRF:** router-level `requireTrustedOrigin` on the auth router: rejects `null` and foreign Origins with 403 `UNTRUSTED_ORIGIN`.
- **Tenants and invites (piece 6):**
  - Owner-only. A tenant and its user are created in one transaction; a duplicate email gives 409 `EMAIL_TAKEN`.
  - Invite token: 32 bytes base64url, only the SHA-256 stored, 7-day expiry, single use. The link puts the token in the URL fragment (`/accept-invite#token=…`).
  - A re-send runs under the Tenant row lock and expires older links.
  - Email is sent after the commit through a Mailer strategy: console in dev, Resend in production (group E; ARCHITECTURE §4.3).
- **Passwords and email changes (group E):** ARCHITECTURE §5 "Passwords" and "Changing a tenant's email". Forgot answers before it looks anything up; reset revokes the sessions before it commits; `startSession` checks the password hash again, so a login in flight can't outlive a reset.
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
**One global order for row locks: Building → Floor → Flat → Tenant → Lease → money rows → Counters** (ARCHITECTURE §1 "Lock order"), then rows that belong to those (User, AuthToken).
- **Added in Phase 4:**
  - **A payer or refund recipient:** their Tenant `FOR SHARE` before the Lease, because the row written refers to them (recording a payment, a deposit or credit refund).
  - **Two or more leases** (renewal activation, settlement across a renewal chain, reversing a deduction from a renewal's deposit, tenant archive): **oldest first**, following `previousLeaseId` (`lockLeaseChain`, `lockRenewalPair`; ids are UUIDv7, so oldest first is also id order).
  - **Counters last**, and in key order **CREDIT_NOTE < INVOICE < RECEIPT < REFUND**. After a Counter only rows of a lease already held are touched, so nothing ever waits while holding one (race R-ctr).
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

  It's a hint for buttons. Every endpoint still checks under its lock. (Phase 3's table; Phase 4 added END, BACK_OUT, CHANGE_DEPOSIT, RAISE_CHARGE, GENERATE_RENT, ACTIVATE and REFUND_CREDIT, some by date: section 7.)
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
- **Deposit and credit (37):** `readMyLeases` is the 404 and decides every link to another lease. Tenants read a credit TRANSFER_IN's `reason`, so it must stay the app's own wording, never text the Owner typed (ARCHITECTURE §5 "Tenant portal deposit and credit").
- **Invoices and payments (33)** go through the same `myLeaseWhere`. The shared test world and `countStatements` (no N+1) are in `src/test/portalHelpers.ts`.

### Testing
- **Claude never runs tests on `rentflo_test`** (the user's `npm test`) or the dev database: two runs on one database empty each other's tables. It uses a throwaway `*_test` database with `prisma migrate deploy` and Redis db 2, and drops the database afterwards (section 1, CLAUDE.md "Testing").
- **Fixtures** insert ACTIVE, NOTICE and ENDED leases directly (written before activate existed). They follow the move-out CHECKs. Phase 4 route tests create and activate leases through the API instead, so the deposit invoice and first rent are the real ones.
- **Race tests** use `src/test/raceHelpers.ts` (`track`, `pauseAfter`) and run 10 times on the real code and 10 times on each mutant. They include the R10/R11 renewal races (two renews of one lease; a renew vs a tenant archive).
- **Cross-tenant tests** prove each portal 404 and the 401 after disable or archive.

## 7. Phase 4 design, pieces 18–28 (short)

Details and reasons are in ARCHITECTURE §1 (locks, "today", money), §2.4–2.7 (types, CHECKs, credit and deposit ledgers), §3 (lease, invoice, payment and deposit states), §4 (rent calculation, the monthly job) and §5 (each endpoint).

- **Money in general:** integer paise everywhere. Every money write locks the Lease `FOR UPDATE` first and reads its rows under that lock. Balances (`paidPaise`, `creditBalancePaise`, the deposit's `balancePaise`) are cached sums of append-only ledgers, changed with relative increments, and CHECKs (`Invoice_money`, `Lease_money`, `Deposit_balance`, the sign and link CHECKs) turn any missed lock into a 500 instead of wrong money. Nothing financial is deleted: corrections are new rows (REVERSAL, …_REVERSAL), and invoices are VOID or CLOSED, never removed.
- **Settings (19, 20a):** `GET`/`PATCH /settings` with the Owner's IANA time zone (validated), generation day and due day. `readBillingSettings` is the one reader; "today" is always the Owner's calendar day, read after the locks.
- **Invoices (20, 21):** gapless numbers per kind and year from a Counter row taken last (`INV-2026-000001`). RENT, DEPOSIT and CHARGE types; `ensureRentInvoice` is the one idempotent way to bill a month (proration by days in the month, §4.1). CHARGE through `POST /invoices`, earlier months through `POST /invoices/generate`.
- **Activate (22):** DRAFT → ACTIVE under Flat → Tenants → Lease locks: the Deposit (PENDING) and its DEPOSIT invoice, the current month's rent, invites after the commit. Refusals: `FLAT_OCCUPIED`, `TERM_ENDED`, `ARCHIVED`.
- **Monthly job (23):** a BullMQ worker (`npm run worker`) runs hourly at :30 IST and bills the current month once the generation day has come, one transaction per lease. A missed month only shows in the log (open item 15).
- **Credit notes, void and lease credit (24):** a credit note lowers an invoice and creates credit (`CN-` numbers); void is for an untouched invoice only. Credit is per lease, kept in a ledger, and `applyLeaseCredit` pays the oldest unpaid invoice automatically after every issue and offline payment.
- **Offline payments (25b):** cash, UPI and bank transfers with receipts (`RCPT-`), idempotent by `requestId`. An excess becomes credit. A DEPOSIT invoice's payments are also COLLECTION rows in the deposit ledger (PENDING until all of it is in, then HELD).
- **Reversals (25c):** `POST /payments/:id/reverse` with a reason marks a payment REVERSED and writes the opposite rows. Refused when the credit it created was spent (`CREDIT_SPENT`, naming what to reverse first) or, for online payments, at all (`NOT_REVERSIBLE`: those are refunded).
- **End (26b, 26c):** `end` with the last day (and its preview): days billed after it are credited, an unbilled last month is billed, the unpaid deposit invoice becomes CLOSED, waiting credit is swept into the deposit, which goes IN_SETTLEMENT (or SETTLED with nothing in it). Credit appearing later is swept too.
- **Settlement (27b, 27c):** deductions pay any unpaid invoice from the deposit (a DEPOSIT_ADJUSTMENT payment plus a DEDUCTION row); refunds (`RFD-` numbers, payee, method, UTR) go to a member; settle needs a balance of 0. Credit left after SETTLED is refunded from the credit ledger. The tenant archive guard blocks on unpaid invoices, unsettled deposits, waiting credit and a last day still to come.
- **Corrections during settlement (27d):** a wrong deposit payment can be reversed while IN_SETTLEMENT (its invoice becomes CLOSED), and swept credit goes back with `CREDIT_RETURN`/`SETTLEMENT_RETURN`. `DEPOSIT_SPENT` names the deductions and refunds to undo first. Once SETTLED, it's final.
- **Renewal (28b, 28c):** activating a renewal draft (from the 1st of the old lease's last month, else `RENEWAL_NOT_DUE`) ends the old lease (RENEWED) on the day before the renewal starts, settled to that day exactly as `end` would, and moves its deposit and credit across (`TRANSFER_OUT`/`TRANSFER_IN`). A higher deposit is topped up by "required − held"; a lower one turns the excess into credit. The renewal's final settlement covers the whole chain's unpaid invoices; credit never crosses leases. Money that moved can't be reversed on the old lease: the message points at a charge on the renewal.
- **Back-out (28d):** `POST /leases/:id/back-out` up to the start day: the lease ends BACKED_OUT with the day before the start as its last day (no day lived), so all rent is credited and the deposit settles. A renewal ACTIVE before its start backs out the same way; the old lease stays RENEWED, and that renewal's refunds keep the move-out day.
- **Deposit change (28e):** `POST /leases/:id/deposit-amount {depositPaise, reason}` on a live lease. The open deposit invoice is voided (nothing paid) or CLOSED; a higher amount bills "new − held"; a lower one RELEASEs the excess to credit. A payment on an invoice the change closed, or whose money was released, can't be reversed: a charge corrects it.
- **`allowedActions`** now depends on dates too: ACTIVATE only inside a renewal's window, BACK_OUT up to the start day, END from the start day, REFUND_CREDIT on an ENDED lease with credit and a SETTLED deposit (or none). Payments list REVERSE only when the click could succeed by method, status and deposit state.

## 8. TypeScript already taught (don't re-teach)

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
- Numeric literal types with `as const satisfies Record<…>`: `1 | -1` is a type, so `DEPOSIT_SIGN` and `CREDIT_SIGN` must list every ledger type with exactly 1 or −1, and a new type doesn't compile until its sign is decided (`deposits.rules.ts`, piece 27; `credit.transfer.ts`, 28b)
- Labelled tuple elements: `Promise<[previous: LockedLease, renewal: LockedLease]>` names each position at no runtime cost (`lockRenewalPair` in `leases.chain.ts`, piece 28b)

**Phase 5 (pieces 30–):**
- A lesson, not a new feature: give each discriminant value its own union member. With `{ status: 'pending' | 'processed' } | { status: 'failed'; reason }`, ruling out `'pending'` and then `'processed'` still leaves the first member, because it isn't *exactly* either literal, so `report.reason` doesn't compile (`RefundReport` in `razorpayRefund.finish.ts`, piece 38a)
- `z.discriminatedUnion('method', [manual, razorpay])`: the runtime side of a discriminated union. Zod reads `method` first and checks the body against that one member only, so its errors are about the right fields; `z.infer` gives the TypeScript union, which must be narrowed (`body.method === 'RAZORPAY'`) before `body.payeeTenantId` or `body.sourcePaymentId` compiles (`refundBodySchema` in `refunds.schemas.ts`, piece 38c)
- A conditional spread for an optional property: `...(row.razorpayRefund === null ? {} : { razorpay: … })` adds the key only when there is something to say, so the type is `razorpay?: …` and older responses keep their exact shape (`deposits.views.ts`, `credit.service.ts`, `myRefunds.ts`, piece 38c)
- A subclass of a subclass, and the order of `instanceof` checks (38d): `GatewayBusyError extends GatewayError`, so `instanceof GatewayError` is true for both, and the more specific class is checked first. Constructor parameters with defaults (`statusCode = 502`) let the subclass pass its own to `super`.
- A default parameter value (38d): `reconcileRazorpayRefunds(now, state = newRefundPollState())`; a caller that leaves it out gets a fresh one, so the tests that don't care stay as they were.

**Owner UI (pieces 39–):**
- `erasableSyntaxOnly` (frontend tsconfig): TypeScript that runs once its types are deleted. So no constructor parameter properties (`constructor(public readonly status: number)` generates an assignment); `ApiError` declares its fields and assigns them (`src/lib/api.ts`, 39a)
- A type parameter only in the return type: `apiFetch<T>(path)` has no value of type `T` to infer from, so the caller names it, and `as T` is a promise, not a check. That's why responses are typed by hand and errors (the one shape read without knowing the endpoint) are checked with Zod (39a)
- `as const` on an object literal keeps `ok: false` a literal, so the object fits the `ParsedPaise` union; without it `ok` widens to `boolean` and doesn't (`tooLarge` in `src/lib/money.ts`, 39a)
- The DOM's own types: `RequestInit`, `RequestInfo | URL`, `Response`, `AbortSignal`, from `lib: ["DOM"]` in the tsconfig (`apiFetch`, `mockApi`, 39a)
- `keyof T & string`: the union of a type's property names, without number and symbol keys, so `applyApiError(err, setError, ['email', 'pasword'])` is a type error (`src/lib/forms.ts`, 39b)
- A typed React context, `createContext<AuthContextValue | null>(null)`, with a hook that turns the `null` (no provider) into a clear error, so callers get a non-null value (`useAuth` in `src/lib/auth.ts`, 39b)
- `useState<AuthState>(…)` with a discriminated union: the state can only be one of the four shapes, and `user` is readable only after checking `status === 'signedIn'` (`AuthProvider`, 39b)
- React's types for children and elements: `ReactNode` (anything renderable) for a provider's children, `ReactElement` (one element) for what a test renders (39b)
- `Partial<Omit<Settings, 'updatedAt'>>`: utility types built from another type, so the PATCH body follows `Settings` when a field is added (`SettingsChanges`, `src/api/settings.ts`, 40)
- A schema whose input and output differ: `rupeesSchema` takes text and gives paise, so the form declares three types, `useForm<z.input<typeof schema>, unknown, z.output<typeof schema>>`; `z.NEVER` (typed `never`) ends a transform that has nothing to return (`src/lib/forms.ts`, 40)
- A generic component: `MoneyInput<T extends FieldValues, TOut>` takes the form's `control` and a `name` that must be one of that form's fields (`Path<T>`) (`src/components/MoneyInput.tsx`, 40)
- A discriminated union of props: `{ kind: 'lease'; status: LeaseStatus } | { kind: 'deposit'; status: DepositStatus } | …`, so `<StatusBadge kind="deposit" status="PAID" />` is a type error; a `switch` narrows each branch, because one `BADGES[props.kind][props.status]` can't be checked (`src/components/StatusBadge.tsx`, 40)
- `null as string | null`: widening a literal so an infinite query's first page parameter (no cursor) and later ones (a cursor) share one type (`usePagedList`, 40)
- `Pick<Building, 'name' | …>` and an intersection `A & B`: `NewBuilding` is the typed fields without `addressLine2`, `&` an `addressLine2` that may be left out but is never null (`src/api/property.ts`, 41)
- A generic hook whose types come from its argument: `usePropertyWrite((id: string) => apiFetch<FloorArchival>(…))` gives a mutation taking a string and resolving to `FloorArchival`, with nothing written in angle brackets (`src/api/property.ts`, 41)
- Narrowing `unknown` step by step: `typeof state === 'object' && state !== null && 'notice' in state && typeof state.notice === 'string'`; after `in`, TypeScript knows the key exists, after `typeof` its type (`noticeFrom`, `src/lib/routeNotice.ts`, 41)
- `as const satisfies readonly BuildingField[]`: the list keeps its exact names (for `applyApiError`'s field check) and is checked to hold only real fields (`BUILDING_FIELDS`, 41)
- Narrowing in a loop: in `buildingChangesOf`, after `if (field === 'addressLine2')`, the `else` branch knows `field` is one of the other five, all strings on both sides, so `changes[field] = values[field]` type-checks (41)
- An inferred type predicate: `[line1, line2].filter((line) => line !== null)` is `string[]`, not `(string | null)[]`; TypeScript 5.5+ works out the filter's predicate itself (`addressOf`, 41)
- A mapped type, `{ [K in keyof T]?: NonNullable<T[K]> }`: every field of `T`, optional and without null (`withoutNulls` in `src/lib/forms.ts`, 42)
- An indexed type, `Flat['floor'] & { archivedAt: string | null }`: another type's field, reused and added to (`FlatDetail`, 42)
- Two type parameters where one depends on the other, `pickChanged<T, K extends keyof T>(values: T, changed: readonly K[])`: the list may hold only `T`'s own field names (42)
- `interface TenantListItem extends Tenant` next to `(Lease & { role: LeaseRole })[]`: `extends` names a new shape, `&` adds to one in place (`src/api/tenants.ts`, 43)
- Taking props from other components: `Omit<LinkProps, 'className'> & VariantProps<typeof buttonVariants>`, so `ButtonLink` accepts what a link does plus the button's looks (43)
- A list of tuples, `[string, ReactNode][]`: each entry is exactly a label and something renderable (`TenantPage`, 43)
- A constrained generic, `T extends { lease: LeaseDetail }`: `useLeaseWrite` takes any answer, as long as it has the lease in it (`src/api/leases.ts`, 44)
- A function as `children`, `children: (lease: LeaseDetail) => ReactNode`: the frame calls it only once the lease is loaded, so the form never handles `undefined` (`LeaseActionPage`, 44)
- An interface that changes one field of another: `LeaseDetail extends Omit<Lease, 'tenants'>` with its own, fuller `tenants` (44)
- An intersection with a union, `{ payment } & ({ outcome: 'IN_PROGRESS'; releasableAt: string } | { outcome: 'PAID' | …; releasableAt: null })`: fields common to all, and the ones that depend on `outcome` (`CheckedPayment`, `src/api/payments.ts`, 46)
- `ReturnType<typeof depositChangeSchema>`: the type of a schema that a function builds, for `z.input` and `z.output` (`ChangeDepositPage`, 46)
- A tuple as a return type, `[id: string, release: () => void]`: the caller names the two parts itself, and the labels only document them (`useRequestId`, 48)
- A union of bodies, `{ requestId; amountPaise } & ({ method: 'UPI' | …; paidOn; … } | { method: 'RAZORPAY'; sourcePaymentId })`: a body that mixes the fields of both doesn't type-check (`RefundBody`, `src/api/refunds.ts`, 49)
- `'status' in view ? { status: view.status } : {}`: `in` narrows a union to the members that have the key (`DepositsPage`, 49)
- `Parameters<typeof f>[0]['data']`: the type of a field in a function's first argument, when the library doesn't export it by name (`finish` in `notifications.send.ts`, group E)
- A union of two shapes without a `kind` field, `{ send: … } | { skip: string }`: `'skip' in email` tells them apart (`WrittenEmail`, group E)
- `Prisma.MaintenanceRequest$eventsArgs`: the type Prisma makes for reading a relation (`select`, `orderBy`), to check a piece of a query kept in its own constant (`timelineSelect` in `maintenance.views.ts`, group F)
- `keyof typeof MIME_TYPES`: the names of a constant object's keys as a type, `'jpg' | 'png' | 'webp' | 'pdf'` (`documents.rules.ts`, group G)
- `z.NEVER` in a Zod `transform`: "this value is never used", after `ctx.addIssue` has failed the parse, so the return type stays the good one (`cloudinaryEnv.ts`, group G)
- A type guard written in place, `(format: string): format is FileFormat => …`: past the check, a string from outside is one of ours (`documents.uploads.ts`, group G)
- A function that returns `never` (`notSetUp`) fits where any function is expected, because it never returns at all (`cloudinary.ts`, group G)
- A discriminated union for a table's cells, `{ kind: 'money'; paise } | { kind: 'date'; day } | …`: a drawer's `switch` that forgets a kind doesn't compile (`reportDocument.ts`, group H)
- A generic interface, `Column<R>` with `cell: (row: R) => Cell | null`: one table builder for rows of any type, and a column reading a field its row doesn't have is an error (`reportDocument.ts`, group H)
- `as T` after `JSON.parse`, and `as typeof prisma.$transaction`: a promise to the compiler, not a check. Used where TypeScript can't know, each with a comment saying why it holds (`analyticsCache.ts`, `prisma.ts`, group H)
- `Record<AuditEntity, (ids: string[]) => Promise<[id: string, label: string][]>>`: a function for every member of an enum, so a new member doesn't compile until it has one (`auditLogs.service.ts`, group H)
- `Generator<T, never>`: a generator that never returns, only yields. The demo's jobs go on for ever, so `next().value` is always a job and needs no check for "done" (`story.ts`, group I)
- `owner!: Account` on a class field: "I set this before anybody reads it". The compiler doesn't check it, so it's used only where the first step sets it (`story.ts`, group I)
- `new Proxy(Date, { … })` with `Reflect.construct`: a stand-in for a built-in object that changes two things and passes everything else on, with the type it stands in for (`clock.ts`, group I)
- `{ … } satisfies typeof razorpay`: the demo's stand-in is checked against the real module, so a method added to the real one doesn't compile until the stand-in has it (`outside.ts`, group I)
- **What TypeScript doesn't catch:** a field name that doesn't exist, inside a Prisma `select`. It compiles, and fails when it runs, so every new `select` needs a test that runs it (found in group H)

## 9. Open items and known risks

### Every open item, with its status (checked 2026-12-27, group I)
Taken from this section and ARCHITECTURE §6, plus a comparison of the documented endpoints with the built ones. Details are below or in §6. **An item leaves this table only when it's done or decided.**

| Item | Status |
|---|---|
| Analytics and reports (old Phase 6) | **Done**, 65 and 69. Waiting for screens |
| Request ids for charges and credit notes | **Done** in the API, 66. **The two forms must send them** |
| Razorpay messages that failed, where the Owner can see them | **Done** in the API, 68, with the dashboard's count. Waiting for screens |
| Changing the move-out date in one call (§6 item 9) | **Done**, 67. Waiting for screens |
| A reason when cancelling a draft (§6 item 8) | **Done**, 67. Waiting for screens |
| Audit log and email log for the Owner | **Done**, 70. Waiting for screens |
| Backend `npm audit`: 4 high findings | **Done** with the four pins: 0 findings |
| Prisma 8 before the first deployment | **Decided:** stay on 7. Look again when the pins have to change |
| Login lockout, IPv6, breached passwords, a wrong email stuck on an archived account (§6) | **Done**, group E |
| Rental agreement, documents, photos | **Done**, group G. Waiting for screens |
| §6 items 6, 7, 10–21 | **Done**, each says where |
| A build script; `backend/assets/` shipped with it | **Done**, 74 |
| API and worker restart by themselves, health checks | **Done**, 75. A crash restarts them; an unhealthy one is only reported |
| An alert when a process keeps restarting or is unhealthy | **Yours**, on the host (deploy/README.md, "Is it well?"): Docker alone can't tell anybody |
| Production settings, daily backup, GitHub Actions, README | **Done**, 75 to 77. Actions runs for the first time when you push |
| Demo data (Phase 10) | **Done**, 73 |
| Resend's verified domain; Cloudinary's account and its PDF switch | **Yours**, before the first deploy (section 11) |
| Reading the agreement's clauses | **Yours**, before the first real lease |
| All screens of groups E to H, and the tenant portal | Waiting for screens |
| `/reset-password` and `/confirm-email`: emails already link there | Waiting for screens, **first** |
| Real run: "Check payment" while ending a lease | Waiting for screens (the portal must be able to pay) |
| Real run: group C's Razorpay refund screens | Waiting for screens, together with the one above |
| First real run with Cloudinary | Waiting for the account |
| Two failed tries on one order, one `payment.failed` row | Looked into, group I: nothing of ours lost it, as far as the data shows. One question to Razorpay settles it (ARCHITECTURE §4.4, section 11) |
| "Leave without saving?", "Unarchive" beside `EMAIL_TAKEN`, logging out in every tab (§8) | Waiting for screens |
| An invoice as a PDF (§6 item 22) | **Done**, 72. Waiting for screens |
| Old test files' own copies of `track` and `pauseAfter` | **Done**, in a commit of its own |
| A race test that failed some runs (`maintenance.races.test.ts`) | **Done**, group I. It expected the archive's answer before the refusal's; since group H clears the cache after the commit, either can come first. Now it checks that the request waits |
| Excel import, GST, a departing roommate's deposit share, rent per person, utility billing (§6 items 1–5) | Product questions, not planned |
| SMS and WhatsApp (SPEC "Future") | Product question, not planned |
| Our own Postgres, Redis or an outside service stops answering | **Done**, group R. The forms treat both new answers as "unsure" today, which is safe |
| Ten yearly PDF reports at once | **Done**, 84 |
| While a yearly PDF is drawn (half a second), every other click waits | **Done**, 84b (ARCHITECTURE §10) |
| The known risks (§6, and "Smaller accepted risks" below) | Accepted, still true |

**Screens still to be built (the backend is ready):**
- *Group E, public:* `/reset-password` and `/confirm-email` (read the token from the fragment, remove it from the address, post it, as `/accept-invite` does; `/confirm-email` also asks for the current password, sent as `password`, and shows `WRONG_PASSWORD` beside it), and "Forgot password?" on the login page. Show the server's message as it is: it also tells invited tenants to ask for a new invite. **Emails already link to the first two pages, so until they exist those links lead nowhere.**
- *Group E, Owner:* change my password; change a tenant's email (`pendingEmail` on the tenant page, "Send a new invite" when `cancelledInvites` > 0); "Send a reminder" on an unpaid invoice (409 `ALREADY_REMINDED`); "Unarchive" or a link beside `EMAIL_TAKEN`, from `error.tenant`.
- *Group E, tenant portal:* my profile (phone and emergency contact), change my password.
- *Group F, Owner:* maintenance (list with filters, detail with timeline, raise, start, resolve, reject, close, comment, vendor and visit), "Record what it cost" from a request; expenses (list, new, edit, void); announcements (list, draft, edit, publish, archive; show `emailed` and the `NO_RECIPIENTS` warning).
- *Group F, tenant portal:* my requests (list, detail, raise, withdraw, confirm, reopen, comment) and the announcements.
- **The new-request and new-expense forms must send a `requestId`** made when the form opens (`useRequestId`), as payments do. The API refuses them without one.
- *Group G, Owner:* documents (a list with filters, and a "Documents" part on the building, flat, tenant, lease, request and expense pages; upload, rename, show to the tenant, archive); photos on a request; "Agreement" on a lease (a file, `apiFile` and `saveFile` as for receipts).
- *Group G, tenant portal:* my documents, "Agreement" on my lease, photos on my requests (add and look at).
- *Group H, Owner:* analytics (the month's summary with `heldChange`, the trend, occupancy, expenses by category); reports (type, days, PDF or Excel, with `apiFile` and `saveFile` as for receipts); the audit log (also as "History" on a record's page, by `entityType` and `entityId`) and the email log (on a tenant's and an invoice's page); Razorpay messages with a problem (list, "Dealt with" with a note); two more cards on Home (`openMaintenance`, `webhookProblems`).
- *Group H, on a lease:* "Change the move-out date" wherever `WITHDRAW_NOTICE` is offered, showing its `warnings`; an optional reason in the cancel dialog, and `cancelReason` on a cancelled lease.
- *Group I:* "Download invoice" on an invoice, for the Owner (`GET /invoices/:id/pdf`) and in the portal (`GET /me/invoices/:id/pdf`), with `apiFile` and `saveFile` as for receipts.
- **The charge form and the credit-note form must send a `requestId`** (`useRequestId`), kept across retries. **Until they do, the API's protection does nothing,** and the forms keep their button off after a lost answer, as today. A repeat answers 200 instead of 201 (a credit note then has `credit: null`); a 400 at `requestId` means that the earlier try was recorded.
- **How a screen uploads a file:** ask for a signature; post a form with every one of `upload.fields` and then the file as `file` to `upload.url` (plain `fetch`, no access token, no cookies); then register `publicId`. Check the size against `maxBytes` first. 409 `ALREADY_REGISTERED` after a lost answer means it worked.
- **Never keep a file's link:** it lasts five minutes. An image that no longer loads gets a new one from `/documents/:id/url`. `link` is null when the file storage is switched off.
- Buttons come from `allowedActions`; `closesAt` is the day a resolved request closes by itself.

From ARCHITECTURE §6 (read it for the full list).

### Phase 4 obligations: all done
Every promise listed here at the end of Phase 3 was kept in pieces 19–28: the settings time zone check (19), activate (22), the monthly job (23), credit (24), payments and reversals (25), `end` and the CLOSED deposit invoice (26), settlement, refunds and corrections (27), renewal activation, chain settlement, back-out and deposit change (28). ARCHITECTURE §6 items 7, 10–14, 17, 18 and 21 say where each was resolved.

### Phase 5 obligations (all in one place)
Sources: ARCHITECTURE §6 items 16, 19 and 20.
- **Checkout** inserts a payment with a payer, so it locks that Tenant `FOR SHARE`, then the Lease (section 5). **Done in piece 35a** (race R-payarchon). *Corrected in 31b:* the webhook and the poll only update a payment, so they lock the Lease alone, and must **not** lock the Tenant after it (that deadlocks against tenant archive: race R-caparch).
- **A capture** pays through `payInvoice` and is idempotent. **Done in piece 31b:** every caller uses `applyCapturedPayment`. An `OTHER_CAPTURE` is stored and logged by the webhook (32b).
- **A pending payment that fails** releases its reservation: call `applyLeaseCredit` then, so credit that had to wait is used. **Done in piece 31b** (`failPendingPayment`).
- **An online payment in progress** on the deposit invoice an action would stop. **Done in piece 30b:** `end`, back-out, renewal activation and a deposit change refuse with 409 `PAYMENT_IN_PROGRESS` (`checkNoPendingPayment`). **The race of a real checkout against each of the four is done in piece 35a** (R-payend).
- **A late capture on a CLOSED invoice** has to become credit, not be refused: the money arrived. **Done in piece 31b**, on a VOID one too.
- **A capture on a lease with an archived member** can't be refused either. **Accepted since piece 31b.** The way out is refunding the credit; no unarchive is needed, because 27c lets a refund go to an archived member. **The warning is done in piece 34a:** `GET /leases?creditToRefund=true`, and `lateCapture` on an online payment with `creditedPaise > 0` (with the filter `GET /payments?lateCapture=true`).
- **A capture that doesn't match its payment** (amount, currency or order id) is never applied, by any path (ARCHITECTURE §3.3):
  - **31:** `applyCapturedPayment` compares on every attempt, not only the first, and leaves a payment that already has a `captureProblem` as it is, even if a later report matches. The CHECK `Payment_capture_problem` (30a) is the safety net, not the check itself: hitting it would be a 500, and the webhook must answer 200. **Done in piece 31b.**
  - **Tests:** the same mismatched capture sent again stays unapplied, through `applyCapturedPayment` (31), the webhook (32b) and the daily re-check of FAILED orders (34). **All done** (31b, 32b, 34b). 34b's re-check doesn't skip flagged payments, resolved or not.
  - **33:** the portal must not show `captureProblem`. **Done in piece 33:** it shows the status `NEEDS_CHECK` instead, without a reason (ARCHITECTURE §5 "Tenant portal invoices and payments").
  - **The Owner's way out (done in piece 34a, so it doesn't depend on 38):** check it in the Razorpay dashboard. If the money belongs to the lease, record it by hand as an offline payment with the `pay_…` id as the reference; otherwise refund it there. Then `POST /payments/:id/resolve-capture-problem { note }`. The tenant's `NEEDS_CHECK` becomes an ordinary FAILED. `captureProblem` itself is never cleared, so no later report is applied.
  - **Checkout asks, it doesn't refuse (decided 2026-12-19). Done in piece 35a.** While an unresolved `NEEDS_CHECK` payment is on the invoice, `POST /me/invoices/:id/pay { amountPaise, confirmNeedsCheck? }` without `confirmNeedsCheck: true` answers 409 with the new code `PAYMENT_NEEDS_CHECK`: "A payment of ₹15,000 by Priya Sharma on 12 Dec is waiting for the Owner to check it. Paying again may mean paying twice."
    - Roommates are asked too, because it's the same bill. Only this invoice counts, not the whole lease.
    - Checked before the Razorpay order is created, so a refusal leaves nothing behind. `canPay` stays true.
    - *Why not refuse:* the rest of the bill couldn't be paid online until the Owner acts, and the tenant would be overdue for something they didn't cause.
  - **The REFUNDED receipt is gone (38a):** no payment is REFUNDED any more (`Payment_not_refunded`). 38c prints one line per refund through Razorpay instead ("Razorpay sent ₹5,000 back to the same account on 22 December 2026 as a refund of the lease's deposit (RFD-…)"), and the receipt stays valid. **Done in piece 38c.**
  - **38 adds refunding it.** Only an *unresolved* one: a resolved one has been dealt with, perhaps by recording it by hand. One recorded by hand but not resolved yet is still a trap: nothing links the two rows except that reference, so 38c refuses with 409 `RECORDED_BY_HAND` when a SUCCEEDED payment's reference holds the `pay_…` id. **38a:** at most one unfinished or processed refund per payment (`RazorpayRefund_one_capture_refund`), and a processed one resolves the problem. **Done in piece 38c:** `POST /payments/:id/refund-capture-problem`, `RECORDED_BY_HAND`, race R-cpdbl, and resolving refused with `REFUND_IN_PROGRESS` while its refund is unfinished.

- **A webhook payment that fails our schema (32b, decided 2026-12-19)** is stored on its `WebhookEvent` (with `error`) and logged, then answered 200, like an unknown event type. Never 500: repeated failures make Razorpay disable the webhook. **Done in piece 32b** (ARCHITECTURE §4.4). The poll (34b) may stay loud, and does: the client throws a plain `Error`.
- **The real run: done 2026-12-21, all six scenarios passed** (on my dev database, with Razorpay in test mode).
  - **Seen working:** the webhook alone, the poll alone (both ways: `released: 1` and `applied: 1`), a retry on the same order, the same order handed back, and two amounts in two tabs, both applied. No `WebhookEvent` has an `error`, and nothing became `NEEDS_CHECK`, so our account does pay Razorpay's fee.
  - **By accident:** the access token had expired, so `verify` got a 401, and the webhook still finished the payment.
  - **The dev database was missing migration `20261219190000_capture_resolution`.** Creating a lease answered 500 but saved the draft: `createLease` commits, then reads the lease back for the answer, and the read failed. So after a 500 on a create, look before trying again.
  - **Two failed tries on one order, one `payment.failed` row.** Looked into in group I: everything on our side that could have lost it is ruled out except one unlikely gap, and two explanations are left (ARCHITECTURE §4.4, "Two failed tries, one message"). No money depends on it. Section 11 has the command that settles it.
- **The refund real run: done 2026-12-23** (dev database, test mode).
  - **Seen working:** a deposit refund through Razorpay (RFD-2026-000001), PROCESSED by the Owner's Check; a credit refund (RFD-2026-000004), PROCESSED by the webhook alone; the receipt line, with no stamp; an amount above the payment's room refused with 400 at `sourcePaymentId`; a cash refund and settle unchanged (FULLY_REFUNDED).
  - **A webhook with no secret set** had every refund event refused with 400, and nothing was stored: the signature check holds.
  - **A repeated idempotency key, measured:** identical body → 200 with the original refund; any difference → 409. No duplicate either way (ARCHITECTURE §5).
  - **Found: HTTP 429 from Razorpay.** RFD-2026-000005 (REQUESTED) got "Too many requests" on three polls in a row (twice listing refunds, once sending). It stayed safely REQUESTED, and the Owner's Check then sent it (PROCESSED). But the 429 counted as "didn't answer", and the logs said "refund failed" and "Payments job failed". **Fixed in piece 38d** (ARCHITECTURE §5 "Rate limits and silence").
- **How the real run is set up:**
  - **Before starting the tunnel, check `curl -s localhost:4000/health` answers our JSON.** Once another project held port 4000, so the tunnel would have pointed Razorpay at the wrong app.
  - **Never `source .env`.** An unquoted value with spaces runs as a command. To use one key in the shell, read just that line, e.g. `grep '^RAZORPAY_KEY_ID=' .env | cut -d= -f2-`.
  - **Confirm the dashboard webhook has its secret set,** the same as `RAZORPAY_WEBHOOK_SECRET`. Without it, every event is refused with 400 and nothing is stored.
  - **Data:** a test tenant with a password on an active lease made for this, with a few unpaid invoices. The payments stay in the database.
  - **Running:** `docker compose up -d`, then `npm run dev` and `npm run worker` in `backend/`.
  - **The page** was one `index.html` outside the repo, never committed, served at `http://localhost:5173`, the only address CORS allows. It held no secret. **It isn't in `~/Developer/rentflo-checkout-page/` any more (checked 2026-12-26), so there's no way to start a new online payment until the tenant portal can pay.**
  - **Six scenarios:** pay; fail, then pay in the same window; close the window and pay the same amount; close it and leave; pay with the webhook disabled, so the poll finishes it; two tabs with two amounts, both paid.
  - **Our account must pay Razorpay's fee.** If customers pay it, the captured amount differs and every payment becomes `NEEDS_CHECK`. The first scenario shows it.
  - Razorpay needs a public address, so a tunnel (its docs suggest zrok; it blocks ngrok.io). The path is `/api/v1/webhooks/razorpay`. `razorpay` is refused only in the *domain*.
  - Enter the same secret as `RAZORPAY_WEBHOOK_SECRET`, and subscribe to `payment.captured`, `order.paid` and `payment.failed`, and since 38c `refund.created`, `refund.processed` and `refund.failed`.
  - After changing the secret, Razorpay retries older messages with the old one: those get a 400, and the poll recovers the payments.
  - **If Razorpay disables the webhook after repeated 500s:** fix the cause, then enable it again by hand in the dashboard. The poll recovers missed payments meanwhile.
  - What needs a look: `GET /webhook-events?open=true` (group H; its screen is still to be built). A mismatch is on the payment too.
- **The worker** imports `config/razorpayEnv.ts` for the keys, never `env.ts`. **Done in piece 34b** (ARCHITECTURE §4.6).

### Dashboard items
- **Done in pieces 50–51:** what needs the Owner (ARCHITECTURE §5 "Dashboard", §8 "Home and refunds"). Late online payments are left out on purpose; the reason is in §5.
- **Phase 6's analytics: done in group H** (ARCHITECTURE §5 "Analytics and reports"). Its screens are still to be built.

### Smaller UX items
Both done in group H (67): a reason when cancelling a draft, and the move-out date in one call.

### Other open items
- **To be checked: a real run of "Check payment" while ending a lease** (piece 46), once the tenant portal can pay. A tenant leaves an online payment of the deposit unfinished in test mode; the Owner starts to end the lease, sees `PAYMENT_IN_PROGRESS`, presses "Check payment", and the preview appears once the way is clear. So far only the tests, with a fake Razorpay, have done this.
- **To be checked: a real run of group C's Razorpay refund screens**, together with the "Check payment" run above, once the tenant portal can pay. A refund of a deposit through Razorpay, more than the payment has left refused, and Requested, Pending or Processed on the statement; "Check refund"; the worker finishing a Pending refund by itself; and the webhook doing the same through the tunnel. So far only the tests, with a fake Razorpay, have done this.
- **Request ids for charges and credit notes: done in the API** (group H, ARCHITECTURE §5). The two forms must send them (above). Until then the screens keep their button off after a lost answer (piece 47), because a repeat without an id is a second real charge or credit note.
- **Razorpay messages that failed: done in the API** (group H, ARCHITECTURE §5 "Razorpay messages"), with "dealt with" and the dashboard's count. Suggested place for the screen: a "Razorpay messages with a problem" part of a System status page, and a card on Home.
- **Owner UI track (decided 2026-12-09): the backend goes through Phase 5 (leases, billing, payments) first, then the Owner UI for the MVP demo in one pass.**
- **The deployment ships `backend/assets/`: done** (74). The image has it beside `dist/`, where `lib/pdf.ts` finds the fonts; without it the API stops at startup. Keep `OFL.txt` and `OFL-Devanagari.txt` with the fonts: the licence asks for it.
- **Restarts: done** (75), by Docker, for both processes. The alert is yours (section 11). **Don't add an `uncaughtException` handler that keeps running:** after an unknown error the state can't be trusted (open transactions, held locks, half-sent answers), so stopping and starting clean is the safe answer. Little is lost: open transactions roll back, the caller can send the request again, and the next scheduled job catches up.
- **Backend `npm audit`: 0 (group H).** The four packages with known problems are pinned in `package.json` (`overrides`: `effect` 3.22.6 and `mysql2` 3.26.7 under the Prisma CLI, `unzipper` 0.12.5 and `uuid` 11.1.1 under `exceljs`), an approved exception to "no overrides". Each version was at least 7 days old. **Check the four again at every update of `prisma` or `exceljs`:** a pin also holds back later fixes.
  - **Prisma stays on 7** (decided 2026-12-27): 8 is a rewrite with another client. This replaces "Prisma 8 before the first deployment".
  - For updates, skip versions under 7 days old (`npm update <packages> --before=<date>`), because hijacked releases are usually found within days. Never `npm audit fix --force`.
- **Frontend `npm audit`: 0 (2026-12-23).** The 9 findings from the scaffold's lockfile were fixed in range: `vite` 8.4.4 (was 8.3.4; the critical one: remote code execution through a dev server reachable from the network), `react-router-dom` and `react-router` 7.18.7 (two server-side-rendering bugs, which this app doesn't use), `shadcn` 4.24.1 (its own `zod` 3, `ts-morph` and `minimatch`).
- **Cloudinary: PDFs aren't delivered by default on a free account.** In Cloudinary's security settings, switch on **"Allow delivery of PDF and ZIP files"** before the first PDF is uploaded. Until then uploading and saving work, and opening a PDF fails; photos aren't affected. The API can't tell: the link it makes looks the same.
- **Before the first deploy, Cloudinary needs an account,** then `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` for the API (all three or none; the worker doesn't need them). Without them everything but files works.
- **To be checked on the first real run with Cloudinary** (nothing has talked to the real one yet; its rules were read in its documentation on 2026-12-27):
  - an upload from the browser with our signature is accepted (SHA-256 signature, `authenticated`, `overwrite=false`);
  - a text file renamed `.jpg` is refused, by Cloudinary (`allowed_formats`) or when it's registered;
  - our name without a signature doesn't open, and a link stops after five minutes;
  - a PDF opens (the setting above);
  - the free plan allows 500 Admin API calls an hour, one per file saved. Above it Cloudinary answers HTTP 420, and we answer 503 `GATEWAY_BUSY`.
- **The agreement's clauses are not legal advice.** The Owner reads them before the first real lease (`leases.agreement.content.ts`). Stamp duty and registration are the Owner's to arrange; the app does neither. A changed clause applies to leases activated after it.
- **Before the first deploy, Resend needs a verified domain,** then `RESEND_API_KEY` and `EMAIL_FROM` in production. Without them neither process starts.
- **Tenant search scans the table** (`ILIKE '%x%'`). Fine at this scale; a `pg_trgm` index if it ever matters.
- **Test helpers:** `track` and `pauseAfter` are in `src/test/raceHelpers.ts` only (group I). A file that pauses one particular lock keeps a one-line wrapper with its own name and pause.
- **For the future frontend** (what 39a–49 already do is removed from this list):
  - in the portal, a 401 on `/me` means "log in again"; the first ACTIVE or NOTICE item of `/me/leases` is "my home";
  - in the portal, a payment with status `NEEDS_CHECK` shows "Your payment reached the gateway but needs a manual check. Please don't pay again; the Owner will contact you." Only there: an ordinary `FAILED` payment gets no such warning. For a roommate (`payer.isMe` false), name the payer instead of "your";
  - in the portal, on 409 `PAYMENT_NEEDS_CHECK` show its message with a "Pay anyway" button that sends the same request with `confirmNeedsCheck: true`. Never send it the first time;
  - in the portal, "Pay" may take up to 20 seconds (two calls to Razorpay), so show a busy state. Give `timeoutSeconds` to Checkout's `timeout`. "Continue paying" is the same request with my PENDING payment's amount. Close an open window before starting another amount. On 409 `PAYMENT_ARRIVED` reload the invoice;
  - in the portal, after Checkout calls its handler, send `verify` and switch on `outcome`: `PAID` shows the amount and receipt number; `CONFIRMING` shows "We're confirming your payment. Don't pay again." and polls `GET /me/payments/:id`; `NEEDS_CHECK` as above. On a 400 show its message, not "payment failed". If `verify` itself gets no response, send it again; on a 401, refresh the token first, then send it again (seen in the real run). Never show either as a failed payment;
  - in the portal, show "Download receipt" when `receiptNumber` isn't null, with `apiFile` and `saveFile` as the Owner's screens do (48). For REVERSED and REFUNDED say "Download (reversed)": the PDF is stamped;
  - in the portal, `canPay` false with a balance left means roommates are paying it: the invoice's `payments` say who. My own payment in progress never turns it off (35a), so roommates can see different amounts;
  - in the portal, `deposit` null on a lease means no deposit page. Status: PENDING "₹20,000 still to pay" (`toCollectPaise`, with a Pay link per `unpaidInvoices` row), HELD "Held by the Owner", IN_SETTLEMENT "Being settled", SETTLED with its `outcome`;
  - in the portal, **never sort a deposit or credit statement by date.** Rows are in the order they were recorded, and the running balance only adds up that way. A null `id` on an invoice, or a null `fromLease` / `toLease`, means plain text, not a link;
  - in the portal, the words for each row type:

    | Type | Deposit | Credit |
    |---|---|---|
    | `COLLECTION` / `OVERPAYMENT` | Paid by Priya (no payer: Paid from credit) | Paid more than the bill |
    | `CREDIT_NOTE` / `APPLIED` | | Reduction on INV-…: its reason / Used on INV-… |
    | `TRANSFER_IN` / `TRANSFER_OUT` | Carried over from the previous lease / Moved to the renewal | Its reason / Moved to the renewal |
    | `CREDIT_TRANSFER` / `SETTLEMENT_TRANSFER` | Unused credit added | Moved to your deposit |
    | `DEDUCTION` | Used for INV-…: Repainting the bedroom (no number: Used for rent on an earlier lease) | |
    | `REFUND` | Paid back to Priya, RFD-… | The same |
    | `RELEASE` / `DEPOSIT_RELEASE` | Deposit lowered, moved to credit | From your deposit |
    | `REVERSAL`, `DEDUCTION_REVERSAL`, `APPLIED_REVERSAL`, `REFUND_REVERSAL` | … undone | … undone |
    | `CREDIT_RETURN` / `SETTLEMENT_RETURN` | Credit moved back | Credit moved back |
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
  - when clearing the cache fails, or the process dies before it, the analytics can be up to 5 minutes old, counted from the write;
  - a refresh token's swap that must be taken back is kept in the API's memory: if the API restarts before Redis answers again, that browser logs in once more;
  - after the time zone is changed, an old reversal made close to midnight can count on the day beside it;
  - a flat's `leaseHistory` is not paginated (bounded in practice; the paged list is `GET /leases?flatId=`);
  - `requireActiveTenant` costs one indexed lookup per `/me` request;
  - no test mounts a `/me` route without `requireActiveTenant`; `getTenantId` failing closed (401) is known from the code.
- **Open product questions** (ARCHITECTURE §6 "Open"): Excel onboarding, GST, **a departing roommate's deposit share** (open item 3: on renewal the whole deposit moves; a partial refund to the person leaving would need a REFUND while HELD), per-person rent split, utility billing.

## 10. Notion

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

Notion is up to date through piece 28d (`af720c8`), written from claude.ai. The 28e row and this handoff's row are added after these commits. Search before adding, and confirm the workspace first.

## 11. What's left

Everything still to do, in one list. The details of each screen are in section 9, "Screens still to be built"; the backend for all of them is ready.

### The screens, in this order
1. **`/reset-password`** and **`/confirm-email`**, and "Forgot password?" on the login page. Emails link to the first two already, and today those links lead nowhere.
2. **`requestId` in the charge and the credit-note form.** Small, and until then a repeated click after a lost answer isn't protected.
3. **The tenant portal, money first:** log in as a tenant, my home, my invoices with "Download invoice", paying online, my payments with receipts, deposit and credit. **The real Razorpay runs below wait for this.**
4. **The rest of the portal:** repairs with photos, announcements, documents and the agreement, my profile, change my password.
5. **The Owner's daily work:** maintenance, expenses, documents and photos, the agreement on a lease, "Download invoice", "Change the move-out date", "Send a reminder", a tenant's email change, change my password.
6. **The Owner's overview:** announcements, analytics, reports, Razorpay messages with a problem, the audit and email logs, two more counts on Home.
7. **Small ones:** "Leave without saving?", "Unarchive" beside `EMAIL_TAKEN`, a reason when cancelling a draft, logging out in every tab.

### Real runs, with outside services
All in test mode. So far only the tests have done these, with fakes (paying itself was seen for real in December 2026, on a page of its own).
1. **Razorpay's answer about the two failed tries.** It only reads. From `backend/`:
   ```
   node --env-file=.env -e '
   const key = process.env.RAZORPAY_KEY_ID + ":" + process.env.RAZORPAY_KEY_SECRET;
   fetch("https://api.razorpay.com/v1/orders/order_UElQMGXYccOrbW/payments", { headers: { Authorization: "Basic " + btoa(key) } })
     .then((answer) => answer.json())
     .then(({ items, error }) => console.table(items ? items.map((p) => ({ id: p.id, status: p.status, at: new Date(p.created_at * 1000).toISOString(), step: p.error_step, reason: p.error_reason })) : [error]))'
   ```
   Two failed payments: Razorpay sent no message for one. One: the checkout window counted a failure twice.
2. **Paying from the portal** (screens 3), through the tunnel: pay, fail then pay, close the window.
3. **"Check payment" while ending a lease,** with a tenant's deposit payment left open.
4. **The Razorpay refund screens:** a refund, one too large, "Check refund", and one finished by the worker or the webhook alone.
5. **Cloudinary's first run** (section 9 has the five things to look at): an upload, a renamed text file refused, a link that ends after five minutes, a PDF.
6. **Resend's first run:** one invite to your own address, from a scratch database with `SEND_REAL_EMAILS=true`. Never with the dev database: its tenants' addresses are made up and may belong to somebody.
7. **GitHub Actions,** at your first push. It could be checked here only for mistakes in the file.

### Before going live, yours
1. **A server** with Docker, ports 80 and 443 open, and **a domain** pointing at it.
2. **Resend:** an account, the domain verified, an API key.
3. **Cloudinary:** an account, its three values, "Allow delivery of PDF and ZIP files" switched on.
4. **`deploy/.env`** on the server, from `deploy/.env.example`, with new secrets of its own. A copy in a password manager.
5. **Razorpay's webhook** for the new address, with its secret and the six events.
6. **The first start and the Owner's account** (deploy/README.md).
7. **Copies of the backups on another machine,** and one restore tried by you.
8. **Two alerts:** one that asks `https://<domain>/health`, one that notices an unhealthy or restarting container.
9. **Read the agreement's clauses,** before the first real lease. They aren't legal advice, and stamp duty and registration are yours to arrange.
10. **Real money:** live Razorpay keys are refused on purpose. Allowing them is a change to `razorpayEnv.ts`, to be made only after the real runs above, with Razorpay's account activated.
