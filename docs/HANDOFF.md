# RentFlo: Complete Handoff Context

Paste or attach this file at the start of a new Claude chat or Claude Code session. It captures everything from the previous conversation. The repo files (`CLAUDE.md`, `docs/SPEC.md`, `docs/ARCHITECTURE.md`) are the source of truth; this file explains where the project stands and how I like to work.

---

## 1. Who I am and how I want you to work

- I'm Amiya Singh. RentFlo is my **resume project**. I must understand every line and be able to defend it in interviews.
- I know Express and React but I'm rusty. I'm **new to TypeScript** and want to learn it through this project.
- Working rules (also in the repo `CLAUDE.md`):
  1. **Plan before coding.** Explain approach and edge cases, wait for my OK, then implement.
  2. Build **one small piece at a time**. Explain key decisions and list what an interviewer might ask.
  3. The first time a TypeScript feature appears, explain it in 2–3 lines and say why we use it here. Avoid `any`. On a type error, explain what it means before fixing.
  4. No new libraries without asking me.
  5. Never delete financial records (Invoice, Payment, Lease, Deposit); archive instead.
  6. Money is integer paise, never floats. Payment webhooks must be idempotent. Write tests for billing, proration and payment logic.
  7. Never commit secrets; keep `.env.example` current.
  8. After every task, tell me **what to commit and a suggested commit message**. I run the commit myself.
  9. **No `Co-Authored-By` or other attribution trailers in commit messages.** I rejected them. Git author is me.
  10. After every piece, update the 7 Notion sections (see section 7).
- Style I like: plain language, simple analogies (the hotel analogy below), short answers, a Claude Doc explainer per piece when I ask ("Create a Claude Doc from your last answer"). I review each plan and either say OK or ask for changes. When I paste a Claude Code status or plan, review it honestly and tell me what to change.
- Workflow: Claude Code in VS Code builds, the chat reviews and explains, Amiya runs tests and commits.
- Because Claude Code sessions lose memory, keep this context in the repo docs and Notion, not only in chat.

## 2. The product

RentFlo is a property-management app for **one landlord (Owner) and their Tenants**. It replaces Excel, WhatsApp, notebooks and paper agreements.

- **Owner** manages buildings, floors, flats, tenants, leases, generates agreements, collects rent online, stores documents, handles maintenance, tracks expenses, sees analytics, gets automated reminders, posts announcements.
- **Tenant** (owner-invited only) views lease, pays rent, sees payment history, downloads receipts, raises maintenance requests, reads announcements.
- Reports (PDF and Excel): Monthly Collections, Income, Expenses, Occupancy, Tenant List.

Key decisions: single Owner row (seeded, no public signup); Flat↔Tenant many-to-many through Lease; Floor is a real entity; roles Owner and Tenant only; fixed-day monthly invoicing with proration and no late fees (grace-period reminder engine instead); multiple partial payments per invoice; idempotent Razorpay webhooks plus reconciliation polling; private Cloudinary documents with backend-authorized signed URLs; 5-state maintenance workflow with reopen path; hybrid cron + event notifications; analytics from Postgres with Redis cache-aside; entity-specific archival; lightweight audit log; extra entities Deposit, Announcement (building-scoped), Expense. Future: SMS and WhatsApp.

## 3. Stack and environment

- **Backend:** Express 5 + TypeScript (strict, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, NodeNext), Prisma 7.10 with `@prisma/adapter-pg` and `pg`, PostgreSQL, Redis (ioredis), BullMQ (planned), Zod.
- **Frontend:** React + Vite + TypeScript, Tailwind v4, shadcn/ui, React Router, TanStack Query, React Hook Form + Zod, oxlint.
- **Services (planned):** Razorpay test mode, Cloudinary private, Resend, pdfkit, ExcelJS.
- **Local dev:** docker compose runs Postgres (host port **5433**, because a local Postgres uses 5432) and Redis. Docker Desktop must be running for `npm test`.
- **Node:** `.nvmrc` = 24, `engines >= 22`, managed with fnm.
- **Repo:** GitHub `amiya-09/rentflo`. Local path **`~/Developer/RentFlo`** (moved out of iCloud Drive, which caused hangs; never put the repo in iCloud/Desktop-synced folders again).
- **Layout:** `backend/` (routes → controllers → services → Prisma, one folder per module), `frontend/`, `docs/`.
- `prisma migrate reset` is **blocked when run by an AI agent**, so I run `npm test` from my own terminal.

## 4. What is built (status)

