# RentFlo: Handoff

Attach this at the start of a new Claude Code or claude.ai session. It says where the project stands and how I work. The repo is the source of truth: `CLAUDE.md` (rules), `docs/SPEC.md` (product), `docs/ARCHITECTURE.md` (technical design, the authority on anything technical). Notion holds the narrative and interview layer.

---

## 1. Who I am and how I work

I'm Amiya Singh. RentFlo is my **resume project**: a property-management app for one landlord (Owner) and their Tenants, replacing Excel, WhatsApp, notebooks and paper agreements. I must understand every line and defend it in interviews. I know Express and React but I'm rusty, and I'm **new to TypeScript**.

**Rules (from `CLAUDE.md`):**
1. Plan before coding: approach and edge cases, then wait for my OK.
2. One small piece at a time. Explain key decisions and list likely interview questions.
3. The first time a TypeScript feature appears, explain it in 2–3 lines and why it's used here (see section 5 for what's already taught). Avoid `any`. On a type error, explain it before fixing.
4. No new libraries without asking me. Follow the existing folder structure.
5. Never delete financial records (Invoice, Payment, Lease, Deposit); archive them.
6. Money is integer paise. Payment webhooks are idempotent. Billing, proration and payment logic get tests.
7. Never commit secrets; keep `.env.example` current.
8. After each task, say what to commit and suggest a commit message. **No `Co-Authored-By` or any attribution trailer.** I commit under my own name.
9. After each piece, update the seven Notion sections (section 7).

**Current workflow:**
- **Claude Code** plans each piece and waits for my OK. Then it builds and runs typecheck, lint and Vitest **with the reset step skipped** (a temporary config without `globalSetup`, deleted after use, because Prisma blocks `migrate reset` when an AI agent runs it). It proves race and security tests can fail with mutation checks.
- **I** run the full `npm test` from my own terminal and do **every commit and push** myself.
- **claude.ai** reviews the plans and reports, explains them with the hotel analogy (below), and updates Notion. **Claude Code has no Notion connection.**
- **Refactors go in their own commit before the feature** that needs them.

**Hotel analogy:** the access token is the **room key card** (short-lived). The refresh token is a **voucher** exchanged at the front desk for a new key; a **family** is one stay on one device. Reusing a used voucher means someone copied it, so the desk cancels the whole stay. An invite is a **sealed envelope with a one-time code**: the guest shows it once, picks their own key (password) and walks in.

## 2. Git habits

- Run git **from the repo root** with full `backend/...` paths, and join steps with `&&`.
- Check every commit with `git --no-pager show --stat --oneline HEAD` and `git status --short` (should print nothing).
- Remote: **https://github.com/amiya-09/RentFlo.git**, branch `main`.
- Local path `~/Developer/RentFlo`. Never put the repo in iCloud Drive or a synced folder (iCloud eviction once hung npm, tsc and node).
- Docker Desktop must be running for `npm test` (Postgres on host port 5433, Redis).

## 3. Status

**Phase 1 (Auth) is complete. Tests: 131.**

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

**Phase 2 (Property), backend only:** 8 buildings and floors · 9 flats · 10 property archival (split into 10a archive/unarchive and 10b hard delete if over about 20 tests) · 11 tenant management · 12 tenant archival. Settings moves to Phase 4; tenant email change is a later piece. **Before Phase 3, decide when the Owner UI track starts.**

## 4. Auth design, pieces 1–7 (short)

Details and reasons are in ARCHITECTURE §5 (Auth, Tenants) and §6.