| Piece | What | State |
|---|---|---|
| Setup | Repo, CLAUDE.md, SPEC.md, stack, docker-compose, Node pin | Done, pushed |
| Phase 0 | Design decisions into `docs/ARCHITECTURE.md` (816+ lines) | Done, pushed |
| DB init | Prisma schema, 24 models, hand-written partial indexes and CHECK constraints, seed (Owner + AppSettings) | Done, pushed |
| Piece 1 | JWT access tokens (jose), `requireAuth`, `requireRole`, env validation, errors, password hashing | Done; 15 tests passed; committed |
| Piece 2 | Redis refresh-token sessions (rotation, families, reuse detection, revoke) | Built; 35 tests expected; reported done |
| Piece 3 | `POST /api/v1/auth/login`, `GET /api/v1/auth/me`, refresh cookie, Origin check, 17 new tests | **Built, not yet confirmed by me** (see section 8) |
| Piece 4 | Login rate limiter (per IP and per email) | **Not planned yet** |
| Piece 5 | Refresh, logout, logout-all, cookie-parser, re-login revoke | Later |
| Phases 2–10 | Buildings/floors/flats, tenants/invites, leases, billing, payments, documents, maintenance, notifications, reports, analytics | Later |

### Auth design (pieces 1–3), the part interviewers will ask about
- **Access token:** HS256 JWT via `jose`, algorithms pinned, issuer `rentflo-api`, audience `rentflo-app`, claims re-parsed with Zod, 15 minutes, kept **in memory only** on the frontend. `TOKEN_EXPIRED` vs `INVALID_TOKEN` error codes.
- **Refresh token:** opaque 32-byte random value; only its **SHA-256** is stored in Redis. Delivered in cookie `rf_rt`: HttpOnly, SameSite=Strict, Path `/api/v1/auth`, 30 days, Secure in production.
- **Families:** one family per device login. Rotation uses an **atomic Lua script** returning OK / RACE / REUSE / INVALID / REVOKED, with a **10-second grace window** for legitimate double-submits. Reuse outside the window revokes the whole family.
- **Redis keys:** `auth:rt:<sha256>` (hash: familyId, userId, usedAt), `auth:fam:<familyId>` (hash: userId, createdAt; 30-day sliding TTL), `auth:user:<userId>:fams` (set; TTL reset on login and on rotation).
- **Revoke-all:** SMEMBERS, then MULTI with DEL and SREM of exactly those ids.
- **Login:** scrypt hashing (N=2^15, r=8, p=3, format `scrypt$N$r$p$salt$hash`, `timingSafeEqual`); dummy hash for unknown emails so timing matches; uniform 401 `INVALID_CREDENTIALS`; 403 `LOGIN_DISABLED` checked only **after** the password; `Cache-Control: no-store` on token responses.
- **CSRF:** `requireTrustedOrigin` on auth POSTs: skips GET/HEAD/OPTIONS, allows missing Origin, rejects `null` and foreign origins with 403 `UNTRUSTED_ORIGIN`. Also blocks login CSRF.
- **Request flow:** `app.ts` mounts the API router at `/api/v1`; `/health` is at root. Vite dev proxy forwards `/api` and `/health` unchanged; `VITE_API_BASE_URL` is empty in dev.
- **Error handler:** 4-arg Express handler; keeps 4xx for body-parser errors (malformed JSON returns 400, a bug fixed in piece 3).

### Database design
Integer paise everywhere; signed ledgers; gapless `Counter` via `INSERT … ON CONFLICT DO UPDATE`; `computeInvoiceStatus`; overdue is derived, not stored; `onDelete: Restrict`. Hand-written in the migration: `User_single_owner` (one OWNER), `Lease_one_live_per_flat` (ACTIVE/NOTICE), `LeaseTenant_one_primary`, and CHECKs `AppSettings_singleton`, `Deposit_balance`, `Expense_money`, `Document_exactly_one_parent`. **Drift check:** `prisma migrate diff ... --script` (not `migrate dev --create-only`, which always writes a file); "Already in sync" was confirmed.

### Testing approach
Vitest + Supertest against the **real app, real Postgres (`rentflo_test`) and Redis db 1**. `globalSetup` runs `prisma migrate reset --force` with an explicit `TEST_DATABASE_URL`; a guard refuses to run unless the database name ends in `_test` and Redis db is 1. `setup.ts` truncates all public tables (except `_prisma_migrations`) before each test. `fileParallelism: false`. A **two-connection race test (25 rounds)** proves rotation is atomic (a mutant read-then-write lost all 25). Mutation testing is used to prove tests catch regressions. Timing tests are replaced by counting `verifyPassword` calls.

Expected test count after piece 3: **52** (15 + 20 + 17, i.e. 35 through piece 2 plus 17).

### Key files
`backend/src/config/env.ts`, `lib/{AppError,jwt,password}.ts`, `middleware/{errorHandler,requireAuth,requireTrustedOrigin}.ts`, `types/{express.d.ts,ioredis.d.ts}`, `modules/auth/{session.store,auth.routes,auth.controller,auth.service,auth.schemas,refreshCookie}.ts` and their tests, `test/{guard,globalSetup,setup}.ts`, `vitest.config.ts`, `prisma/{schema.prisma,seed.ts,migrations/20261015151150_init}`, `prisma.config.ts`, `frontend/vite.config.ts`, `frontend/src/lib/api.ts`. `backend/.env` and `frontend/.env` are local and gitignored (OWNER_*, BUSINESS_*, JWT_ACCESS_SECRET, APP_URL, TEST_DATABASE_URL, TEST_REDIS_URL, DB/Redis URLs).