- **Access token:** HS256 JWT via `jose`, algorithm pinned, issuer `rentflo-api`, **audience `rentflo-app`**, claims re-parsed with Zod, 15 minutes, kept in memory only on the frontend. `TOKEN_EXPIRED` vs `INVALID_TOKEN`.
- **Refresh token:** opaque 32 random bytes; only the SHA-256 is stored in Redis. Cookie `rf_rt`: HttpOnly, SameSite=Strict, Path `/api/v1/auth`, 30 days, Secure in production. `cookie-parser` is mounted on the auth router only.
- **Families and rotation:** one family per device login. An atomic Lua script returns OK / RACE / REUSE / INVALID / REVOKED, with a 10-second grace window for double-submits; reuse outside it revokes the family.
- **Login:** scrypt (N=2^15), a dummy hash for unknown emails so timing matches, uniform 401 `INVALID_CREDENTIALS`, 403 `LOGIN_DISABLED` only after a correct password, `Cache-Control: no-store` on token responses.
- **Rate limits** (Redis fixed windows: `MULTI INCR` + `EXPIRE NX` + `TTL`, 429 `RATE_LIMITED` with `Retry-After`): login 20 per IP and 10 per email per 15 minutes (the email count resets on success); invite accept 10 per IP per 15 minutes; invite re-send 5 per tenant per hour. `/refresh` is not limited (recorded in ARCHITECTURE).
- **Refresh / logout / logout-all:** refresh rotates and returns `user`; logout is 204 whatever the cookie; logout-all revokes every family and writes an audit row. Logging in again on the same browser revokes that browser's previous session.
- **CSRF:** router-level `requireTrustedOrigin` on the auth router: rejects `null` and foreign Origins with 403 `UNTRUSTED_ORIGIN`.
- **Tenants and invites (piece 6):** Owner-only. A tenant and its user are created in one transaction; a duplicate email gives 409 `EMAIL_TAKEN`. Invite token: 32 bytes base64url, only the SHA-256 stored, 7-day expiry, single use; the link puts the token in the URL fragment (`/accept-invite#token=…`). A re-send runs under `SELECT … FOR UPDATE` on the Tenant row and expires older links. **Lock order:** any change to a tenant locks the Tenant row first. Email is sent after the commit through a Mailer strategy (console in dev; production refuses to start until Resend exists).
- **Accept invite (piece 7):** cheap read-only pre-check (junk tokens never reach scrypt), scrypt outside the transaction, then one transaction: lock Tenant, conditional claim (`usedAt IS NULL AND expiresAt > now`), checks, set password, expire other live invites. Then `startSession`, the same as login. One generic 400 `INVALID_INVITE` for every bad token; 403 `LOGIN_DISABLED` for a disabled or archived tenant, rolled back so the link still works after a re-enable. Three layers stop a double accept (lock, conditional claim, password-already-set check). Reversing the lock order caused a real deadlock in testing (Prisma `P2034`).
- **Testing:** Vitest + Supertest against the real app, a real `rentflo_test` database and Redis db 1, with a guard refusing anything else. Races are tested deterministically by pausing one request inside its transaction, then run 10 times on the real code and 10 times on a mutant.

## 5. TypeScript already taught (don't re-teach)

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

## 6. Open items and known risks

From ARCHITECTURE §6 (read it for the full list):
- **Resend must exist before the first deploy.** In production `createMailer` throws at startup, on purpose.
- **Disable and archive actions** (not built yet) must **revoke all sessions AND expire live invites**, both under the Tenant lock.
- **Login lockout:** anyone who knows an email can lock that login for 15 minutes. Planned fix: a stricter per-(email+IP) limit plus a higher per-email limit as the botnet cap.
- **IPv6 gap:** limits count per address, not per /64, so an IPv6 attacker can rotate addresses. Fix if needed: bucket by /64.
- **Breached-password check** (HaveIBeenPwned range API): open item 6, needs my OK because it's an external call.
- Smaller accepted risks: access tokens outlive logout by up to 15 minutes; a lost refresh response forces a re-login; logout-all can miss its audit row if Postgres fails after Redis; an invite email can fail after the commit (the Owner re-sends); if Redis fails after an accept commits, the frontend must tell the tenant to log in rather than retry the link; accepts record when, not from which IP.

Housekeeping:
- **A stray RentFlo copy in another person's Notion workspace still needs trashing.** An earlier session's connector was signed in to the wrong account.

## 7. Notion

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

Notion is up to date through piece 7 and the refactor commits `697bb2c` and `2694e7b` (written from claude.ai on 2026-12-07). Future sessions should search Notion before adding a row or section, to avoid duplicates.