### TypeScript concepts already taught
String-literal unions (`ErrorCode`), declaration merging (`req.auth`), optional-property narrowing, rest parameters returning middleware (`requireRole`), discriminated unions (`RotateResult`), `Extract<T,U>`, module augmentation (`ioredis.d.ts`), `Pick<User, …>`, `in` type guards, `typeof import`, `vi.mocked`, generic `$queryRaw<{db:string}[]>`. Don't re-teach these; introduce new ones the first time they appear.

## 5. The explanation style (hotel analogy)

Access token = **room key card** (short-lived, shows you may enter). Refresh token = **voucher** you exchange at the front desk for a new key. A **family** = one stay on one device. Reusing an already-used voucher = someone copied it, so the desk cancels the whole stay. Claude Docs explainers exist for piece 2 and piece 3 (links below), but they live in my old account.

## 6. Problems solved so far (for the Problems & Solutions log)

- Node 26 vs `.nvmrc` 22: fixed with fnm and `.nvmrc` = 24.
- Prisma 7 CLI didn't load `.env` and needed adapters: added `@prisma/adapter-pg`, `pg`, `dotenv/config`.
- `prisma init` generated junk dirs (`.agents/`, `.claude/`, `.windsurf/`, `skills-lock.json`): deleted.
- Port 5432 conflict: Postgres container moved to 5433.
- Co-Authored-By trailer: rejected; rule added to CLAUDE.md.
- Drift-check method: switched to `migrate diff --script`.
- **iCloud Drive eviction hung npm, tsc and node** (the Hardest row): repo moved to `~/Developer/RentFlo` via clone + rsync + `npm ci`.
- Prisma refuses `migrate reset` from an AI agent: I run `npm test` myself.
- Malformed JSON returned 500: fixed to 400.
- Race test with one connection would queue commands: now two connections.
- Refresh-set TTL bug found in my review: rotation now resets the set TTL too.
- Dev DB safety: `globalSetup` builds its own env; guard rejects non-`_test` URLs.
- Notion connector was attached to the wrong account (Aniket Rakwal): reconnected to mine; pages rebuilt.

## 7. Notion documentation

Workspace "Amiya Singh's Space", page **RentFlo**: https://app.notion.com/p/3ca9946c2b1b808ab1f2d0ca99500990 containing Project Docs with three databases (**Decision Log**, **Implementation Log**, **Problems & Solutions**) and four pages (**How It Works**, **API Documentation**, **Design & Strategy Patterns**, **Interview Prep**). After every piece, update all seven. The Notion block telling Claude Code to do this is already in the repo `CLAUDE.md`. In the new Claude account, **reconnect the Notion connector to my workspace** (Amiya Singh) first.

Explainer docs in the old account: Piece 2 https://claude.ai/artifact/D735giiBgQ9rgVcWuXrnGL and Piece 3 https://claude.ai/artifact/8QQXH1LV2Ttz9EzPk4Lb4n (may not open from another account).

## 8. Where we stopped, and what's pending

1. **`npm test` for piece 3** (Docker running, in `backend/`): expect **52 passed**. I haven't reported a result.
2. **Browser cookie check:** my first attempt returned 400 only because I pasted the literal words `OWNER_EMAIL` and `OWNER_PASSWORD`. Redo with real values from `backend/.env`; expect `accessToken`, `expiresIn: 900`, `user`. Then in DevTools → Application → Cookies check `rf_rt`: Path `/api/v1/auth`, HttpOnly, SameSite Strict, ~30-day expiry. Clear console history afterwards.
3. **Commit and push piece 3** after confirming no plain `.env` is staged. Suggested message: `feat(auth): login and /auth/me under /api/v1 with refresh cookie and Origin check` (no trailers).
4. Give Claude Code the commit hash so it marks the piece 3 row Done in Notion.
5. **Plan piece 4** (login rate limiter, about 25 lines, per IP and per email). **Do not write code until I approve the plan.**
6. **Piece 5 requirement already recorded in ARCHITECTURE.md §6:** re-login must revoke the session of the previous login on the same device (currently an orphan family).
7. Housekeeping: trash the stray RentFlo copy in Aniket Rakwal's Notion; disk space was low (about 7 GB free).

## 9. First message to paste in the new Claude chat

> I'm continuing my resume project RentFlo. Read the attached handoff file and the repo files `CLAUDE.md`, `docs/SPEC.md` and `docs/ARCHITECTURE.md`. Follow the working rules exactly (plan before code, wait for my OK, explain new TypeScript features, suggest a commit message, no Co-Authored-By trailers). Piece 3 is built but I haven't confirmed the 52 tests or committed yet. Next, once I report that, plan piece 4 (login rate limiter) and wait for my approval.

If the new session is Claude Code in the repo, it reads `CLAUDE.md` automatically; still attach this file so it knows the status and history.