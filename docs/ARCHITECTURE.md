# RentFlo — Architecture

Status (2026-12-28): **the backend is complete; the Owner's core screens are built; the tenant portal's and the newer screens are not** ([HANDOFF](HANDOFF.md) §3 and §11). Not deployed. Schema: [backend/prisma/schema.prisma](../backend/prisma/schema.prisma).
Business rules referenced here as "Rule N" are recorded in [SPEC.md](SPEC.md#business-rules--decided-phase-0).

Contents
1. Conventions
2. Data model — entities, relations, indexes, constraints, roommates, lease credit, invoice lines
3. State machines — Lease, Invoice, Payment, Deposit, MaintenanceRequest
4. Billing, reminders and background jobs
5. REST API
6. Edge cases and open questions
7. Interview questions this design invites
8. Frontend
9. Production, CI and demo data
10. When something doesn't answer: time limits, circuit breakers, limits per person, one id, speed

---

## 1. Conventions

| Topic | Decision | Why |
|---|---|---|
| IDs | UUIDv7 (`@default(uuid(7)) @db.Uuid`) | Time-ordered, so new rows append to the end of the B-tree (unlike random UUIDv4). Not sequential, so IDs don't reveal counts. |
| Money | `Int` paise, every field named `…Paise`. The API takes and returns integer paise as JSON numbers; the frontend converts rupees. Zod (`positivePaiseSchema`, `nonNegativePaiseSchema` in `src/lib/validation.ts`) rejects fractions, strings and values above Int32 max with 400. | Floats can't represent 0.1 exactly. Int32 max is ₹2.14 crore per value, which is plenty for one rent, deposit or expense. Sums are done in JS numbers (safe to 2^53). Above Int32 max Postgres fails with "integer out of range", which would surface as a 500. |
| Calendar dates | `@db.Date` (lease start/end, due date, period, incurredOn). The API takes and returns `YYYY-MM-DD` strings: `dateOnlySchema` (`src/lib/dates.ts`) accepts only real days in 2000–2099 (`2026-02-30` and `2026-2-5` are 400) and turns each into a `Date` at **UTC midnight**, the value Prisma writes to a DATE column as exactly that day; `toDateOnly` turns it back with `toISOString().slice(0, 10)`. Never built from local time. **The test suite runs with `TZ=Asia/Kolkata`** (`vitest.config.ts`; `src/test/setup.ts` refuses to run otherwise). | A due date is a *day*, not an instant. Storing midnight UTC in a timestamp would show the wrong day in IST. A local-time constructor (`new Date(y, m - 1, d)`) in IST gives 18:30 UTC the previous day, so the DATE would be one day early; on a UTC server that bug is invisible, which is why the tests run in IST, where it fails them. |
| "Today" | The calendar day in the Owner's time zone, `AppSettings.timezone` (Asia/Kolkata). `ownerToday(db)` (`src/lib/today.ts`) reads the setting through `readBillingSettings(db)` (`src/lib/billingSettings.ts`, piece 20a), the one reader of the billing settings (generation day, due day, time zone). It falls back to the column defaults (1, 5, `Asia/Kolkata`) when the settings row doesn't exist yet (a fresh database before the seed, and the test database); a test checks the fallback equals what Postgres fills in. `todayIn(timeZone, now)` (`src/lib/dates.ts`) asks `Intl.DateTimeFormat(...).formatToParts` for the year, month and day in that zone and returns UTC midnight of that day, so it compares directly with stored DATE values; nothing reads the machine's time zone. **Read after the row locks**, so a request that waited across midnight uses the new day. **The one exception is the monthly billing job** (§4.5): it takes no lock before deciding, so it reads today once per run from the `now` it's given (`todayIn(settings.timezone, now)`); a run that crosses midnight still bills the month it started in, and the next hourly run picks up the new day. Route tests fake only `Date` (`vi.useFakeTimers({ toFake: ['Date'] })`) to pin today. | Cron at 00:30 IST is still the previous day in UTC, and at 01:30 IST a notice for "yesterday" must be refused by India's calendar, not the server's. Passing the instant into `todayIn` keeps it a pure function that unit tests call with any instant. |
| Config | Env vars are validated with Zod at startup; an invalid set prints the problems and exits. `src/config/coreEnv.ts` holds what **every** process needs (`NODE_ENV`, `DATABASE_URL`, `REDIS_URL`); `src/config/env.ts` extends it with the API-only variables (`PORT`, `CORS_ORIGIN`, `JWT_ACCESS_SECRET`, `TRUST_PROXY`, `APP_URL`, `RAZORPAY_WEBHOOK_SECRET`). Both go through one generic `loadEnv(schema)`. `lib/prisma.ts`, `lib/redis.ts` and `lib/jobRedis.ts` read `coreEnv` (piece 23). `src/config/razorpayEnv.ts` holds Razorpay's two API keys (piece 32a); `server.ts` and, through the client, the worker import it, so a missing key, or one that isn't `rzp_test_…`, stops either at startup. | Least privilege: the worker imports nothing that loads `env.ts`, so it starts with five variables (three until piece 34b) and never holds the JWT or webhook secret. A test checks `coreEnv` accepts only those three and refuses a missing URL. The Razorpay keys aren't in `env.ts` because the worker needs them too (the poll, piece 34b), and not the JWT secret. |
| Deletion | Every relation is `onDelete: Restrict` | Prisma's default for optional relations is `SetNull`, which would silently orphan an Expense when a Building is deleted. With Restrict, Postgres refuses instead. |
| Archival | `archivedAt` on Building, Floor, Flat, Tenant, Document, Announcement. `voidedAt` + `voidReason` on Invoice, Expense. | Financial rows (Invoice, InvoiceLine, Payment, Lease, Deposit, DepositTransaction, CreditTransaction, Expense) are never deleted. |
| Immutability | Issued invoices, invoice lines and ledger rows are never updated | Corrections are new rows: credit notes, reversals and supplementary invoices. This is how accounting systems keep an honest history. |
| Who did it | No `createdById`/`archivedById` columns | With a single Owner, the actor is implied. The AuditLog records actor, before and after for the actions that matter. |
| Derived vs stored | Occupancy and "overdue" are **derived**. `Invoice.paidPaise`, `Deposit.balancePaise` and `Lease.creditBalancePaise` are **cached sums**, updated in the same transaction as the rows they summarise. | Derive what is cheap to compute and could go stale. Cache sums that are read on every list page. CHECK constraints stop a cached sum going negative. |
| Auth | One `User` table (role OWNER/TENANT). Access JWT (15 min) in memory. Refresh token in an httpOnly cookie, stored in Redis with rotation. | One login flow for both roles. `logout-all` revokes every session family listed in the user's Redis set (§5 Sessions). |
| Routing | Owner routes: `/api/v1/<module>` behind `requireRole('OWNER')`. Tenant routes: `/api/v1/me/...` behind `requireRole('TENANT')`, scoped by **lease membership** (§2.6). | Tenant routes never accept a tenantId from the client, which makes IDOR (reading another tenant's data by changing an ID) structurally impossible. |
| Lock order | One global order for row locks: **Building → Floor → Flat → Tenant → Lease**, then rows that belong to those (User, AuthToken). **MaintenanceRequest, Expense and Announcement rows (group F) come before all of them,** `FOR NO KEY UPDATE`: an edit locks its own row and may then want a Building. That can't deadlock, because nobody who holds a Building, Flat or Lease ever waits for one of these; a building's delete only takes KEY SHARE on them (its foreign keys), which that strength lets through (`FOR UPDATE` would not: race in `expenses.routes.test.ts`). Several rows of one level are locked **in id order** (`ORDER BY id FOR UPDATE`: Postgres locks rows in the order they come out of the sort). Locks are taken at the start of the transaction, and the clock is read after them. **Strength:** ancestors `FOR SHARE`; the row being changed and everything under it `FOR UPDATE`, taken up front (`property.locks.ts`). **Child rows under property:** every future row created under a building, floor or flat (lease, maintenance request, document, expense) must have its phase's plan decide whether it may attach to an *archived* parent. If not, the create must share-lock the parent and check `archivedAt` under that lock, as flat creation does. Example: a new lease or maintenance request may not (a lease locks its Flat `FOR SHARE`, then its Tenants in id order); an expense for an archived building may (recording past costs). **Tenants on leases (piece 12):** (1) *Adding a tenant to a lease roster* (lease create, the DRAFT roster replace, renewal) must, after the Flat lock, lock each Tenant `FOR SHARE` in id order and refuse an archived one (409 `ARCHIVED`). (2) *Any action that touches both a lease and its tenants* (activate, renew, roster replace) locks **the Flat, then the Tenants in id order, then the Lease**, even when the lease is the thing being changed. Renew (piece 16) takes its source Lease `FOR UPDATE` last, although it doesn't change it: two renews of one lease queue on it. Locking the Lease first and a Tenant second would deadlock against tenant archive, which holds the Tenant and then wants the Lease: the same reversed-order deadlock as piece 7. **`end` isn't one of them (piece 26b):** it writes no Flat or Tenant row and inserts nothing that refers to one, so no foreign key reaches for them, and it takes only the Lease. A tenant archive queues with it on the Lease; an activation of the flat's next lease that runs beside an uncommitted `end` still sees a live lease and gets `FLAT_OCCUPIED`, which is true at that moment. (3) *Anything that can leave a lease owing money or holding an unsettled deposit* (issuing an invoice, reversing a payment, deposit transitions) locks that Lease `FOR UPDATE` first. Tenant archive holds the tenant's leases `FOR SHARE` while its guard reads, so such a change either commits before the guard reads or waits for the archive to finish (`lockLeasesOfTenantForShare` in `src/lib/tenantLocks.ts`). (4) *Edits that change only the Lease row* (PATCH terms, cancel; piece 14) take only the Lease `FOR UPDATE` (`lockLeaseForUpdate` in `src/modules/leases/leases.locks.ts`) and then check the status: holding a single lock can't be part of a deadlock cycle, and a tenant archive that holds the lease `FOR SHARE` only makes them wait (its guard sees the DRAFT and refuses). **Money rows (piece 20):** no code may lock or write a lease's money rows (invoices, payments, deposit, the credit and deposit ledgers) without first holding that Lease `FOR UPDATE`. Every money transaction therefore queues on the Lease before it touches anything below it, which is why the order *among* money rows can't deadlock. **`Counter` is always last:** it's the one row every issue in the system shares, so it's held as briefly as possible, and after it a transaction only writes rows of the lease it already holds (its new invoice or credit note, the credit applied to that lease's invoices, the audit row), so it never waits for any of them. **After taking a Counter row, the only lock a transaction may wait for is a later Counter row in key order** (`CREDIT_NOTE`, `INVOICE`, `RECEIPT`, `REFUND`). `end` (piece 26b) is the first that takes two, so it issues every credit note before any invoice. The proof is in the table below. `issueInvoice`, `writeCreditNote`, `recordPayment` and the two refunds (piece 27c) are the only callers of `allocateNumber`, after their locks. **A payment locks its payer first (piece 25b):** `Payment.paidByTenantId` is a foreign key, so inserting a payment takes KEY SHARE on the payer's Tenant row. Anything that inserts a payment with a payer therefore takes that Tenant `FOR SHARE` *before* the Lease (Tenant → Lease, as above). Left to the insert, it would come after the Lease and the Counter, and deadlock with an archive of that tenant (race R-payarch, §5 Payments). **A refund locks its recipient first (piece 27c)** for the same reason: `payeeTenantId` is a foreign key (race R-refarch, §5 Deposits). **This rests on nobody locking an invoice row on its own (piece 24):** credit being applied updates other invoices of the lease, so a writer that touched one without the Lease lock would make an issue wait while every other issue queued on the Counter (proved by race R-ctr, §5 Invoices). **Two or more leases (piece 28):** a path that locks more than one lease locks them **oldest first**, following the renewal chain (`lockLeaseChain` in `leases/leases.chain.ts`, one `FOR UPDATE` per lease). Ids are UUIDv7 and a renewal is always created after the lease it renews, so chain order is id order, the order tenant archive already uses (`lockLeasesOfTenantForShare`, `ORDER BY id`); `lockLeaseChain` refuses a chain whose ids disagree rather than lock in an order nobody else uses. The proof is the second table below. **Outside the order:** the `AppSettings` singleton row, locked only by `PATCH /settings` and never held while waiting for another lock (§5 Settings). | Two transactions that lock the same rows in the same order queue instead of deadlocking. Phase 3 lease creation locks a Flat and several Tenants together, and piece 10's cascade locks many floors and flats, so the order covers both. Deadlocks are real: piece 7's mutation test with the order reversed made Postgres abort a transaction (Prisma `P2034`). **Take the strongest lock first:** two building archives that each took `FOR SHARE` and then updated the row deadlocked in piece 10a's mutation test (Postgres `40P01`), because each waited for the other to drop its share lock. **Why the child check needs the lock:** a child's foreign key only takes KEY SHARE on its parent, which doesn't conflict with an `UPDATE` of `archivedAt`; and an archive's `FOR UPDATE` on the parent does block that KEY SHARE, but a create that waited it out would then insert under a just-archived parent unless it re-checks under its own lock. For leases the flat row is the meeting point: every ancestor archive reaches down and takes the flat `FOR UPDATE`. **Why rule (1) needs the lock:** `LeaseTenant`'s foreign key only takes KEY SHARE on the Tenant, which doesn't conflict with tenant archive's update of `archivedAt`; without the `FOR SHARE` and the re-check, a roster add could slip in between the archive guard and its commit. |
| Pagination | Every growing list (buildings, flats; later tenants): `?limit` (1–100, default 50) and `?cursor` (the last id of the previous page). Rows ordered by `id` ascending (UUIDv7, so oldest first) by default; **newest first is a per-list choice**, made where readers want the latest rows on page one: invoices (piece 20) and payments (piece 25b), with `pageWhere(cursor, 'desc')` (`id < cursor`) and `orderBy: { id: 'desc' }`. Response `{ items, nextCursor }`, `nextCursor` null on the last page. `src/lib/pagination.ts`. Short bounded lists (a building's floors, at most 206) return `{ items }` unpaginated. | Keyset, not `OFFSET`: pages don't shift when rows are added mid-browse, and Postgres seeks into the primary-key index instead of counting past skipped rows. A plain `id > cursor` rather than Prisma's `cursor:` option, which needs the cursor row to still exist (hard delete can remove it). |
| Query flags | `?archived=true` etc. accept exactly `true`, `false`, `1`, `0` (case-sensitive), else 400 (`queryFlagSchema`). | `z.coerce.boolean()` turns `"false"` into `true`; `z.stringbool()`'s defaults also accept yes/no, on/off, y/n, enabled/disabled in any case. A narrow list keeps the contract small. |
| Warnings | A write that succeeds but deserves a second look returns `warnings: [{ code, message }]` beside the record (`FLAT_NUMBER_IN_BUILDING` on flats, `FLAT_OCCUPIED` on lease drafts (not counting a renewal draft's own source), `NOTICE_SHORTER_THAN_AGREED` on notice, `RENT_MONTH_WAIVED` on rent generate and on voiding a rent invoice, `BACKDATED_START` on activate, `MOVE_OUT_DIFFERS_FROM_NOTICE` and `UNBILLED_MONTHS` on end and its preview, `MONTH_BILLED_SHORT` on those, on withdraw-notice and on a later move-out date (group H; an earlier one can give `NOTICE_SHORTER_THAN_AGREED`); `RAZORPAY_REFUSED` and `RAZORPAY_NO_ANSWER` on a refund through Razorpay (piece 38c), and `RAZORPAY_BUSY` (piece 38d); the codes live in `src/lib/warnings.ts`). The key is always present, `[]` when there's nothing to say. `WarningCode` is a separate union from `ErrorCode`. | Advice must not block the save (that would be an error), but the frontend should show it. Always sending the array means the client never checks whether the key exists. |
| Error details | A refusal about specific request fields carries `error.details: [{ path, message }]`, where `path` is the field's place in the body (`["endDate"]`, `["coTenantIds", 1]`). Zod 400s use exactly this shape (`toErrorDetail` in `errorHandler.ts`), and so do service errors: `AppError` has an optional `details`, and `atField(err, path)` points one error at one field (first used by lease create: an unknown flat is 404 with path `flatId`, an archived co-tenant 409 with path `coTenantIds[i]`). Errors not about a field have no `details` key. | The UI fit rule: a form shows every message next to its input with one renderer, whether Zod or the service refused. Until piece 13 Zod 400s sent the raw Zod issues (`code`, `origin`, `minimum`, …), an internal shape that could change with a Zod upgrade; no test read those extra keys. |

**Why holding a Counter can't deadlock (pieces 24, 25b and 26b).** A deadlock needs a cycle: everyone in it holds one lock and waits for another. So it's enough to go through every lock a transaction may want *after* it has taken a Counter row:

| Wanted after the Counter | Who else could hold it | Can it wait? |
|---|---|---|
| The Lease row (credit balance, status; KEY SHARE from new invoices and ledger rows) | Any writer of this lease; a tenant archive (`FOR SHARE`) | No. This transaction already holds it `FOR UPDATE`. |
| The lease's other invoices and payments (credit applied, a deposit invoice closed) | Only a transaction that holds this Lease | No. Two can't hold it at once. Breaking the rule is what R-ctr shows (§5). |
| The lease's Deposit row (a collection, the settlement, the sweep) | Only a transaction that holds this Lease | No, as above. Tenant archive reads deposits without locking them. |
| A unique index entry another transaction has just inserted | Document numbers: the holder of the same Counter row. Rent month and `Deposit.leaseId`: a writer of this lease. `Payment.razorpayPaymentId` (piece 31b): also a writer of this lease, because a Razorpay payment belongs to one order, so to one of our payments. `Payment.requestId`: possibly a payment on another lease, or a deposit deduction | No. The first three are already queued. A recorded payment took the RECEIPT row first, and a refund (piece 27c, `DepositTransaction.requestId` and `CreditTransaction.requestId`) the REFUND row, and held it to its commit, so its entry is final by the time this one inserts. A deduction (piece 27b) inserts its `requestId` **without** holding a Counter, but after that insert it only writes rows of its own lease, whose lock it already holds, so it never waits on anyone: whoever waits on its entry always gets through. |
| The recipient's User row (KEY SHARE from `NotificationLog.userId`, group E) | A change of that tenant's email: `User.email` is unique, so updating it blocks new rows that point at the User | No. `recordPayment`, `applyCapturedPayment` and `issueInvoice` take it (`lockTenantRecipient`, `lockLeaseRecipients`) after the Lease and **before** the Counter. So they may wait for an email change, but nobody queues behind them for a number meanwhile. The email change holds Tenant → User and never wants a Lease or a Counter, so there's no circle (races R-mailpay, R-mailbill, R-mailact, §4.3). The Owner's User row never changes its email |
| The payer's Tenant row (KEY SHARE from `paidByTenantId`) | A tenant archive or edit | No. `recordPayment` and checkout (`storePayment`, piece 35a, race R-payarchon) take it before the Lease. Credit payments have no payer. `applyCapturedPayment` and `failPendingPayment` (piece 31b) never want it: they update a payment and leave `paidByTenantId` alone, and Postgres checks a foreign key only when its column changes (race R-caparch, §5). |
| The audit row | — | No. `AuditLog` has no foreign keys, on purpose. |
| **Another Counter row** (`end`: CREDIT_NOTE, then INVOICE) | Anyone issuing that kind | **Yes, and it's the only wait.** It's always for a *later* key. Whoever holds that row can itself only wait for a later one still, so a chain of waits always moves forward and ends: it can't come back round to its start. |

**The webhook's event row** (piece 32b) is at the other end: it's inserted first, while its transaction holds nothing, then Lease → Counter as always. Nobody who holds a Lease ever inserts one, so waiting for it can't close a circle.

If `end` took INVOICE first, two transactions could each hold the row the other needs. Race R-2ctr (§5 "Ending a lease") shows that deadlock. Any new step that runs after a Counter has been taken needs a row in this table.

**Why locking two leases can't deadlock (piece 28).** Every path that holds more than one Lease row, and the order it takes them in:

| Path | Leases it locks | Order | What it holds first |
|---|---|---|---|
| Renewal activation (28b) | the lease being renewed and the renewal, `FOR UPDATE` | oldest first (`lockRenewalPair`) | the Flat `FOR UPDATE`, the renewal's Tenants `FOR SHARE` |
| A renewed lease's deposit: deduct, refund, settle (28c) | every lease of the chain, `FOR UPDATE` (`readLeaseChain`, then `lockLeaseChain`) | oldest first | the refund recipient's Tenant `FOR SHARE`, for a refund |
| Reversing a deduction on an older lease's invoice (28c) | the invoice's lease and the deposit's lease, `FOR UPDATE` (any lease between them is neither read nor written) | oldest first (`lockLeaseChain`) | nothing |
| **Tenant archive** | every lease the tenant is on, any status, `FOR SHARE`; two in one chain for a member who renewed | **id order, oldest first** (`lockLeasesOfTenantForShare`, `ORDER BY id`) | the Tenant `FOR UPDATE` |

- **Any two of these lock their shared leases in the same order,** so neither can hold a later lease while waiting for an earlier one the other holds. A one-lease path (payment, `end`, the job) can't be part of a cycle among leases at all.
- **Tenant locks can't close a cycle either:** activation takes the Tenant `FOR SHARE` before any lease and archive takes it `FOR UPDATE` before any lease, so the two queue on the Tenant. The chain paths of 28c take a Tenant before their leases too, if they take one.
- **Proved by race R-chainarch** (§5 Deposits, "After a renewal"): a real chain deduction (the renewal's deposit paying the old lease's November), paused once it holds the old lease and before it locks the renewal, and an archive of Priya, who is on both. Real code: the archive waits on the old lease, the deduction finishes (201), and the archive is refused because the deposit is being settled (409 `ARCHIVE_BLOCKED`), 10/10. Archive locking `ORDER BY id DESC`: 10/10 deadlock (the archive takes the renewal `FOR SHARE`, waits for the old lease; the deduction waits for the renewal), Postgres aborts one, reported as `TransactionWriteConflict`, and the archive answers 500. `lockLeaseChain` locking newest first: 10/10 the same (the deduction takes the renewal first; the archive takes the old lease and waits for the renewal). (In piece 28b, before any chain path existed, this race used a bare transaction around `lockLeaseChain`.)

---

## 2. Data model

### 2.1 Entity map

```mermaid
erDiagram
  User ||--o| Tenant : "has profile"
  User ||--o{ AuthToken : ""
  Building ||--o{ Floor : ""
  Floor ||--o{ Flat : ""
  Flat ||--o{ Lease : ""
  Lease ||--|{ LeaseTenant : "roster"
  Tenant ||--o{ LeaseTenant : "member of"
  Lease |o--o{ Lease : "renews"
  Lease ||--o{ Invoice : ""
  Invoice ||--|{ InvoiceLine : ""
  Invoice ||--o{ Payment : ""
  Tenant |o--o{ Payment : "paid by"
  Lease ||--o| Deposit : ""
  Invoice |o--o| Deposit : "collects"
  Deposit ||--o{ DepositTransaction : "ledger"
  Lease ||--o{ CreditTransaction : "credit ledger"
  Payment |o--o{ DepositTransaction : ""
  Payment |o--o{ CreditTransaction : ""
  Payment ||--o{ RazorpayRefund : "refunded through"
  Invoice |o--o{ CreditTransaction : "credit notes"
  Building ||--o{ MaintenanceRequest : ""
  Flat |o--o{ MaintenanceRequest : ""
  Tenant |o--o{ MaintenanceRequest : "raises"
  MaintenanceRequest ||--o{ MaintenanceEvent : "timeline"
  MaintenanceRequest |o--o{ Expense : "cost"
  Building |o--o{ Expense : ""
  Building |o--o{ Announcement : ""
  Invoice |o--o{ NotificationLog : ""
  User ||--o{ NotificationLog : ""
```

Standalone tables: `AppSettings` (singleton), `WebhookEvent`, `Counter`, `AuditLog`. A Document belongs to **exactly one** of Building, Flat, Tenant, Lease, MaintenanceRequest or Expense (enforced by a CHECK), plus its uploader (User).

### 2.2 Relations (one line each)

| Relation | Type | Meaning |
|---|---|---|
| User → Tenant | 1:1 optional | Only TENANT users have a profile. Name, email and phone stay on User, so login data lives in one place. |
| User → AuthToken | 1:N | Invite, password-reset and email-change tokens (stored hashed, single-use). |
| Building → Floor | 1:N | A building has floors. A floor belongs to exactly one building. |
| Floor → Flat | 1:N | A floor has flats. There's no `buildingId` on Flat: Floor → Building can't change, and the extra join is negligible at this scale. |
| Flat → Lease | 1:N | A flat's full rental history. At most one live lease at a time (partial unique index). |
| Lease ↔ Tenant via LeaseTenant | M:N | The lease roster: exactly one PRIMARY and any number of CO_TENANTs. A tenant can be on many leases over time. |
| Lease → Lease (`previousLeaseId`) | N:1 self | Renewal chain. At most one renewal per lease that isn't CANCELLED (partial unique index, §2.5), so a cancelled renewal draft doesn't block a new one. In Prisma the back side is `renewals Lease[]`: a 1:1 relation needs a plain `@unique`, which would count the cancelled drafts. |
| Lease → Invoice | 1:N | Every invoice is billed under one lease (so to the whole roster), not to a person. |
| Invoice → InvoiceLine | 1:N | What the total is made of (rent, proration adjustment, deposit, future utilities). |
| Invoice → Payment | 1:N | Several partial payments per invoice. |
| Tenant → Payment (`paidByTenantId`) | 1:N optional | Which roommate paid. Null for internal methods (CREDIT, DEPOSIT_ADJUSTMENT). |
| Lease → Deposit | 1:1 optional | One deposit per lease. None if `depositPaise = 0`. |
| Deposit → Invoice (`invoiceId`) | 1:1 optional | The DEPOSIT-type invoice used to collect it. This reuses the whole payment flow. |
| Deposit → DepositTransaction | 1:N | Append-only deposit ledger. |
| Lease → CreditTransaction | 1:N | Append-only credit ledger. Credit belongs to the lease, not a person (§2.7). |
| Payment → DepositTransaction / CreditTransaction | 1:N | The payment behind a ledger row (collection, overpayment, application, reversal). |
| Invoice → CreditTransaction | 1:N optional | Credit notes that reduced this invoice after it was issued. |
| Tenant → DepositTransaction / CreditTransaction (`payeeTenantId`) | 1:N optional | Which roommate received a REFUND. |
| Payment → RazorpayRefund (piece 38a) | 1:N | The online payment a refund went back through. Several refunds can share one payment. |
| DepositTransaction / CreditTransaction → RazorpayRefund | 1:1 optional | The REFUND row a refund through Razorpay paid out. Neither for a capture problem's refund, whose money was never in our books. |
| CreditTransaction → RazorpayRefund (`returnCreditTransactionId`) | 1:1 optional | The REFUND_RETURN that gave a failed deposit refund back as credit, when the deposit had been SETTLED meanwhile. |
| Lease → MaintenanceRequest (group F) | 1:N optional | The household it belongs to: the flat's live lease when it was raised. Null for an empty flat or a common area, which only the Owner sees. |
| Building → MaintenanceRequest | 1:N | Always set, so common-area requests (lift) have a home. |
| Flat → MaintenanceRequest | 1:N optional | Null means a common area. |
| Tenant → MaintenanceRequest | 1:N optional | Who raised it. Null means the Owner raised it. |
| MaintenanceRequest → MaintenanceEvent | 1:N | Timeline of status changes and comments. |
| User → MaintenanceEvent | 1:N optional | Who did it. Null means SYSTEM (auto-close). |
| Building / Flat / MaintenanceRequest → Expense | 1:N optional | What the cost is attributed to. All null means a portfolio-wide cost. |
| Building → Announcement | 1:N optional | Null means the announcement goes to all buildings. |
| Document → Building / Flat / Tenant / Lease / MaintenanceRequest / Expense | N:1, exactly one | One nullable FK per parent type rather than a polymorphic `entityType + entityId`. Postgres enforces every link, and a CHECK enforces "exactly one". |
| Document → User | N:1 | Uploader. |
| LeaseAgreement → Lease | 1:1 | The agreement's frozen text (group G). `leaseId` is the primary key too. |
| NotificationLog → User / Invoice | N:1 / N:1 optional | Recipient, and the invoice a reminder is about. |
| AuditLog → (nothing) | — | `actorUserId` and `entityId` are plain columns. The log must never block, or be blocked by, other tables. |

### 2.3 Indexes (one line each)

Postgres creates indexes for primary keys and `@unique` automatically, but **not** for foreign keys, so every FK used in a query gets an explicit index. Tiny tables (Building, Floor, AppSettings, Counter) get no extra indexes, because a sequential scan of 5 rows beats an index.

| Index | Serves |
|---|---|
| `User.email` unique | Login lookup. Also stops two accounts sharing an email (emails stored lowercased). |
| **Partial unique** `User(role) WHERE role = 'OWNER'` (raw SQL) | The database guarantees there's never a second Owner. |
| `AuthToken.tokenHash` unique | Look up a token from the emailed link. |
| `AuthToken(userId, type)` | Invalidate a user's older tokens of the same type when issuing a new one. |
| `Floor(buildingId, number)` unique | No duplicate floor numbers in a building. Also covers "floors of building X". |
| `Flat(floorId, number)` unique | No duplicate flat numbers on a floor. Also covers "flats on floor X". |
| `Tenant.userId` unique | Enforces the 1:1 with User. |
| `Lease(flatId, status)` | Current lease of a flat, occupancy report, flat archival guard. |
| **Partial unique** `Lease(previousLeaseId) WHERE status <> 'CANCELLED'` (raw SQL, `Lease_one_renewal_per_lease`) | A lease has at most one renewal that isn't cancelled. Cancelled drafts keep their link for history and don't count. |
| **Partial unique** `Lease(flatId) WHERE status IN ('ACTIVE','NOTICE')` (raw SQL) | The database guarantees a flat never has two live leases, even with concurrent requests. |
| `LeaseTenant` primary key `(leaseId, tenantId)` | A tenant appears once per lease. Also covers "roster of lease X". |
| `LeaseTenant(tenantId)` | "Which leases am I on?", used by every `/me` query and the tenant archival guard. |
| **Partial unique** `LeaseTenant(leaseId) WHERE role = 'PRIMARY'` (raw SQL) | At most one primary tenant per lease. |
| `Invoice.number` unique | Human-readable invoice number. |
| `Invoice(leaseId, type, periodStart)` unique | Billing-cron idempotency: re-running can't create a second October invoice. |
| `Invoice(status, dueDate)` | Reminder cron and overdue list: unpaid invoices ordered by due date. |
| `Invoice(periodStart)` | Monthly collections report. |
| `InvoiceLine(invoiceId, sortOrder)` | Print an invoice's lines in order. |
| `Payment.razorpayOrderId` unique | Map a webhook or checkout callback back to our row. |
| `Payment.razorpayPaymentId` unique | A replayed `payment.captured` can't be applied twice. |
| `Payment.receiptNumber` unique | Receipt lookup. Nullable (assigned on success). Postgres allows many NULLs. |
| `Payment(invoiceId, status)` | Invoice detail, recomputing `paidPaise`, summing PENDING reservations (§2.7). |
| `Payment(paidByTenantId)` | "Payments made by this tenant." |
| `Payment(status, createdAt)` | Reconciliation job: PENDING orders older than N minutes. |
| `Payment(paidOn)` | Income and collections reports, and the payments list, by the day money arrived. (Was on `paidAt` until piece 25a.) |
| `Payment.requestId` unique | A double click or a retried form records one offline payment (piece 25). Nullable: only offline payments have one. |
| `Deposit.leaseId` / `Deposit.invoiceId` unique | Enforce the 1:1 relations. |
| `DepositTransaction(paymentId, type)` unique | Idempotency: a payment is collected into the deposit once and reversed at most once. |
| `DepositTransaction(depositId, createdAt)` | Deposit statement in order. |
| `CreditTransaction(paymentId, type)` unique | Idempotency: a payment creates at most one row of each type: one OVERPAYMENT and its REVERSAL, or one APPLIED and its APPLIED_REVERSAL. Works because the CHECK makes `paymentId` required on all four (a unique index ignores NULLs). |
| `CreditTransaction(leaseId, createdAt)` | Credit statement in order. |
| `CreditTransaction(invoiceId)` | Credit notes on the invoice page. |
| `CreditTransaction(number)` unique (piece 24a) | Two credit notes can't share a number. Null on every other type; a unique index allows any number of nulls. |
| `RazorpayRefund.razorpayRefundId` unique (piece 38a) | The webhook finds our row by Razorpay's `rfnd_…` id, and one Razorpay refund is never two of ours. |
| `RazorpayRefund.depositTransactionId`, `.creditTransactionId`, `.returnCreditTransactionId` unique | One RazorpayRefund per ledger row. |
| `RazorpayRefund(paymentId)` | How much of a payment has been refunded already (38c). |
| `RazorpayRefund(state, requestedAt)` | The poll: REQUESTED or PENDING refunds older than N minutes (38b). |
| `RazorpayRefund_one_capture_refund`, partial unique on `paymentId` where both ledger links are null and the state isn't FAILED (piece 38a) | A capture problem's money is refunded once: two clicks at once can't send it back twice. After a failure the Owner may try again. |
| `MaintenanceRequest.number` unique | Friendly "#42" reference. |
| `MaintenanceRequest.requestId`, `Expense.requestId` unique (group F) | A form sent twice makes one row. |
| `Invoice.requestId` unique (group H) | The same for a charge. Nullable: rent and deposits have none. A credit note uses the credit ledger's own `requestId`. |
| `MaintenanceRequest(leaseId)` (group F) | Tenant portal: my household's requests. |
| `MaintenanceRequest(status, createdAt)` | Owner's queue and the auto-close cron. |
| `MaintenanceRequest(buildingId, status)` | Per-building view. |
| `MaintenanceRequest(flatId)` | Flat history page. |
| `MaintenanceRequest(raisedByTenantId, createdAt)` | "Requests I raised." |
| `MaintenanceEvent(requestId, createdAt)` | Timeline in order. |
| `Expense(incurredOn)` | Expense report by date range. |
| `Expense(buildingId, incurredOn)` | Per-building expense report. |
| `Expense(maintenanceRequestId)` | Cost of a request. |
| `Document.cloudinaryPublicId` unique | One row per stored file. Prevents registering the same upload twice. |
| `LeaseAgreement.leaseId` primary key | One agreement per lease, and it can't be written twice: of two first downloads at once, the first text stands. |
| `Document(buildingId)`, `(flatId)`, `(tenantId)`, `(leaseId)`, `(maintenanceRequestId)`, `(expenseId)` | One per "documents of X" screen. |
| `Announcement(buildingId, publishedAt)` | Tenant feed: my buildings' and global announcements, newest first. |
| `NotificationLog.dedupeKey` unique | A retried reminder job can't email twice. |
| `NotificationLog(userId, createdAt)` | "What did we send this person?" |
| `NotificationLog(invoiceId)` | Reminder history on the invoice page. |
| `NotificationLog(status, nextAttemptAt)` | "Which emails are due now?", asked every 10 seconds (group E). |
| `WebhookEvent(provider, eventId)` unique | Webhook idempotency. A duplicate delivery hits the constraint and is acknowledged without reprocessing. |
| `AuditLog(entityType, entityId, createdAt)` | History of one record. |
| `AuditLog(createdAt)` | Owner's audit feed. |

### 2.4 Modelling decisions worth knowing

- **Invoices are immutable once issued.** Lines and total are fixed at issue.
  - To lower an invoice, issue a **credit note** (CreditTransaction `CREDIT_NOTE`).
  - To raise one, issue a supplementary `CHARGE` invoice.
  - An invoice can be voided only if nothing has been paid on it, no payment is pending, and no credit note has been issued on it (D3; the credit note part: piece 24).
- **Invoice status is recomputed, never hand-set.** One function, `computeInvoiceStatus(totalPaise, paidPaise, voidedAt)` (`invoices.rules.ts`, built in piece 20), decides ISSUED, PARTIALLY_PAID, PAID or VOID. The fifth status, **CLOSED**, isn't about what was paid: a DEPOSIT invoice still unpaid or part-paid stops being owed when its lease ends (`end`, piece 26b), when the lease is renewed (piece 28b), or when the deposit amount changes after part of it was paid (piece 28e). What was paid stays paid; the rest isn't in any unpaid total, is never overdue and blocks no archive, because every such query names the unpaid statuses. The alternative, an exception for ended leases in each of those queries, is one someone would forget.
- **Overdue is derived:** `status IN (ISSUED, PARTIALLY_PAID) AND dueDate < today`. A stored OVERDUE status would need a cron to flip it, could go stale, and conflicts with PARTIALLY_PAID.
- **Lease terms are frozen once ACTIVE: rent, dates and the roster.** A rent increase or a roommate change is a **renewal**, meaning a new lease with `previousLeaseId`.
- **An agreement's text is stored; no PDF is.** `LeaseAgreement.content` holds every word, clauses included, frozen at activation (group G, §5 "The agreement"). The PDF is drawn from it on request, as receipts are drawn from immutable Payment data.
- **Ledger amounts are signed** (+ in, − out), so `balance = SUM(amountPaise)`. A CHECK makes the sign match the type.
- **Invoice, credit note and receipt numbers come from `Counter`** (`allocateNumber(tx, kind, year)`, `src/lib/counter.ts`, built in piece 20), one statement inside the issuing transaction:
  ```sql
  INSERT INTO "Counter" (key, value) VALUES ('INVOICE:2026', 1)
  ON CONFLICT (key) DO UPDATE SET value = "Counter".value + 1
  RETURNING value
  ```
  - The row lock lasts until the transaction ends, so a concurrent allocation waits, and two invoices can't get the same number. The cost: allocation-to-commit is serialised across all leases, which is fine for one landlord with short transactions.
  - A rollback undoes the `+1`, so the waiter gets the same number: no gaps. Postgres sequences can leave gaps (`nextval` is never rolled back).
  - The year's row is created on first use, so nothing needs seeding. Two "first of the year" inserts don't fail: the second waits on the first's key, then takes the `DO UPDATE` branch.
  - **Credit notes have their own series**, `CN-2026-000001` under the key `CREDIT_NOTE:2026` (piece 24): a credit note is a document the tenant is shown, and invoices and credit notes don't queue behind each other. The key is a template literal type (`` `${CounterKind}:${number}` ``), because a mistyped key would quietly start a second series.
  - **Format** `INV-2026-000123`: six digits, growing a seventh past 999,999 rather than cutting digits off.
  - **The year is the issue date's**, which is the Owner's calendar day: 1 Jan 00:30 in India (31 Dec 19:00 UTC) is numbered in the new year.
  - **Receipts have their own series too**, `RCPT-2026-000001` under `RECEIPT:2026` (piece 25b). The year is the day the payment was *recorded*, not `paidOn`: money received on 30 December and entered in January gets a January number, so last year's finished series never grows.
  - **Taken last** (§1 Lock order). There's no deadlock test: every issue path goes through `issueInvoice`, so a mutant that took the Counter first would do so everywhere at once and serialise on it, with no cycle. The guarantee is structural.
- **Internal payments** (`CREDIT`, `DEPOSIT_ADJUSTMENT`) are Payment rows too, so `paidPaise = Σ appliedPaise` holds for every invoice. They get no receipt number. **Cash-collected reports exclude them**, because they move money between ledgers, not into the bank.

### 2.5 Constraints added by hand to the first migration

Prisma 7.10 can't express partial indexes or CHECK constraints. The migration is created with `prisma migrate dev --create-only`. The SQL below is then appended to its `migration.sql`, and only after that is the migration applied.

```sql
-- Exactly-one rules
CREATE UNIQUE INDEX "User_single_owner"          ON "User"("role")          WHERE "role" = 'OWNER';
CREATE UNIQUE INDEX "Lease_one_live_per_flat"    ON "Lease"("flatId")       WHERE "status" IN ('ACTIVE','NOTICE');
CREATE UNIQUE INDEX "LeaseTenant_one_primary"    ON "LeaseTenant"("leaseId") WHERE "role" = 'PRIMARY';
-- Added by migration 20261209120000_one_renewal_per_lease (piece 16), replacing the
-- plain "Lease_previousLeaseId_key" that @unique had made:
CREATE UNIQUE INDEX "Lease_one_renewal_per_lease" ON "Lease"("previousLeaseId") WHERE "status" <> 'CANCELLED';

-- Settings singleton + sane billing days
ALTER TABLE "AppSettings" ADD CONSTRAINT "AppSettings_singleton" CHECK ("id" = 1);
ALTER TABLE "AppSettings" ADD CONSTRAINT "AppSettings_days" CHECK (
  "invoiceGenerationDay" BETWEEN 1 AND 28 AND "invoiceDueDay" BETWEEN 1 AND 28
  AND "invoiceDueDay" >= "invoiceGenerationDay");

-- Leases
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_money" CHECK (
  "monthlyRentPaise" > 0 AND "depositPaise" >= 0 AND "creditBalancePaise" >= 0);
-- Lease_dates as it stands since 20261218120100_backed_out_and_release_checks (piece 28a),
-- with Lease_backed_out added there:
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_dates" CHECK (
  "endDate" >= "startDate"
  AND ("moveOutDate" IS NULL OR "moveOutDate" >= "startDate"
    OR "endReason" IS NOT DISTINCT FROM 'BACKED_OUT'));
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_backed_out" CHECK (
  "endReason" IS DISTINCT FROM 'BACKED_OUT' OR "moveOutDate" = "startDate" - 1);
-- Added by migration 20261217214600_move_out_checks (piece 26a):
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_move_out" CHECK (
  ("status" IN ('NOTICE','ENDED')) = ("moveOutDate" IS NOT NULL));
ALTER TABLE "Lease" ADD CONSTRAINT "Lease_ended" CHECK (
  ("status" = 'ENDED') = ("endedAt" IS NOT NULL)
  AND ("status" = 'ENDED') = ("endReason" IS NOT NULL));

-- Invoices and payments
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_money" CHECK (
  "totalPaise" >= 0 AND "paidPaise" BETWEEN 0 AND "totalPaise");
ALTER TABLE "InvoiceLine" ADD CONSTRAINT "InvoiceLine_sign" CHECK (
  ("kind" = 'PRORATION_ADJUSTMENT' AND "amountPaise" < 0) OR
  ("kind" <> 'PRORATION_ADJUSTMENT' AND "amountPaise" > 0));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_money" CHECK (
  "amountPaise" > 0 AND "appliedPaise" BETWEEN 0 AND "amountPaise");
-- Added by migration 20261217194600_payment_dates_and_links (piece 25a):
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_dates" CHECK (
  ("status" IN ('PENDING','FAILED') OR "paidOn" IS NOT NULL)
  AND ("status" <> 'REVERSED' OR ("reversedAt" IS NOT NULL AND "reversalReason" IS NOT NULL)));
-- Added by migration 20261219120000_online_payment_checks (piece 30a):
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_order" CHECK (
  ("method" = 'RAZORPAY') = ("razorpayOrderId" IS NOT NULL)
  AND ("method" <> 'RAZORPAY' OR "paidByTenantId" IS NOT NULL));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_unfinished" CHECK (
  "status" NOT IN ('PENDING','FAILED')
  OR ("method" = 'RAZORPAY' AND "appliedPaise" = 0 AND "receiptNumber" IS NULL
      AND "paidOn" IS NULL AND "paidAt" IS NULL));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_captured" CHECK (
  ("method" = 'RAZORPAY' AND "status" IN ('SUCCEEDED','REFUNDED')) = ("razorpayPaymentId" IS NOT NULL)
  AND ("razorpayPaymentId" IS NULL OR ("receiptNumber" IS NOT NULL AND "paidAt" IS NOT NULL)));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_ending" CHECK (
  ("status" <> 'REFUNDED' OR "method" = 'RAZORPAY')
  AND ("status" <> 'REVERSED' OR "method" <> 'RAZORPAY'));
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_capture_problem" CHECK (
  "captureProblem" IS NULL OR "status" = 'FAILED');
-- Added by migration 20261219190000_capture_resolution (piece 34a):
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_capture_resolution" CHECK (
  ("captureResolvedAt" IS NULL) = ("captureResolutionNote" IS NULL)
  AND ("captureResolvedAt" IS NULL OR "captureProblem" IS NOT NULL));
-- Added by migration 20261222120100_razorpay_refunds (piece 38a). REFUNDED is retired, so the
-- REFUNDED parts of Payment_captured and Payment_ending above can no longer apply:
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_not_refunded" CHECK ("status" <> 'REFUNDED');
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_void" CHECK (
  ("status" = 'VOID') = ("voidedAt" IS NOT NULL)
  AND ("status" <> 'VOID' OR "paidPaise" = 0));
-- Piece 26a:
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_closed" CHECK (
  ("status" = 'CLOSED') = ("closedAt" IS NOT NULL)
  AND ("status" <> 'CLOSED' OR "type" = 'DEPOSIT'));

-- Ledgers
ALTER TABLE "Deposit" ADD CONSTRAINT "Deposit_balance" CHECK ("balancePaise" >= 0);
-- Piece 26a:
ALTER TABLE "Deposit" ADD CONSTRAINT "Deposit_settled" CHECK (
  ("status" = 'SETTLED') = ("settledAt" IS NOT NULL)
  AND ("status" <> 'SETTLED' OR "balancePaise" = 0));
-- The four ledger CHECKs. The deposit's stand since 20261218120100_backed_out_and_release_checks
-- (piece 28a); the credit ones since 20261222120100_razorpay_refunds (piece 38a), which added
-- REFUND_RETURN. Earlier versions came with pieces 24a, 25a, 27a and 28a.
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_sign" CHECK (
  ("type" IN ('COLLECTION','TRANSFER_IN','CREDIT_TRANSFER','DEDUCTION_REVERSAL','REFUND_REVERSAL')
    AND "amountPaise" > 0) OR
  ("type" NOT IN ('COLLECTION','TRANSFER_IN','CREDIT_TRANSFER','DEDUCTION_REVERSAL','REFUND_REVERSAL')
    AND "amountPaise" < 0));
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_sign" CHECK (
  ("type" IN ('OVERPAYMENT','CREDIT_NOTE','TRANSFER_IN','APPLIED_REVERSAL','REFUND_REVERSAL',
               'SETTLEMENT_RETURN','DEPOSIT_RELEASE','REFUND_RETURN')
    AND "amountPaise" > 0) OR
  ("type" NOT IN ('OVERPAYMENT','CREDIT_NOTE','TRANSFER_IN','APPLIED_REVERSAL','REFUND_REVERSAL',
                   'SETTLEMENT_RETURN','DEPOSIT_RELEASE','REFUND_RETURN')
    AND "amountPaise" < 0));
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_links" CHECK (
  ("type" <> 'CREDIT_NOTE' OR ("invoiceId" IS NOT NULL AND "reason" IS NOT NULL))
  AND ("type" IN ('CREDIT_NOTE','REFUND')) = ("number" IS NOT NULL)
  AND ("type" NOT IN ('OVERPAYMENT','APPLIED','REVERSAL','APPLIED_REVERSAL','SETTLEMENT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL','APPLIED_REVERSAL','REFUND_REVERSAL','SETTLEMENT_RETURN',
                       'DEPOSIT_RELEASE','REFUND_RETURN')
    OR "reason" IS NOT NULL)
  AND ("type" <> 'REFUND' OR "requestId" IS NOT NULL)             -- group H: required on a refund,
  AND ("type" IN ('CREDIT_NOTE','REFUND') OR "requestId" IS NULL) -- allowed on a credit note
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL));
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_links" CHECK (
  ("type" NOT IN ('COLLECTION','REVERSAL','DEDUCTION','DEDUCTION_REVERSAL','CREDIT_RETURN')
    OR "paymentId" IS NOT NULL)
  AND ("type" NOT IN ('REVERSAL','DEDUCTION_REVERSAL','REFUND_REVERSAL','CREDIT_RETURN','RELEASE')
    OR "reason" IS NOT NULL)
  AND ("type" = 'REFUND') = ("number" IS NOT NULL)
  AND ("type" = 'REFUND') = ("requestId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("payeeTenantId" IS NOT NULL)
  AND ("type" = 'REFUND') = ("refundMethod" IS NOT NULL)
  AND ("type" = 'REFUND_REVERSAL') = ("reversesId" IS NOT NULL)
  AND "type" <> 'RENT_ADJUSTMENT');
-- Piece 38a: a refund through Razorpay keeps its rfnd_… id on RazorpayRefund, not as a reference.
ALTER TABLE "DepositTransaction" ADD CONSTRAINT "DepositTransaction_razorpay_refund" CHECK (
  "refundMethod" IS DISTINCT FROM 'RAZORPAY' OR "reference" IS NULL);
ALTER TABLE "CreditTransaction" ADD CONSTRAINT "CreditTransaction_razorpay_refund" CHECK (
  "refundMethod" IS DISTINCT FROM 'RAZORPAY' OR "reference" IS NULL);

-- Refunds through Razorpay (piece 38a)
CREATE UNIQUE INDEX "RazorpayRefund_one_capture_refund" ON "RazorpayRefund"("paymentId")
  WHERE "depositTransactionId" IS NULL AND "creditTransactionId" IS NULL AND "state" <> 'FAILED';
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_amount" CHECK ("amountPaise" > 0);
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_links" CHECK (
  num_nonnulls("depositTransactionId", "creditTransactionId") <= 1
  AND ("returnCreditTransactionId" IS NULL
    OR ("state" = 'FAILED' AND "depositTransactionId" IS NOT NULL)));
ALTER TABLE "RazorpayRefund" ADD CONSTRAINT "RazorpayRefund_state" CHECK (
  ("state" = 'FAILED') = ("failedAt" IS NOT NULL)
  AND ("state" = 'FAILED') = ("failureReason" IS NOT NULL)
  AND ("state" <> 'PROCESSED' OR "processedAt" IS NOT NULL)
  AND ("state" NOT IN ('REQUESTED','PENDING') OR "processedAt" IS NULL)
  AND ("state" NOT IN ('PENDING','PROCESSED') OR "razorpayRefundId" IS NOT NULL));

-- Expenses
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_money" CHECK ("amountPaise" > 0);
-- Piece 38a: RAZORPAY pays refunds back, never an expense.
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_not_razorpay" CHECK ("paymentMethod" <> 'RAZORPAY');

-- Documents: exactly one parent
ALTER TABLE "Document" ADD CONSTRAINT "Document_exactly_one_parent" CHECK (
  num_nonnulls("buildingId", "flatId", "tenantId", "leaseId", "maintenanceRequestId", "expenseId") = 1);
-- Group G: the size and type; which paper hangs where (the CASE is in the migration); who could see it
ALTER TABLE "Document" ADD CONSTRAINT "Document_file" CHECK (
  "sizeBytes" BETWEEN 1 AND 10485760
  AND "mimeType" IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp'));
ALTER TABLE "Document" ADD CONSTRAINT "Document_category" CHECK (CASE "category" WHEN … END);
ALTER TABLE "Document" ADD CONSTRAINT "Document_visible" CHECK (
  NOT "visibleToTenant"
  OR "tenantId" IS NOT NULL OR "leaseId" IS NOT NULL OR "maintenanceRequestId" IS NOT NULL);
```

**Rules the database can't check, and how they're enforced**

These rules span several rows, which a CHECK can't do (it only sees one row at a time). The service enforces them inside a transaction, and unit tests cover them:
- `Invoice.totalPaise = Σ lines` (set once at issue)
- a lease has **at least** one PRIMARY tenant (checked by `activateLease`)
- each cached balance equals the sum of its ledger rows

A trigger could enforce these in the database, but it would hide business logic from the TypeScript code.

**Drift check:** after applying, Prisma must report no drift and must not generate a migration that drops any of the objects above.
- Verified on 2026-10-15 for the init migration:
  - `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` printed an empty migration.
  - `prisma migrate dev` printed "Already in sync".
  - All 15 objects (3 partial indexes, 12 CHECKs) are present, and rolled-back test inserts were rejected by them.
- Prisma 7.10 ignores CHECK constraints and partial indexes it didn't create, rather than trying to drop them.
- Migration `20261209120000_one_renewal_per_lease` (piece 16) is hand-written: it drops `Lease_previousLeaseId_key` (what Prisma itself would generate for removing `@unique`) and creates the partial index. The schema declares no index on `previousLeaseId`, so Prisma expects none of its own and ignores the partial one. The same three checks apply: `migrate dev` must not offer another migration, `migrate diff` must print an empty migration, and `pg_indexes` must list `Lease_one_renewal_per_lease` with its `WHERE` and no `Lease_previousLeaseId_key`. `leases.indexes.test.ts` checks the rule with direct inserts.
- Migration `20261217164703_credit_note_number` (piece 24a) is hand-written too: the `number` column and its unique index (the same SQL Prisma generates for the schema change) plus the `CreditTransaction_links` CHECK. `credit.constraints.test.ts` checks every clause with direct inserts.
  - **It constrains only what's certain.** A credit note has its number, invoice and reason; only a credit note has a number; an APPLIED row names the CREDIT payment it made.
  - **`invoiceId` isn't limited to credit notes.** No other type sets it today, but a later one could want to (a REVERSAL naming the invoice whose payment was undone, say), and a CHECK that guessed wrong would need another migration. A row with an extra `invoiceId` misleads nobody; a credit note without one is meaningless, so only that direction is enforced.
- Migrations `20261217194500_applied_reversal_type` and `20261217194600_payment_dates_and_links` (piece 25a) are hand-written. Tests: `payments.constraints.test.ts` and `credit.constraints.test.ts`.
  - **Two files, because of the new enum value.** Postgres refuses to use a value in the transaction that added it ("unsafe use of new value"), Prisma runs each file as one transaction, and the CHECKs name the value. Checked: the two files joined in one transaction fail.
  - **`APPLIED_REVERSAL` is its own type** (credit given back when a CREDIT payment is reversed), not a positive REVERSAL. A CHECK sees one row, so if REVERSAL could be + or −, a reversal written with the wrong sign would be accepted.
  - **`paidOn` is the Owner's calendar day** the money arrived, like `occurredOn`, so reports and filters compare dates with no time-zone conversion. **`paidAt` is unchanged**: nullable since the first migration, it now means the exact moment when known (online and credit payments) and is null on offline ones. Old rows got `paidOn` from `paidAt` in the Owner's time zone, or Asia/Kolkata where there was no settings row.
  - **`Invoice_void`** backs up the service's void rules: VOID exactly when `voidedAt` is set, and never with money on it.
- Migrations `20261217214500_closed_invoice_status` and `20261217214600_move_out_checks` (piece 26a) are hand-written, in two files for the same enum reason as 25a. Tests: `leases.moveOut.constraints.test.ts`.
  - **`CLOSED` is its own invoice status** for a deposit that stopped being collected at move-out. VOID can't be used: it means "as if never issued" and can't have money on it, while a deposit may be part-paid. A status rather than an exception in each query: everything that asks "what is still owed?" filters on ISSUED and PARTIALLY_PAID (tenant archive, overdue, credit), so it is right without knowing about deposits.
  - **The CHECKs work in both directions** (`=` between two yes/no questions). `Lease_move_out` refuses a NOTICE lease without a last day, which would be billed forever, and an ACTIVE one with a last day, which would silently stop being billed.
  - **`Deposit_settled`** means no money can be left behind in a finished settlement.
- Migrations `20261217231000_settlement_ledger_types` and `20261217231100_refund_numbers_and_links` (piece 27a) are hand-written, in two files for the same enum reason. Tests: `deposits.constraints.test.ts` and `credit.constraints.test.ts`.
  - **Five new types undo a settlement step.** `DEDUCTION_REVERSAL` and `REFUND_REVERSAL` put money back into the deposit; credit has its own `REFUND_REVERSAL`. `CREDIT_RETURN` (out of the deposit) and `SETTLEMENT_RETURN` (into credit) are the two halves of undoing a sweep. As with `APPLIED_REVERSAL`, the type alone decides the sign.
  - **A refund always has a number, a request id, a recipient and a method, and no other row has them** (a credit note has a number too). `requestId` makes a double click or a retry record one refund, as on Payment.
  - **`reversesId` names the refund being undone.** It's unique, so a refund is reversed once at most. The CHECK sees one row, so it can't tell that the row named is a refund of the same deposit or lease: the service does that.
  - **`RENT_ADJUSTMENT` is retired.** A `DEDUCTION` pays any invoice, and the invoice says whether it was rent or damage. Postgres can't simply drop an enum value, so it stays and a CHECK refuses it.
- Migrations `20261218120000_backed_out_and_release_types` and `20261218120100_backed_out_and_release_checks` (piece 28a) are hand-written, in two files for the same enum reason. Tests: `leases.moveOut.constraints.test.ts`, `deposits.constraints.test.ts`, `credit.constraints.test.ts`.
  - **`BACKED_OUT` is the one way a lease can end before it started.** `Lease_dates` lets only that reason have `moveOutDate < startDate`, and `Lease_backed_out` pins it to exactly the day before (no day lived). Together: "no day lived" ⇔ BACKED_OUT.
  - **`IS NOT DISTINCT FROM`, not `=`.** A NOTICE lease has no end reason, and `NULL = 'BACKED_OUT'` is NULL, which a CHECK accepts, so `=` let a NOTICE lease have a last day before its start. The constraint test caught it. `IS [NOT] DISTINCT FROM` treats NULL as a value and always answers true or false. Postgres stores it as `NOT (… IS DISTINCT FROM …)`.
  - **`RELEASE` (−, deposit) and `DEPOSIT_RELEASE` (+, credit)** are the two halves of lowering a deposit below what it holds (piece 28e). Both need the reason the Owner gave. They are their own types, not a negative `CREDIT_TRANSFER` or a `TRANSFER_OUT`, so a release is never mistaken for a renewal transfer or a sweep. The deposit view's `totals` gains `released`.
  - **The sign tests cover every type.** `allowedSigns` (`src/test/constraintHelpers.ts`) evaluates the live sign CHECK for each enum value and both signs; the deposit test compares it with `DEPOSIT_SIGN`, and the credit test with a full table in the test (`TRANSFER_IN` +, `TRANSFER_OUT` −). A new type that isn't added to the table doesn't compile (`satisfies Record<…>`).
  - **No pre-check was needed:** no row used the new values, the new `Lease_dates` only relaxes the old one, and the other changes only concern the new types.
- Migration `20261219120000_online_payment_checks` (piece 30a) is hand-written: the `captureProblem` column and five CHECKs on Payment. One file, because it adds no enum value. Tests: `payments.constraints.test.ts`.
  - **Built before anything can create an online payment,** so checkout, the webhook and the poll are written against rules that already hold. Unlike 28a it tightens what old rows could contain, so a pre-check counts the rows that would break each rule.
  - **`Payment_captured` works in both directions:** a SUCCEEDED online payment without Razorpay's payment id has no proof, and an id on a payment that isn't marked paid is money we forgot to apply.
  - **`Payment_ending`:** online money really arrived, so it's refunded; an entry the Owner or the app made is reversed.
  - **`Payment_capture_problem`** allows a problem only on a FAILED payment. So whichever path tries again, the database refuses to mark it paid (§3.3).
- Migration `20261219190000_capture_resolution` (piece 34a) is hand-written: `captureResolvedAt` and `captureResolutionNote` on Payment, the audit action `CAPTURE_PROBLEM_RESOLVED`, and `Payment_capture_resolution` (both or neither, and only with a `captureProblem`). One file although it adds an enum value, because no CHECK uses that value. No pre-check: both columns are null on every existing row, which the CHECK accepts.
- Migrations `20261222120000_razorpay_refund_types` and `20261222120100_razorpay_refunds` (piece 38a) are hand-written, in two files for the enum reason (25a): the first adds `RAZORPAY` to `OutgoingPaymentMethod`, `REFUND_RETURN` to the credit types, the three `RAZORPAY_REFUND_*` audit actions and the `RazorpayRefundState` enum; the second the `RazorpayRefund` table and every CHECK above that names them. Tests: `razorpayRefunds.constraints.test.ts`, `payments.constraints.test.ts`, `credit.constraints.test.ts`.
  - **Its own table, not columns on the ledger row.** The ledger rows are append-only; a refund's state changes for days (REQUESTED → PENDING → PROCESSED, or FAILED). So what changes lives beside the books, and the books only ever gain rows.
  - **`Payment_not_refunded` retires REFUNDED,** as `RENT_ADJUSTMENT` was (27a). A refund through Razorpay pays out the lease's credit or deposit; the payment it goes through stays SUCCEEDED and its receipt valid (§5 "Refunds through Razorpay"). Pre-check `SELECT count(*) FROM "Payment" WHERE status = 'REFUNDED'` must be 0: nothing has ever written it.
  - **`RazorpayRefund_state` keeps `processedAt` on a FAILED row:** Razorpay can report "failed" after "processed", and when it said it was sent is history worth keeping. So FAILED decides `failedAt` and `failureReason` but not `processedAt`.
  - **`RazorpayRefund_links`:** a refund comes out of the deposit, out of credit, or (a capture problem) neither; `returnCreditTransactionId` only on a FAILED deposit refund.
  - **`RazorpayRefund_one_capture_refund`** is the only guard a capture problem's refund has, since no ledger row and no balance stands in its way. A refund of credit or deposit is limited by its ledger (27c's caps under the Lease lock), so the index leaves those alone.
  - **What a CHECK can't see, `expectLedgerConsistent` checks after every money test** (`src/test/invoiceHelpers.ts`): every RAZORPAY refund row has its RazorpayRefund for the same amount, and is undone (a REFUND_REVERSAL or a REFUND_RETURN) exactly once when FAILED and never otherwise.
  - **CHECK mutants:** 19, each swapped for a looser (or one stricter) version on a scratch database, the test run, the original restored and the catalog compared: all caught.
- Migration `20261227120000_email_queue` (group E) is hand-written: `attempts`, `nextAttemptAt`, `toEmail` and `data` on NotificationLog, `newEmail` on AuthToken, new enum values and two CHECKs. One file although it adds enum values, because the CHECKs compare them as text (`"type"::text = …`). Tests: `notifications.constraints.test.ts`.
  - **`NotificationLog_state`:** SENT ⇔ it has a time; FAILED or SKIPPED says why. **`AuthToken_new_email`:** a link has a new address exactly when it confirms one.
- Migration `20261227150000_maintenance_and_expenses` (group F) is hand-written: `leaseId` and `requestId` on MaintenanceRequest, `requestId` on Expense, and five CHECKs. Nothing had written these tables before. Tests: `maintenance.constraints.test.ts`.
  - **`MaintenanceRequest_state`:** each status has its time and only its own, so a reopened request has no `resolvedAt`. **`MaintenanceRequest_household`:** a household's request has a flat, and a tenant's has a household.
  - **`MaintenanceEvent_kind`:** a comment has words and moves nothing; only SYSTEM has no user. **`Expense_void`:** void ⇔ a reason. **`Expense_place`:** a flat's expense names its building too, so a report per building needs no join.
- Migration `20261227180000_documents_and_agreements` (group G) is hand-written: the `LeaseAgreement` table and three CHECKs on Document. Nothing had written Document before. Tests: `documents.constraints.test.ts`, which tries every category on every parent and compares the database's answer with `placeProblems`, so the two can't drift apart.
- Migration `20261227210000_analytics_and_open_items` (group H) is hand-written: `requestId` on Invoice, `cancelReason` on Lease, and who dealt with a WebhookEvent, when and with what note. All new and empty, so no old row can break a CHECK. Tests: `credit.constraints.test.ts`, `invoices.requestId.routes.test.ts`, `leases.moveOutDate.routes.test.ts`, `webhookEvents.routes.test.ts`.
  - **`Invoice_request_id`:** only a CHARGE has one. **`Lease_cancel_reason`:** only a cancelled lease has one. **`WebhookEvent_resolved`:** when, by whom and the note come together, and only on an event with an error.
  - **`CreditTransaction_links` is looser in one place:** a credit note may have a request id. It isn't required, because the app writes credit notes too (at move-out), and nobody pressed a button for those.
- **Use `migrate diff` for this check.** `migrate dev --create-only --name x` *always* writes a migration file, even an empty one, so an empty file is not a sign of drift.

### 2.6 Roommates (LeaseTenant)

A lease has a **roster**: one `PRIMARY` tenant and zero or more `CO_TENANT`s. The roster can be edited only while the lease is DRAFT. It's frozen at activation, just like rent and dates, because it's part of the contract and the agreement PDF lists everyone.

What PRIMARY means: the contact of record. They're named first in "Bill to" and are the default payee for refunds. That's the only difference: **co-tenants have the same portal access and the same liability.**

| Area | Effect |
|---|---|
| **Invoices** | Still one invoice per lease per period, for the **full** rent, billed to the lease. All members are jointly liable, which is the standard clause in Indian rental agreements. Splitting rent per person is not modelled; roommates settle shares among themselves. |
| **Payments** | Any member can pay any amount up to the available balance. `Payment.paidByTenantId` records who, and the receipt names the payer. Roommates can pay their shares at the same time: the reservation rule (§2.7) stops them overpaying together. Owner-recorded offline payments ask which member paid (default: primary). |
| **Reminders** | Sent to every member of the lease. `dedupeKey` includes the recipient (`INVOICE:<id>:PAYMENT_DUE_TODAY:<userId>`). |
| **Deposit and credit** | Belong to the lease. Refunds can be split across members: each REFUND row records `payeeTenantId`. |
| **Maintenance** | Any member of the live lease can raise a request. All members see and can act on the household's requests (confirm, reopen, withdraw, comment), because it's a shared home. A request belongs to the **household**, not the flat: a renewal carries it on, and the flat's next tenants never see it (§5 "Maintenance"). |
| **Documents** | Lease documents (`leaseId`, `visibleToTenant`) are visible to all members. Personal documents (`tenantId`, e.g. an ID proof) are visible only to that tenant. |
| **Invites and archival** | Each member is a separate User with their own invite. The tenant archival guard checks every lease they're a member of. |
| **Roommate changes** | Adding or removing someone mid-term is a renewal with a new roster. The deposit and credit are transferred to the new lease. |

**Portal access and `/me` routes.** Ownership checks change from "row.tenantId = me" to "**the row's lease has me on its roster**". Every `/me` service builds its query from one helper:

```ts
// The Prisma filter "leases the logged-in tenant is on and may see" (myLeases.service.ts, piece 17).
export function myLeaseWhere(tenantId: string): Prisma.LeaseWhereInput {
  return {
    tenants: { some: { tenantId } },
    status: { in: [...TENANT_VISIBLE_LEASE_STATUSES] }, // ACTIVE, NOTICE, ENDED
  };
}

// e.g. GET /me/invoices/:id (myInvoices.service.ts, piece 33)
prisma.invoice.findFirst({ where: { AND: [{ id }, { lease: myLeaseWhere(tenantId) }] } });
```

- A lookup by ID that fails the membership filter returns **404, not 403**, so a tenant can't even confirm another lease's invoice exists.
- Members of an ENDED lease keep read-only access to its history (invoices, receipts, deposit settlement).
- Write actions such as pay, raise request or reopen additionally require the lease to be live, where that matters.
- `tenantId` is still never read from the request. `requireActiveTenant` finds it from the verified access token's user id (`Tenant.userId`, unique) and `getTenantId(req)` reads it.

### 2.7 Overpayments and lease credit

**The rules**
1. **Online payments can't exceed the remaining balance.**
2. **Offline excess becomes lease credit**, which is applied to the lease's next unpaid invoice.

Invariant (CHECK): `0 ≤ Invoice.paidPaise ≤ Invoice.totalPaise`. An invoice can never be overpaid. Excess money always ends up in the credit ledger instead.

**Online payments: reservation under a row lock**
```
available = totalPaise − paidPaise − reservedPaise
reservedPaise = Σ amountPaise of PENDING RAZORPAY payments on this invoice
```
- `POST /me/invoices/:id/pay` (**built, piece 35a**, §5 "Checkout") inserts its payment in a transaction that takes the payer's Tenant, then the **Lease `FOR UPDATE`**, like every money path (§1 Lock order), not the invoice row on its own: a lock on just the invoice could make an issue wait while it holds the Counter. It requires at least ₹1, at most what's available, and no rest of 1 to 99 paise, otherwise 400 at `amountPaise`.
- **The payer's own PENDING payment on the invoice isn't counted against them.** The check that `pay` makes three times (before anything, after settling an earlier order, and under the lock) leaves it out, and so do the portal's `availablePaise` and `canPay`. Both use `pendingOfOthers`, so the page can't offer an amount that `pay` refuses. It's safe because `pay` never adds a second order beside it: it reuses it, replaces it or refuses. The Owner's `availablePaise`, lease credit and offline payments still count every PENDING payment.
- **How long an order lasts:** `expiresAt` is the order's creation + 30 minutes (`CHECKOUT_MINUTES`), `timeoutSeconds` is the seconds until `expiresAt`, and "minutes left" below is the time until `expiresAt`. The poll starts releasing at the same 30 minutes.
- Two roommates (or two browser tabs) paying at once are serialised by the lock. The second one sees the first one's reservation.
- A reservation ends when its payment SUCCEEDS (the amount becomes `paidPaise`) or FAILS (the poll, the Owner's check, or the same tenant's next checkout).
- **If the same tenant starts checkout again,** Razorpay is asked about their earlier order first. Paid already: 409 `PAYMENT_ARRIVED`, nothing new starts. Not paid: the same amount with at least 10 minutes left gets the same order back (an order can be paid only once, so this can't charge twice); otherwise it's released and a new one is made. Approved by the bank but not collected: another amount has to wait, 409 `PAYMENT_IN_PROGRESS`. A tenant has at most one PENDING payment per invoice.
- **Razorpay can't cancel an order,** so a released one can still be paid in a window that's open. That's a late capture: the invoice takes what's free, the rest becomes credit. If the new order is then never paid, its release hands that credit to the invoice (both cases in `payments.story.test.ts`, piece 35b). The UI closes the old window before it opens a new one.

**Offline payments (Owner-recorded)** can be any amount:
- `appliedPaise = min(amount, available)` goes to the invoice.
- The remainder is a `CreditTransaction OVERPAYMENT (+)` linked to the payment, and `applyLeaseCredit` then spends it on the lease's other unpaid invoices.
- **A PAID invoice takes a payment too:** all of it becomes credit. Rent handed over on 28 November, before December's invoice exists, can still be recorded. Only VOID is refused.

**The one online path to credit.** A capture can arrive for an order we already marked FAILED (late webhook), after someone else has paid the balance. We can't refuse money Razorpay has already captured, so the excess becomes OVERPAYMENT credit and the Owner is alerted. Preventing this completely would need Razorpay's authorise-then-capture mode (see trade-offs).

**Applying credit.** `applyLeaseCredit(leaseId)` runs in the same transaction whenever credit is created **or** an invoice is issued for the lease.
- Credit goes to the lease's oldest unpaid invoice first (by due date, then creation). If there's none, it waits for the next one issued. **A credit note's credit goes to its own invoice before any other.**
- `available = total − paid − pending Razorpay amounts`, so credit never takes the place of a payment in progress.
- **A DEPOSIT invoice whose deposit is no longer PENDING or HELD is skipped, not refused** (piece 26b). `payInvoice` still throws on one, for a caller that forgot. `end` closes the unpaid deposit invoice, so none should be found; the skip stops one bad row from blocking every credit note and charge on that lease.
- **DEPOSIT invoices are paid in their turn, like any other** (since piece 25b; skipped before it). One transfer for the deposit and the first rent pays both, whichever invoice it was recorded on. The money is also written to the deposit ledger as a COLLECTION, because credit and the Owner's payments go through the same step, `payInvoice` (§5 Payments).
- Each application creates a `Payment(method CREDIT, amount = applied = min(credit, available))` and a `CreditTransaction APPLIED (−)`.
- Typical case: ₹2,000 extra cash paid in October appears as "₹2,000 paid by credit" on November's invoice the moment it's issued.

**Credit notes.** Because invoices are immutable, a reduction is a `CREDIT_NOTE (+)` with the invoice and a reason, followed by `applyLeaseCredit`. Built in piece 24 for the Owner; `end` issues one for billed days after the last day (piece 26b), through the same `writeCreditNote`.
- **Example:** a move-out on 10 October is recorded after the full ₹31,000 October invoice was issued. A credit note of ₹21,000 (21 of 31 days) is created.
- If the invoice was unpaid, the credit lands straight back on it, leaving ₹10,000 due.
- If it was already paid, the ₹21,000 sits as credit and is refunded at settlement.

**Settlement at move-out: credit and deposit are settled together, in one ledger.** Inside the `end` transaction, in this order (built in piece 26b; the deposit actions come in piece 27):
1. **Credit notes** for billed days after the last day, then **invoices** for days lived but not billed (§5 "Ending a lease").
2. **`applyLeaseCredit`**: credit first pays the lease's unpaid invoices, the deposit invoice included, because its deposit is still PENDING or HELD.
3. **The deposit invoice is CLOSED** if any of it is still unpaid.
4. **Deposit → IN_SETTLEMENT, and the sweep:** any remaining credit moves into the deposit ledger. That's `CreditTransaction SETTLEMENT_TRANSFER (−x)` and `DepositTransaction CREDIT_TRANSFER (+x)`, written in the same transaction (`sweepCredit`), so the lease credit balance becomes 0.
   - If the lease has no Deposit row (`depositPaise = 0`) but has credit to settle, a Deposit is created directly in `IN_SETTLEMENT`, with no invoice.
   - If the deposit has ₹0 and there's no credit, it goes straight to SETTLED: there's nothing to settle, and the tenants can be archived at once.
5. From here the Owner settles **one** balance (deposit + unused credit) with the deposit actions:
   - `DEDUCTION` pays an unpaid invoice of the lease, through a DEPOSIT_ADJUSTMENT payment: rent, or damages and cleaning, which are raised as a `CHARGE` first. Nothing is kept without an invoice that says what it was for.
   - `REFUND` returns the rest, and can be split across roommates.
   - `settle` requires the balance to be 0.

The tenant sees a single statement, for example: "Deposit ₹60,000 + unused credit ₹2,000 − repainting ₹4,000 → refunded ₹58,000".

- **Credit that appears later** (a credit note, an overpayment, a late capture) while the deposit is IN_SETTLEMENT is swept in the same way, immediately (piece 26c). It sits at the end of `applyLeaseCredit`, so no caller can forget it: the credit first pays what the lease owes, and the rest joins the deposit. The exception is the same as for applying credit: reversing a CREDIT payment leaves its credit waiting (below). The next credit event, or piece 27's settlement, sweeps it.
- **An ended lease with no Deposit row behaves like a SETTLED one** (piece 26c): later credit stays on the lease, and no Deposit is created after the end. A finished settlement isn't reopened either.
- **Credit that appears after the deposit is SETTLED** (rare) is refunded straight from the credit ledger (`REFUND`, `POST /leases/:id/credit/refunds`).
- **Damages that exceed deposit + credit:** the deposit pays what it can of the damages' `CHARGE`; the rest of that invoice stays owed. Deductions can't take the balance below 0 (CHECK).
- **Corrections while the deposit is IN_SETTLEMENT (piece 27d)**, both through `POST /payments/:id/reverse`:
  - *A wrong deposit payment* (₹60,000 recorded, ₹50,000 received): reversing it writes `REVERSAL −60,000` and the DEPOSIT invoice becomes **CLOSED** with its `paidPaise` lowered, not owed again: nobody collects a deposit after the lease has ended. One already CLOSED by `end` keeps its `closedAt`. The deposit stays IN_SETTLEMENT. The money really received is then recorded on any rent or charge invoice of the lease (a PAID one takes none of it), so it becomes credit and is swept in.
  - *A swept overpayment:* reversing takes the swept part back: `CREDIT_RETURN −x` from the deposit, `SETTLEMENT_RETURN +x` to the credit, then the usual credit `REVERSAL`. Undoing the sweep isn't a silent cascade: the sweep was automatic too, and nobody chose it.
  - Both need the money still in the deposit. If it paid invoices or was refunded: 409 `DEPOSIT_SPENT`, naming deductions and refunds newest first until the gap is covered (undone ones never). Once SETTLED both are refused, and the message says the settlement is final.
- **A wrong deposit payment found after a refund really went out** (piece 27d). ₹60,000 was recorded but ₹50,000 received; ₹14,000 was deducted and ₹46,000 refunded, so the tenants got ₹10,000 too much.
  - Reversing the payment needs its ₹60,000 to be in the deposit, and it isn't: 409 `DEPOSIT_SPENT`. The refund may be reversed **only if it was entered wrongly or bounced**. Reversing one that really went out would make the ledger deny money that left.
  - *The way out:* keep the records and raise a `CHARGE` of ₹10,000 whose description says why. The debt is visible, it blocks archiving, and the deposit can settle at ₹0.
  - *Cost:* the books keep saying ₹60,000 was received, so money received stays ₹10,000 too high and the charge counts as income. The charge's description is the explanation.
  - *Exact instead, if the tenants pay it back while the deposit is still IN_SETTLEMENT and no charge was raised:* record the true ₹50,000 and the ₹10,000 returned on a paid invoice of the lease. Both become credit and are swept, the deposit holds ₹60,000, and the wrong payment can be reversed.
- **On renewal**, nothing is settled. Credit moves to the new lease with `TRANSFER_OUT`/`TRANSFER_IN`, as the deposit does (piece 28b).
  - *Credit that appears on the old lease afterwards* (a credit note or an overpayment on one of its invoices) stays there: it pays the old lease's unpaid invoices, and what's left is refunded from the credit ledger (27c), since the old deposit is SETTLED. Credit never crosses leases.
  - *The old lease's debts* stay its own, but the renewal's final settlement covers them: its deposit can be deducted for any unpaid invoice of the chain (piece 28c, §5 Deposits "After a renewal").
  - *Reversing money that moved* is refused with a message that names the renewal and points at a charge on it: an overpayment whose credit moved (`CREDIT_SPENT`), and a payment into the old deposit (`INVALID_STATUS`). The transfer can't be undone, and the renewal is where the tenants owe it now.
- **Reversing a deposit payment on a live lease after the deposit was changed (piece 28e)** never reaches a CHECK. Before anything is written:
  - *Its invoice is VOID:* a VOID invoice never has money on it (`Invoice_void`), so a payment on it was already reversed: 409 "RCPT-… is already reversed.", as for any REVERSED payment.
  - *Its invoice was CLOSED by the change* (part-paid when the amount changed; the deposit is PENDING or HELD): 409 `INVALID_STATUS`, "INV-2026-000001 was closed on 2026-11-20, when the deposit was changed, so its payments can't be reversed: the new amount was billed from what they had paid. If RCPT-2026-000001 never arrived, raise a charge for it." Reopening it would bill a deposit amount that no longer applies. The message names the day (`closedAt`), not the new amount: the invoice doesn't store which change closed it, and the lease's current amount may be a later change's. The payment no longer lists `REVERSE`.
  - *Part of its money was released to credit* (the amount was lowered): the deposit no longer holds what the payment put in. 409 `DEPOSIT_SPENT` naming the release: "₹10,000 of what RCPT-2026-000001 put into the deposit was released to credit when the deposit was lowered to ₹50,000, so this payment can't be reversed. If it never arrived, raise a charge for it." The amount is the deposit's balance right after the `RELEASE` row, which a release always leaves at the new amount. This is 27d's `depositSpent` check (the deposit must still hold the applied amount), now run on a PENDING or HELD deposit too and naming releases. On a live lease a release is the only way money leaves the deposit, so it's the only cause there.
  - *A payment the deposit still covers can be reversed:* ₹30,000 + ₹30,000 paid, lowered to ₹50,000 (₹10,000 released): reversing either ₹30,000 leaves ₹20,000 held and ₹30,000 owed on the invoice, which adds up to the ₹50,000 required. The test helper checks that sum on every live lease with a deposit ("held + still billed = required").
  - *After the lease has ended,* a release among the rows that took the money out gives the same refusal, even beside deductions or refunds: undoing those wouldn't bring the released part back.

*Why sweep into the deposit instead of settling two balances side by side?* One balance, one set of deduction and refund actions, one statement for the tenant, and one "settled" condition. **Cost:** a Deposit row may exist for a lease that never had a deposit, and the deposit ledger now holds money that wasn't originally a deposit. The `CREDIT_TRANSFER` type keeps that visible.

**Reversing an offline payment that created credit** requires that credit to still be unspent (CHECK `creditBalancePaise ≥ 0`). If it has already been applied, the API returns 409 `CREDIT_SPENT` listing the CREDIT payments to reverse first. This is deliberate: no silent cascade through someone's history. **If it was swept into the deposit (piece 26c)** and the deposit is still IN_SETTLEMENT, the reversal takes that part back itself (piece 27d, above); `CREDIT_SPENT` names only what paid invoices, and says the swept part will follow. Once SETTLED the message says the settlement is final. A sweep empties the lease's credit, so only what paid invoices between this payment and the first sweep after it can be this payment's credit; whatever those don't explain is what was swept.

**Reversing a CREDIT payment leaves its credit waiting (piece 25c).** This is the one exception to "credit is never left beside an invoice it could pay". Applying it at once would pay the same invoice back, so the reversal would do nothing, and the Owner could never free the credit to reverse the payment it came from. An *offline* reversal does run `applyLeaseCredit`: the invoice is owed again and waiting credit may pay it.
- **The waiting credit isn't pinned.** The next event that applies credit uses it, oldest unpaid invoice first, and that can be **the same invoice again**: any invoice issued on the lease (the hourly job billing a month included), a credit note, an overpayment or another offline reversal. A run of the job that issues nothing leaves it alone.
- So an Owner who frees credit in order to reverse its source should do both in one sitting. If a bill is issued in between, `CREDIT_SPENT` simply names the new CREDIT payment. Nothing is lost, and the ledger shows each step.

**Trade-offs**

| Choice | Alternative | Why this way |
|---|---|---|
| Keep excess as credit | Refund every excess immediately | Matches what tenants expect ("take it off next month"). No outbound bank transfer for every small mistake. **Cost:** a second balance to settle at lease end. |
| An explicit **ledger** (typed, reasoned, append-only rows) | "Unallocated payments": a `PaymentAllocation(payment, invoice, amount)` table, with credit derived as payments − allocations | The allocation model is the textbook accounts-receivable design and lets one payment spread across many invoices. But credit is *implicit* there, which makes it harder to audit and explain. With a ledger, every credit movement is a row with a type and reason. **Cost:** cached balance and ledger must be kept consistent (same transaction plus CHECK). |
| Credit scoped to the **lease** | Credit scoped to the tenant (person) | With roommates, extra money pays the shared invoice. A tenant on two leases would make "next invoice" ambiguous. Who paid is still recorded on Payment. **Cost:** a roommate's personal overpayment benefits the whole lease until it's refunded. |
| Credit application is a **Payment row** (method CREDIT) | Apply credit by changing invoice fields directly | `paidPaise = Σ appliedPaise` stays a single rule, and the invoice page lists everything that reduced the balance. **Cost:** reports must exclude internal methods from "cash collected". |
| **Reservation** with a row lock | Razorpay authorise-then-capture: capture only if the balance still allows, otherwise release | Reservation needs no extra Razorpay calls in the webhook path and handles the common race (two roommates or tabs). **Cost:** an abandoned checkout holds its reservation until it's superseded or expires, plus the rare late-capture credit case. Authorise-then-capture would close that gap, at the price of capture API calls, authorisation expiry handling and more states. |
| Separate `DepositTransaction` and `CreditTransaction` tables | One generic `LedgerEntry` table with an `account` column | Separate tables give simpler CHECKs, clearer enums and obvious queries. **Cost:** some duplicated service code (shared via a small helper). |

### 2.8 Invoice lines

Every invoice has one or more `InvoiceLine`s. `totalPaise` is their sum, fixed at issue.

| Invoice | Lines |
|---|---|
| Full month of rent | `RENT +31,000` "Rent — October 2026" |
| Partial month (move-in 12 Oct) | `RENT +31,000` and `PRORATION_ADJUSTMENT −11,000` "Moved in 12 Oct: 20 of 31 days billed" → total 20,000 |
| Deposit | `DEPOSIT +60,000` "Security deposit" (or "Deposit top-up" on renewal) |
| Supplementary charge | `OTHER` / `UTILITY` lines entered by the Owner (`CHARGE` invoice) |
| Future: utilities | `UTILITY` lines added to the monthly RENT invoice (e.g. "Electricity: 120 units × ₹8"). Only the model exists; there's no meter-reading feature yet. |

The proration adjustment is calculated as `prorated − rent`, where `prorated = round(rent × daysBilled ÷ daysInMonth)`. The total therefore equals the Rule 2 formula exactly, with no second rounding step. Showing the full rent plus a visible deduction is also easier for a tenant to check than a single odd number.

---

## 3. State machines

Conventions for all five machines:
- Each transition is a **named service function** (`activateLease`, `voidInvoice`, …) with its own API endpoint. There's no generic `PATCH {status}`.
- Each function checks the current state with a conditional update, `UPDATE … WHERE id = $1 AND status = 'EXPECTED'`. If 0 rows change, someone else moved the record first, and the API returns 409 Conflict. **Equivalent, and used by the lease edits (piece 14):** lock the row `FOR UPDATE`, then check its status. Nobody can change the status between that read and our write, and one read also tells 404 apart from a wrong status, so the message can name the current status (409 `INVALID_STATUS`).
- Side effects that touch the database (invoices, ledger rows, audit) run in the **same transaction**. Emails are **queued** in it too and sent afterwards by the worker (§4.3). Cache invalidation runs **after commit**.

### 3.1 Lease

```mermaid
stateDiagram-v2
  [*] --> DRAFT: Owner creates
  DRAFT --> ACTIVE: Owner activates
  DRAFT --> CANCELLED: Owner cancels
  ACTIVE --> NOTICE: notice recorded
  NOTICE --> ACTIVE: notice withdrawn
  ACTIVE --> ENDED: move-out / renewal activated / backed out
  NOTICE --> ENDED: move-out / renewal activated / backed out
  ENDED --> [*]
  CANCELLED --> [*]
```

**Build status:** creating a DRAFT is built (piece 13); editing the terms, replacing the roster and cancelling are built (piece 14); recording and withdrawing notice are built (piece 15); renewal drafts are built (piece 16); activate is built (piece 22), except for renewal drafts; **end (move-out) is built (piece 26b)**. **Renewal activation comes in piece 28.**

| From → To | Trigger | Guards | Side effects |
|---|---|---|---|
| — → DRAFT | Owner `POST /leases` (with roster) or `POST /leases/:id/renew` (copies the roster and terms of an ACTIVE or NOTICE lease) | Flat and all tenants not archived. `endDate ≥ startDate`. Renew: the source is ACTIVE or NOTICE and has no renewal that isn't CANCELLED (409 `ALREADY_RENEWED`); a renewal's start stays after the source's start. | Audit LEASE_CREATED (a renewal's `after` includes `previousLeaseId`) |
| DRAFT → DRAFT | Owner edits terms or roster | Only in DRAFT | Audit LEASE_UPDATED |
| DRAFT → ACTIVE | Owner `activate` (piece 22; renewal drafts since piece 28b) | Exactly one PRIMARY. No other live lease on the flat (service check under the Flat lock; partial unique index as backstop). No tenant archived, flat not archived. `endDate ≥ today` (409 `TERM_ENDED`). | If `depositPaise > 0`: Deposit (PENDING) and a DEPOSIT invoice. The current month's RENT invoice (prorated) if the lease starts this month or started earlier (D1); a later start is billed by the job. Invites to members without a password, after the commit. The agreement's text is frozen in the same transaction (group G). **If it's a renewal** (piece 28b): only from the 1st of the month of the old lease's last day (409 `RENEWAL_NOT_DUE`), and only while the old lease is live. The previous lease goes to ENDED/RENEWED (`moveOutDate = startDate − 1`) first, its rent settled to that day as `end` does; its deposit and credit move TRANSFER_OUT → TRANSFER_IN. What the renewal requires beyond what moved is billed as a top-up DEPOSIT invoice; what moved beyond it becomes the renewal's credit (§5 "Activating a renewal"). Audit LEASE_ENDED on the old lease, LEASE_ACTIVATED on the renewal. |
| DRAFT → CANCELLED | Owner `cancel`, with a reason if they like (group H) | Only in DRAFT | `cancelReason`. Audit LEASE_CANCELLED. No financial effects. |
| ACTIVE → NOTICE | Owner `notice` with `moveOutDate` | `moveOutDate ≥ today` (the Owner's today; leaving today is allowed) and `≥ startDate`. No rule against `endDate`: before it is an early exit, after it a holdover ending. Warn (don't block) if shorter than `noticePeriodDays`. | Billing will stop at `moveOutDate`. Audit LEASE_NOTICE_RECORDED. |
| NOTICE → NOTICE | Owner `move-out-date` with another day (group H) | Not past the noticed day (409 `MOVE_OUT_PASSED`); the new day ≥ today and ≥ `startDate`, and not the same one | Another `moveOutDate`. Warnings: §5 "Changing the move-out date". Audit LEASE_NOTICE_RECORDED. |
| NOTICE → ACTIVE | Owner `withdraw-notice` | Not past `moveOutDate`: allowed while `today ≤ moveOutDate` (the move-out day itself included), else 409 `MOVE_OUT_PASSED` | Clear `moveOutDate`. Warning `MONTH_BILLED_SHORT` if this month was billed only to the noticed day. Audit LEASE_NOTICE_WITHDRAWN. |
| ACTIVE/NOTICE → ENDED (MOVED_OUT) | Owner `end` with the actual last day. **Built (piece 26b)** | `startDate ≤ moveOutDate ≤ today`, both included. No notice needed, and any day before or after the noticed one. No renewal draft waiting (409 `RENEWAL_DRAFT_EXISTS`). | `moveOutDate` (last billable day), `endedAt` (when it was recorded), `endReason`, `endNote`. The rent is brought to the days lived: **credit notes** for days billed after the last day, invoices for days lived but not billed (§5 "Ending a lease"). Credit pays what's owed, an unpaid deposit invoice is CLOSED, the rest of the credit is swept and the deposit starts its settlement (§2.7). The flat becomes vacant (derived). Members keep **read-only** portal access. Audit LEASE_ENDED. **No undo:** the flat may be let again within minutes. |
| ACTIVE/NOTICE → ENDED (BACKED_OUT) | Owner `back-out`, no last day sent. **Built (piece 28d)** | `today ≤ startDate` (the start day included; later, 409 `INVALID_STATUS` "They have lived here since 2026-12-01. End the lease with their last day instead."). No renewal draft waiting (409 `RENEWAL_DRAFT_EXISTS`). A renewal ACTIVE before its start qualifies too. | As `end`, with `moveOutDate` = the day before the start (CHECKs `Lease_dates` and `Lease_backed_out`) and `endReason` BACKED_OUT: no day lived, so every RENT invoice is credited in full and nothing is billed (§5 "Backing out before the start"). Audit LEASE_ENDED. |
| ACTIVE/NOTICE → ENDED (RENEWED) | Activating its renewal. **Built (piece 28b)** | The renewal draft passes activation's checks (above). | `moveOutDate` = the day before the renewal starts (replacing a notice date), `endedAt`, `endReason` RENEWED, `endNote` "Renewed: the renewal starts on …". Rent settled to that day exactly as by `end`; the deposit is SETTLED by its TRANSFER_OUT and leftover credit moves too (§3.4). Written in the same transaction as the renewal's activation, and **before** it, so the flat never has two live leases. |
| ACTIVE/NOTICE → ENDED (RENEWED) | System, inside the renewal's `activate` | — | As above, but the deposit and credit are transferred instead of settled. |

Not automatic: passing `endDate` does nothing (the lease becomes a holdover, still billed monthly). The Owner gets a LEASE_EXPIRING email at `endDate − 30`. Passing `moveOutDate` also doesn't auto-end the lease, because move-out needs a human (keys, inspection, deposit). The Owner is reminded instead, and `GET /leases?needsEnding=true` lists them.

### 3.2 Invoice

```mermaid
stateDiagram-v2
  [*] --> ISSUED: cron / activation / manual
  ISSUED --> PARTIALLY_PAID: payment, 0 < paid < total
  ISSUED --> PAID: payment, paid = total
  PARTIALLY_PAID --> PAID: payment, paid = total
  PAID --> PARTIALLY_PAID: payment reversed/refunded
  PAID --> ISSUED: payment reversed/refunded (paid = 0)
  PARTIALLY_PAID --> ISSUED: payment reversed/refunded (paid = 0)
  ISSUED --> VOID: Owner voids (paid = 0, nothing pending)
  ISSUED --> VOID: deposit changed, nothing paid (DEPOSIT)
  ISSUED --> CLOSED: lease ended or renewed (DEPOSIT only)
  PARTIALLY_PAID --> CLOSED: lease ended or renewed, or deposit changed (DEPOSIT only)
  VOID --> [*]
  CLOSED --> [*]
```

| From → To | Trigger | Guards / notes |
|---|---|---|
| — → ISSUED (RENT) | Billing cron, lease activation, or Owner "generate for month". All three call the same idempotent `ensureRentInvoice(tx, lease, monthStart, ctx)` (piece 21) while holding the Lease `FOR UPDATE`. | Outcomes: `CREATED`, `EXISTS` (any status: a VOID one means the month was waived, D10) or `NOT_BILLABLE` with its reason. The existing invoice is looked up by the month's range, so a month that computes differently later (a notice after it was billed in full) still counts as billed; the difference is a credit note at move-out (`end`). Two calls at once queue on the Lease lock, so the second finds the first's invoice; the unique `(leaseId, type, periodStart)` is only the backstop (its P2002 isn't mapped: with the lock it can't happen). Lines and total are fixed. Number allocated from Counter. Then `applyLeaseCredit` (piece 24). INVOICE_ISSUED email queued to every member (Phase 5). |
| — → ISSUED (DEPOSIT / CHARGE) | Lease activation or renewal top-up / Owner `POST /invoices` | Same numbering, lines and credit application. |
| ISSUED ↔ PARTIALLY_PAID ↔ PAID | Any change to its payments | Status is recomputed from `paidPaise` vs `totalPaise`, never set by hand. |
| *(credit note)* | Owner `POST /invoices/:id/credit-notes {amountPaise, reason}`, or system on move-out | Not a state change: it creates credit, which `applyLeaseCredit` may apply back to this invoice. Any status but VOID; not DEPOSIT invoices. Amount ≤ `totalPaise` minus earlier credit notes on the same invoice. Audit CREDIT_NOTE_ISSUED. **Built (piece 24).** |
| ISSUED → VOID | Owner `void` with reason | Only when `paidPaise = 0`, there are no PENDING payments and no credit note has been issued on it (409 `VOID_BLOCKED`); not DEPOSIT invoices. Otherwise, issue a credit note. Voiding RENT waives the month (D10): a wrong amount needs a credit note, not a void. Terminal. Audit INVOICE_VOIDED. **Built (piece 24).** A DEPOSIT invoice with nothing paid is voided only by a deposit change (piece 28e), with the change's reason; audited in its LEASE_UPDATED row. |
| ISSUED / PARTIALLY_PAID → CLOSED | `end`, on the lease's unpaid DEPOSIT invoice. **Built (piece 26b)**; renewal activation, on the old lease's (piece 28b); a deposit change, on a part-paid one (piece 28e) | The deposit stops being collected. `paidPaise` stays, `closedAt` is set. Owes nothing (`balancePaise` 0), takes no payment (409 `INVALID_STATUS`), no actions. Terminal. In the LEASE_ENDED audit row. |
| *(overdue)* | Derived, not a state | `status IN (ISSUED, PARTIALLY_PAID) AND dueDate < today(IST)` |

### 3.3 Payment

```mermaid
stateDiagram-v2
  [*] --> PENDING: member starts Razorpay checkout
  [*] --> SUCCEEDED: Owner records offline / CREDIT / DEPOSIT_ADJUSTMENT
  PENDING --> SUCCEEDED: captured (webhook / poll / Owner's check / verify)
  PENDING --> FAILED: expired after 30 min or superseded
  FAILED --> SUCCEEDED: late capture arrives
  SUCCEEDED --> REVERSED: Owner reverses offline/internal entry
```

| From → To | Trigger | Notes |
|---|---|---|
| — → PENDING | Lease member `POST /me/invoices/:id/pay {amountPaise, confirmNeedsCheck?}`. **Built (piece 35a)** | Creates the Razorpay order first, with no transaction open, then under the locks checks `amount ≤ available` (§2.7) and stores the payment with `razorpayOrderId` and `paidByTenantId`. The amount counts as reserved. No audit row: no money has moved. |
| PENDING → SUCCEEDED | `payment.captured` / `order.paid` webhook, the reconciliation poll, the Owner's check, or the tenant's `verify` after paying | All of them call **one** idempotent function, `applyCapturedPayment(tx, paymentId, capture, actor)`. **The function is built (piece 31b, §5 "Online payments"); the webhook calls it since 32b, the poll and the Owner's check since 34b, a repeated checkout since 35a, `verify` since 35b.** `verify` doesn't apply anything on the signature alone: it proves which order was paid, not how much was taken, so it only lets us ask Razorpay (`syncOrder`). In one transaction it: guards on status, sets `razorpayPaymentId` (unique), sets `appliedPaise = min(amount, available)`, its own reservation left out, assigns the receipt number, increments `invoice.paidPaise`, recomputes the invoice status, writes a deposit COLLECTION if it's a DEPOSIT invoice, and audits PAYMENT_SUCCEEDED. After commit: receipt email and cache invalidation. |
| PENDING (payment.failed webhook) | Razorpay reports a failed attempt | Only records `failureReason`, and only while PENDING. The tenant can retry on the same order, so this is **not** terminal. **Built (piece 32b)** |
| PENDING → FAILED | Reconciliation job (no capture after 30 min; 60 if the bank has approved it or Razorpay doesn't answer), the Owner's check, or superseded by the same tenant's new checkout (35a) | `failPendingPayment` (piece 31b), through `syncOrder` (34b). Releases the reservation, then `applyLeaseCredit`, so credit that had to wait is used at once. Audit PAYMENT_FAILED. |
| FAILED → SUCCEEDED | A capture webhook arrives after we expired the order | **Money received always wins.** `appliedPaise = min(amount, available)`, and 0 on a VOID or CLOSED invoice, which must not be reopened. Any excess → OVERPAYMENT credit and an Owner alert. **Built (piece 31b)**; the alert is `lateCapture` and `creditToRefund` (34a). If the webhook is lost too, the daily re-check finds it (34b). |
| — → SUCCEEDED (offline) | Owner records CASH/UPI_DIRECT/BANK_TRANSFER with `paidOn`, payer, optional `reference`. **Built (piece 25b)** | `appliedPaise = min(amount, available)`. Excess → OVERPAYMENT credit, then `applyLeaseCredit`. `paidAt` stays null: the Owner knows the day, not the moment. Audit PAYMENT_RECORDED_OFFLINE. |
| — → SUCCEEDED (internal) | `applyLeaseCredit` (CREDIT) or a deposit DEDUCTION (DEPOSIT_ADJUSTMENT) | `amount = applied`. No receipt number. |
| ~~SUCCEEDED → REFUNDED~~ | **Retired in piece 38a** (`Payment_not_refunded`) | A refund through Razorpay pays out the lease's credit or deposit, and the payment it goes back through stays SUCCEEDED (§5 "Refunds through Razorpay"). Money still on an invoice is refunded in two steps: a credit note, then a refund of the credit. |
| SUCCEEDED → REVERSED | Owner `reverse` with reason. **Built (piece 25c); DEPOSIT_ADJUSTMENT since piece 27b** | **Offline, CREDIT and DEPOSIT_ADJUSTMENT payments** (409 `NOT_REVERSIBLE` for Razorpay: that money must be refunded). A DEPOSIT_ADJUSTMENT only while its deposit is IN_SETTLEMENT; it writes `DEDUCTION_REVERSAL +x`, so the money is back in the deposit and the invoice is owed again. Invoice recomputed, plus a REVERSAL row in the deposit ledger and a REVERSAL or APPLIED_REVERSAL row in the credit ledger. Blocked (409 `CREDIT_SPENT`) if the credit it created has already been spent. **Since piece 27d, while the deposit is IN_SETTLEMENT:** a deposit collection can be reversed (the DEPOSIT invoice becomes CLOSED, not owed), and swept credit is taken back from the deposit (`CREDIT_RETURN`); 409 `DEPOSIT_SPENT` if the deposit no longer holds it. Terminal: a corrected entry is a new payment. |

**A capture that doesn't match the payment (built in piece 31b; through the webhook since 32b and `syncOrder` since 34b, which a repeated checkout uses since 35a and `verify` since 35b).** `applyCapturedPayment` compares Razorpay's amount, currency (INR) and order id with the stored payment.
- **On a mismatch nothing is applied.** The payment becomes FAILED, which frees the invoice, and `captureProblem` says what differs, with Razorpay's payment id. Audit PAYMENT_FAILED. The webhook still answers 200.
- **No later path applies it either.** The comparison runs on every attempt (webhook, verify, poll, the Owner's check, the daily re-check of FAILED orders), and a payment that already has a `captureProblem` is left as it is, even if a later report does match. `Payment_capture_problem` backs this up in the database.
- **The Owner's way out:** look the payment up in the Razorpay dashboard. If the money belongs to the lease, record it by hand as an offline payment, with Razorpay's payment id as the reference; otherwise refund it in the dashboard. Then **resolve** it (below). The flagged payment stays FAILED, as the history of what happened. Since piece 38c the Owner can instead refund it from the app (`POST /payments/:id/refund-capture-problem`, §5 "Refunds through Razorpay"); a refund Razorpay reports processed resolves it, and resolving by hand is refused (409 `REFUND_IN_PROGRESS`) while that refund is unfinished.
- **Resolving it (piece 34a):** `POST /payments/:id/resolve-capture-problem { note }` stores `captureResolvedAt` and the note (§5). It moves no money and **doesn't clear `captureProblem`**: that flag is what keeps every later report from being applied, and after "I recorded it by hand" applying one would count the money twice. Final, no undo.
- **A second Razorpay payment on an order that's already paid** isn't a mismatch of ours: the answer is `OTHER_CAPTURE` and nothing is written. Razorpay refunds it itself; the webhook stores and logs it (§4.4).

### 3.4 Deposit

```mermaid
stateDiagram-v2
  [*] --> PENDING: lease activated (depositPaise > 0)
  [*] --> IN_SETTLEMENT: moved out, no deposit but credit > 0
  PENDING --> HELD: balance ≥ lease.depositPaise
  HELD --> PENDING: collection reversed, or amount raised (balance < required)
  PENDING --> HELD: amount lowered to what it holds or less (RELEASE of the rest)
  PENDING --> IN_SETTLEMENT: lease ended (moved out)
  HELD --> IN_SETTLEMENT: lease ended (moved out)
  PENDING --> SETTLED: lease ended, nothing paid and no credit
  HELD --> SETTLED: lease renewed (TRANSFER_OUT)
  PENDING --> SETTLED: lease renewed (TRANSFER_OUT)
  IN_SETTLEMENT --> SETTLED: Owner settles (balance = 0)
  SETTLED --> [*]
```

| From → To | Trigger | Ledger rows |
|---|---|---|
| — → PENDING | Lease activation | none (the DEPOSIT invoice is issued) |
| PENDING → HELD | A payment on the DEPOSIT invoice succeeds and the balance reaches the required amount | `COLLECTION +applied` per payment, lease credit included. A part payment stays PENDING: ₹20,000 of ₹60,000 is not HELD (`depositStatusFor`, piece 25b) |
| HELD → PENDING | A collection payment is reversed (piece 25c) or refunded, and the balance drops below the required amount | `REVERSAL −applied`. While IN_SETTLEMENT (piece 27d) the deposit stays IN_SETTLEMENT and the DEPOSIT invoice becomes CLOSED. Refused (409) once SETTLED |
| *(amount changed)* PENDING ↔ HELD | Owner `POST /leases/:id/deposit-amount`. **Built (piece 28e)** | The open DEPOSIT invoice is VOID (nothing paid) or CLOSED. Raised above the balance: a new DEPOSIT invoice for the difference, PENDING. Lowered below it: `RELEASE −(balance − new)`, with `DEPOSIT_RELEASE +` on the lease's credit, HELD. Status by `depositStatusFor(balance, new)`. A lease activated with no deposit gets its Deposit row here (— → PENDING) |
| PENDING/HELD → IN_SETTLEMENT | Lease ENDED (MOVED_OUT). **Built (piece 26b)** | `CREDIT_TRANSFER +x` if the lease had unused credit |
| PENDING → SETTLED | Lease ENDED with ₹0 in the deposit and no credit (piece 26b) | none |
| — → IN_SETTLEMENT | Lease ENDED with no Deposit row but credit > 0 (piece 26b) | `CREDIT_TRANSFER +x` |
| *(within IN_SETTLEMENT)* | Owner records deductions and refunds, or undoes one | `DEDUCTION −x` (with a DEPOSIT_ADJUSTMENT payment on the unpaid invoice). `REFUND −x` (number, payee member, method, UTR; may be split across roommates). `DEDUCTION_REVERSAL +x`, `REFUND_REVERSAL +x`. Corrections (piece 27d): `REVERSAL −x` for a wrong deposit payment, `CREDIT_RETURN −x` for swept credit whose payment is reversed. The balance can never go below 0 (CHECK). **Deductions and their undo built in piece 27b; refunds and their undo in 27c; corrections in 27d.** |
| IN_SETTLEMENT → SETTLED | Owner `settle`. **Built (piece 27b)** | Waiting credit is applied (and any rest swept) first; then only when balance = 0, else 409 `DEPOSIT_NOT_EMPTY`. Unpaid invoices don't block it (warning `UNPAID_INVOICES`). Terminal. Audit DEPOSIT_SETTLED. |
| PENDING/HELD → SETTLED | Renewal activation. **Built (piece 28b)** | After the old lease's waiting credit has paid what it could of the deposit invoice and the rest of that invoice is CLOSED: `TRANSFER_OUT −balance` here (none at ₹0, outcome NOTHING_HELD; otherwise outcome TRANSFERRED). On the renewal: a new Deposit with `TRANSFER_IN +min(balance, required)`, PENDING or HELD by `depositStatusFor`; anything above the required amount goes to the renewal's credit (`TRANSFER_IN`) |

The outcome (fully refunded, partially refunded, forfeited) is **derived** from the ledger, not stored as a state. Lease credit has no state machine of its own. At move-out it's swept into this ledger, so `SETTLED` means both deposit and credit are fully settled.

### 3.5 MaintenanceRequest

```mermaid
stateDiagram-v2
  [*] --> OPEN: member or Owner raises
  OPEN --> IN_PROGRESS: Owner starts
  OPEN --> RESOLVED: Owner fixes directly
  OPEN --> CANCELLED: member withdraws / Owner rejects
  IN_PROGRESS --> RESOLVED: Owner resolves
  RESOLVED --> CLOSED: member confirms / 7-day auto-close
  RESOLVED --> OPEN: member reopens (≤ 7 days)
  CLOSED --> [*]
  CANCELLED --> [*]
```

| From → To | Actor | Guards / effects |
|---|---|---|
| — → OPEN | Any member of the flat's live lease, or the Owner (any flat or common area that isn't archived) | `buildingId` copied from the flat, `leaseId` from its live lease. The other side is emailed. |
| OPEN → IN_PROGRESS | Owner | Optional `vendorName`, `vendorPhone`, `scheduledFor`. Members notified. |
| OPEN → RESOLVED | Owner | For quick fixes. Resolution note required. |
| OPEN → CANCELLED | Member (withdraw) or Owner (reject) | Reason required when the Owner rejects. Only from OPEN, because work may have started after that. The other side is notified. |
| IN_PROGRESS → RESOLVED | Owner | Resolution note required. `resolvedAt` set. Members notified. |
| RESOLVED → CLOSED | A member confirms; **or** SYSTEM cron when `resolvedAt + 7 days` has passed; **or** Owner closes an Owner-raised request | `closedAt` set. Terminal. The other side is notified, except by the cron: the "resolved" email gave the date. |
| RESOLVED → OPEN | Any member of the flat's live lease, within 7 days of `resolvedAt` | Reason required. `reopenCount++`. Owner notified. |

Every transition and comment writes a MaintenanceEvent (`fromStatus`, `toStatus`, `note`, actor). `maintenance.rules.ts` is the one place that says who may do what; the views send it as `allowedActions`, and every write asks it again under the row lock.

---

## 4. Billing, reminders and background jobs

### 4.1 Rent invoice calculation (Rules 1 & 2)

For lease L and calendar month M:
```
periodStart = max(firstDay(M), L.startDate)
periodEnd   = min(lastDay(M), L.moveOutDate ?? lastDay(M))
if periodStart > periodEnd → no invoice
daysBilled  = periodEnd − periodStart + 1          (inclusive)
daysInMonth = number of days in M                   (28–31)
prorated    = roundHalfUp(L.monthlyRentPaise × daysBilled, daysInMonth)
lines       = [RENT +rent] + (prorated < rent ? [PRORATION_ADJUSTMENT (prorated − rent)] : [])
totalPaise  = prorated
```
- **Built in piece 21:** `rentForMonth(lease, monthStart)` (pure) and `ensureRentInvoice` in `src/modules/invoices/invoices.rent.ts`.
- **Its input is `Pick<Lease, 'startDate' | 'moveOutDate' | 'monthlyRentPaise'>`.** `endDate` is left out on purpose: a lease past its agreed end is a **holdover** and is still billed every month (§3.1), so passing the term end as the last billed day can't be written.
- **Which leases:** ACTIVE and NOTICE (the job, piece 23), plus ENDED for the Owner's generate, up to the move-out month (a month missed before move-out). Not DRAFT or CANCELLED.
- **Which months (D1):** a month is billed only once it has started. Activation (piece 22) bills the current month; the job bills each month on its generation day; the Owner's generate refuses future months (piece 21). That's the reason for D1, not the due date: a first month activated before move-in (e.g. on 10 Dec for a 12 Dec start) is billed now and, by D9, due on 14 Dec, before the tenant moves in. That is advance rent, like the deposit, and it's accepted (piece 22 decision).
- A full month gives `daysBilled = daysInMonth`, so the total is exactly the rent and there's a single line.
- **Rounding is half up, in whole numbers** (`roundHalfUp`): `whole = Math.floor(n ÷ d)`, `remainder = n % d`, then `whole + 1` if `2 × remainder ≥ d`. A half paisa rounds up, as `Math.round` does for positive numbers, but the tie is decided by comparing integers, not by a float landing on .5. It's exact: `rent × 31` (≤ 6.7e10) can exceed Int32 but is far below 2^53, `%` on such integers is exact, and a quotient that isn't whole is at least 1/31 away from an integer, far more than a double's error at that size. The tests check it against a BigInt oracle, sweeping every month of 2026–2028, every move-in day and three rents (Int32 max included).
- The multiplication happens before the division, so rounding happens only once.
- **No billable day:** `BEFORE_START` (the lease starts after M) or `AFTER_MOVE_OUT` (the move-out is before M, or before the start: tenants who backed out, piece 28d; said explicitly, because the day count would otherwise come to 0 and be reported as `NOTHING_DUE`). **`NOTHING_DUE`:** the days round to ₹0 (a rent under 16 paise; an edge, not a real case). No ₹0 invoice is issued.
- **Line text** uses fixed English month names, not `Intl`, so it can't change with Node's ICU: `Rent — December 2026`; `Move-in 12 Dec: 20 of 31 days billed`; `Move-out 10 Dec: 10 of 31 days billed`; `Move-in 12 Dec, move-out 20 Dec: 9 of 31 days billed`.
- **Due date** (`invoiceDueDate`, `invoices.rules.ts`, piece 20), with `offset = invoiceDueDay − invoiceGenerationDay` (4 by default; never negative, a CHECK):
  - **DEPOSIT and CHARGE** (off-cycle): `issueDate + offset`.
  - **RENT** (D9): the later of M's `invoiceDueDay` and `issueDate + offset`. Issued by the job on the generation day, the two are equal (SPEC rule 1's "due on the 5th"). Issued later (a catch-up on the 10th, an activation mid-month, last month generated today), it still gets the full offset, so it's never overdue the day it arrives. SPEC rule 1 is compatible: it doesn't describe a late issue.

### 4.2 Jobs (BullMQ repeatable jobs, times in IST)

| Job | Schedule | What it does | Idempotency |
|---|---|---|---|
| `monthly-billing` on queue `billing` (piece 23, §4.5) | Hourly at :30 (first run of the day 00:30) | If the Owner's today ≥ `invoiceGenerationDay`, call `ensureRentInvoice` for every ACTIVE/NOTICE lease still missing a RENT invoice for the **current month only**, one transaction per lease, a failing lease isolated. Running hourly means a missed run (worker down, restart) is caught up within the hour, any day of the month. Earlier months are generated from the lease page (piece 21). Credit waiting on the lease pays the new invoice (`issueInvoice`, piece 24). | Lease `FOR UPDATE` + `ensureRentInvoice`'s read under it; unique `(leaseId, type, periodStart)` as the backstop |
| `daily-emails` on queue `emails` (group E, §4.3) | Every 10 min, and when the worker starts | From 09:00 in the Owner's time zone, queues the day's emails: the reminders of D0, D+3 and D+7 to **every lease member**; to the Owner the overdue digest (on a day some invoice becomes 7 days late), leases ending within 30 days that aren't being renewed, and passed move-out dates. Before 09:00 it does nothing. A worker that was down at 09:00 catches up the same day; a day missed altogether stays missed | Unique `dedupeKey` (invoice or lease, kind, recipient; for a lease also the date) |
| `reconcile-pending` on queue `payments` (piece 34b, §4.6) | Every 15 min | PENDING online payments older than 10 min: ask Razorpay. Captured → `applyCapturedPayment`. Nothing after 30 min → FAILED (reservation released). Approved by the bank, or no answer: released after 60 min. | Same function as the webhook |
| `reconcile-refunds` on queue `payments` (piece 38b, §5 "Refunds through Razorpay") | Every 15 min | Refunds through Razorpay not finished yet. REQUESTED older than 2 min: look in Razorpay's list of the payment's refunds (by our key); found → finish it from what Razorpay says; none → send again with the **same** idempotency key. PENDING older than 60 min: find it in that list and finish it. One that throws is counted and logged; the others go on. **Since 38d:** a 429 stops the run and pauses the poll (15, 30, then 60 minutes); no answer and 429 don't fail the job, and an error line says when either lasts an hour (§5 "Rate limits and silence"). | Same function as the webhook (`finishRazorpayRefund`); the key makes a second send a no-op at Razorpay |
| `recheck-failed` on queue `payments` (piece 34b, §4.6) | Daily 03:00 | FAILED online payments of the last 7 days, flagged ones included: a late capture whose webhook was also lost is applied here. | Same function as the webhook; a flagged payment is never applied |
| `close-resolved-requests` on queue `maintenance` (group F) | Daily 02:00, and when the worker starts | RESOLVED requests with `resolvedAt` 7 days ago or more → CLOSED (actor SYSTEM, no email). One that throws is logged; the others go on | The row lock, and the status read again under it |
| `send-emails` on queue `emails` (group E, §4.3) | Every 10 s | Sends the NotificationLog rows that are due, up to 200 a run | A row is claimed by one conditional update; Resend's idempotency key is the row's id |

### 4.3 Emails: the queue in the database (group E)

**Written with the change, sent afterwards** (the "transactional outbox" pattern). Whatever needs an email writes a NotificationLog row in its own transaction (`queueEmails`, `src/lib/emailQueue.ts`); the worker sends the rows (`src/modules/notifications/`). So a rolled-back payment has no receipt, and a committed one can't lose its receipt because the server stopped a moment later. An email sent "after the commit" has exactly that gap, and one sent inside the transaction would hold its locks while Resend answers. Invites are the exception: they're sent while the Owner waits, who sees at once if it failed.

| Email | To | When |
|---|---|---|
| New invoice (`INVOICE_ISSUED`) | every member | the next 09:00 (SPEC rule 3) |
| D0, D+3, D+7 | every member | 09:00 |
| Manual reminder | every member | at once, once per invoice and day |
| Receipt (`PAYMENT_RECEIVED`) | whoever paid | at once |
| Overdue digest, lease ending, move-out date passed | the Owner | 09:00 |
| An online payment needs a look (`PAYMENT_NEEDS_ATTENTION`) | the Owner | at once: a capture that doesn't match, or one that came late and became credit |
| Reset link, confirm link, "address no longer used" | see §5 | at once |
| A maintenance request was raised or changed status (`MAINTENANCE_UPDATE`, group F) | the other side: the Owner, or everybody on the household's live lease | at once. Comments and edits send nothing |
| Announcement (`ANNOUNCEMENT`, group F) | everybody living in its building, or in all | at once, when it's published. Later edits send nothing; if it's archived or expired first, it's `SKIPPED` |

- **A row holds ids, not text.** The text is written when it's sent, from what is true then, so an invoice paid overnight is `SKIPPED`, not chased. Nothing private is copied into the log, and one-time tokens are made at that moment too: only their SHA-256 is ever stored.
- **An email never stops the money.** Rows inside money transactions are written in `attempt` (`src/lib/savepoint.ts`): a failure undoes the email alone and is logged. In Postgres a caught error isn't enough, because the failed statement has already spoiled the transaction; the savepoint is what makes it usable again.
- **Locks:** the recipients' User rows, `FOR KEY SHARE`, before any Counter (§1).
- **Never twice, never lost, as far as possible.** Claiming a row moves its `nextAttemptAt` 10 minutes on, in one update that also checks `attempts`, so of several workers one gets it and no lock is held while Resend answers. A worker that dies in between leaves the row to come up again, and Resend recognises the key and sends nothing. Emails with a one-time link get a new link on each try, so in that rare case two arrive, and both links work until one is used.
- **Which request caused it** (piece 80): the row's `traceId`, §10.
- **When Resend doesn't answer several times in a row** it isn't asked for a minute (piece 81, §10). The rest of the run waits, and no email loses a try.
- **Retries:** after 1, 5, 30, 120, 360 and 720 minutes, then `FAILED`. An address Resend refuses fails at once. A rate limit or a used-up daily allowance (100 a day on the free plan) isn't the email's fault: the try doesn't count and everything waits, until the time Resend gives or the next UTC day. A wrong key stops the run.
- **`Mailer`** (`src/lib/mailer.ts`, Strategy): the console, or Resend by plain `fetch`. **Development always prints to the console, even with a key set,** unless `SEND_REAL_EMAILS=true`: a dev database has made-up addresses that may be somebody's. Production always sends, and needs `RESEND_API_KEY`, `EMAIL_FROM` and an https `APP_URL` to start. Tests never send. Both processes check this at startup (`config/mailEnv.ts`).
- **Plain text only,** so nothing a tenant typed has to be made safe for HTML.
- **Races** (`notifications.money.test.ts`, `notifications.send.test.ts`; 10/10 on the real code, and each mutant named here fails 10/10): **R-mailpay**, a capture waits for its payer's email change while another tenant's payment goes through (mutant: without the lock before the Counter the second one waits too). **R-mailbill**, the same for an invoice. **R-mailact**, an activation and an email change both finish in either order. Three workers at once send each email once (mutant: the claim without `attempts`).

### 4.4 Razorpay webhook handling
**Built in piece 32b** (`src/modules/webhooks/`; tests in `webhooks.routes.test.ts` and `webhooks.races.test.ts`). `POST /api/v1/webhooks/razorpay`.

1. **The raw bytes.** The route is mounted with `express.raw()` **before** the global `express.json()`, because the signature covers the exact bytes. At most 100 KB; above it 413, before any hashing.
2. **The signature:** `x-razorpay-signature`, HMAC-SHA256 with `RAZORPAY_WEBHOOK_SECRET` (API only, at least 32 characters, required at startup: with an empty secret anybody could sign). Wrong or missing → 400 and one log line. No rate limit: it would turn real payments away.
3. **One transaction:** insert the `WebhookEvent` with `ON CONFLICT DO NOTHING`, do the work, then set `processedAt` and `error`.
   - Nothing inserted: we've had this event. 200, stop.
   - The work throws: everything rolls back, the event row included, and we answer 500. Razorpay's retry starts clean. Stored outside the transaction, that retry would look like a duplicate and the payment would be lost.
   - The same event twice at once: the second insert waits for the first transaction, then finds a duplicate, or does the work itself if the first rolled back.
4. **200 `{ received: true }`.** Slow follow-ups (emails, cache invalidation) will be queued after the commit.

**The event id** is the `x-razorpay-event-id` header. Razorpay doesn't promise it's always sent; without it the id is `signature:<the signature>`, which is the same for the same body.

| Event | What we do |
|---|---|
| `payment.captured`, `order.paid` | Find our payment by order id → `applyCapturedPayment`, actor SYSTEM. Either one alone is enough |
| `payment.failed` | `failureReason`, only while the payment is PENDING. It stays PENDING: the tenant can try again on the same order. One conditional update, no Lease lock (no money moves) and no audit row |
| `refund.created`, `refund.processed`, `refund.failed` (piece 38b) | Find our `RazorpayRefund` by its `rfnd_…` id, else by `rentflo_refund_id` in the refund's notes (only a UUID is looked up). Check the payment and amount match, then `finishRazorpayRefund` with the refund's **status** (not the event's name), actor SYSTEM. A refund with `payment.captured: false` is Razorpay's own (a late authorisation, a second payment on a paid order): ignored. Any other refund we can't find was made in the dashboard (or is a lost dispute): stored with an error and logged, **never booked**, because only the Owner knows which deposit or credit it paid back |
| Anything else (`refund.speed_changed` included) | Stored and ignored |

**`payment.failed` is a hint, not a count.** Razorpay's [webhook page](https://razorpay.com/docs/webhooks/payments/) says it isn't sent when a payment "fails during authorisation (while making the first payment)", and doesn't promise one per failed try. Nothing depends on it: the event only fills in `failureReason`, a capture clears that (the `PAYMENT_SUCCEEDED` audit row keeps the last one in `before`), and `syncOrder` gets a decline's reason from the order's own payments (§4.2).

**Two failed tries, one message** (the real run of 2026-12-21, looked into on 2026-12-27). On one order the checkout page counted two failures, and `WebhookEvent` has one `payment.failed` row. **The cause isn't certain. What is:**
- *What we have* (read from the dev database, without changing it): one failed payment, begun at 16:33:16 UTC, its message stored and processed at 16:33:21; then the payment that succeeded, begun at 16:33:52, its two messages stored at 16:33:57. The books are right.
- *Ruled out, our side losing it after it arrived:*
  - no code deletes a `WebhookEvent`, and a message is stored before anything acts on it;
  - one we can't read, or for an order that isn't ours, is stored too, with an `error`;
  - only the same event id twice is dropped, and Razorpay makes one id per event. Two failures on one order give two rows, and the later reason is kept (test: "two failed tries on one order are two messages, and the later reason is kept");
  - a wrong signature, a body too large or an error of ours is answered 4xx or 5xx, and Razorpay sends the message again for 24 hours. *One gap:* the webhook was switched off by hand about 20 minutes later, for another scenario, so a repeat due then could have been lost. The two messages around it arrived within seconds, which makes that unlikely.
- *What's left,* and can't be told apart from our data: Razorpay made a second failed payment and sent no message, as its page allows; or there was no second payment, and the checkout window reported a failure twice, or one from before a payment existed. The page counted the window's own `payment.failed` events and didn't note their payment ids.
- *What settles it:* Razorpay's list of the order's payments (HANDOFF §11 has the command). Two failed ones: it sent no message. One: the window counted twice.
- *Why the money can't be wrong either way:* a failure changes no amount. The order stays payable, and success comes from a capture, the browser's `verify` or the poll, each of which checks with Razorpay.

**What the row says.** `processedAt`: we acted on it. `error`: somebody should look; it's logged too. **All of these are 200,** because Razorpay switches a webhook off after 24 hours of failures, and one odd message must not stop every later payment.

| What arrived | `processedAt` | `error` |
|---|---|---|
| A capture applied or already applied; a failed attempt | set | – |
| A capture that doesn't match (§3.3) | set | the same sentence as `captureProblem` |
| A second capture on a paid order (`OTHER_CAPTURE`) | set | which payment; Razorpay should refund it |
| An order that isn't ours | – | which order |
| Not JSON, no event, or a payment the schema refuses | – | which field |
| A capture event whose payment isn't `captured` | – | the status it had; the poll will find out |
| A refund of ours, finished or already finished (38b) | set | – |
| A refund of ours whose payment, amount or `rfnd_…` id differs from our row | set | what differs; nothing changed |
| A refund made in the dashboard | – | "rfnd_… (₹5,000 of pay_…) wasn't made in the app. Record it as a refund by hand." |
| Razorpay's own refund (`payment.captured: false`), or a refund the schema refuses | – | –, or which field |
| An event type we don't use | – | – |

**What is stored** (`webhooks.payload.ts`): of the payment, the order and the refund (38b) only ids, status, `captured`, amount, currency, time, refund speed and failure reason (a refund's notes are never kept: anybody can type anything there in the dashboard), plus the *names* of all keys, so an unreadable message can be diagnosed. Never the payer's email, phone or UPI id. Razorpay's dashboard has the full message.

**What the Owner sees of it** (group H): §5 "Razorpay messages".

**Four layers against paying twice:**
1. The signature.
2. The event id. It isn't enough on its own: `payment.captured` and `order.paid` have different ids, the browser and the poll have none, and the header isn't covered by the signature.
3. The payment's status, read under the Lease lock (`applyCapturedPayment`, §5).
4. Unique indexes: `razorpayPaymentId`, and one ledger row per payment and type.

**Races,** each 10× on the real code (all pass) and 10× on mutants. The invoice is twice the payment, so paying twice would fit and only our own guards can stop it.
- **R-evt2,** one event delivered twice at once: both 200, one row, applied once. *Look first, then insert:* 10/10 fail with a 500 for the second. *The duplicate check ignored alone:* 0/10, layer 3 holds. *Layers 2 and 3 both removed:* 10/10 paid twice.
- **R-evtretry,** the first delivery fails while the second waits: 500 and 200, applied once. *The event stored outside the transaction:* 10/10 fail, the payment is lost.
- **R-capweb,** the webhook vs another caller of `applyCapturedPayment`, both orders. *The status condition removed alone:* 0/10. *The Lease lock removed alone:* paid once 10/10, but the second request overtakes the first, which the test notices. *Both removed:* 10/10 paid twice.
- **R-2evt,** `payment.captured` and `order.paid` at once: applied once, two rows. *Lock and condition removed:* 10/10 paid twice.
- **R-failcap,** `payment.failed` during a capture: no reason on the paid payment. *The status read first, then updated by id:* 10/10 leave "Card declined" on it.

**Mutants run once each:** 28 of 28 caught.
- *The door:* mounted after `express.json()`; no size limit, or a different one; signature ignored; the API key secret used; a short secret accepted.
- *Repeats:* no fallback id; an empty id accepted; the duplicate check ignored; the event stored outside the transaction.
- *The row:* `processedAt` always or never set; `error` not stored, or not logged; a second capture or a mismatch not reported.
- *The work:* three 200s turned into 500s; `payment.failed` marking the payment FAILED, touching finished ones, or ignored; a missing reason overwriting; the status not checked; `order.paid` ignored; a payment without an order not checked; the whole payment, or objects, stored.

### 4.5 Monthly billing job (piece 23)
`runMonthlyBilling(now)` (`src/modules/billing/monthlyBilling.ts`) is a plain function. The BullMQ worker (`src/worker.ts`, `npm run worker`, a separate process) only calls it, and the tests call it directly with a fixed `now`. It imports only lock, invoice and date modules, never the leases or tenants services (those load the API's Redis client).

**Rules**
1. **The month, once per run:** `today = todayIn(settings.timezone, now)` in the Owner's zone (§1 "Today", the one exception to "read after the locks"). If `today`'s day is before `invoiceGenerationDay` → `{ ran: false, reason: 'BEFORE_GENERATION_DAY', month, generationDay }`, nothing written. Otherwise the **current month only**.
2. **Candidates** (one unlocked read, by id): `status IN (ACTIVE, NOTICE)`, `startDate ≤` the month's last day, `moveOutDate` null or `≥` the 1st, and **no RENT invoice with `periodStart` in the month, in any status** (VOID included, D10). The last filter only saves work: every run after the first finds nothing. The real "already billed?" check is `ensureRentInvoice`'s read under the lock.
3. **Per lease, one transaction each, one after another:** Lease `FOR UPDATE` → re-check ACTIVE/NOTICE (else **skipped**; the lease was ended meanwhile, piece 26b) → read the rent fields → `ensureRentInvoice(..., { issueDate: today, settings, actor: SYSTEM })` (audit `actorType SYSTEM`, no user, no IP). The money-rows order holds: Lease, invoice, Counter last. No archived-member check: archive refuses a tenant on an open lease.
4. **A failing lease** rolls back alone (`try/catch` per lease): it counts as **failed**, is logged as `{ leaseId, error }`, and still has no invoice, so the next hourly run tries it again. The other leases carry on. The test makes the failure a **real database error** (`SELECT 1/0` through the lease's `tx`), because a failed statement aborts a Postgres transaction while a plain JavaScript throw doesn't: with a JavaScript throw, the mutant "one transaction for all leases" survived; with the database error it fails (the shared transaction loses the other two leases' bills).
5. **Due dates** follow D9: issued on the generation day, due on the due day (1 Dec → 5 Dec); a catch-up on 10 Dec is due 14 Dec.

**Result:** `BillingRun` is either the `ran: false` shape above, or `{ ran: true, month, previousMonthUnbilled, created, exists, notBillable, skipped, failed }`.
- `exists` means someone else billed it in the meantime: activation, generate, or a parallel run.
- `notBillable` in practice means a rent that rounds to ₹0.
- `previousMonthUnbilled` is **read only**: live leases with a billable day last month and no RENT invoice for it (the worker was down across a month boundary). The job never bills them; the Owner generates them from the lease page (piece 21). One `count` query.

**The rules are in `billing.rules.ts` since piece 50**, moved out of the job unchanged: `unbilledIn(month)` (rule 2 as a filter), `generationDayHasCome` (rule 1) and `monthsDue(today, generationDay)`. `GET /leases?rentUnbilled=true` and the dashboard ask with the same functions what the job missed, so they can't disagree with it (§5 "Dashboard").

**Logging:** one line per run that bills, `Monthly billing { month, previousMonthUnbilled, created, exists, notBillable, skipped, failed, ms }`, plus one `Monthly billing: lease failed { leaseId, error }` per failure. Ids and counts only: no names, emails or amounts (a test checks the log output for the tenant's name).

**The worker**
- Queue `billing`, job `monthly-billing`, registered with `upsertJobScheduler('monthly-billing', { pattern: '30 * * * *', tz: 'Asia/Kolkata' })`. A fixed id keeps **one** schedule across restarts and several processes. The tz only places the minute; whether to bill is decided from the Owner's settings. Hourly, so downtime or a settings change is picked up within the hour.
- `attempts: 1`: no BullMQ retry, the next hourly run is the retry. `concurrency: 1`.
- After the whole run, if `failed > 0` the processor throws a summary error, so the job lands in BullMQ's failed set (`removeOnFail: 500` keeps the history).
- **Connections:** `createJobRedis(name)` (`src/lib/jobRedis.ts`) makes a client per call, one for the Queue and one for the Worker, with `maxRetriesPerRequest: null`. BullMQ's Worker uses blocking commands and bullmq 6 throws on a client with any other value, while the API's client (`lib/redis.ts`) keeps `1` to fail fast. In ESM bullmq wants a client instance, not options.
- **Shutdown** (SIGTERM, SIGINT): `worker.close()` waits for a running job, then `queue.close()`, both connections quit, `prisma.$disconnect()`. A 60 s safety net (the API's is 10 s). A kill mid-run is safe: each lease is its own transaction.
- **Env:** `NODE_ENV`, `DATABASE_URL`, `REDIS_URL`, and since 34b Razorpay's two API keys (§1 "Config"). Without the keys the whole worker refuses to start, billing included.
- **BullMQ stays out of tests:** an ESLint `no-restricted-imports` rule allows `bullmq` only in `src/worker.ts`. The wiring was checked once by a smoke run (start, scheduler keys created, one scheduler after a restart, clean exit on SIGTERM).

**Race tested (R-job):** two runs at once, the first paused after `allocateNumber` (it has found no invoice and is about to insert). The second waits on the Lease lock, then finds the first's invoice: `created 1` and `exists 1`, one invoice, Counter at 1. Real code 10/10; with the Lease lock removed, 10/10 fail (the second run hits the unique index and counts as `failed`).

### 4.6 Asking Razorpay: the poll and the daily re-check (piece 34b)
`syncOrder(paymentId, { now, releaseAfterMinutes, actor })` (`payments/payments.sync.ts`) finds out what happened to one payment. `reconcilePending(now)` and `recheckFailed(now)` (`payments.reconcile.ts`) call it for many, and the Owner's check (§5) for one. Tests: `payments.sync.test.ts`, `payments.reconcile.test.ts`, `payments.check.routes.test.ts`, `payments.sync.races.test.ts`.

| Razorpay says | PENDING | FAILED |
|---|---|---|
| Captured | `applyCapturedPayment` | The same: a late capture |
| Authorised, not captured | Wait; release from 60 minutes | Nothing |
| Nothing taken (no attempt, failed, refunded) | Release from `releaseAfterMinutes`: 30 for the poll, 0 for the Owner | Nothing |
| No usable answer | Below 60 minutes: the error goes to the caller. From 60: release, and log it | The error goes to the caller |

- **`verdictFor` is that table as a pure function,** so each time limit is tested without a database.
- **Razorpay is asked with no transaction open,** because a lock would be held for up to 10 seconds. The answer can be out of date when we act on it. That's safe: `applyCapturedPayment` and `failPendingPayment` read the payment again under the Lease lock. A test applies a capture *while* we're asking and then answers "nothing was paid": the payment stays SUCCEEDED.
- **Why release at 60 minutes whatever Razorpay says:** a PENDING payment blocks ending the lease. Money that arrives later is still accepted, as a late capture.
- **The reason is read by the payer,** so it has to be true. Razorpay's own words for a declined attempt. "The bank approved this payment, but Razorpay hadn't collected the money after 60 minutes.", "Razorpay couldn't tell us within 60 minutes whether this was paid." and "Razorpay refunded this payment." replace an older "card declined", because money was, or may have been, taken. "No payment was made." doesn't replace one.
- **The daily re-check doesn't leave out flagged payments,** resolved or not. Never applying them is `applyCapturedPayment`'s rule, on every path; a filter here would hide it if that rule broke. Tested for amount, currency and order id, twice each, then with a report that matches, and again after the Owner resolved it: nothing is written.
- **Seven days** is Razorpay's 5-day capture window plus two. A missed night is covered by the next one.
- **Two captures on one order:** the oldest is applied, the other is logged (`OTHER_CAPTURE`), as in the webhook.
- **One payment that throws doesn't stop the others.** It's logged with its id only. One line per run that found something; none otherwise.
  - **Since piece 38d the count says why:** `noAnswer` (Razorpay didn't answer: a warning, the next run asks again), `rateLimited` (Razorpay's HTTP 429: the run **stops there**, because every further call spends the limit tenants' checkouts need; the payment that got it and the ones not asked are counted) and `errors` (anything else: a bug).
  - **Only `errors` fail the job in BullMQ** (`paymentPollProblem`). Razorpay's trouble is expected now and then, and the next run is the retry.
  - **No pause across runs here,** unlike the refund poll: a payment is released 45 to 75 minutes after its order, and a roommate would wait longer to pay. The 15-minute schedule is the backoff.
  - **Since piece 81 a run also stops when Razorpay isn't being asked** (its breaker is open, §10). Those payments count as `noAnswer`, and none is released for it: nobody asked.
  - A 429 on a payment old enough to release is still released and logged (the table above): it's "no usable answer". Such a run doesn't stop there, since nothing was thrown.
- **A second queue, `payments`,** with its own Worker and connections: a slow Razorpay can hold up these two jobs, never billing.
- **Race R-check2,** the poll and the Owner's check find the same capture at once: one receipt, one audit row, both answer normally. 10/10. As in R-cap2 each guard alone is enough: the Lease lock removed, 0/10 fail; the status condition removed, 0/10 fail; both removed, 10/10 fail with two receipt numbers for one payment.
- **The wiring** was checked by a smoke run with only those five variables: both queues start, the same three schedules after a restart, both payment jobs run, and it exits cleanly on SIGTERM. Without the keys it refuses to start.

### 4.7 The analytics cache (group H)
`src/lib/analyticsCache.ts`, cleared from `src/lib/prisma.ts`. Cache-aside: look in Redis; if the answer isn't there, ask Postgres and keep the answer for 5 minutes.
- **A version, not a delete.** Every key has a version in it (`analytics:<version>:<today>:<question>`), and a write replaces the version with a new random one. Old answers are never looked at again and expire by themselves.
  - *Why not delete the keys:* a slow read that began before a payment would store its old figures after the delete, and they'd stay for 5 minutes. Now it stores them under the version it started with, which nobody uses any more. So the version is read **first**, before today's date and before the database.
  - *Why random and not a counter:* if Redis lost the counter it would start at 1 again, and could meet old answers stored under 1.
- **After the commit, never before.** Until the commit other connections still see the old rows, so clearing earlier lets a read store them under the new version. `prisma.$transaction` is wrapped once: its promise resolves after the COMMIT, then the version changes.
  - *Why in one place:* about forty services write something these figures count. A forgotten call would show wrong money, and nothing would fail.
  - Not after a transaction that failed, nor a `REPEATABLE READ` one: in this app those only read. A single write outside a transaction isn't seen, and one of those counts here: a new building, which clears by itself. **A new one has to do the same, or use a transaction.**
  - The worker's writes go the same way, so the monthly bills show at once too.
- **Today is in the key,** because "overdue" and "days let" change at midnight although nothing is written. The time zone isn't: changing it is a write.
- **Redis down:** reads come from Postgres, and a write still succeeds (it's committed by then) and logs that old figures may show for up to 5 minutes. If the process dies between the commit and the clearing, the same 5 minutes are the limit.
  - **Why it's 5 minutes from the write, and not more** (piece 79): an answer is dropped 5 minutes after its reading *began*, at a moment given to Redis (`PXAT`, by Redis's own clock). Figures that miss a write began before it, so they're gone 5 minutes after it, however slow the reading or Redis was. With an ordinary expiry the 5 minutes would start when the answer is stored.
- **Not cached:** reports, the dashboard and the logs.
- **Races** (`analytics.cache.test.ts`; 10/10 on the real code, each mutant fails 10/10): **R-cache**, a payment commits while a slow read holds its old figures (mutant: the version read after the figures). **R-cache2**, figures read during a payment, before its commit (mutant: cleared before instead of after).

---

## 5. REST API

Base path `/api/v1` (health stays at `/health`). **O** = Owner only. **T** = Tenant only (under `/me`, scoped by lease membership). **Any** = any logged-in user. **Public** = no auth. **Cookie** = needs only the `rf_rt` refresh cookie, no access token.

### Auth
| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | /auth/login | Public | Email + password → access token + refresh cookie |
| POST | /auth/refresh | Cookie | Rotate the refresh token; new access token + new cookie + user |
| POST | /auth/logout | Cookie | End this device's session (family) and clear the cookie |
| POST | /auth/logout-all | Any | End every session the user has, audited as `LOGOUT_ALL` |
| POST | /auth/invite/accept | Public | Token + new password → activates the tenant account and logs them in (same response as login). **Built (piece 7)** |
| POST | /auth/password/forgot | Public | `{ email }`. Emails a reset link. Always the same 200, so it doesn't reveal which emails exist. **Built (group E)** |
| POST | /auth/password/reset | Public | `{ token, password }` → 204. Ends every session. **Built (group E)** |
| POST | /auth/email/confirm | Public | `{ token, password }` → 204: a tenant confirms their new address with the emailed link and their **current password** (§5 "Changing a tenant's email"). **Built (group E)** |
| GET | /auth/me | Any | Current user + role |
| PATCH | /auth/me/password | Any | `{ currentPassword, newPassword }` → 204. Ends the other sessions. **Built (group E)** |

**Access tokens** (`src/lib/jwt.ts`, `src/middleware/requireAuth.ts`)
- HS256 JWT signed with `JWT_ACCESS_SECRET` (32+ chars), valid 15 minutes. Claims: `sub` (user id), `role`, `iss=rentflo-api`, `aud=rentflo-app`, `iat`, `exp`.
- Verification pins the algorithm to HS256, checks issuer and audience, then re-parses the claims with Zod. It needs no Redis or DB lookup.
- Sent as `Authorization: Bearer <token>`. `requireAuth` puts `{ userId, role }` on `req.auth`; `requireRole('OWNER')` runs after it; handlers read the caller with `getAuth(req)`.
- **Frontend: the access token lives in memory only** (a module variable or React state), never in localStorage, sessionStorage or a cookie. Any injected script can read web storage, while a memory variable disappears with the page. On page load the app calls `POST /auth/refresh`, which uses the httpOnly refresh cookie to get a new access token. The cost is one refresh call per page load.

**Error codes** (`error.code` in the JSON body, from `AppError`)
| Code | Status | Frontend should |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Send the user to login (no token sent) |
| `TOKEN_EXPIRED` | 401 | Call `/auth/refresh`, then retry the request once |
| `INVALID_TOKEN` | 401 | Send the user to login |
| `FORBIDDEN` | 403 | Show "no access"; don't retry |
| `INVALID_CREDENTIALS` | 401 | Show "incorrect email or password" (never says which) |
| `LOGIN_DISABLED` | 403 | Show "account disabled, contact the owner" |
| `UNTRUSTED_ORIGIN` | 403 | Nothing for the user to fix: a bug or a cross-site attack |
| `RATE_LIMITED` | 429 | Show "too many attempts"; wait `Retry-After` seconds before retrying |
| `SESSION_EXPIRED` | 401 | From `/auth/refresh`: no usable session (cookie missing, unknown, revoked or replayed). Drop the in-memory token and show login |
| `REFRESH_CONFLICT` | 409 | From `/auth/refresh`: another tab refreshed with the same cookie a moment ago. Wait briefly and retry once (the jar now holds the winner's cookie) |
| `NOT_FOUND` | 404 | No such record (a malformed id is treated the same) |
| `EMAIL_TAKEN` | 409 | Another user (a tenant or the Owner) already has this email. If it's an archived tenant, the message says to unarchive them. Since group E `error.tenant` is `{ id, archived }`, or null when it's the Owner's own address, so the form can offer "Unarchive" or a link. Sent on Owner routes only |
| `INVALID_RESET_LINK` | 400 | From `/auth/password/reset`: unknown, expired, used or replaced (not saying which). Offer "send me a new link" |
| `INVALID_EMAIL_LINK` | 400 | From `/auth/email/confirm`, also when the address has been taken by another account meanwhile, which a tenant must not learn. "Ask your landlord to change it again" |
| `WRONG_PASSWORD` | 400 | Change password (`details` point at `currentPassword`) and confirming a new email (`password`). Not a 401, which would make the app refresh its session |
| `FILES_NOT_SET_UP` | 503 | No Cloudinary account in the API's settings, so files can't be uploaded or opened. Everything else works |
| `UPLOAD_REFUSED` | 400 | The uploaded file isn't there, is the wrong type, is over 10 MB, or was uploaded for something or somebody else. `details` at `publicId`. Upload it again |
| `ALREADY_REGISTERED` | 409 | This upload was saved before. After a lost answer it means "done": reload |
| `PHOTO_LIMIT` | 409 | The household already has 5 photos on this request |
| `ALREADY_REMINDED` | 409 | A reminder for this invoice was already sent today. Not a 429: it's a rule (SPEC rule 3), and waiting a minute won't help |
| `INVITE_NOT_ALLOWED` | 409 | Show the message: tenant archived, login disabled, or already set a password |
| `GATEWAY_BUSY` | 503 | Razorpay is rate-limiting us (its HTTP 429, piece 38d), or Cloudinary is (its 420). Nothing changed. Sent with `Retry-After` (Razorpay's own, in seconds, when it sends one; else 60), so a button can wait that long. Whole form, no `details`. Checkout and verify keep their own wording (502 `GATEWAY_ERROR`, "you haven't been charged"), which is still true. **Also when Razorpay or Cloudinary hasn't been answering, so it isn't asked** (piece 81, §10): the message then says that it isn't answering |
| `GATEWAY_ERROR` | 502 | Razorpay didn't answer, or is having trouble (piece 32a); offer "try again". It belongs to the whole form, so it has no `details`. A caller may say more, e.g. that nobody was charged |
| `SERVER_BUSY` | 503 | Our own database or Redis didn't answer, and **it's certain that nothing was saved** (piece 79, §10). Also when too many reports are asked for at once (piece 84), with a message of its own. With `Retry-After: 5`; trying again is safe |
| `OUTCOME_UNKNOWN` | 500 | It didn't answer, and **the change may have been saved** (piece 79, §10): "We can't tell whether that was saved. Look first: it may have gone through." No `Retry-After`, and never an automatic retry. A form with a `requestId` may offer to send the same one again |
| `EMAIL_SEND_FAILED` | 502 | The change was saved but the email failed; offer "try again" |
| `INVALID_INVITE` | 400 | From `/auth/invite/accept`: the link is unknown, expired, used or replaced (deliberately not saying which). Show "ask the owner for a new invite" |
| `ARCHIVED` | 409 | The record, or the parent it's being added to, is archived, so it's read-only. Offer "unarchive" |
| `FLOOR_NUMBER_TAKEN` | 409 | That floor number already exists in the building, possibly on an archived floor (the message says so) |
| `FLAT_NUMBER_TAKEN` | 409 | That flat number already exists on the floor, possibly on an archived flat (the message says so) |
| `ARCHIVE_BLOCKED` | 409 | A flat underneath has an ACTIVE, NOTICE or DRAFT lease; the message names up to 10 of them. End or cancel those leases first |
| `NOT_ARCHIVED` | 409 | Unarchive called on a record that isn't archived; refresh (it's already live) |
| `DELETE_BLOCKED` | 409 | Hard delete refused: history (leases, expenses, maintenance requests, documents, announcements) refers to the row or a child; the message names it. Offer "archive" instead |
| `LOGIN_ALREADY_DISABLED` | 409 | Disable-login on a tenant whose login is already disabled; refresh (nothing changed, no audit row) |
| `LOGIN_ALREADY_ENABLED` | 409 | Enable-login on a tenant whose login is already enabled; refresh (nothing changed, no audit row) |
| `INVALID_STATUS` | 409 | The record's status doesn't allow this action; the message names the current status, e.g. "This lease is ACTIVE. Only a DRAFT lease can be edited." A second cancel gets "This lease is already cancelled." (no audit row). Refresh. One code for every state machine: notice, withdraw, activate and invoice void will reuse it |
| `MOVE_OUT_PASSED` | 409 | Withdraw-notice after the move-out date: "The move-out date (2026-12-31) has passed, so the notice can't be withdrawn. If the tenants have left, end the lease. If they stayed on, end it with their actual last day once they leave." Billing stops after that day, so the notice stands. |
| `RENEWAL_DRAFT_EXISTS` | 409 | End a lease that has a renewal draft: "This lease has a renewal draft from 2027-01-01. Cancel that draft before ending the lease." It could never be activated afterwards and would block archiving the flat and its tenants. Not cancelled silently, because the Owner may be about to end a lease they meant to renew. Link to `renewedBy`. |
| `FLAT_OCCUPIED` | 409 | Activate while the flat has another ACTIVE or NOTICE lease. From the service check under the Flat lock: "Flat 101 already has a live lease (ACTIVE, from 2026-04-01). End that lease first if the tenants have left, or cancel this draft." From the backstop (`Lease_one_live_per_flat`, reached only if the Flat lock were bypassed): "Another lease on flat 101 was activated a moment ago. Reload the flat to see it." Same code as the warning on drafts. |
| `RENEWAL_NOT_DUE` | 409 | Activate a renewal before the month its old lease's last day falls in (piece 28b). `details` point at `startDate`: "This renewal starts on 2026-12-02. It can be activated from 2026-12-01, the first day of the month the current lease's last day (2026-12-01) falls in." The lease detail's `activatableFrom` gives the same day, and `allowedActions` leaves ACTIVATE out until then. |
| `TERM_ENDED` | 409 | Activate a draft whose `endDate` is before today (the Owner's today). `details` point at `endDate`: "This lease's term ended on 2026-11-30, before today. Change the end date or cancel this draft." Ending today is allowed. |
| `VOID_BLOCKED` | 409 | Void an invoice that something has happened on. The message names every reason (money paid, a payment pending, its credit notes) and the way forward: "INV-2026-000901 can't be voided: ₹10,000 has been paid on it. To lower it, issue a credit note instead." |
| `PAYMENT_ARRIVED` | 409 | `pay` (piece 35a): the tenant's earlier payment on this invoice turned out to have arrived, and it has been applied now. Nothing new was started: reload the invoice. |
| `PAYMENT_NEEDS_CHECK` | 409 | `pay` (piece 35a) while an unresolved capture problem is on this invoice, anybody's, without `confirmNeedsCheck: true`. Show the message with "Pay anyway", which repeats the request with the flag; never send it the first time. Comes back once despite the flag when the problem was found just now. |
| `PAYMENT_REFUSED` | 400 | `pay` (piece 35a): Razorpay won't create an order for this payment. `details` point at `amountPaise`. |
| `PAYMENT_IN_PROGRESS` | 409 | For a tenant (`pay`, piece 35a): their own earlier payment on the invoice isn't finished, so wait. For the Owner: End a lease, back out, activate a renewal or change the deposit (and the previews) while a tenant is paying the DEPOSIT invoice it would stop online (piece 30b): "Priya Sharma's online payment of ₹10,000 on INV-2026-000001 is in progress. End the lease once it has finished." Its own code because the UI offers "Check payment" (piece 34), where `INVALID_STATUS` means refresh. No `details`: it's about the whole form. |
| `NOT_REVERSIBLE` | 409 | Reverse an online payment (refund it instead). Deposit adjustments are reversible since piece 27b, while the deposit is IN_SETTLEMENT. Since piece 38c also the Owner's reverse of a refund through Razorpay: only Razorpay's failure undoes one. |
| `REFUND_IN_PROGRESS` | 409 | Piece 38c. A refund through Razorpay isn't finished, and what was asked would stop it being undone: settling its deposit, resolving the capture problem it refunds, or a second refund of that capture problem. The message names the refund and says to check it or wait. Its own code because the UI offers "Check" there. |
| `RECORDED_BY_HAND` | 409 | Piece 38c. Refund a capture problem whose money a SUCCEEDED payment already records by hand (its reference holds the `pay_…` id). The message names that receipt. |
| `DEPOSIT_NOT_EMPTY` | 409 | Settle a deposit that still holds money, or would after waiting credit is swept in. The message says how much and what to do: "₹46,000 is still held. Deduct what the tenants owe from it and refund the rest before settling." When only credit blocks it: "₹5,000 of credit is waiting on this lease, more than its unpaid invoices need. Refund it before settling." |
| `CREDIT_SPENT` | 409 | Reverse a payment whose excess became credit that has been used. The message says how much and what to reverse first: "₹3,000 of the credit from RCPT-2026-000004 has been used. First reverse: ₹3,000 credit on INV-2026-000012." On an ended lease (piece 26c) part may have been swept. While the deposit is IN_SETTLEMENT the reversal takes that part back itself (piece 27d), so it is only refused beside something to reverse first: "₹9,000 of the credit from RCPT-2026-000004 has been used: ₹5,000 credit on INV-2026-000012, and ₹4,000 was moved into the deposit. First reverse: ₹5,000 credit on INV-2026-000012. This reversal then takes the ₹4,000 back from the deposit." Once SETTLED: "₹4,000 of the credit from RCPT-2026-000004 was moved into the deposit, which is SETTLED, so this payment can't be reversed: the settlement is final." | Since piece 27c a credit refund is named too, newest first with the CREDIT payments: "… First reverse: refund RFD-2026-000002 (₹3,000). Reverse a refund only if it was entered wrongly or bounced. If the money really went out, keep this payment and raise a charge for what the tenants owe back."
| `DEPOSIT_SPENT` | 409 | Reverse a payment when what it would take out of the deposit (a deposit collection, or swept credit) has left it: while IN_SETTLEMENT (piece 27d), or, since piece 28e, on a PENDING or HELD deposit after a release. A release can't be undone, so then: "₹10,000 of what RCPT-2026-000001 put into the deposit was released to credit when the deposit was lowered to ₹50,000, so this payment can't be reversed. If it never arrived, raise a charge for it." Otherwise it Names deductions and refunds, newest first, until the gap is covered: "₹10,000 of what RCPT-2026-000001 put into the deposit has left it. First reverse: refund RFD-2026-000003 (₹46,000). Reverse a refund only if it was entered wrongly or bounced. If the money really went out, keep this payment and raise a charge for what the tenants owe back." The last two sentences appear only when a refund is named. |
| `DEPOSIT_INVOICE` | 409 | A credit note or a void on a DEPOSIT invoice. A deposit billed wrongly is changed with `POST /leases/:id/deposit-amount` (piece 28e). |
| `NO_PRIMARY_TENANT` | 409 | Activate a lease with no PRIMARY member: "This lease has no primary tenant. Set one in the roster before activating." Not reachable through the API (create and PUT require a primary); it's the "at least one" half of the PRIMARY rule (the partial unique index is "at most one"). |
| `ALREADY_RENEWED` | 409 | Renew on a lease that already has a renewal that isn't CANCELLED. From the check under the source's lock: "This lease already has a renewal draft. Edit that draft, or cancel it to start a new one." From the database's backstop (`Lease_one_renewal_per_lease`, reached only if the lock were bypassed): "This lease was renewed a moment ago. Reload it to see the renewal." Same code, so the UI has one branch; the existing draft's id is already in the source's `renewedBy`. |

Client mistakes caught by `express.json()` (malformed JSON, body too large) keep their 4xx status and message, with no code; Zod failures are 400 `Validation failed` with `details: [{ path, message }]` (§1 Error details).

**Routing**
- `app.ts` mounts every API router under `/api/v1` (auth at `/api/v1/auth`); `/health` stays at the root for load balancers.
- Dev: the Vite proxy forwards `/api` and `/health` to `localhost:4000` **without rewriting the path**, so the browser and Express see the same URL and the cookie Path below matches both. `VITE_API_BASE_URL` is the API's *origin* (empty in dev = same origin through the proxy; `https://api.…` in production).

**Login and `/me`** (`src/modules/auth/auth.service.ts`)
- `POST /auth/login` body: `email` (trimmed, lowercased, must be an email), `password` (1–128 chars; the 12-char minimum applies when setting a password, not checking one).
- Unknown email, a user with no password yet (invited tenant) and a wrong password all return the same 401 `INVALID_CREDENTIALS`, and **each runs exactly one scrypt check**: the first two verify against a dummy hash made at startup with `hashPassword()`, so it always has the current cost settings. Response time doesn't reveal which emails exist.
- `loginEnabled = false` is checked only **after** a correct password → 403 `LOGIN_DISABLED`. Only someone who knows the password learns the account is disabled.
- On success: **re-login revoke** (below) → `createSession` (Redis first, so a Redis outage fails before any Postgres write) → reset the email limit → `lastLoginAt` → sign the access token → set the cookie → 200 `{ accessToken, expiresIn: 900, user: { id, email, name, role } }`. `Cache-Control: no-store`.
- **Re-login revoke:** if the login request carries an `rf_rt` cookie, that session is revoked just before `createSession`. Otherwise the new cookie overwrites the old one and the old family stays alive in Redis for up to 30 days with nobody able to use or log it out (it also stays in the user's set).
  - It runs only **after** the password and disabled checks, so a typo, a 401, a 403 or a 429 never logs anyone out.
  - The session is revoked whoever it belongs to: a different user logging in on a shared browser ends the previous user's session too, because that cookie is about to be overwritten.
  - An unknown, expired or already-revoked cookie is a no-op (`revokeSession` finds no record); a stale cookie never fails a login.
- `GET /auth/me` reloads the user from Postgres; a missing or disabled user gets 401 `UNAUTHENTICATED`, so disabling takes effect on the next `/me`, not after 15 minutes.
- Rate-limited per address, per email from one address, and per email overall (below).

**Rate limiting** (`src/lib/rateLimiter.ts`, `src/modules/auth/loginRateLimit.ts`)
- `createFixedWindowLimiter(client, { prefix, limit, windowSeconds })` → `{ hit(key), reset(key) }`. One `MULTI { INCR; EXPIRE key window NX; TTL }`: the `INCR` result is the decision (so parallel requests can't all read a count under the limit), `EXPIRE … NX` (Redis ≥ 7.0) starts the window at the first hit and never extends it, `TTL` gives `Retry-After`. Per-command results are checked (MULTI doesn't roll back).
- **Confirming a new email counts as a login** (`/auth/email/confirm`), because it checks a password: the same three limits, with the email the tenant logs in with now.
- Login order: `requireTrustedOrigin` → **per-IP** limit (route middleware, before Zod) → Zod → the email from this address, then the email overall (first line of `login()`) → user lookup and password check.

| Limit | Key | Window | Reset |
|---|---|---|---|
| 20 attempts per IP | `auth:rl:login:ip:<ip>` (`::ffff:` IPv4-mapped addresses normalised; an IPv6 address counts as its /64, `rateLimitKeyForIp`, for every limit per address) | 15 min fixed | Never early: otherwise one valid account could clear the counter |
| 10 attempts per email **from one address** (group E) | `auth:rl:login:pair:<sha256(normalised email)>:<ip>` | 15 min fixed | On a successful login (correct password, enabled account), after the session is created, and on a password reset |
| 100 attempts per email from everywhere (10 until group E) | `auth:rl:login:email:<sha256(normalised email)>` | 15 min fixed | The same |
| 10 reset requests per IP, 3 per email (group E) | `auth:rl:forgot:ip:<ip>`, `auth:rl:forgot:email:<sha256>` | 1 hour fixed | Never early. Unknown emails count the same way |
| 10 uses of a reset link per IP (group E). Confirming a new email counts as a login instead | `auth:rl:link:ip:<ip>` | 15 min fixed | Never early. Counted before Zod |
| 10 password changes per user (group E) | `auth:rl:change-password:<userId>` | 15 min fixed | On success. Somebody with a stolen access token could otherwise guess the password |
| 5 email changes per tenant (group E) | `tenants:rl:email:<tenantId>` | 1 hour fixed | Never early |
| 10 maintenance requests raised per tenant (group F) | `maintenance:rl:raise:<tenantId>` | 1 hour fixed | Never early. Each one emails the Owner. A form sent again (same `requestId`) isn't counted |
| 10 invite accepts per IP | `auth:rl:invite:ip:<ip>` | 15 min fixed | Never early. Counted before Zod, so invalid bodies count too |
| 5 invite re-sends per tenant | `tenants:rl:invite:<tenantId>` | 1 hour fixed | Never early |
| 10 checkouts per tenant (piece 35a) | `payments:rl:checkout:<tenantId>` | 15 min fixed | Never early. Counted right before the first call to Razorpay, so a refused amount or the "pay anyway?" question is free. So is a try while Razorpay isn't being asked (piece 81) |

- **Why limit invite accepts** when the token can't be guessed: a request with a *live* token makes the server run scrypt (~100 ms of CPU, 32 MiB), so someone holding a link could fire many in parallel; all but one lose the claim, but each has already paid for scrypt. Junk tokens never reach scrypt (pre-check). A real tenant accepts once and maybe retries a couple of times; 10 leaves room for a family on one Wi-Fi. Per IP, not per token: nobody can guess tokens, so a per-token count protects nothing.

- Every attempt counts, including malformed bodies (IP) and unknown emails (email), so a 429 reveals nothing about which accounts exist. Both limits return the same 429 body; `errorHandler` adds `Retry-After` and `Cache-Control: no-store` for `RateLimitedError`.
- The 11th attempt on an email from one address is refused **even with the right password**; otherwise the limit would stop nothing.
- **The pair is counted first,** and an address it refuses adds nothing to the email's total. So one computer can use up 10 of the 100 at most, and locking somebody out takes 10 addresses. The total stays as the cap for guesses spread over many machines.
- Client IP is `req.ip`, governed by `TRUST_PROXY` (an integer number of reverse-proxy hops, default 0, passed to `app.set('trust proxy', n)`). Never `true`: that trusts the leftmost `X-Forwarded-For` entry, which the client writes, so each request could claim a new IP.
- Redis down → `hit()` throws → 503 `SERVER_BUSY` (fail closed; login needs Redis anyway). A failed `reset()` is only logged: the login is finished by then, and the count stays, which is the safe side (piece 79).
- **For what costs a lot** there are limits per person, which let a request through when Redis is down (piece 82, §10).
- **`/auth/refresh` is not rate-limited (decision).** Rate limits protect what is guessable or expensive, and refresh is neither: a refresh token is 256 random bits (guessing is hopeless) and a refresh costs one Lua call, one Postgres read and one JWT signature, no scrypt. A stolen token is handled by reuse detection, not by counting. A per-IP limit would also hit tenants behind a shared NAT, since every page load calls `/refresh`. Revisit together with a general API rate limit; `createFixedWindowLimiter` makes adding one a few lines.

**Passwords (group E)** (`password.service.ts`, `lib/accountTokens.ts`, `lib/breachedPassword.ts`)
- **Forgot** answers **before** it looks the email up, so neither the answer nor its timing says whether there's an account. A link goes only to an account that has a password and may log in. The message therefore tells everybody that a tenant who never set a password needs a new invite.
- **Links** work as invites do: 256 random bits, only the SHA-256 stored, one use, the token in the fragment (`/reset-password#token=…`). Valid for 1 hour. Earlier ones stay valid until one is used, because an email sent twice has two links; using one ends them all.
- **Reset** checks the link cheaply first, then the breach list and scrypt outside the transaction. Then under Tenant → User: claim the link, set the password, end the other links, audit, and revoke every session **before the commit**. If Redis is down, nothing has changed and the link still works.
- **A login with the old password in flight can't survive.** `startSession` creates its session and then updates the User row where the password is still the one it checked. Either that came before the reset's lock, and the reset revokes the session, or it waits for the commit, matches nothing and gives up (401). A race test pauses a login right after its password check.
- **Reset doesn't log in,** clears the refresh cookie and clears the login limits, since many wrong passwords may be why they came.
- **Change** needs the current password and keeps the session of this browser (from its refresh cookie); all others end.
- **Breached passwords are refused** wherever one is set: invite, reset, change. Have I Been Pwned's range API gets the first 5 characters of the SHA-1 and never the password. If it doesn't answer in 3 seconds the password is accepted and a warning logged: nobody should be locked out because another company is down. Existing passwords aren't checked.

**Refresh cookie** (`src/modules/auth/refreshCookie.ts`)
- `rf_rt`, `HttpOnly`, `SameSite=Strict`, `Path=/api/v1/auth`, `Max-Age` 30 days (= `SESSION_TTL_SECONDS`), `Secure` in production only (dev is plain http://localhost).
- `clearRefreshCookie` uses the same name and options: browsers delete a cookie only when name, path and domain match.
- Read with `cookie-parser`, mounted on the auth router only (the browser sends `rf_rt` only under `/api/v1/auth`); no secret, since cookies aren't signed. `readRefreshCookie(req)` accepts only a non-empty string: `req.cookies` is typed `any`, and cookie-parser turns a `j:`-prefixed value into parsed JSON, so anything else counts as no cookie.

**Origin check** (`src/middleware/requireTrustedOrigin.ts`)
- Router-level on `/api/v1/auth`, so every state-changing auth route gets it. Skips GET, HEAD and OPTIONS.
- An `Origin` header that is present and not in `CORS_ORIGIN` (including `null`) → 403 `UNTRUSTED_ORIGIN`. A missing `Origin` is allowed: browsers always send it on cross-site POSTs (the CSRF case); curl and servers don't.
- A second layer on top of `SameSite=Strict`. It also blocks **login CSRF** (a hostile page logging your browser into the attacker's account), which SameSite doesn't cover because login needs no cookie.
- `cors()` has `credentials: true` so a cross-origin production frontend can send and receive the cookie, and (since piece 39b) `exposedHeaders: ['Retry-After']`, without which a page on another origin can't read the header and couldn't count down after a 429 or 503 (test in `src/app.test.ts`).

**Sessions (refresh tokens)** (`src/modules/auth/session.store.ts`)
- A *family* is one login on one device. The refresh token is 32 random bytes (base64url); Redis stores only its SHA-256. Each refresh replaces the token but keeps the family.
- Keys, all with a 30-day sliding TTL:

| Key | Type | Holds |
|---|---|---|
| `auth:rt:<sha256>` | hash | `familyId`, `userId`, `usedAt` (ms, set when rotated) |
| `auth:fam:<familyId>` | hash | `userId`, `createdAt`. Exists = session alive |
| `auth:user:<userId>:fams` | set | the user's family ids, for logout-all |

- `createSession(userId)` writes all three keys and their TTLs in one `MULTI` (whose per-command errors are checked: MULTI does not roll back).
- `rotateSession(token, now?)` is one Lua script, so it is atomic. Results: `INVALID` (unknown token), `REVOKED` (family gone), `RACE` (token already used ≤ 10 s ago: parallel refresh, nothing revoked), `REUSE` (used > 10 s ago: family revoked, likely theft), `OK` (old token marked used, new record written, TTL of the family **and the user set** reset to 30 days). The set gets the same TTL because every family expires at most 30 days after its last refresh, so the set always outlives them.
- `revokeSession(token)` deletes the family and removes it from the set; old token records just expire, since rotation checks the family first. `revokeAllSessions(userId)` reads the set, then in one `MULTI` deletes those families and `SREM`s exactly those ids (deleting the whole set could orphan a family created by a login in between).
- No role in Redis: the refresh endpoint reloads the user from Postgres, so a disabled account or role change applies within one access-token lifetime.
- Limits: `now` comes from the API server's clock (lets tests step past the grace window; multiple servers would need synced clocks). The script builds key names from the token record, which Redis Cluster forbids; fine for one Redis instance.

**Accepting an invite** (`src/modules/auth/invite.service.ts`, `src/lib/inviteTokens.ts`)
- `POST /auth/invite/accept` is public (the one-time token is the credential) and on the auth router, so the Origin check applies. Body: `token` (string, 1–256), `password` (`newPasswordSchema`: 12–128 characters, not trimmed, **no composition rules**, following NIST SP 800-63B; the 128 cap also bounds scrypt work).
- Order: Origin check → per-IP limit (before Zod) → Zod → pre-check → scrypt → transaction → log in.
  1. **Pre-check** (`findLiveInvite`, read-only, no locks): the token's hash must be a live INVITE (`usedAt` null, `expiresAt > now`). Otherwise the generic 400 at once, **without scrypt**, so junk, used, expired and replaced tokens cost one indexed read. Only an optimisation; the claim is the real gate.
  2. **`hashPassword` before the transaction**, so no row locks or pooled connection are held during ~100 ms of scrypt. If scrypt fails, nothing has been claimed and the link still works.
  3. **One transaction:**
     - Lock the **Tenant row first** (`SELECT … WHERE "userId" = … FOR UPDATE`), the same lock order as re-send. Claiming the token first and then waiting for the tenant could deadlock with a re-send holding them the other way round. No Tenant row (e.g. a token on the Owner) → generic 400.
     - **Claim** (`claimInvite`): one conditional `UPDATE … SET usedAt = now WHERE tokenHash = … AND type = INVITE AND usedAt IS NULL AND expiresAt > now`. Count 1 = ours. If two requests race, Postgres makes the second wait on the row and re-checks the condition against the committed row, so it matches nothing: the token works **exactly once**. The clock is read after the lock, so a re-send we waited for has already expired the token.
     - Not a TENANT, or a password already set → generic 400. Archived or login disabled → **403 `LOGIN_DISABLED`** (same as login: said only after the token is proven valid). Every failure rolls back, **including the claim**, so the same link works if the Owner re-enables the tenant.
     - Set `passwordHash`, then expire every other live invite (`expireLiveInvites`).
  4. **After commit:** `startSession` (shared with login): revoke this browser's `rf_rt` session if any, `createSession`, `lastLoginAt`, sign → 200 `{ accessToken, expiresIn: 900, user }`, refresh cookie, `Cache-Control: no-store`.
- **One generic 400 `INVALID_INVITE`** for unknown, malformed, expired, used, replaced, non-tenant and already-active tokens, with a byte-identical body. The endpoint is public: distinct answers would tell whoever holds a link whether the account is already active or a newer invite exists. The fix is the same in every case (ask the Owner for a new invite), so distinct messages would only add frontend branches leading to the same button.
- **Not audited (decision).** SPEC rule 8 audits the Owner's *invite* (piece 6); accepting is the tenant finishing that flow. `AuthToken.usedAt` and `User.lastLoginAt` record **when**, but **not the IP**: a conscious trade-off to avoid an enum migration for a low-risk event. Revisit if accepts ever need investigating (an `INVITE_ACCEPTED` action with the IP).
- Defence in depth for two simultaneous accepts: **three** layers each stop the second one on their own: the Tenant lock (serialises them), the conditional claim (the second matches no row), and the "password already set" check (the second sees the first's committed password). The two-tabs test only fails when all three are removed (verified by mutation). The first two are also tested in isolation: the claim by "link replaced while hashing", the lock by "re-send arrives mid-accept".
- Wrong lock order was tested too: claiming the token before locking the Tenant row makes an accept and a re-send deadlock. Postgres aborts one transaction (Prisma `P2034`, "write conflict or deadlock") and the re-send gets a 500.

**Refresh, logout and logout-all** (`src/modules/auth/auth.service.ts`, `auth.controller.ts`)
- `POST /auth/refresh` needs only the cookie (it is how the page gets an access token on load). Every response has `Cache-Control: no-store`.

| Situation | Response | Cookie |
|---|---|---|
| No cookie (or not a string) | 401 `SESSION_EXPIRED`, no Redis call | cleared |
| `OK`, user active | 200 `{ accessToken, expiresIn: 900, user }` (same body as login) | new token set |
| `OK`, user missing or disabled | family revoked (via the new token, same family), 401 `SESSION_EXPIRED` | cleared |
| `RACE` | 409 `REFRESH_CONFLICT`, nothing revoked | **untouched**: tabs share one jar, which now holds the winner's cookie; clearing it would log the winner out |
| `INVALID` / `REVOKED` / `REUSE` | 401 `SESSION_EXPIRED` (for `REUSE` the script already revoked the family) | cleared |

- After `OK` the user is read from Postgres; the new access token's role comes from there, so a role change applies at the next refresh.
- The service returns `{ status: 'OK' | 'RACE' | 'EXPIRED' }` and the controller maps it to HTTP; both switches end in a `never` exhaustiveness check. Headers set before the throw (the cleared cookie) are kept by `errorHandler`.
- `POST /auth/logout` needs only the cookie, because the access token may already have expired. It returns **204 for any cookie or none** (unknown or already-revoked tokens are a no-op) and clears the cookie. If Redis is down it returns **500 and keeps the cookie**: the revoke runs before the cookie is cleared, so the browser never drops a cookie whose session is still alive in Redis (that session would be orphaned, and the user would wrongly think they were logged out). The user can retry.
- `POST /auth/logout-all` needs an access token (`requireAuth`). It revokes every family in the user's set, writes one `AuditLog` row (`LOGOUT_ALL`, entity `USER`, actor = caller, `ip` normalised like the rate limiter's key), clears this browser's cookie and returns 204.
  - SPEC rule 8 wants the audit row in the same transaction as the change, but the change is in Redis, which can't join a Postgres transaction. The row is inserted first inside `prisma.$transaction`, then the Redis revoke runs, and the transaction commits only if the revoke succeeded. Redis failure → rollback, no row, 500.
  - Remaining gap: the revoke succeeds and then the commit itself fails (sessions gone, no row). Rare, and it fails toward safety. Revoke-then-insert would hit the same gap more often (an insert can fail on a constraint).
  - A refresh racing logout-all is safe either way: if it rotates first, logout-all then deletes that family and the new token dies on its next use; if it runs after, the family is gone (`REVOKED`). A login between `SMEMBERS` and the `MULTI` keeps its new family, which is correct (it happened after the click).
- All three are POSTs on the auth router, so the router-level Origin check covers them.

**Testing** (`vitest.config.ts`, `src/test/`)
- Tests use `TEST_DATABASE_URL` (database name must end in `_test`) and `TEST_REDIS_URL` (must be db 1); `src/test/guard.ts` enforces both and the config fails fast if they are wrong.
- `globalSetup` runs `prisma migrate reset --force` once per run, passing the test URL **explicitly** as the child's `DATABASE_URL` and re-checking that exact value just before. `prisma.config.ts` loads `.env` (dev URL) but dotenv never overrides an already-set variable.
- Each test starts with `FLUSHDB` on db 1 (checked against the live connection's db) and a `TRUNCATE` of every table in `public` except `_prisma_migrations` (after checking `current_database()` ends in `_test`). Tables are read from `pg_tables`, so new models are emptied without editing a list. Files run serially because they share one database and Redis. Docker must be running for every test run.

### Settings
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /settings | O | Billing days, business name and address, time zone. **Built (piece 19)** |
| PATCH | /settings | O | Update (audited). **Built (piece 19)** |

**Settings (piece 19)** (`src/modules/settings/`):
- **`GET /settings`** → 200 `{ settings: { businessName, businessAddress, invoiceGenerationDay, invoiceDueDay, timezone, updatedAt } }`. The seed creates the row (id 1); an unseeded database gives 404 `NOT_FOUND` "Settings not found" on GET and PATCH.
- **`PATCH /settings`** → 200 `{ settings }`. Strict PATCH (§1): `{}` and unknown keys are 400, and no field can be cleared. There's no `warnings` key, because nothing here warns.
  - `businessName` 1–200 characters and `businessAddress` 1–500, both trimmed.
  - `invoiceGenerationDay` and `invoiceDueDay` are integers 1–28.
  - **`timezone`** (trimmed) is accepted if `new Intl.DateTimeFormat('en-US', { timeZone })` doesn't throw, the same call `todayIn` makes, so an accepted zone can never make "today" throw (a 500).
    - **Offsets such as `+05:30` are refused** although Intl accepts them: a fixed offset is not a place and ignores daylight saving.
    - Error: 400 with path `timezone`, "Unknown time zone. Use an IANA name such as Asia/Kolkata."
    - **Stored exactly as sent:** Node 24's ICU resolves `Asia/Kolkata` to the old alias `Asia/Calcutta` in `resolvedOptions()`, so storing the resolved name would silently change the Owner's choice.
    - `Intl.supportedValuesOf('timeZone')` isn't used: it lists canonical names only, and has neither `Asia/Kolkata` nor `UTC`.
    - `Asia/Kolkata`, `Asia/Calcutta` and `UTC` are all accepted (tested).
  - **The due day can't be before the generation day** (SPEC rule 1; the `AppSettings_days` CHECK backs it up).
    - Both sent: the schema checks them, error on `invoiceDueDay`.
    - Only one sent: the service checks it against the stored other day and gives the same 400 shape on the field that was sent ("The generation day (9) must be on or before the due day (8)").
    - Equal days are allowed.
- **Lock:** one transaction.
  1. `lockSettings` (`settings.locks.ts`) reads the row and locks it `FOR UPDATE` in one statement.
  2. The cross-field check.
  3. Only fields whose value really changes are written and go in the audit row `SETTINGS_UPDATED` (entity `SETTINGS`, id `'1'`, `before`/`after`).
  4. A PATCH that sends the stored values back writes nothing: no audit row, and `updatedAt` stays.
  - **Why the lock:** without it, a PATCH of the due day and a PATCH of the generation day can each pass against the old row and together break `AppSettings_days`. The race test showed a 500.
  - **AppSettings is outside the global lock order:** it's a standalone singleton. Readers (`ownerToday`, billing) don't lock it, and this lock is never held while waiting for another one.
  - The race is tested (R1, `settings.routes.test.ts`): real code 10/10; the mutant without `FOR UPDATE` fails 10/10 with `[500, 200]`.
- **Changing the billing days** affects invoices issued from then on. Issued invoices keep their due dates, because invoices are immutable.

### Buildings, floors, flats
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /buildings | O | List, paginated (`?limit&cursor`; `?archived=true` to include archived). **Built (piece 8)** |
| POST | /buildings | O | Create. **Built (piece 8)** |
| GET | /buildings/:id | O | Detail with floors. **Built (piece 8)**. Flats are not nested here (a building can have hundreds); use `GET /flats?buildingId=…` |
| PATCH | /buildings/:id | O | Update. **Built (piece 8)** |
| POST | /buildings/:id/archive | O | Guarded cascade archive (Rule 6); returns `{ building, cascade: { floors, flats } }`. **Built (piece 10a)** |
| POST | /buildings/:id/unarchive | O | Unarchive, restoring the children the cascade archived (matching `archivedAt`, Rule 6); same response. **Built (piece 10a)** |
| DELETE | /buildings/:id | O | Hard delete with its floors and flats, only if none has history (FK Restrict); 204. **Built (piece 10b)** |
| GET | /buildings/:id/floors | O | All floors of a building, sorted by number, not paginated. **Built (piece 8)** |
| POST | /buildings/:id/floors | O | Create a floor. **Built (piece 8)** |
| PATCH | /floors/:id | O | Update. **Built (piece 8)** |
| POST | /floors/:id/archive · /unarchive | O | Archive (cascades to flats) / unarchive (restores the flats it archived); returns `{ floor, cascade: { flats } }`. **Built (piece 10a)** |
| DELETE | /floors/:id | O | Hard delete with its flats, only if none has history; 204. **Built (piece 10b)** |
| GET | /flats | O | List, paginated (`?buildingId&floorId&occupancy=vacant\|occupied&archived&limit&cursor`). **Built (piece 9)**. Each row also has `currentLease: { id, status, moveOutDate, tenants } \| null` (the ACTIVE or NOTICE lease; **piece 17**) |
| POST | /floors/:id/flats | O | Create a flat; returns `{ flat, warnings }`. **Built (piece 9)** |
| GET | /flats/:id | O | Detail: `{ flat, floor, building, occupied, currentLease, leaseHistory }`. **Built (piece 9; lease keys piece 17)**. Its maintenance requests are `GET /maintenance?flatId=`, its expenses `GET /expenses?flatId=` |
| PATCH | /flats/:id | O | Update; returns `{ flat, warnings }`. **Built (piece 9)** |
| POST | /flats/:id/archive · /unarchive | O | Archive / unarchive; returns `{ flat }`. **Built (piece 10a)** |
| DELETE | /flats/:id | O | Hard delete if no history; 204. **Built (piece 10b)** |

**Buildings and floors** (`src/modules/property/`, piece 8)
- Both routers (`/buildings`, `/floors`) sit behind `requireAuth` + `requireRole('OWNER')`, like tenants. Floors are created and listed through their building; a single floor is changed at `/floors/:id`.
- **Building fields:** `name` (1–100), `addressLine1` (1–200), `addressLine2?` (≤ 200), `city`, `state` (1–100, free text), all trimmed. `pincode`: Indian PIN, 6 digits not starting with 0; spaces dropped (`"560 001"` → `560001`); stored as a string.
- **Floor fields:** `number` integer −5…200 (0 = ground, −1 = basement); `label?` (1–50, trimmed). A floor can't move to another building.
- **Lists and detail:** `GET /buildings` is paginated (§1). `GET /buildings/:id` returns `{ building, floors }`; `GET /buildings/:id/floors` returns `{ items }`. Floors are sorted by number. Archived rows are hidden unless `?archived=true` (applies to the buildings list, and to the floors in both floor views). An archived building still answers 200 with `archivedAt` set; unknown or malformed ids are 404.
- **PATCH:** a missing field is left alone; `null` clears an optional one (`addressLine2`, `label`); `{}` is a 400; unknown keys are a 400 (strict objects), so a typo like `pinCode` can't look like a successful save. Create bodies strip unknown keys, like tenants.
- **Archived rows are read-only:** PATCH on an archived building or floor, or creating a floor in an archived building, is **409 `ARCHIVED`**. PATCH is a conditional `updateMany({ where: { id, archivedAt: null } })`; a count of 0 is resolved to 404 or 409 by a re-read. If an archive commits first, Postgres re-checks the condition after waiting and changes nothing. Checking only the floor is enough: a live floor never sits under an archived building (cascade archive; a child can't be unarchived under an archived parent).
- **Duplicate floor number → 409 `FLOOR_NUMBER_TAKEN`** from the `Floor_buildingId_number_key` unique index (no pre-check; same pattern as `EMAIL_TAKEN`), on create and PATCH. An archived floor keeps its number, and the message says so.
- **Creating a floor share-locks its building** (`SELECT … FOR SHARE`, `property.locks.ts`) before checking it isn't archived. The floor's foreign key only takes a KEY SHARE lock, which doesn't conflict with an `UPDATE` of `archivedAt`, so without it "check, then insert" could interleave with piece 10's cascade archive and leave a live floor under an archived building. `FOR SHARE` rather than `FOR UPDATE`: two floor creations in one building needn't wait for each other, but an archive waits for both. A race test pauses a floor creation after the lock and shows a concurrent archive still waiting.
- No audit rows for create or edit (Rule 8 lists archive, unarchive and delete, which come in piece 10).
**Flats** (`src/modules/property/flats.*`, piece 9)
- Routes: `POST /floors/:id/flats` on the floors router (a flat is created through its floor, as a floor through its building); `GET /flats`, `GET /flats/:id`, `PATCH /flats/:id` on a new Owner-only `/flats` router.
- **Fields:** `number` is trimmed and **uppercased**, 1–20 characters, letters and digits in groups joined by a single `-` or `/` (`101`, `A-2`, `G1`, `B/12`, `PH-1`); spaces are rejected rather than collapsed. `bedrooms?` 0–20 (0 = studio), `areaSqft?` 1–100,000, `defaultRentPaise?` 1…Int32 max (it pre-fills a lease, and `Lease_money` needs rent > 0), `defaultDepositPaise?` 0…Int32 max (0 = no deposit), `notes?` 1–2,000 trimmed (Owner-only). PATCH follows the building/floor rules (absent = leave, `null` clears, `{}` or unknown keys 400); `floorId` is not accepted.
- **Flat view:** the flat's own fields plus `occupied`, `floor: { id, number, label }` and `building: { id, name }`, so "101" in an Owner-wide list isn't ambiguous. All loaded in one query (`include`).
- **Occupancy is derived** (`src/lib/occupancy.ts`): a flat is occupied while it has a lease in `LIVE_LEASE_STATUSES` (ACTIVE, NOTICE). `?occupancy=occupied` is `leases: { some: live }` and `vacant` is `leases: { none: live }` (Postgres `EXISTS` / `NOT EXISTS`, served by the `Lease(flatId, status)` index); `none` also matches flats that never had a lease, which `some: { status: { notIn: live } }` would miss. Each item's `occupied` comes from a filtered `_count` of live leases in the same query. Until lease endpoints exist every flat is vacant, which is correct.
- **List filters** are ANDed conditions in one `where: { AND: [...] }` with the cursor, so paging walks the filtered set. A `buildingId` and `floorId` that don't match, or an unknown id, return an empty list (200), not 404; a malformed id or `occupancy` value is 400. `archived` checks the flat's own `archivedAt` (a live flat never sits under an archived parent).
- **Duplicate number on the same floor → 409 `FLAT_NUMBER_TAKEN`** from the `Flat_floorId_number_key` unique index, on create and PATCH. Because numbers are uppercased first, `a-101` collides with `A-101`. An archived flat keeps its number.
- **Same number on another floor of the building:** allowed, with warning `FLAT_NUMBER_IN_BUILDING` (§1 Warnings), e.g. "Flat 101 also exists on floors 0 (archived), 1 and 2 of this building." Archived flats count, because unarchiving one brings the clash back. The query runs in the write's transaction. PATCH warns only when `number` is in the body.
- **Creating a flat locks both parents in the global order:** read the floor's `buildingId` without a lock (it can't change: floor PATCH rejects it), then `FOR SHARE` the building, then the floor (`lockFloorForShare`). If the floor is gone by then (piece 10's hard delete), 404 "Floor not found". An archived building gives 409 (checked first), then an archived floor. Two race tests pause a creation after both locks and show an archive of the floor, and of the building, still waiting.
- **PATCH takes no locks:** it changes only the flat's own row (flats can't move floors), with the same conditional `updateMany` and re-read as floors.

**Archival** (`src/modules/property/archival.*`, piece 10a; Rule 6)
- `POST /buildings|floors|flats/:id/archive` and `/unarchive`, Owner-only, no body. Each runs in one transaction: lock, check, read the clock once, write, audit.
- **Locks** (§1 Lock order): a building action locks the building, then all its floors (id order), then all its flats (id order), every one `FOR UPDATE`. A floor action locks its building `FOR SHARE`, then the floor and its flats `FOR UPDATE`. A flat action locks building and floor `FOR SHARE`, then the flat `FOR UPDATE`. The parent ids come from unlocked reads, which is safe because a flat's floor and a floor's building never change.
- **Guard:** archive is refused with 409 `ARCHIVE_BLOCKED` while any flat in scope has an ACTIVE, NOTICE or DRAFT lease (`ARCHIVE_BLOCKING_LEASE_STATUSES` in `src/lib/occupancy.ts`). One query, run *after* the locks: leases filtered by status and by the flat scope (`{ floor: { buildingId } }`, `{ floorId }` or `{ id }`), sorted by floor number then flat number. The message names up to 10, e.g. "101 (floor 1, ACTIVE), 201 (floor 2, DRAFT)", then "and N more". Because the flats are held `FOR UPDATE`, which conflicts with the KEY SHARE a new lease takes on its flat, no lease can appear between the check and the commit. ENDED and CANCELLED leases don't block.
- **Cascade archive:** one `Date` is read after the locks and written to the parent and to every child **that isn't already archived** (`updateManyAndReturn` with `archivedAt: null`, which also returns the changed ids for the audit rows and the response counts).
- **Unarchive by matching timestamp:** a building or floor restores itself and only the children whose `archivedAt` **equals** its own. A child archived separately earlier has a different stamp and stays archived. A floor or flat can't be unarchived while its parent is archived (409 `ARCHIVED`, naming the building first).
- **Exact equality end to end:** a JS `Date` holds milliseconds; Prisma sends them; the columns are `TIMESTAMP(3)`, which store exactly three fractional digits. The stamp is never produced by SQL `now()` (microseconds, rounded when stored), and the value compared on unarchive is read back through the Prisma client, the same path that wrote it, not through `$queryRaw`. A test sets a flat to the cascade's stamp + 1 ms and checks it stays archived.
- **Already in that state:** archiving an archived row is 409 `ARCHIVED` ("This building is already archived."); unarchiving a live one is 409 `NOT_ARCHIVED`. Not a silent 200: the state may have come from a cascade or another tab, and a no-op must not write an audit row. A client retrying after a lost response treats "already archived" as done.
- **Audit (Rule 8):** one `AuditLog` row per entity changed, written with `createMany` in the same transaction (`recordAudits`). The parent row has `before: { archivedAt }`, `after: { archivedAt, cascade: { floors, flats } }` (floor: `{ flats }`; flat: no `cascade`); each child row has `after.cascadeFrom: { entityType, entityId }` naming the parent. One row per entity because the audit index is `(entityType, entityId, createdAt)`: a flat's own history should show its building's cascade archived it.
- **Races** (deterministic tests, each run 10 times against a mutant): a flat creation waits for a building archive, then gets 409; a second archive of the same building waits, then gets "already archived" (with `FOR SHARE` instead of `FOR UPDATE` on the building, the two deadlocked); a floor unarchive waits for a building archive, then gets 409 (reading the building without a lock left a live floor under an archived building).

**Hard delete** (`src/modules/property/deletion.*`, piece 10b; Rule 6)
- `DELETE /buildings|floors|flats/:id`, Owner-only, 204 with no body. For undoing data-entry mistakes; anything with history is archived instead. Archived rows can be deleted too (archiving first isn't required), and deleting frees the number.
- **Cascades through empty children:** deleting a building deletes its flats, then its floors, then itself; deleting a floor deletes its flats, then itself; all in one transaction. A mistaken building usually already has its floors and flats, and deleting them one by one would be poor UX.
- **No history pre-check:** every relation is `onDelete: Restrict`, so if a Lease, Expense, MaintenanceRequest, Document or Announcement refers to any row being deleted, Postgres refuses (`P2003`), the whole transaction rolls back (nothing is deleted, not even the children without history), and the answer is **409 `DELETE_BLOCKED`**: "Can't delete this building: it has history (leases). Archive it instead." The noun comes from the violated constraint (`foreignKeyViolation` in `src/lib/prismaErrors.ts`, read from the driver adapter's `constraint.index`, the same place as unique violations); an unknown constraint gives "other records refer to it". Any lease blocks, even CANCELLED: it's a financial record.
- **Locks:** the archive's (§1): ancestors `FOR SHARE`, the target and everything under it `FOR UPDATE`. A flat being created under a floor or building being deleted waits for the delete to commit, then finds the parent gone and gets 404 "Floor not found" (piece 9's branch for a floor that disappears between the unlocked read and the lock). Race tests pause a floor delete and a building delete after their locks; without the locks, the creation got 201 and the delete's `deleteMany` then removed the new flat.
- **Audit (Rule 8):** one `ENTITY_DELETED` row per deleted entity. `before` is a snapshot of the row's API view (the row itself is gone); the parent's `after` is `{ cascade: { floors, flats } }` (a lone flat has none); each child's `after` is `{ cascadeFrom: { entityType, entityId } }`.

### Tenants
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /tenants | O | List (`?search&archived&limit&cursor`). **Built (piece 11)**. Each row also has `liveLeases: [{ id, status, flat { id, number }, building { id, name } }]` (**piece 17**) |
| POST | /tenants | O | Create User + Tenant (optionally send the invite). **Built (piece 6)** |
| GET | /tenants/:id | O | **`{ tenant, leases }`** (was `{ tenant }` until piece 17): profile and account status, and the tenant's leases. **Built (piece 11; `leases` piece 17)**; payments and documents are added by their phases as new keys |
| PATCH | /tenants/:id | O | Update name, phone and profile fields. **Built (piece 11)** |
| POST | /tenants/:id/invite | O | (Re)send the invite. **Built (piece 6)** |
| POST | /tenants/:id/disable-login · /enable-login | O | Toggle login (disabling expires invites and revokes sessions). **Built (piece 11)** |
| POST | /tenants/:id/archive · /unarchive | O | Guarded archive (Rule 6) / unarchive (login stays off). **Built (piece 12)** |
| POST | /tenants/:id/email | O | `{ email }` → `{ tenant, result, cancelledInvites }`. **Built (group E)**, see "Changing a tenant's email" |
| GET | /me/profile | T | `{ profile: { name, email, phone, emergencyContactName, emergencyContactPhone } }`. **Built (group E)** |
| PATCH | /me/profile | T | Phone and emergency contact only; name and email go through the Owner. Not audited. **Built (group E)** |

**Changing a tenant's email (group E)** (`tenantEmail.service.ts`)
- **`AWAITING_CONFIRMATION`** for a tenant who can log in: a link goes to the new address (24 hours, `/confirm-email#token=…`), and they use the old one until they open it. A typing mistake would otherwise lock them out. The tenant page shows it as `tenant.pendingEmail { newEmail, requestedAt }`, a key that's there only while a change is waiting. Asking again replaces the earlier request.
- **`CHANGED`** at once for one who can't log in (no password, login off, archived): nothing to lose, and it frees an address stuck on an archived account.
- **When it changes:** live invites, reset links and older confirm links end, `cancelledInvites` says whether to offer a new invite, and the old address gets a notice **without the new one**, because it may have been a stranger's all along. Sessions carry on.
- **Taken address:** the Owner gets `EMAIL_TAKEN` with the tenant's id. The tenant opening a link whose address was taken meanwhile gets the same `INVALID_EMAIL_LINK` as for junk.
- **Confirming takes the link and the current password.** The link proves who reads the new address, the password whose account it is. With the link alone, a stranger at a mistyped address could move the login to themselves and then reset the password. No login is needed: the page asks for the password.
  - **A wrong one** is 400 `WRONG_PASSWORD` at `password`, and the link still works. It counts on the login limits (20 per address, 10 per email and address, 100 per email), under the address the tenant logs in with **now**, so the link gives nobody extra guesses.
  - **Checked again under the lock:** a password reset that commits while scrypt runs makes the old password wrong here too (race test).
  - **Forgotten password:** a reset link to the old address if they can still read it. If not, the Owner turns the login off, changes the email (at once, since nobody can log in), and turns it back on; the tenant then uses "Forgot password?" at the new address. This way there's no confirmation, so the Owner should check the address before turning the login on.
- **Locks:** Tenant → User (`lockAccount`), the clock read after them. Races: an invite accepted during a change, a link used while another request replaces it, one link five times, a password reset while the old password is being checked.

**Tenants and invites** (`src/modules/tenants/`, `src/lib/{mailer,tokens,audit,validation,prismaErrors}.ts`)
- The whole tenants router sits behind `requireAuth` + `requireRole('OWNER')` (router-level, like the Origin check on `/auth`). No Origin check: these routes use a Bearer token, which a cross-site page can't attach.
- `POST /tenants` body: `name` (trimmed, 1–100), `email` (same `emailSchema` as login: trimmed, lowercased, ≤ 254), `phone?` (Indian mobile, below), `sendInvite` (default `true`).
- **Phone:** Indian mobiles only, stored as E.164 `+91XXXXXXXXXX` (what SMS/WhatsApp APIs need). Accepts 10 digits starting 6–9, with an optional `+91` / `91` / `0` prefix and spaces or dashes.
- **One transaction:** create `User` (TENANT, `passwordHash` null, `loginEnabled` true) with its `Tenant` nested; if `sendInvite`, insert the INVITE `AuthToken` and an audit row `TENANT_INVITED` (entity TENANT, `after: { email, expiresAt, replacedInvites }`, never the token or its hash). Creating without an invite is not audited (SPEC rule 8 lists "tenant invite", not creation).
- **201** `{ tenant: { id, userId, name, email, phone, loginEnabled, hasPassword, archivedAt, createdAt }, invite: { expiresAt, emailSent } | null }`. Built by `toTenantView` with explicit copies; `hasPassword` is derived, the hash never leaves.
- **Duplicate email → 409 `EMAIL_TAKEN`.** There is no "does it exist?" query (two requests could both see "no"). The `User.email` unique index decides: the second `INSERT` waits for the first transaction, then fails with Prisma `P2002`. With the pg driver adapter the index name is at `meta.driverAdapterError.cause.constraint.index`, not the classic `meta.target`; `uniqueViolationIndex()` reads it and only `User_email_key` becomes 409. The Owner's email hits the same index.
- **`POST /tenants/:id/invite`** (re-send, or a first invite after `sendInvite: false`):
  - Rate-limited per tenant: 5 per hour (`tenants:rl:invite:<tenantId>`, fixed window) → 429 `RATE_LIMITED`. Owner-only, so this protects the tenant's inbox and the email provider's quota and reputation, not against guessing.
  - Malformed or unknown id → 404 `NOT_FOUND` (a malformed id never reaches Postgres).
  - In one transaction: `SELECT … FROM "Tenant" … FOR UPDATE`, then 409 `INVITE_NOT_ALLOWED` if archived, login disabled, or a password is already set. Then expire every **live** INVITE token (`usedAt` null, `expiresAt > now` → `expiresAt = now`; never deleted, used and expired ones untouched), insert the new token, audit `TENANT_INVITED`. **200** `{ invite: { expiresAt, emailSent: true } }`.
  - **One invite path (piece 22a):** the transaction and the send after it are `inviteTenant(tenantId, actor, ip, { keepLiveInvite })` in `src/modules/tenants/tenantInvites.ts`, shared by re-send and lease activation. It returns `SENT`, `EMAIL_FAILED` or `SKIPPED` with a reason (`ARCHIVED`, `LOGIN_DISABLED`, `HAS_PASSWORD`, `ALREADY_INVITED`), and each caller turns that into its own answer. Re-send keeps the rate limit and maps the skips to its 409 messages and `EMAIL_FAILED` to its 502, so its behaviour is unchanged. Re-send passes `keepLiveInvite: false` (the Owner asked for a fresh link). Activation passes `true`: a tenant who already holds a working link keeps it (`hasLiveInvite` in `inviteTokens.ts` shares its filter with `expireLiveInvites`). `createTenant` keeps its own invite inside its create transaction (the user is born there) and shares only `deliverInvite`.
  - **Lock-order convention** (part of the global lock order, §1): any tenant state change (re-send, accepting an invite, PATCH, disable and enable login, archive and unarchive) locks the Tenant row first (`lockTenantById` / `lockTenantByUserId` in `src/lib/tenantLocks.ts`, `FOR UPDATE`), then touches token or user rows. Two re-sends then run one after the other and exactly one invite is live afterwards; a re-send and an accept queue instead of deadlocking. The clock is read after taking the lock.
- **Invite token** (Decision #55): 32 random bytes (base64url, 256 bits); only `sha256` is stored in `AuthToken.tokenHash` (a fast hash is safe for 256 random bits); 7-day expiry; single use (`usedAt`, piece 7).
- **Link:** `${APP_URL}/accept-invite#token=<raw>`. The fragment is never sent to any server, so the token stays out of access logs (ours, proxies, CDNs) and `Referer` headers, and email link scanners that prefetch GET URLs can't use it up. The accept page (piece 7) reads `location.hash`, POSTs it, and should remove it with `history.replaceState`. Remaining exposure: browser history (single use + 7 days limit it).
- **Mailer (Strategy pattern):** `Mailer { sendInvite(email), send(message) }`. `createMailer` picks the strategy at startup: the console (prints the link) or, since group E, Resend (§4.3). Tests swap in `FakeMailer` (`src/test/fakeMailer.ts`) with `vi.mock`.
- **The email is sent after the commit,** so nothing is ever sent for a rolled-back tenant or token. If it fails after the commit, the tenant and token exist but nothing arrived:
  - create: still **201** with `invite.emailSent: false` (a 5xx would make the Owner retry the create and hit 409); recovery is "Re-send invite".
  - re-send: **502 `EMAIL_SEND_FAILED`** (sending is the whole request); the new token exists, and retrying replaces it.
  - The failure is logged as `{ tenantId, error }` with the raw token redacted from the provider's message. The raw token lives only in memory between the commit and the send: never in an `Error`, the audit row, the response or a log outside dev.
- **`APP_URL`** (env; since group E the worker needs it too): the frontend's URL for emailed links. Defaults to `http://localhost:5173`; must be `https://` in production (validated at startup).

**Tenant management (piece 11)** (`tenants.service.ts`, `tenantLogin.service.ts`, `auth/auth.service.ts` `startSession`)
- **List** `GET /tenants`: `{ items: TenantView[], nextCursor }`, id order (oldest first), the shared cursor paging; archived tenants hidden unless `archived=true` (`queryFlagSchema`, so `archived=yes` is 400). Search, archived filter and cursor are three conditions in one `where: { AND: [...] }`, so the cursor walks the matching set.
- **Search** `?search=`: trimmed, ≤ 100 characters (longer → 400); empty or spaces only = no search. Matches if any of these contains the text:
  - the user's `name` or `email`, ignoring case (Prisma `contains` + `mode: 'insensitive'`, i.e. `ILIKE`);
  - `phone`, with spaces and dashes removed from the search ("98765 43210" and "+91 98765-43210" find `+919876543210`);
  - if the compacted search is all digits and a full-length local form (11 digits starting `0`, or 12 starting `91`), the remaining 10 digits too ("09876543210", "919876543210"). Shorter digit runs are matched as typed: dropping a leading 0 or 91 from a partial number would match far too much.
  - **Wildcards:** Prisma's `contains` does **not** escape `%` and `_` (checked: "a_b" matched "axb", "50%" matched "500", and a lone `\` acted as an escape). `escapeLike` puts a backslash (Postgres LIKE's default escape) before `\`, `%` and `_`, so the text matches literally.
- **Views:** `TenantView` (list) = `id, userId, name, email, phone, loginEnabled, hasPassword, accountStatus, archivedAt, createdAt`. `TenantDetail` (`interface … extends TenantView`) adds `alternatePhone, permanentAddress, occupation, emergencyContactName, emergencyContactPhone, notes, lastLoginAt, updatedAt, invite: { expiresAt } | null` (the live invite). Built from one `tenantInclude` (the user plus their latest INVITE token, `take: 1`; Prisma batches it as one extra query per page). Never a password or token hash.
- **`accountStatus`** is derived, never stored; the first match wins: `DISABLED` (`loginEnabled` false) → `ACTIVE` (has a password) → `INVITE_PENDING` (latest invite unused and unexpired) → `INVITE_EXPIRED` (invited, nothing live: re-send) → `NO_INVITE`. Only the latest invite counts, since a re-send expires older ones. Archived is the separate `archivedAt` flag.
- **PATCH** `/tenants/:id`: strict object, at least one key; absent = leave, `null` = clear. `name` (1–100, can't be null), `phone`, `alternatePhone`, `emergencyContactPhone` (Indian mobile → E.164), `permanentAddress` (1–500), `occupation`, `emergencyContactName` (1–100), `notes` (1–2000, Owner-only). `email`, `loginEnabled`, `archivedAt` and unknown keys → 400. One transaction: Tenant lock → 404 → **409 `ARCHIVED`** if archived → user fields to `User`, the rest to `Tenant`. Allowed while login is disabled. **Not audited** (SPEC rule 8).
- **Disable login** `POST /tenants/:id/disable-login`. Postgres (`loginEnabled`) is the authority; Redis only holds sessions, and the two can't share a transaction, so the order is what makes the ban hold:
  1. One transaction: Tenant lock → 404 → **409 `LOGIN_ALREADY_DISABLED`** → `loginEnabled = false` → `expireLiveInvites` → audit `TENANT_LOGIN_DISABLED` (`before: { loginEnabled: true }`, `after: { loginEnabled: false, expiredInvites }`). An archived tenant may still be disabled: a security action is never blocked.
  2. After the commit, `revokeAllSessions`. If Redis fails: **200 with `sessionsRevoked: false`**, not 500 (a retry would only get 409). The ban still holds: refresh re-reads `loginEnabled` and kills the family, `/auth/me` refuses, and an access token lasts ≤ 15 minutes. The failure is logged as `{ tenantId, error }` only, with any run of 20+ token-like characters in the error masked.
  3. **200** `{ tenant: TenantDetail, sessionsRevoked }`.
- **Enable login** `POST /tenants/:id/enable-login`: one transaction: Tenant lock → 404 → **409 `ARCHIVED`** (unarchive leaves login disabled; enabling is its own step) → **409 `LOGIN_ALREADY_ENABLED`** → **`revokeAllSessions` before the commit** (a clean slate: catches any session a failed disable-time revoke left; if Redis fails, everything rolls back and a retry is safe) → `loginEnabled = true` → audit `TENANT_LOGIN_ENABLED`. Sends no invite: a tenant without a password shows `INVITE_EXPIRED`/`NO_INVITE` and the Owner uses `POST /tenants/:id/invite`. **200** `{ tenant }`.
- **A login or accept already in flight** (`startSession`): after creating the Redis session it records the login with `updateMany({ where: { id, loginEnabled: true }, data: { lastLoginAt } })`; a count of 0 revokes the new session and answers 403 `LOGIN_DISABLED`. Both sides write, then read: login adds its session, then reads `loginEnabled`; disable commits `false`, then reads the session list. If login still sees `true`, its session existed before the revoke listed them, so the revoke removes it; if the disable is uncommitted, Postgres makes the `UPDATE` wait and re-check. No lock needed.
- **Races tested** (each paused deterministically; mutants fail 10/10, real code passes 10/10): disable vs an accept holding the Tenant lock (disable waits; no session survives); disable vs a re-send (disable waits, then expires the new invite); disable during a login paused before `createSession` (403, no session); disable during a refresh paused after `rotateSession` (401, family gone).

**Tenant archival (piece 12)** (`tenantArchival.service.ts`; the shared steps `turnOffAccess` and `revokeSessionsAfterCommit` in `tenantLogin.service.ts`; errors in `src/lib/archivalErrors.ts`)
- **Archive** `POST /tenants/:id/archive`, no body, one transaction:
  1. Tenant lock → 404 → **409 `ARCHIVED`** "This tenant is already archived." (no audit row).
  2. `lockLeasesOfTenantForShare`: every lease they're on, id order (Tenant → Lease, §1).
  3. **The guard** (SPEC rule 6: owes nothing and is owed nothing), five reads through `LeaseTenant`, so primary and co-tenant count the same:
     - leases with status ACTIVE, NOTICE or DRAFT (`ARCHIVE_BLOCKING_LEASE_STATUSES`);
     - invoices with status ISSUED or PARTIALLY_PAID on any lease they're on, ENDED ones included. **Joint liability:** an invoice belongs to the lease and every member owes all of it (rule 9), so a roommate's shared unpaid invoice blocks them too. VOID and PAID don't block;
     - deposits not SETTLED (PENDING, HELD, IN_SETTLEMENT; a deposit row exists only once a lease was activated);
     - **credit not refunded (piece 27c):** ENDED leases with credit whose deposit is SETTLED or absent: "credit not refunded: flat 101 (₹2,000)", fix "refund the credit". Credit beside a deposit being settled is covered by the deposit.
     - **a last day still to come (piece 28c):** ENDED leases whose `moveOutDate` is after today, except BACKED_OUT ones (piece 28d: nobody lived there), so only a renewed lease, for a roommate who leaves at the renewal: "a last day still to come: flat 101 (until 2026-11-30)", fix "wait until their last day has passed". Reads today after the locks.
     - **It stays true afterwards:** a charge, a payment, a credit note, a payment reversal and undoing a credit refund all refuse a lease with an archived member (409 `ARCHIVED`, via `assertNoArchivedMember`), so no money can later become owed to, or by, an archived tenant.
     - Any hit → **409 `ARCHIVE_BLOCKED`** with one message naming them (at most 10 of each, then "and N more"), e.g. "Can't archive this tenant while they have open leases: flat 101 (floor 1, Sunrise Apartments, ACTIVE); unpaid invoices: INV-2026-000001. First end or cancel the leases and get the invoices paid or voided." Nothing changes and no session is touched.
  4. One clock read; `archivedAt = now`; `turnOffAccess` (login off if on, via a conditional `updateMany`; every live invite expired).
  5. Audit, one `createMany`: `ENTITY_ARCHIVED` (`before: { archivedAt: null }`, `after: { archivedAt, expiredInvites }`), plus `TENANT_LOGIN_DISABLED` (`after: { loginEnabled: false, cause: 'ARCHIVED' }`) **only if this archive turned login off**. Two rows so the `TENANT_LOGIN_*` rows alone answer "when could this tenant log in?": every ENABLED has a DISABLED before it.
  6. After the commit, always (even if login was already off, to catch leftovers): `revokeSessionsAfterCommit`. Redis failure → **200 with `sessionsRevoked: false`**, logged as `{ tenantId, error }` only, like disable-login.
  7. **200** `{ tenant: TenantDetail, sessionsRevoked }`. `accountStatus` is `DISABLED`; archived is the separate `archivedAt` flag.
- **Unarchive** `POST /tenants/:id/unarchive`: Tenant lock → 404 → **409 `NOT_ARCHIVED`** → `archivedAt = null` → audit `ENTITY_UNARCHIVED` (`before: { archivedAt }`, `after: { archivedAt: null }`). No guard. **Login stays off**: the way back is unarchive → enable-login → re-send the invite if they never set a password. **200** `{ tenant }`.
- **Archived tenants are read-only:** PATCH and enable-login give 409 `ARCHIVED`, re-send gives 409 `INVITE_NOT_ALLOWED`, accept and login give 403 `LOGIN_DISABLED`. The list hides them unless `archived=true`. Their email stays taken; `POST /tenants` with it gives 409 `EMAIL_TAKEN` "This email belongs to an archived tenant. Unarchive them instead." (a read after the failed insert decides the message).
- **Races tested** (archive paused after taking its locks; real code 10/10, mutants fail 10/10): enable-login waits, then gets 409 `ARCHIVED`; an invite accept waits, then finds the link expired (400); a PATCH waits, then gets 409 `ARCHIVED`. Mutants: archive without the Tenant lock (the other side no longer waits and succeeds); PATCH without its Tenant lock (it locks the User row, then waits for the Tenant row while archive waits for the User row: a deadlock, Prisma `TransactionWriteConflict`, i.e. a 500).

### Leases
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /leases | O | List (`?status&flatId&tenantId&expiringWithinDays&needsEnding&creditToRefund&rentUnbilled&renewalReady`) — `tenantId` matches any roster member. **Built (piece 13; `expiringWithinDays` piece 15; `needsEnding` piece 26b; `creditToRefund` piece 34a; `rentUnbilled` and `renewalReady` piece 50)** |
| POST | /leases | O | Create a DRAFT `{flatId, primaryTenantId, coTenantIds[], …terms}`. **Built (piece 13)** |
| GET | /leases/:id | O | Detail with roster, invoices, deposit, credit. **Built (piece 13)** with the roster; **piece 20** adds `invoices` (the latest 12, newest first), `invoiceSummary` and the `RAISE_CHARGE` action (§5 Invoices); **piece 21** adds `GENERATE_RENT` (ACTIVE, NOTICE, ENDED); **piece 22** adds `deposit`; **piece 24** adds `creditBalancePaise`; **piece 25b** adds `payments` (the latest 12, newest first) |
| PATCH | /leases/:id | O | Edit terms (DRAFT only). **Built (piece 14)** |
| PUT | /leases/:id/tenants | O | Replace the roster `{primaryTenantId, coTenantIds[]}` (DRAFT only). **Built (piece 14)** |
| POST | /leases/:id/activate | O | DRAFT → ACTIVE: deposit, first rent, invites. **Built (piece 22)** |
| POST | /leases/:id/cancel | O | DRAFT → CANCELLED `{reason?}`. **Built (piece 14; the reason: group H)** |
| POST | /leases/:id/notice | O | ACTIVE → NOTICE `{moveOutDate}`. **Built (piece 15)** |
| POST | /leases/:id/withdraw-notice | O | NOTICE → ACTIVE. **Built (piece 15)** |
| POST | /leases/:id/move-out-date | O | Another last day under the same notice `{moveOutDate}`. **Built (group H)** |
| GET | /leases/:id/end-preview | O | What ending on `?moveOutDate=` would do; writes nothing. **Built (piece 26b)** |
| POST | /leases/:id/end | O | → ENDED (move-out) `{moveOutDate, note?}`. **Built (piece 26b)** |
| GET | /leases/:id/back-out-preview | O | What backing out would do; writes nothing. **Built (piece 28d)** |
| POST | /leases/:id/back-out | O | → ENDED (backed out before the start) `{note?}`, body optional. **Built (piece 28d)** |
| POST | /leases/:id/deposit-amount | O | Change a live lease's deposit `{depositPaise, reason}`. **Built (piece 28e)** |
| POST | /leases/:id/renew | O | Create a DRAFT renewal with `previousLeaseId` (copies roster and terms). **Built (piece 16)** |
| GET | /leases/:id/agreement | O | The agreement as a PDF; a draft's is stamped DRAFT. **Built (group G)**, see "The agreement" under Documents |
| GET | /leases/:id/credit | O | Credit balance and statement, newest first (`?limit&cursor`). **Built (piece 24)** |
| POST | /leases/:id/credit/refunds | O | `{requestId, amountPaise, method, paidOn, payeeTenantId, reference}`: credit on an ENDED lease whose deposit is SETTLED or absent. **Built (piece 27c)**, see §5 Deposits "Refunds". Through Razorpay since piece 38c: `{requestId, amountPaise, method: 'RAZORPAY', sourcePaymentId}` |
| POST | /leases/:id/credit/refunds/:refundId/reverse | O | `{reason}`. **Built (piece 27c)** |
| GET | /me/leases | T | Leases I'm on (current and past), with roommates' names. **Built (piece 17)** |
| GET | /me/leases/:id | T | Lease detail (member only; anything else is 404). **Built (piece 17)** |
| GET | /me/leases/:id/agreement | T | The same PDF, for anybody on the lease; a draft is a 404. **Built (group G)** |
| GET | /me/leases/:id/deposit | T | `{ deposit }` with its statement, or `{ deposit: null }`. **Built (piece 37)**, see §5 Deposits "Tenant portal deposit and credit" |
| GET | /me/leases/:id/credit | T | Credit balance and statement, newest first (`limit`, `cursor`). **Built (piece 37)**, same place |

**Lease drafts (piece 13)** (`src/modules/leases/`; locks in `property.locks.ts` `lockFlatForShare` and `src/lib/tenantLocks.ts` `lockTenantsForShare`)
- **Create** `POST /leases`. Body: `flatId`, `primaryTenantId`, `coTenantIds` (default `[]`, at most 9, so a roster of at most 10), `startDate`, `endDate` (`YYYY-MM-DD`, §1 Calendar dates), `monthlyRentPaise` (≥ 1) and `depositPaise` (≥ 0), both **required** (the form pre-fills them from the flat's defaults; the server never copies them, so a forgotten deposit can't silently become ₹0), `noticePeriodDays` (0–365, default 30), `terms` (trimmed, 1–5,000, optional). Unknown keys are stripped.
  - **400s with paths:** `endDate` before `startDate` (path `endDate`); the primary repeated among co-tenants, or a co-tenant twice (path `coTenantIds[i]` of the repeat). Ids are lowercased first, so an upper-case copy of an id counts as a repeat. A past `startDate` is allowed (drafting a lease for an existing tenant).
  - **One transaction, locks in the §1 order:**
    1. The Flat `FOR SHARE`. Missing → **404** "Flat not found" (path `flatId`); archived → **409 `ARCHIVED`** "Flat 101 is archived. Unarchive it first." (path `flatId`).
    2. The roster's Tenants `FOR SHARE OF t` in id order (one query joined to `User` for the names; `OF t` locks only the Tenant rows). Each roster entry is looked up in a `Map`: missing (including the Owner's own user id, which has no Tenant row) → **404** "Tenant not found"; archived → **409 `ARCHIVED`** "Priya Sharma is archived. Unarchive them first." Both carry that entry's path. A tenant whose login is disabled is allowed: a booking doesn't need a login.
    3. Create the Lease (DRAFT) with its `LeaseTenant` rows nested.
    4. **Warning `FLAT_OCCUPIED`** if the flat has an ACTIVE or NOTICE lease: "Flat 101 already has a live lease (ACTIVE). This draft can be activated only after it ends." Drafts and ended leases don't count; several drafts per flat are allowed, and activation (Phase 4) is what refuses a second live lease.
    5. Audit `LEASE_CREATED` (entity LEASE): `after` holds `flatId`, the status, every term and the roster as `{ tenantId, role }`.
  - **201** `{ lease: LeaseDetail, warnings }`.
- **List** `GET /leases`: `{ items: LeaseView[], nextCursor }`, id order (oldest first), the shared cursor paging. Filters, combined with AND: `status` (one `LeaseStatus`, else 400), `flatId`, `tenantId` (any roster member, primary or co-tenant: `EXISTS` on `LeaseTenant`, served by its `tenantId` index).
- **Detail** `GET /leases/:id`: `{ lease: LeaseDetail }`; a malformed or unknown id → 404 "Lease not found".
- **Views:** `LeaseView` = `id, status, startDate, endDate, moveOutDate, monthlyRentPaise, depositPaise, flat { id, number }, floor { id, number, label }, building { id, name }, tenants [{ id, name, role }], memberCount, creditBalancePaise, previousLeaseId, createdAt`, all from one query (`include`), so a list row needs no further request. `LeaseDetail` (`interface … extends Omit<LeaseView, 'tenants'>`) adds `noticePeriodDays, terms, endReason, endNote, activatedAt, endedAt, cancelledAt, updatedAt, previousLease { id, status } | null, renewedBy { id, status } | null` (`renewedBy` is the renewal that isn't CANCELLED), and roster members gain `email, phone, accountStatus, archived`. Piece 20 added `invoices` (the latest 12) and `invoiceSummary`; piece 22 added `deposit { id, status, balancePaise, requiredPaise, invoiceId } | null` (`requiredPaise` is the lease's `depositPaise`). No credit keys until their piece adds them.
- **Roster order:** PRIMARY first, then name (ignoring case), then tenant id, sorted in code by `rosterOrder`. "Primary first" comes from `ROLE_RANK = { PRIMARY: 0, CO_TENANT: 1 } satisfies Record<LeaseTenantRole, number>`, not from SQL `ORDER BY role`: Postgres orders an enum by its declaration order, which would make the rule an accident of how the enum is written. A new role that isn't ranked fails to compile.
- **Races tested** (each paused after taking its lock; real code 10/10, mutants fail 10/10): a tenant archive started while a create holds the tenant waits, then gets 409 `ARCHIVE_BLOCKED` from the new DRAFT; a create started while an archive holds the tenant waits, then gets 409 `ARCHIVED`; a flat archive started while a create holds the flat waits, then gets 409 `ARCHIVE_BLOCKED`. Without the `FOR SHARE` locks each race ends with a lease on an archived tenant or flat (the foreign key's KEY SHARE doesn't conflict with an update of `archivedAt`).

**Lease draft edits (piece 14)** (`leases.service.ts` `updateLease`, `replaceLeaseTenants`, `cancelLease`; the lock in `leases.locks.ts`)
- **Only a DRAFT** can be edited or cancelled. The status is checked under the Lease `FOR UPDATE` lock, **before anything else**, so even an edit that would change nothing is refused on a non-draft: **409 `INVALID_STATUS`** "This lease is ACTIVE. Only a DRAFT lease can be edited." / "…can be cancelled.", and "This lease is already cancelled." for a second cancel.
- **PATCH** `/leases/:id` → 200 `{ lease, warnings }`.
  - Editable: `startDate`, `endDate`, `monthlyRentPaise` (≥ 1), `depositPaise` (≥ 0), `noticePeriodDays` (0–365), `terms` (trimmed, 1–5,000; `null` clears it).
  - Strict like every PATCH: absent = leave, `{}` or an unknown key is 400. **`flatId` is not editable** (a wrong flat means cancel and create again; a lease's flat never changes), nor the status or the roster.
  - Dates: both sent → Zod checks end ≥ start (path `endDate`). One sent → the service compares it with the **stored** other date under the lock and answers a **400 in exactly the Zod shape** (`validationFailed`, no code), pointed at the date sent and naming the stored one: "Start date must be on or before the end date (2027-05-31)". The DB CHECK `Lease_dates` stays as a backstop.
  - Audit `LEASE_UPDATED` with `before`/`after` holding **only the fields that changed** (dates as `YYYY-MM-DD`). Sending the stored values back is a **no-op**: 200, no write (`updatedAt` unchanged), no audit row.
  - Locks: the Lease only (§1 rule 4).
- **PUT** `/leases/:id/tenants` `{ primaryTenantId, coTenantIds }` → 200 `{ lease, warnings }`.
  - Same body rules and paths as create, but strict, and **`coTenantIds` is required**: a default of `[]` would let a client that forgot the key remove every roommate.
  - An unlocked read first gives 404, the flat id (it never changes) and an early status check, so a non-draft reports its status rather than a problem with a name. Then: Flat `FOR SHARE` → the **new** roster's Tenants `FOR SHARE` in id order (`lockRoster`, 404/409 `ARCHIVED` with the entry's path) → Lease `FOR UPDATE` → status re-checked. Removed members aren't locked: removing someone only makes their archive more allowed.
  - Diff against the roster **read under the Lease lock**: delete the removed; **demote before promote** (`LeaseTenant_one_primary` is checked after every statement, so promoting first would briefly make two PRIMARYs); insert the added. Kept members keep their row and `addedAt`. Deleting a draft's `LeaseTenant` rows is allowed: they aren't financial records, and the audit row keeps the old roster.
  - Audit `LEASE_UPDATED` with `before: { tenants }`, `after: { tenants }`, each `{ tenantId, role }`, primary first then by id. The same roster in any order is a no-op (no writes, no audit row).
- **Cancel** `POST /leases/:id/cancel`, no body or `{ reason }` (group H: trimmed, 1–500; kept as `cancelReason` on the lease's detail and in the audit row) → 200 `{ lease }` (no `warnings`: it can't warn). Lease lock → status check → `status = CANCELLED`, `cancelledAt` (clock read after the lock) → audit `LEASE_CANCELLED` (`before: { status: 'DRAFT' }`, `after: { status: 'CANCELLED', cancelledAt }`). The roster stays for history. A cancelled draft no longer blocks a tenant or flat archive.
- **`FLAT_OCCUPIED`** is recomputed on PATCH and PUT, no-ops included: still true, and the edit form is where the Owner looks.
- **`allowedActions`** on `LeaseDetail`: what the Owner can do, named after the endpoints (`UPDATE`, `REPLACE_TENANTS`, `CANCEL`, `RECORD_NOTICE`, `WITHDRAW_NOTICE`, `RENEW`), derived from the status only (`ALLOWED_ACTIONS: Record<LeaseStatus, readonly LeaseAction[]>`). DRAFT lists the three edits, ACTIVE `RECORD_NOTICE` and `RENEW`, NOTICE `WITHDRAW_NOTICE` (even past the move-out date: the click then gets `MOVE_OUT_PASSED`) and `RENEW`, ENDED and CANCELLED none. `RENEW` is listed even when a renewal draft exists (the click gets `ALREADY_RENEWED`); the UI shows a link to `renewedBy` instead of the button. Each later piece adds its action when its endpoint is built, so the UI never shows a button for an endpoint that doesn't exist, and doesn't copy §3.1. It says what the status allows, not that an action will succeed (an occupied flat still refuses activation with an error). **Piece 22:** DRAFT gains `ACTIVATE`, except on a renewal draft (`allowedActionsFor(status, previousLeaseId)`), the one exception to "status only", until renewal activation exists (piece 28). (Pieces 20–21 added `RAISE_CHARGE` and `GENERATE_RENT` to ACTIVE, NOTICE and ENDED; piece 26b added `END` to ACTIVE and NOTICE.)
- **Races tested** (real code 10/10, mutants fail 10/10):
  - a roster change that keeps a member being archived waits for the archive, which is blocked (409), then succeeds. With the Lease locked before the Tenants the two deadlock, and Postgres aborts one (either side may be the victim);
  - archiving a tenant being added waits for the roster change, then is blocked;
  - a PATCH waits for a cancel, then gets 409 `INVALID_STATUS` (with the status read before the lock, it edited a cancelled lease);
  - a second roster change diffs against the first one's result (read before the lock, it left the first one's member behind).

**Notice (piece 15)** (`leases.service.ts` `recordNotice`, `withdrawNotice`, `expiringWhere`; "today" in `src/lib/today.ts`, §1)
- **Record notice** `POST /leases/:id/notice` `{ moveOutDate }` (strict) → 200 `{ lease, warnings }`. Lease `FOR UPDATE` only (§1 rule 4) → 404 → **409 `INVALID_STATUS`** unless ACTIVE ("This lease is NOTICE. Only an ACTIVE lease can be given notice.") → today, read after the lock →
  - `moveOutDate ≥ today`, else a **400 in the Zod shape** on `moveOutDate`: "Move-out date can't be before today (2026-12-10)". The move-out day can be today: it is the last billable day.
  - `moveOutDate ≥ startDate`, else 400 on `moveOutDate` (only possible for a lease activated ahead of a future start; the DB CHECK `Lease_dates` is the backstop).
  - **No rule against `endDate`**: before it is an early exit, after it a holdover ending (§3.1).
  - `status = NOTICE`, `moveOutDate`; audit `LEASE_NOTICE_RECORDED` (`before: { status: 'ACTIVE', moveOutDate: null }`, `after: { status: 'NOTICE', moveOutDate }`).
  - **Warning `NOTICE_SHORTER_THAN_AGREED`** when `moveOutDate < today + noticePeriodDays`: "Move-out on 2027-01-08 is 29 days away; the lease asks for 30 days' notice (2027-01-09 or later)." Exactly `noticePeriodDays` away is enough; 0 never warns. The notice counts from the day the Owner records it, so if the tenant told them earlier the advice can be ignored.
- **Withdraw notice** `POST /leases/:id/withdraw-notice`, no body → 200 `{ lease, warnings }` (`warnings` since piece 26b). Lease lock → 404 → 409 `INVALID_STATUS` unless NOTICE → today → **`today > moveOutDate` → 409 `MOVE_OUT_PASSED`**. On the move-out day itself withdrawing is still allowed (the tenant is still in the flat on their last day). Then `status = ACTIVE`, `moveOutDate = null`; audit `LEASE_NOTICE_WITHDRAWN`. Another date is one call since group H (below).
  - **Warning `MONTH_BILLED_SHORT`** (piece 26b) when this month's RENT invoice stops at the noticed day: "INV-2026-000901 billed December 2026 only to 20 Dec. Not billed: Rent for 21 to 31 Dec 2026 (11 of 31 days), ₹11,000. If you haven't charged for these days yet, raise a charge." A month has one RENT invoice, so nothing would ever bill those days by itself. Not for a VOID invoice (that month was waived).
- **Changing the move-out date** `POST /leases/:id/move-out-date { moveOutDate }` → 200 `{ lease, warnings }` (group H). Before it, the Owner withdrew the notice and recorded a new one, and in between the lease looked as if nobody was leaving.
  - Lease lock → 404 → 409 `INVALID_STATUS` unless NOTICE → today → 409 `MOVE_OUT_PASSED` after the noticed day (on the day itself it's allowed) → 400 at `moveOutDate` for a day before today, before the start, or the same day.
  - **Earlier** can warn `NOTICE_SHORTER_THAN_AGREED`; **later** can warn `MONTH_BILLED_SHORT`, up to the new last day.
  - The audit row is `LEASE_NOTICE_RECORDED` with both days: it's the same notice, recorded again.
  - **Not in `allowedActions`,** which existing tests compare word for word: the button belongs wherever `WITHDRAW_NOTICE` is offered.
  - **Race R-movewd:** moving the day while the notice is withdrawn: `[200, 409]`. Without the Lease lock, 10/10 fail with a 500 (`Lease_move_out`).
- **Locks and archives:** notice and withdraw change only the Lease row, so only the Lease lock. ACTIVE and NOTICE both block a tenant or flat archive, so neither action changes what an archive may do; no race test is needed there. In Phase 4, invoice issuance locks the Lease `FOR UPDATE` and reads `moveOutDate` under it, so a notice and an issue queue.
- **`?expiringWithinDays=N`** (0–365, both ends inclusive): live leases whose **expected last day** is in `[today, today + N]`, today in the Owner's time zone. The last day is `moveOutDate` for NOTICE and `endDate` for ACTIVE; DRAFT, ENDED and CANCELLED never match. **Past ones are left out**: a holdover past `endDate` is normal and would stay "expiring" forever; a NOTICE lease past its move-out date is in `?needsEnding=true` instead. One more term in the list's `AND`, so it combines with `status`, `flatId`, `tenantId` and the cursor; order stays by id (the UI sorts a page by date). **N is parsed strictly** (`/^\d{1,3}$/`, then ≤ 365), not with `z.coerce.number()`, which turns `""` into 0, so `?expiringWithinDays=` is a 400 rather than silently "today only".
- **Test fixtures:** ACTIVE and NOTICE leases are inserted directly until activate exists (Phase 4), with the fields activate and end will set (`leaseFixtureData` in `src/test/propertyHelpers.ts`): NOTICE and ENDED have a `moveOutDate`, ACTIVE does not; `activatedAt` is set once a lease has been ACTIVE.
- **Races tested** (real code 10/10, mutants fail 10/10): a second notice waits for the first, then gets 409 (with the status read before the lock it overwrote the first one's date); a notice that waited on the lock across IST midnight is judged by the new day (with today read before the lock it accepted yesterday's date).

**Renewal (piece 16)** (`leases.service.ts` `renewLease`; `addMonths` and `renewalEnd` in `src/lib/dates.ts`)
- **`POST /leases/:id/renew`**, no body (`z.strictObject({})`, optional: any key is a 400 "Renew takes no body. Change the new draft with PATCH /leases/:id or PUT /leases/:id/tenants.", so a client sending a new rent here isn't silently given the old one) → **201 `{ lease, warnings }`**, the new DRAFT.
- **Which leases:** ACTIVE and NOTICE. DRAFT, ENDED and CANCELLED → 409 `INVALID_STATUS` "This lease is ENDED. Only an ACTIVE lease or one under notice can be renewed." (a draft is edited instead; a returning tenant after an ENDED lease gets a new lease). Renewing a NOTICE lease covers a roommate change (one gave notice, the others sign on) and a tenant who stays after their move-out date has passed (withdraw is then refused).
- **Copied:** `flatId`, rent, deposit, notice period, `terms`, the roster with roles; `previousLeaseId` = the source. Not copied: `moveOutDate`, credit, end fields. Terms and roster are then changed like any draft's, with PATCH and PUT (one tested path per rule; the audit reads "renewed", then "rent changed").
- **Default dates:** start = the source's last day + 1 (`moveOutDate` under notice, else `endDate`, even when that's past for a holdover: "the new rent applies from the 1st" is a normal agreement, and the Owner can PATCH it). Phase 4 activation ends the source the day before, so there's no gap or overlap. End = the same term: whole months stay whole months (`renewalEnd`: 2026-01-01 to 2026-11-30 renews as 2026-12-01 to 2027-10-31, where a day count would give 10-30), any other term keeps its number of days. `addMonths` clamps to the month's end (31 Jan + 1 month = 28 Feb).
- **Locks (§1 rule 2):** unlocked read (404, early 409, the flat and roster) → Flat `FOR SHARE` → the roster's Tenants `FOR SHARE` in id order → the source Lease `FOR UPDATE` → the status again → a renewal that isn't CANCELLED → 409 `ALREADY_RENEWED` → the source's dates (notice and withdraw can change `moveOutDate`) → insert → audit. The pre-read flat and roster stay valid: an ACTIVE or NOTICE lease's are frozen, and its only way out is ENDED, which is final and refused under the lock. The source is locked `FOR UPDATE` though renew doesn't change it, so two renews queue and the second sees the first's draft.
- **One renewal at a time:** the check under the lock, and the partial unique index `Lease_one_renewal_per_lease` as the backstop (§2.5, P2002 → the same 409 code with its own message). A cancelled renewal draft doesn't count, so the lease can be renewed again; the detail's `renewedBy` is the renewal that isn't cancelled.
- **`FLAT_OCCUPIED`** leaves out a renewal draft's own source (on renew, PATCH and PUT): activating the renewal is what ends it, so "can be activated only after it ends" would be wrong. Another live lease on the flat still warns (e.g. the source moved out and a new tenant's lease went live while an old renewal draft lingers). Renew's `warnings` is therefore `[]` today.
- **PATCH on a renewal draft:** a new `startDate` must be after the source's start, else a 400 on `startDate`: "A renewal must start after the start date of the lease it renews (2026-01-01)". Activation sets the source's `moveOutDate` to the day before, which `Lease_dates` needs to be on or after the source's start. The source is never a draft, so its dates are frozen and need no lock.
- **Audit:** `LEASE_CREATED` on the new lease, with create's `after` plus `previousLeaseId` (no new `AuditAction` value, which would need a migration). Nothing on the source, which doesn't change.
- **Links:** the renewal's `previousLease { id, status }` and list rows' `previousLeaseId` ("Renewal" badge); the source's `renewedBy { id, status }`.
- **Races tested** (real code 10/10, mutants fail 10/10): of two renews of one lease, the second waits on the source lock, then gets `ALREADY_RENEWED` from the check (with the check on the unlocked read, both passed it and the index refused the second, with the backstop's message); a tenant archive of a source member waits for a renew, then is blocked, with both results in one assertion (with the Lease locked before the Tenants the two deadlocked and Postgres aborted one).

**Activate (piece 22)** (`leases/leases.activate.ts` `activateLease`; invites through `tenants/tenantInvites.ts`, piece 22a)
- **`POST /leases/:id/activate`**, no body → **200** `{ lease, invites, warnings }`. `lease` is the full detail, whose `invoices` already include the new DEPOSIT and RENT invoices and whose `deposit` is the new Deposit, so the page needs no second call.
- **Unlocked read first:** 404; not DRAFT → 409 `INVALID_STATUS` "This lease is ACTIVE. Only a DRAFT lease can be activated." A **renewal draft** takes the same path plus its own steps (piece 28b, "Activating a renewal" below); until piece 28b it was refused.
- **Locks:** the Flat **`FOR UPDATE`** → the roster's Tenants `FOR SHARE` in id order → the Lease `FOR UPDATE` → money rows → the Counter (inside `issueInvoice`). The Flat is `FOR UPDATE`, not rule 3's `FOR SHARE` (approved Q1): two activations on one flat then queue, and the second sees the first's ACTIVE lease, so the service check is the real guard and `Lease_one_live_per_flat` only the backstop. With `FOR SHARE` they wouldn't block each other and the index alone would decide every race. The Tenant locks are for the lock order only and refuse nothing (`lockRoster` isn't reused: a member a concurrent PUT removed and then archived would wrongly refuse the activation).
- **Checks, under the Lease lock, before any write** (the roster is read again here, so a PUT that committed while we waited is what gets activated):
  1. at least one PRIMARY, else 409 `NO_PRIMARY_TENANT` (at most one is the partial unique index);
  2. no archived member: `assertNoArchivedMember(tx, id, { action: 'activating this lease' })` → 409 `ARCHIVED` "Priya Sharma is archived. Unarchive them before activating this lease.";
  3. no other ACTIVE or NOTICE lease on the flat → 409 `FLAT_OCCUPIED` (§ error codes). Once `end` commits, the next draft can be activated the same day;
  4. `endDate < today` → 409 `TERM_ENDED` at `endDate`; the last day of the term is allowed. A future `startDate` is allowed (activation ahead of move-in).
  - Also the flat's `archivedAt` under the Flat lock (409 `ARCHIVED` "Flat 101 is archived. Unarchive it first.").
- **Writes, one transaction:** `status = ACTIVE`, `activatedAt` (clock read after the locks); if `depositPaise > 0`, a DEPOSIT invoice (one `DEPOSIT` line "Security deposit", due issue + offset) and then the Deposit (`PENDING`, balance 0, `invoiceId` linked); `ensureRentInvoice` for **the current month** (D1: a start later this month is prorated from the start; a start in a later month comes back `NOT_BILLABLE`/`BEFORE_START`, so the job bills it once that month starts; `EXISTS` can't happen on a draft and throws); audit `LEASE_ACTIVATED` (`before: { status: 'DRAFT' }`, `after: { status, activatedAt, tenants, depositInvoiceId, rentInvoiceId }`). Each invoice writes its own `INVOICE_ISSUED`.
- **Warning `BACKDATED_START`** when the start month is before the current one: "This lease started on 2026-09-15. Only December 2026 was billed now; generate September 2026 to November 2026 from the lease page." (one month: "generate November 2026 from the lease page").
- **Invites after the commit**, one member at a time, primary first: `inviteTenant(id, actor, ip, { keepLiveInvite: true })`, so each runs under that tenant's own `FOR UPDATE` (issuing inside the activation, under Tenant `FOR SHARE` only, could leave two live invites when two activations share a tenant). `invites[].result`: `SENT`; `NOT_SENT` (the email failed, or the invite itself threw; the Owner re-sends from the tenant page; logged with the tenant id only); `ALREADY_INVITED` (a working link is kept, approved Q2); `HAS_ACCOUNT`; `LOGIN_DISABLED`. A failed invite never undoes the activation.
- **Rent due before move-in** (approved): activated on 10 Dec for a 12 Dec start, the first month is due 14 Dec (D9), before the tenant moves in, like the deposit. See §4.1 "Which months (D1)".
- **Races tested** (`leases.activate.routes.test.ts`; each pauses one party right after a lock, so a competitor that isn't blocked finishes during the pause):
  - **R1** two drafts on one flat at once: the second waits on the Flat, then gets the service's `FLAT_OCCUPIED`; one ACTIVE, Counter at 2. Real code 10/10. Flat `FOR SHARE`: 10/10 fail (the second runs during the pause); `FOR SHARE` with the P2002 mapping removed: 10/10 fail.
  - **R2A** activate, then a member's archive: the archive waits on the Tenant row, then is blocked by the lease, its two invoices and the deposit. Without activation's Tenant and Lease locks: 10/10 fail (the archive runs during the pause).
  - **R2B** a member's archive first, paused after its lease locks and before its guard: activate waits, the archive is refused by the DRAFT, then activate succeeds. Real code 10/10. **The same mutant (no Tenant or Lease locks) survives here, 0/10, as expected:** activation's `UPDATE` of the lease row still waits on the archive's `FOR SHARE` of that lease (`lockLeasesOfTenantForShare`), and the archive refuses anyway. That shared lease lock is a third barrier; the layer-2 test is where the mutant fails.
  - **R3A / R3B** activate vs a flat archive, both orders: the second party waits on the Flat; the archive is blocked (by the ACTIVE lease, or by the DRAFT). Without activation's Flat lock: 10/10 fail in both orders.
  - **R4A** a roster PUT first, then activate: activate waits and activates the **new** roster (response, audit `after.tenants`, invites). Using the roster from the unlocked read: 10/10 fail.
  - **R4B** activate, then a roster PUT: the PUT waits, then 409 `INVALID_STATUS`. Without the PUT's status re-check under its Lease lock: 10/10 fail (it edits an ACTIVE lease).
  - **R5** a double click: the second waits, then 409; one Deposit, two invoices, Counter at 2. Without activation's status re-check under the lock: 10/10 fail with `[200, 500]` (P2002 on `Deposit.leaseId`).
- **Defence in depth** (`leases.activate.layer2.routes.test.ts`): a DRAFT already blocks the archive of its flat and tenants (layer 1, Phase 3), so in the real races the archive is always refused. This file mocks `ARCHIVE_BLOCKING_LEASE_STATUSES` to drop DRAFT, so the archive passes its guard and commits while activation waits; activation's own locks and checks (layer 2) must then refuse it alone.
  - **L2-T** a member archived (paused after `turnOffAccess`, past its guard) while activation waits on the Tenant row: 409 `ARCHIVED` naming them. Without the archived check: 10/10 fail; without activation's Tenant and Lease locks: 10/10 fail (it reads before the archive commits and activates). **Without the Tenant locks alone it survives (0/10), by design:** the Lease `FOR UPDATE` still waits on the archive's lease `FOR SHARE`, so the Tenant locks are there for a deadlock-free order (§1 rule 2), not for this check.
  - **L2-F** the flat archived (paused after its audit write) while activation waits on the Flat: 409 `ARCHIVED` "Flat 101 is archived. Unarchive it first." Without the `archivedAt` check: 10/10 fail; without the Flat lock: 10/10 fail.

**An online payment in progress (piece 30b)** (`payments/payments.pending.ts` `checkNoPendingPayment`, `pendingPayments`)
- **The rule:** ending a lease, backing out, activating a renewal and changing the deposit each stop a DEPOSIT invoice being collected (for a renewal, the *old* lease's). While that invoice has a PENDING payment they answer 409 `PAYMENT_IN_PROGRESS` and write nothing. So do the three previews, so the Owner learns before filling in the form. The message names every payer and amount.
- **Refused, not failed for them:** failing the payment safely means asking Razorpay first, and a network call doesn't belong inside a money transaction.
- **A pending rent payment doesn't block.** That invoice stays payable after the lease ends. The lease ends on 5 December while December's ₹31,000 is being paid: the ₹26,000 credit note can't go to December (all of it is reserved), so it joins the deposit. If the payment succeeds, the tenants get it back with the deposit; if it fails, the deposit covers December.
- **A FAILED payment doesn't block.** If its money arrives after all, it becomes credit (§3.3).
- **Order:** after each action's own checks, so a wrong date is reported first, and before any write.
- **Locks: unchanged.** Each action already holds the Lease `FOR UPDATE` (both, for a renewal), and checkout inserts its payment under that lock, so none can start between the check and the writes. The races against a real checkout are R-payend (piece 35a, "Checkout").
- **Mutants:** 15 of 15 caught: the check removed at each of its seven places; the renewal checked instead of the old lease (activation and preview); rent counted; FAILED counted; only the first payer named; payers in the wrong order; the invoice's total shown; the check made before the form's own.

**Backing out before the start (piece 28d)** (`leases/leases.backOut.ts`; the shared steps `closeLease` and `previewClose` in `leases.end.ts`)
- **`POST /leases/:id/back-out`** `{ note? }` (strict; the body itself is optional) → **200** `{ lease, moveOut, warnings }`, the same shape as `end`. **`GET /leases/:id/back-out-preview`** → `end-preview`'s shape plus `lastDay`. No last day is sent: it is always the day before the start.
- **When:** ACTIVE or NOTICE, while `today ≤ startDate`. The start day itself is allowed: that morning the Owner knows whether they moved in. From the next day they've lived there, and `end` takes a last day (409 `INVALID_STATUS` "They have lived here since 2026-12-01. End the lease with their last day instead."). Not ACTIVE or NOTICE: 409 (ENDED "This lease has already ended."; others "This lease is DRAFT. Only an ACTIVE lease or one under notice can be backed out of."). A renewal draft waiting: 409 `RENEWAL_DRAFT_EXISTS`, as `end`.
- **What it does:** `end`'s steps (`closeLease`), with `moveOutDate` = the day before the start and `endReason` BACKED_OUT. `planMoveOut` needs no change: `rentForMonth` bills nothing for a lease that ends before it starts, so every RENT invoice is credited in full ("Backed out before moving in on 2026-12-01 (31 of 31 days)") and nothing is billed. Then, as `end`: waiting credit pays what's owed, the unpaid deposit invoice is CLOSED, credit is swept, and the deposit starts settling, or goes straight to SETTLED if it holds nothing. The settlement is piece 27's: a refund, or a cancellation CHARGE deducted from it. A NOTICE lease gets `MOVE_OUT_DIFFERS_FROM_NOTICE`, since the noticed day is replaced.
- **A renewal ACTIVE before its start** backs out the same way. It ends on the old lease's last day (its start − 1); the deposit it brought over settles, and that settlement covers the old lease's unpaid invoices (piece 28c). **The old lease stays ENDED by RENEWED:** ENDED is final, and the history reads true (renewed, then the renewal was backed out of). The tenants still live there until the old lease's last day; if they want to stay on other terms, that's a new lease.
- **Two rules read `moveOutDate`, which for a back-out can be after today** (backing out on 20 Nov from a lease starting 1 Dec gives 30 Nov):
  - *Refund dates* run from the day they backed out (the Owner's date of `endedAt`), not from `moveOutDate`: "The refund date can't be before the day they backed out (2026-11-20)." Otherwise a deposit couldn't be returned until the day before the start. **Not for a backed-out renewal:** its tenants still live there under the old lease until its last day (= the renewal's `moveOutDate`), and the moved deposit still secures those days, so its refunds keep the move-out day. The rule is `endReason = BACKED_OUT AND previousLeaseId IS NULL` (`firstRefundDay`, [refunds.checks.ts](../backend/src/modules/refunds/refunds.checks.ts)).
  - *The archive guard* "a last day still to come" (28c) skips a BACKED_OUT lease: they never lived there. A renewal's tenants are still held back by the old lease, which ends the same day.
- **`allowedActions`:** `BACK_OUT` on ACTIVE and NOTICE up to the start day, and `END` from the start day (both on the start day). Ending with a last day before the start, while today ≤ start, says: "The last day can't be before the start date (2026-12-01). If they never moved in, back out of the lease instead."
- **Audit** `LEASE_ENDED` with `endReason` BACKED_OUT, as `end`'s row.
- **Locks:** the Lease `FOR UPDATE`, then money rows, then Counters, as `end`. Race **R-backjob** (`leases.backOut.races.test.ts`, 10× real, 10× mutant): on the start day, a back-out paused after reading the lease under its lock, and the monthly job. Real: the job waits, finds the lease ENDED and skips it; nothing is billed, 10/10. Back-out without its lease lock: 10/10 fail: the job doesn't wait and bills December to a lease the back-out then ends from its earlier read, crediting nothing, so the job reports `created: 1` and the tenants owe a month they never lived. (Job first is a route test: December billed, then credited in full.)
- **Mutants run once each:** 12, all caught: allowed after the start; the last day = the start (`Lease_backed_out` refuses, 500); `endReason` MOVED_OUT (`Lease_dates` refuses, 500); no renewal-draft check; `rentForMonth`'s guard removed; the credit note's reason not saying they backed out; `BACK_OUT` listed after the start, and `END` before it; `end`'s message not pointing here; refunds dated from `moveOutDate`; the archive guard counting a BACKED_OUT lease. Plus the CHECK mutant `Lease_backed_out` accepting start − 2 on the scratch database: caught by the constraint test, and restored.

**Changing the deposit (piece 28e, §6 item 17)** (`leases/leases.depositAmount.ts`; `deposits/deposits.reads.ts` `readDepositChange`; `deposits/deposits.ledger.ts` `writeRelease`; `credit/credit.transfer.ts` `writeDepositRelease`)
- **`POST /leases/:id/deposit-amount`** `{ depositPaise ≥ 0, reason }` (strict; reason 1–500) → **200** `{ lease, depositChange: { fromPaise, toPaise, heldPaise, stoppedInvoice: { id, number, status: VOID|CLOSED, paidPaise, unpaidPaise } | null, newInvoice: { id, number, amountPaise } | null, releasedPaise, creditApplied } }`. No preview: the lease page already has `deposit { status, balancePaise, requiredPaise, invoiceId }`, which is all the form needs to say "₹10,000 will be released to credit" or "a new invoice for ₹50,000", and the response says what was done.
- **When:** ACTIVE or NOTICE. A DRAFT: 409 `INVALID_STATUS` "This lease is a DRAFT, so nothing has been billed yet. Edit the draft to change its deposit." ENDED: 409 "This lease has ended. Its deposit is settled from what was collected, so its amount no longer changes." CANCELLED: 409. The same amount: 400 at `depositPaise` "The deposit is already ₹60,000." An online order in progress on the open invoice: 409 `PAYMENT_IN_PROGRESS` (piece 30b, below).
- **Steps, B = what the deposit holds:** (1) the open DEPOSIT invoice (at most one: every path that issues one stops the one before) becomes VOID with the reason if nothing was paid on it, else CLOSED, the paid part staying in B; (2) `lease.depositPaise` = the new amount; (3) above B: the Deposit row is created if the lease had none, then a new DEPOSIT invoice for new − B ("Security deposit, changed from ₹60,000 to ₹70,000 (₹20,000 already held)"), which waiting credit may pay at once (`issueInvoice`), and the Deposit points at it; below B: `RELEASE −(B − new)` and `DEPOSIT_RELEASE +(B − new)`, both with the reason, then `applyLeaseCredit`; (4) the deposit's status from its final balance and the new amount.
- **Why "new − B" and not "new − old":** the new invoice covers whatever wasn't collected too. ₹20,000 paid of ₹60,000, changed to ₹70,000, bills ₹50,000. As the renewal's top-up (28b).
- **Why a release to credit, not a refund:** the tenants usually owe rent soon, and credit pays it with no money moving; what's left at move-out is swept back and refunded with the deposit. A refund while the lease is live would need the settlement's rules (recipient, UTR, numbering) on a deposit that isn't being settled.
- **Audit** `LEASE_UPDATED` with the reason, `before { depositPaise, depositStatus, depositBalancePaise }`, and `after` holding the new amount and every row written: the stopped invoice, the new one (whose own INVOICE_ISSUED row follows), both halves of the release, the credit applied.
- **Locks:** the Lease `FOR UPDATE` → money rows → the INVOICE Counter (inside `issueInvoice`). Race **R-depamt** (`leases.depositAmount.races.test.ts`, 10× real, 10× mutant): a change paused after reading the lease and its open deposit invoice under its lock, and a ₹20,000 cash payment on that invoice. Real: the payment waits for the lease, then finds the invoice VOID: `[200, 409]` "INV-2026-000001 is VOID, so it can't take a payment.", 10/10. Change without its lease lock: 10/10 fail with `[500, 201]`: the payment commits, and the change voids the invoice from its earlier read, which `Invoice_void` refuses because it has money on it. (Payment first is the "part paid" route test: it's counted in B.)
- **Mutants run once each:** 14; 13 caught: void with money on it (`Invoice_void`, 500); the new invoice from the amounts instead of B; the release missing; the status not recomputed; the Deposit not repointed; allowed on ENDED; no check for an order in progress; the same amount accepted; the CLOSED refusal removed; the release gate only while IN_SETTLEMENT (the CHECK `Deposit_balance` gives a 500); releases not named; the list offering REVERSE on a CLOSED invoice's payment; `CHANGE_DEPOSIT` missing from ACTIVE (and from NOTICE, caught by the notice tests). **One equivalent:** updating `lease.depositPaise` after the new invoice instead of before. Credit paying that invoice then sets the deposit's status against the old amount, but step 4 sets it again from the final balance, so no result changes. Kept before, and the comment says why step 4 matters.

**Activating a renewal (piece 28b)** (`leases/leases.renew.activate.ts`, `leases.renew.rules.ts`, `leases.chain.ts`, `leases.moveOut.write.ts`; `credit/credit.transfer.ts`; `deposits/deposits.ledger.ts` `writeTransfer`)
- **`POST /leases/:id/activate`** on a draft with `previousLeaseId` → **200** `{ lease, invites, warnings, previousLease: { id, moveOut: { creditNotes, invoices, closedInvoice } }, transfer: { deposit: { carriedOverPaise, requiredPaise, intoDepositPaise, billedPaise, toCreditPaise }, credit: { carriedOverPaise }, topUpInvoice: { id, number, amountPaise } | null } }`. For a first lease `previousLease` and `transfer` are `null`, so the keys are always there.
- **`GET /leases/:id/activate-preview`** → `{ previousLease: { id, lastDay, creditNotes, newInvoices, depositInvoiceToClose } | null, deposit, credit, rent: { month, amountPaise } | null, warnings }`, the same `deposit` and `credit` shapes as the response. Writes nothing. Refuses what makes it meaningless (not a draft, old lease not live, `RENEWAL_NOT_DUE`); the roster and flat checks come from the activation. It can't run `applyLeaseCredit`, so `projectCredit` follows its order (a credit note's own invoice first, then oldest unpaid; the move-out's own invoices last). The tests compare preview and result in three cases.
- **When:** from `activatableFrom` = the 1st of the month of the old lease's last day (`startDate − 1`), else 409 `RENEWAL_NOT_DUE` at `startDate`. From then on that last day is in a month already billed or billed now, so `planMoveOut` settles it exactly as `end` does; earlier, months before it would never be billed. **No lower bound:** a holdover (activated after the renewal started) credits the old lease's billed days after its last day, and the renewal's current month is billed; earlier renewal months get `BACKDATED_START`, as for any lease.
- **Other checks, under the locks:** the old lease ACTIVE or NOTICE, else 409 `INVALID_STATUS` "The lease this renews ended on 2026-11-30, so there's nothing to renew. Cancel this draft and create a new lease." (`end` already refuses while a renewal draft exists); the renewal still starts after the old lease started (`checkRenewalStart`, second layer); `FLAT_OCCUPIED` doesn't count the old lease; then piece 22's checks.
- **Locks:** the Flat `FOR UPDATE` → the renewal's Tenants `FOR SHARE` → **the old lease, then the renewal**, `FOR UPDATE` (`lockRenewalPair`, §1 "Two or more leases") → money rows → Counters, every CREDIT_NOTE before any INVOICE. A departing roommate (on the old lease only) isn't locked: their archive takes their Tenant, then the old lease `FOR SHARE`, and waits for the activation.
- **Writes, one transaction, in this order:**
  1. The old lease ENDED, RENEWED, `moveOutDate = startDate − 1`, by an `updateMany` on ACTIVE/NOTICE. **Before** the renewal becomes ACTIVE: `Lease_one_live_per_flat` is checked on every statement, so the flat must never have two live leases even inside the transaction. (Mutant with the order swapped: the index refuses and activation answers the backstop's `FLAT_OCCUPIED`.)
  2. The renewal ACTIVE.
  3. The old lease's rent settled to its last day (`planMoveOut`, `writeMoveOut`, shared with `end`): credit notes, then invoices (the month of the last day if the job hasn't billed it; extra days past a notice).
  4. `applyLeaseCredit(old)`: waiting credit pays the old lease's unpaid invoices, its deposit invoice included. It matters for credit left waiting by a reversed CREDIT payment (25c); credit notes and new invoices apply credit themselves.
  5. The old deposit invoice CLOSED if still unpaid.
  6. The old deposit: `TRANSFER_OUT −balance`, then SETTLED.
  7. The old credit: `TRANSFER_OUT −balance` ("Moved to the renewal from …").
  8. The renewal: its Deposit first (if it requires one) with `TRANSFER_IN +min(held, required)`; credit `TRANSFER_IN` for what was held above the required amount ("Deposit from the previous lease above the new ₹50,000") and for the old credit ("Credit from the previous lease"); then the top-up DEPOSIT invoice for `required − held` ("Security deposit (₹60,000 carried over from the previous lease)"), which the credit pays as it's issued.
  9. The renewal's current-month rent (`ensureRentInvoice`); credit pays it as it's issued. A renewal that issues nothing keeps its credit for the job's bill. **No final `applyLeaseCredit(renewal)`:** both credit TRANSFER_INs (step 8) come before the top-up and the rent, and `issueInvoice` applies waiting credit, so the top-up is paid first, then the rent, in issue order. Tested: ₹4,000 of moved credit pays the top-up; in a holdover the credited December pays the top-up in full, then most of the renewal's December.
  10. Audit `LEASE_ENDED` on the old lease (`endReason` RENEWED, `renewalId`, its credit notes, invoices, closed invoice, credit applied, the deposit's and credit's TRANSFER_OUT rows) and `LEASE_ACTIVATED` on the renewal (`renewal: { previousLeaseId, depositCarriedOverPaise, creditCarriedOverPaise, topUpInvoiceId }`). Each invoice and credit note writes its own row too.
- **Why `required − held`, not `new − old`:** the top-up also covers whatever the old lease never collected. ₹20,000 held of ₹60,000, renewal ₹66,000 → top-up ₹46,000.
- **Lower deposit:** the excess becomes the renewal's credit, not a refund: the tenants are staying, and credit pays their next rent. A refund is still possible later (27c).
- **Invites** after the commit as piece 22: a new roommate on the renewal is invited.
- **Detail:** `previousLease { id, status, startDate, moveOutDate, endReason }` and `renewedBy { id, status, startDate }` link both ways; `activatableFrom` on a renewal draft; ACTIVATE listed for a renewal draft only when its old lease is live and today ≥ `activatableFrom`.
- **After the switch (piece 28c):** the settlement across the chain, the refusals for money that moved, and the archive guard for a last day still to come are in §5 Deposits, "After a renewal".
- **Races** (`leases.renew.activate.races.test.ts`; activation paused after reading the old lease under its lock, before its first write). Each 10× real, 10× mutant:
  - **R-ren2** a double click: `[200, 409]` "This lease is ACTIVE. Only a DRAFT lease can be activated.", one TRANSFER_OUT. Without the status re-check under the lock: 10/10 fail (the second gets the old lease's message instead; the `updateMany` guard would then stop a second transfer).
  - **R-renpay** a payment on the old deposit invoice while the activation holds the old lease: it waits, then 409 `INVALID_STATUS` (the invoice is CLOSED and the ₹40,000 was billed on the renewal's top-up). Without the old-lease lock: 10/10 fail (the payment goes through first). **The payment-first order didn't tell them apart** (0/10): activation's `UPDATE` of the old lease row waits on the payment by itself, and every money read after it is fresh. So that order was dropped as the test.
  - **R-renjob** the monthly job on 1 Dec while the activation holds the old lease: the job skips the ended lease; December is billed once, to the renewal. Without the old-lease lock: 10/10 fail (the job bills December to the old lease, and the activation, planning from its earlier read, never credits it).
  - **R-rencn** a credit note (₹5,000) on the old lease's paid November while the activation holds the old lease: it waits, then 201; the activation moved no credit, so the note's ₹5,000 stays on the old lease (decision: credit after the switch stays there). Without the old-lease lock: 10/10 fail (the note commits first, the activation moves the ₹5,000 from its later read).
  - **R-chainarch** §1 "Two or more leases": moved to piece 28c, where it runs on a real chain deduction.
- **Other mutants, once each, all caught:** the window a day early and the 1st refused; the old lease's status unchecked (500 from the `updateMany` guard); the last day = the start; the renewal made ACTIVE first; the move-out skipped; the old credit not applied first (caught only after adding the reversed-CREDIT test); the old deposit invoice left open; the old deposit left unsettled; the old credit not moved; the top-up from the old agreed amount; the excess kept in the deposit; the renewal's rent not issued; `FLAT_OCCUPIED` counting the old lease; the projection not paying a credit note's own invoice first. The top-up issued before the renewal's Deposit row exists: caught by the two moved-credit tests (credit pays the top-up as it's issued, and `payInvoice` finds no Deposit for it: 500).

**Ending a lease (piece 26b)** (`leases/leases.end.ts`, `leases.moveOut.ts`, `leases.end.reads.ts`; `credit/credit.sweep.ts`; `invoices/invoices.creditNotes.write.ts`)
- **`POST /leases/:id/end`** `{ moveOutDate, note? }` (strict; `note` trimmed, 1–500) → **200** `{ lease, moveOut: { creditNotes: [{ id, number, invoiceId, amountPaise, reason }], invoices: [{ id, type, month, amountPaise }], closedInvoice: { id, number, unpaidPaise } | null, sweptPaise }, warnings }`. `lease` is the full detail after the end, so its `deposit` and `invoiceSummary` already show the settlement's balance and what's still owed.
- **`GET /leases/:id/end-preview?moveOutDate=`** → `{ creditNotes, newInvoices, depositInvoiceToClose, deposit, creditBalancePaise, warnings }`. Same checks, same errors and the same plan, but nothing is written. Ending can't be undone and issues numbered documents, so the form shows this first. `end` plans again under its lock, so a stale preview can't cause a wrong document.
- **`moveOutDate` is the actual last day**, always sent (the form prefills it from the notice). It may be today, which is billed. Refusals, at `moveOutDate`: after today ("The last day can't be after today (2026-12-17). For a future move-out, record notice instead." or, under notice, "End the lease once they have left."); before the start. Then 409 `INVALID_STATUS` for a lease that isn't live, and `RENEWAL_DRAFT_EXISTS`.
- **Nothing ends a lease automatically.** The job only stops billing after the noticed day; ending starts a settlement, so a person confirms the flat is empty. **`GET /leases?needsEnding=true`** lists NOTICE leases whose day has passed (their last day itself doesn't count; `false` lists all the others).
- **The final month** is decided by `planMoveOut`, a pure function. For each month, `target = rentForMonth(the lease with its actual last day)`, or ₹0 after it, with rent of ₹31,000:

  | The month's RENT invoice | Action | Example |
  |---|---|---|
  | Billed more than the target | Credit note of `total − already credited − target` | Billed in full, left on the 10th: ₹21,000, "Unused days after move-out on 2026-12-10 (21 of 31 days)" |
  | Billed to this notice's day, and they stayed longer | CHARGE for `target − total` | Noticed for the 10th, left on the 15th: ₹5,000, "Rent for 11 to 15 Dec 2026 (5 of 31 days)" |
  | Short for another reason (an earlier notice was withdrawn) | Warning `MONTH_BILLED_SHORT`, no document | |
  | Not billed: the last month, or any month from the noticed one on | `ensureRentInvoice` with the actual day | ₹10,000 for 1–10 December |
  | Not billed: an older month | Warning `UNBILLED_MONTHS`, no document | `generate` still works on an ENDED lease |
  | VOID | Nothing: the month was waived | |

  - **Nothing is rounded twice:** each amount is the difference between two results of `rentForMonth`, so the tenant pays exactly what a prorated invoice would have said.
  - **Earlier credit notes count towards the credit** (the reason then ends ", less ₹1,000 already credited"), or unused days the Owner credited by hand would be credited again. The cost: a goodwill credit on the same invoice is absorbed too. The preview shows `alreadyCreditedPaise`. They never count towards the extra charge, or an old goodwill credit would be charged back.
  - **Why a withdrawn notice gives a warning and not a charge:** the Owner was told to raise a charge when they withdrew it, and the app can't tell whether they did. Charging here could bill the same days twice.
  - **`MOVE_OUT_DIFFERS_FROM_NOTICE`** says when the last day isn't the noticed one. An Owner who is owed rent through the notice period ends the lease on that later day.
- **One transaction:** Lease `FOR UPDATE` → `readMoveOut` → settings and today → the checks → the plan → the lease becomes ENDED → **every credit note, then every invoice** (§1, two Counter rows) → `applyLeaseCredit` → the deposit invoice is CLOSED → the deposit and the sweep (§2.7) → audit. Credit is applied before the deposit leaves PENDING or HELD, because `payInvoice` can't collect after that.
- **The lease's UPDATE is `WHERE status IN ('ACTIVE', 'NOTICE')`**, and no row changed means 409: a second guard, in the database. Ending twice would credit the unused days twice, and no CHECK compares an invoice with its credit notes.
- **SPEC rule 8:** `LEASE_ENDED` holds the closed invoice, `creditApplied`, and the deposit's old and new status and balance with the ids of both sweep rows. Each credit note and invoice also has its own usual entry.
- **Credit after the end (piece 26c):** `applyLeaseCredit` sweeps it (§2.7). The audit row of whatever caused it (`CREDIT_NOTE_ISSUED`, `INVOICE_ISSUED`, `PAYMENT_RECORDED_OFFLINE`, `PAYMENT_REVERSED`) holds `creditSweep { amountPaise, creditTransactionId, depositTransactionId } | null`. The ids stay out of the API response, which has only `sweptPaise`. Tests: `credit.late.routes.test.ts`.
- **Money on a lease in settlement:** credit notes, charges, payments and reversals on its rent and charges all work. A payment on the CLOSED deposit invoice is a 409: "INV-2026-000901 was closed when the lease ended, so it can't take a payment. Record the money on another invoice of this lease, or raise a charge for damages." Reversing a deposit collection is a 409 too, because the balance being settled mustn't change. `unpayInvoice` therefore asks the deposit *before* it touches the invoice: the other way round, taking money off a CLOSED invoice broke `Invoice_closed` and gave a 500.
- **Limits:** there's no undo (a wrong day is corrected with a credit note or a charge). A lease activated ahead of a future start can't be ended before that start.

- **Race tests** (`leases.end.races.test.ts`), each 10× on the real code (all pass) and 10× on mutants. The end pauses right after `readMoveOut`, before its first write: once it has updated the lease row, that update holds the row by itself and would hide a missing `FOR UPDATE`.
  - **R-end2**, a double click: `[200, 409]`, one ₹21,000 credit note. With neither the Lease lock nor the status condition, 10/10 fail with `[200, 200]`: ₹42,000 credited on ₹31,000. **Each guard alone is enough, so each single mutant survives, 0/10** (as in R-rev2).
  - **R-endcn**, a ₹15,000 credit note on the same paid invoice: it waits, then gets 400 "At most ₹10,000 can be credited". Without the lock, 10/10 fail with `[200, 201]`: ₹36,000 credited on ₹31,000, and no CHECK objects.
  - **R-endjob**, the monthly job while December is unbilled: it waits, then skips the lease; one ₹10,000 invoice. Without the lock, 10/10 fail: the job bills the full ₹31,000, and the end finds that invoice where it planned its own and gives a 500, rolling back.
  - **R-endrenew**, creating a renewal draft: `[200, 409]`, no draft. Without the lock, 10/10 fail with `[200, 201]`: a draft that can never be activated.
  - **R-endpay**, paying the unpaid deposit: the payment waits, then finds the invoice CLOSED: `[200, 409]`. Without the lock, 10/10 fail with `[200, 201]`, but **no money is wrong**: the payment commits during the pause, and the end reads the deposit again before settling it, so it ends as if the payment had come first. The test proves the queueing, not a corruption.
  - **R-endarch**, a member's archive holds the lease `FOR SHARE`: the end waits, the archive is refused, then the end succeeds. **Without the archive's lease lock it survives, 0/10, as expected:** the archive reads leases before invoices, so if it sees the lease ended it also sees the rent invoice committed with it. Without the lock *and* with the invoices read first, 10/10 fail: an archived tenant owes ₹10,000. So the lock is what keeps the guard from depending on the order of its reads.
  - **R-2ctr**, two counters: another transaction holds CREDIT_NOTE and then wants INVOICE, while an end that issues both kinds runs. The end waits for CREDIT_NOTE and both succeed. With the invoices issued before the credit notes, 10/10 fail: each holds what the other needs, Postgres reports a deadlock and the end gets a 500. A plain endpoint test also checks the order of the two `allocateNumber` calls, so this mutant is caught without a race too.
**Leases on the flat and tenant pages (piece 17a)** (`flats.service.ts` `getFlat`, `listFlats`; `tenants.service.ts` `getTenantPage`, `listTenants`; the shared list view in `leases.views.ts`)
- **`GET /flats/:id`** gains `currentLease: LeaseView | null` (the ACTIVE or NOTICE lease; drafts don't count, as for `occupied`) and `leaseHistory: LeaseView[]` (every lease of the flat in every status, current included, newest first by `startDate`, then id). Future drafts (the next tenant, a renewal) come first; a draft whose `previousLeaseId` is the current lease is its renewal. **Not paginated:** a flat gets about one lease a year, so decades of history are a few dozen rows, like a building's floors; the paged list stays at `GET /leases?flatId=`. `currentLease` is picked from the loaded history and `occupied` follows it, so the keys can't disagree.
- **`GET /flats`** rows gain `currentLease: { id, status, moveOutDate, tenants } | null`, so a grid shows who lives where. List only: create, update and archive still answer with the plain `FlatView`.
- **`GET /tenants/:id` changed from `{ tenant }` to `{ tenant, leases }`.** `leases` is the tenant's leases as primary or co-tenant, every status, newest first, each a `LeaseView` plus `role` (this tenant's role on it). A sibling key, not a field of `TenantDetail`: PATCH, disable/enable login and archive/unarchive still answer `{ tenant }` (through `getTenant`), because they don't change leases; the page keeps the leases from its GET.
- **`GET /tenants`** rows gain `liveLeases: [{ id, status, flat, building }]` (ACTIVE and NOTICE, newest first; an array because one person may rent two flats). List only.
- **No N+1:** each read is one Prisma call with nested includes; Prisma sends one SQL query per relation level, not per row. Measured with a throwaway script that counted SQL statements: `getFlat` 10 for 1 lease and 10 for 10 leases, `listFlats` 7 and 7 (1 vs 10 occupied flats), `getTenantPage` 11 and 11, `listTenants` 8 and 8.
- **Shared view:** `LeaseView`, `toLeaseView`, `toLeaseMembers` and `leaseListInclude` live in `leases.views.ts`, which imports nothing from tenants, so `tenants.service` can use them without a circular import (`leases.service` imports `tenants.service` for the detail's account status). `isLiveStatus` in `occupancy.ts` checks one status against `LIVE_LEASE_STATUSES`.

**Tenant portal leases (piece 17b)** (`src/modules/me/me.routes.ts`, `src/middleware/requireActiveTenant.ts`, `leases/myLeases.service.ts`)
- **The `/me` router** (mounted at `/api/v1/me`) is guarded as a whole: `requireAuth` → `requireRole('TENANT')` (an Owner gets 403) → **`requireActiveTenant`**. Each feature keeps its handlers in its own module; invoices, payments, maintenance and announcements are mounted on the same router.
- **`requireActiveTenant`:** the access token carries only `userId` and `role`, so it finds the Tenant by `Tenant.userId` (one indexed lookup per request) and stores its id on `req.tenantId` (declared in `src/types/express.d.ts`; read with `getTenantId(req)`). **No Tenant row, or login disabled → 401 `UNAUTHENTICATED`**, the same answer `/auth/me` gives, so a disabled tenant's access token (valid for up to 15 minutes) stops working on the portal at once. Archiving disables login and enable-login refuses an archived tenant, so the one check covers archived tenants too.
- **What a tenant sees:** their own leases (primary or co-tenant) in **ACTIVE, NOTICE or ENDED** (`TENANT_VISIBLE_LEASE_STATUSES` in `occupancy.ts`). DRAFT is the Owner's workspace until activation and CANCELLED never took effect. Everything else, whether another tenant's lease, an unknown or malformed id, or their own draft, is **404 "Lease not found"**, so a tenant can't probe which ids exist.
- **`GET /me/leases`** → `{ items }`, newest first, not paginated (a person's leases are a short list): `id, status, startDate, endDate, moveOutDate, monthlyRentPaise, depositPaise, deposit { status, balancePaise } | null, creditBalancePaise, flat { number }, floor { number, label }, building { name }, roommates [{ name, role, isMe }]`. The portal home takes the first ACTIVE or NOTICE item as "my home". `deposit` and `creditBalancePaise` (piece 37) are the badge, and say whether there's a page to open.
- **`GET /me/leases/:id`** → `{ lease }`: the same plus `building.address { line1, line2, city, state, pincode }`, `noticePeriodDays`, `terms`, `activatedAt`, `endedAt`.
- **Left out on purpose:** roommates' email, phone and account status (personal data the Owner holds; roommates can share it themselves), tenant, flat and building ids (no `/me` route takes them), `allowedActions`, `endNote`, `cancelledAt`, and the renewal links (a roommate added in a renewal wasn't on the previous lease, so the link would 404 for them).
- **Defence in depth:** the view narrows `status` with a type guard (`isTenantVisible`); a lease that got past the filter in a status tenants don't see becomes a 500, not a leak. The mutation run showed it: with the status filter removed, the DRAFT was refused with a 500 rather than shown.

### Invoices
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /invoices | O | List (`?status&type&overdue&leaseId&tenantId&buildingId&month`). **Built (piece 20)**; `month` (billing period, so RENT only) in piece 21 |
| GET | /invoices/:id | O | Detail with lines, payments, credit notes, reminder history. **Built (piece 20)** with the lines; credit notes and CREDIT payments in piece 24; offline payments and what the payment form needs in piece 25b. The reminders sent are `GET /notification-logs?invoiceId=` (group H) |
| POST | /invoices/generate | O | `{leaseId, month}` — idempotent RENT generation. **Built (piece 21)** |
| POST | /invoices | O | Supplementary CHARGE invoice `{leaseId, lines[], requestId?}`, due on SPEC's offset rule (no `dueDate`: D11, piece 20). **Built (piece 20)** |
| POST | /invoices/:id/credit-notes | O | `{amountPaise, reason, requestId?}` — reduce an issued invoice. **Built (piece 24)** |
| POST | /invoices/:id/void | O | `{reason}`; only if nothing is paid, pending or credited. For RENT it waives the month: **a wrong amount needs a credit note, not a void**. **Built (piece 24)** |
| POST | /invoices/:id/remind | O | Manual reminder to all members, once per invoice and day → `{ reminder: { day, recipients [{ name, email }] } }`. 409 `ALREADY_REMINDED`, or `INVALID_STATUS` when nothing is owed. No lock: the day is in the emails' unique key. **Built (group E)** |
| GET | /invoices/:id/pdf | O | Invoice PDF, to download. **Built (piece 72)** |
| GET | /me/invoices | T | Invoices of my leases (`?status&unpaid&leaseId`). **Built (piece 33)** |
| GET | /me/invoices/:id | T | Detail with lines, credit notes and payments (member only). **Built (piece 33)** |
| GET | /me/invoices/:id/pdf | T | The same PDF, members of the lease only: anyone else gets 404. **Built (piece 72)** |

**Invoices (piece 20)** (`src/modules/invoices/`, `src/lib/counter.ts`, `src/modules/leases/leases.members.ts`):
- **`issueInvoice(tx, input)`** (`invoices.issue.ts`) is the one way an invoice is created: CHARGE now; RENT, DEPOSIT, the job and renewal top-ups later.
  - **Precondition:** the caller holds the Lease `FOR UPDATE` and has read the billing settings and today after its locks.
  - **Input** is a discriminated union on `type`: RENT must carry its period (`start`, `end`, `daysBilled`, `daysInMonth`); DEPOSIT and CHARGE can't have one.
  - **Steps:**
    1. `checkLines`: the allowed kinds per type (RENT: `RENT`, `PRORATION_ADJUSTMENT`, `UTILITY`; DEPOSIT: `DEPOSIT`; CHARGE: `OTHER`, `UTILITY`); `PRORATION_ADJUSTMENT` negative and every other kind positive; at least one line; total = Σ, between 1 and Int32 max. A breach is a bug (a plain Error, 500); the DB CHECKs are the backstop.
    2. Due date (§4.1).
    3. Status from `computeInvoiceStatus` (ISSUED).
    4. `allocateNumber`, the last lock.
    5. The invoice with its lines (`sortOrder` = position).
    6. Audit `INVOICE_ISSUED` (entity `INVOICE`; `after` has the number, lease, type, total, dates, period and lines).
  - **Piece 24:** between steps 5 and 6, `applyLeaseCredit` pays the lease's oldest unpaid invoice (usually the new one) from waiting credit, and the audit row's `creditApplied` lists what it paid.
- **`POST /invoices`** → 201 `{ invoice }` (the detail). No `warnings` key.
  - **Body** (strict, unlike other create bodies: unknown keys such as `dueDate` are 400, so money fields are never silently ignored): `leaseId`, and 1–20 `lines` of `{ kind: 'OTHER' | 'UTILITY', description (trimmed, 1–200), amountPaise (positive Int32) }`. Their sum above Int32 max is 400 at path `lines`.
  - **Lock:** `lockLeaseForUpdate`, then the checks, then the settings and today, then `issueInvoice`. No Flat or Tenant locks: the charge only reads the roster.
  - **Refusals**, all at path `leaseId`: no such lease, 404; DRAFT or CANCELLED, 409 `INVALID_STATUS` ("This lease is DRAFT. A charge can be raised on an ACTIVE, NOTICE or ENDED lease."); an archived member, 409 `ARCHIVED` naming them in roster order ("Priya Sharma and Rahul Verma are archived. Unarchive them before adding money to this lease.").
  - **ENDED leases are chargeable** (damages beyond deposit + credit, SPEC rule 10). A charge then blocks the members' archive until it's paid or voided.
  - **Refusals spend no number:** the transaction rolls back, and so does the Counter's `+1`. The checks still come before `issueInvoice`, so the Counter isn't held while they run. (The mutation test showed it: allocating before the checks wasted no number on a refusal, only an extra one on each success.)
- **`assertNoArchivedMember`** (`leases.members.ts`): keeps "an archived tenant owes nothing" true after the archive (Phase 4 Q5). A plain read under the Lease lock, which is enough at READ COMMITTED: tenant archive holds the lease `FOR SHARE` from before its guard until its commit. Reversals use it too (piece 25c).
- **Reads:**
  - A list row: `id`, `number`, `type`, `status`, `overdue`, `issueDate`, `dueDate`, `periodStart`, `periodEnd`, `totalPaise`, `paidPaise`, `balancePaise` (0 when VOID or CLOSED), `lease { id, status }`, `flat`, `floor`, `building` (ids and names), `billTo { id, name }` (the PRIMARY).
  - The detail adds `lines` (in order), `daysBilled`, `daysInMonth`, `voidedAt`, `voidReason`, `closedAt` (piece 26b) and `createdAt`.
  - **`overdue`** is worked out on the server in the Owner's time zone (`ownerToday`, once per request), so a browser elsewhere can't get the day wrong.
  - **`GET /invoices`**: filters `status`, `type`, `overdue` (true or false; absent means both), `leaseId`, `tenantId` (any roster member: joint liability), `buildingId`. Paged **newest first** (§1 Pagination).
  - **`GET /invoices/:id`**: 404 for unknown and malformed ids.
  - **Lease detail:** `invoices` (the latest 12, newest first; "see all" is `GET /invoices?leaseId=`), `invoiceSummary { count, unpaidCount, overdueCount, outstandingPaise }` over all of them, and `RAISE_CHARGE` in `allowedActions` on ACTIVE, NOTICE and ENDED (status only, like the other actions).
- **Race tests** (`invoices.routes.test.ts`, `counter.test.ts`), each 10× on the real code (all pass) and 10× on a mutant (all fail):
  - **Rule 4, order A:** a charge pauses after its roster check, holding the Lease. Tenant archive waits on its Lease `FOR SHARE`, then its guard sees the unpaid invoice: `[201, 409 ARCHIVE_BLOCKED]`. Without the Lease lock: `[201, 200]`, an archived tenant owing money.
  - **Rule 4, order B:** tenant archive pauses after turning off access (past its guard, before its commit). The charge waits on the Lease `FOR UPDATE`, then sees Priya archived: `[200, 409 ARCHIVED]`, no invoice, no number. Without the Lease lock: `[200, 201]`.
  - **Where the pause goes decides what's proved** (as in piece 19's R1): it must sit between the read that decides and the write. Pausing the archive right after its lease lock would let the lock-less mutant's invoice commit before the guard reads, a safe outcome, and the test could never catch the mutant.
  - **R-num:** two charges on different leases. The first pauses holding the Counter, and the second waits on it: numbers 1 and 2. Reading the value and then writing `value + 1` without holding the lock gives both number 1, and the second fails on `Invoice_number_key` (500).
  - **Concurrent rollback** (`counter.test.ts`): A allocates, holds and rolls back; B waited, and gets 1. Allocating outside the transaction gives B 2: a gap.

**Rent invoices (piece 21)** (`src/modules/invoices/invoices.rent.ts`, `invoices.service.ts`):
- **`POST /invoices/generate` `{ leaseId, month }`** (strict body; `month` is `YYYY-MM`, 2000-01 to 2099-12, `monthSchema` in `dates.ts`):
  - **201** `{ invoice, created: true, warnings: [] }` when it's issued now; **200** `{ invoice, created: false, warnings }` when the month already has its invoice, which is returned as it is (no new number, no audit row).
  - **A VOID month** (D10): 200 with the VOID invoice and the warning **`RENT_MONTH_WAIVED`**: "INV-2026-000004 for December 2026 was voided, which waives the month. Rent can't be billed for it again; raise a charge if it's owed after all."
  - **Lock and checks:** the same start as CHARGE (`lockLeaseForMoney` in `invoices.service.ts`, shared): Lease `FOR UPDATE`; 404 at `leaseId`; ACTIVE, NOTICE or ENDED, else 409 `INVALID_STATUS` at `leaseId` ("This lease is DRAFT. Rent can be generated for an ACTIVE, NOTICE or ENDED lease."); `assertNoArchivedMember`. Then the settings and today, then the month rules, then `ensureRentInvoice`.
  - **Month rules**, each a 400 at path `month` (`validationFailed`, the Zod shape; no new error code):
    - a **future month** (after today's month, in the Owner's zone): "Rent for January 2027 can't be generated before that month starts. The monthly job bills it then." A bill for next month would be due before the month it's for.
    - before the lease starts: "This lease starts on 2027-01-15, after December 2026."
    - after the move-out: "This lease's move-out date is 2026-11-10, before December 2026."
    - rounds to ₹0: "The rent for these days rounds to ₹0, so there's nothing to bill."
  - **Past months are allowed**, back to the lease's first month (catch-up). D9 still gives them the full due offset. **Piece 22's `BACKDATED_START` warning** therefore points at generating past months from the lease page, not at CHARGE invoices.
- **`GET /invoices?month=2026-12`** filters by the **billing period** (`periodStart` inside the month, the `periodStart` index), so only RENT invoices match; `month` with `type=CHARGE` is empty.
- **Race R-gen** (`invoices.generate.routes.test.ts`): two generates of one month at once. The first pauses after `allocateNumber` (it has found no invoice and is about to insert); the second waits on the Lease lock, then returns the first's invoice: `[201, 200]`, one invoice, Counter at 1. Real code 10/10. Without the Lease lock 10/10 fail with `[201, 500]`: the second reads "none", waits on the Counter instead, then hits the unique index. (Pausing right after the lock would not catch that mutant: it would read after the first's commit.)

**Credit notes, void and lease credit (piece 24)** (`invoices.creditNotes.ts`, `invoices.void.ts`, `invoices.corrections.ts`, `src/modules/credit/`):
- **`POST /invoices/:id/credit-notes`** `{ amountPaise, reason }` (strict; `reason` trimmed, 1–500) → 201 `{ creditNote, invoice, credit: { applied: [{ invoiceId, number, paymentId, amountPaise }], balancePaise, sweptPaise } }` (`sweptPaise`, here and on payments and reversals, since piece 26c: what went into a deposit being settled, else 0).
  - **Steps:** an unlocked read for the `leaseId` (404) → Lease `FOR UPDATE` → the invoice and its earlier credit notes, read under the lock → the checks → settings and today → the `CN-` number (the last lock) → the CREDIT_NOTE row and the lease's balance `+` → `applyLeaseCredit` with this invoice first → audit.
  - **Refusals:** DEPOSIT, 409 `DEPOSIT_INVOICE`; VOID, 409 `INVALID_STATUS`; over the limit, 400 at `amountPaise`: "At most ₹7,000 can be credited on INV-2026-000901 (total ₹15,000, already credited ₹8,000)." A refusal uses no number.
  - **The limit has no database backstop** (a CHECK sees one row, not a sum), so the Lease lock is its only guard (R-cn2).
  - **On a PAID invoice** it's allowed: the credit waits on the lease for the next bill or the settlement.
- **`POST /invoices/:id/void`** `{ reason }` (strict) → 200 `{ invoice, warnings }`. Same lock. `VOID_BLOCKED` names every reason.
  - **RENT** → the warning `RENT_MONTH_WAIVED`: "Voiding INV-2026-000001 waives the rent for December 2026: it can't be billed again. A wrong amount needs a credit note, not a void. If rent is still owed for the month, raise a charge." The type is on the page already, so the UI shows this *before* the click too.
  - **Why a credit note blocks a void:** otherwise an invoice could be lowered twice. A pending payment reserves the whole invoice, so a credit note's credit goes to another invoice; the payment then fails, and this one looks untouched.
- **No archived-member check** on either: both only lower what a lease owes, so "an archived tenant owes nothing" can't be broken by them. (Raising a charge still has it.)
- **`applyLeaseCredit(tx, leaseId, { today, first? })`** (`credit.apply.ts`): §2.7's rules. Each application is a CREDIT payment, an APPLIED row, the invoice's `paidPaise` and recomputed status. The balance changes by a relative `decrement`, so if a caller ever forgot the lock, `Lease_money` (`≥ 0`) would stop double spending.
- **How SPEC rule 8 is met for lease credit** ("every ledger transaction" is audited): each ledger row is recorded in the audit row of **the action that caused it**, in the same transaction. The CREDIT_NOTE row is in `CREDIT_NOTE_ISSUED` (`creditNoteId`, `number`, `amountPaise`); APPLIED rows are listed in `creditApplied` of `CREDIT_NOTE_ISSUED` or `INVOICE_ISSUED`, each with its `paymentId`, which leads to the one APPLIED row (`(paymentId, type)` is unique). No separate row per application: it would repeat a ledger that's already append-only, dated and typed, without saying why it happened. `CREDIT_TRANSACTION_CREATED` is kept for credit movements the Owner makes directly (a credit refund). **Pieces 25–28 must do the same** for every ledger row they write.
- **`GET /leases/:id/credit`** (`credit.service.ts`) → `{ balancePaise, items, nextCursor }`, newest first. A row: `type`, signed `amountPaise`, `balanceAfterPaise`, `reason`, `occurredOn`, `creditNoteNumber`, `invoice { id, number }`, `payment { id, method }`.
  - The reads share one `REPEATABLE READ` snapshot, so the balances on a page add up even if a credit note commits between them. **Race R-snap** (`credit.routes.test.ts`): the statement pauses right after reading the balance, a ₹2,000 credit note commits, then the statement reads its rows. Real code 10/10: the balance and every row come from before the credit note. At READ COMMITTED 10/10 fail: the old balance beside the new row, so the opening ₹5,000 shows a balance of ₹3,000.
  - Rows are ordered by id. Prisma's UUIDv7 stays in order within one millisecond (checked: 498 same-millisecond pairs, none swapped), which matters because a credit note and its applications can share one.
- **The invoice detail** gains `creditNotes`, `creditedPaise`, `creditablePaise` (the most the form can enter), `payments` and `allowedActions` (`ISSUE_CREDIT_NOTE`, `VOID`). **The lease detail** gains `creditBalancePaise`.
- **`formatRupees`** (`src/lib/money.ts`) writes amounts in messages: Indian grouping, paise only when there are some. Hand-written, not `Intl`, whose output comes from Node's ICU data and can change between versions.

**Request ids on charges and credit notes (group H)** (`invoices.requestId.ts`): `requestId`, a uuid the form makes when it opens, as on payments.
- **Sent again, it's answered, not repeated:** 200 instead of 201, with the same invoice or credit note. The body has no `created`: the status says it. A repeated credit note has `credit: null`, because nothing moved this time.
- **The same id with anything different is refused:** 400 at `requestId`, "This request was already used for something else. Reload the form and try again." A charge compares the lease and every line (kind, text, amount, how many); a credit note the invoice, the amount and the reason, and an id used by a refund of credit is refused too. Answering with the first one would look as if the new one had been made.
- **Looked up under the Lease lock and before every other check,** so a retry gets its answer even when a new one would be refused by now (an archived member, an invoice credited in full).
- **Optional,** so a caller that sends none gets no protection. Both forms send it since piece 86 (§8 "Sent once").
- **Races** (10/10 on the real code, each mutant fails 10/10): **R-reqcharge** and **R-reqnote**, one form sent twice at the same moment: `[200, 201]`, one record (mutant: no Lease lock). **R-reqleases**, one id for two leases at once: they hold different locks, so the unique index decides, and the loser gets the 400 (mutant: the violation not translated, a 500).

**Race tests (piece 24)** (`invoices.corrections.races.test.ts`), each 10× on the real code (all pass) and 10× on a mutant:
- **R-cn2:** ₹10,000 and ₹8,000 credit notes on a ₹15,000 invoice at once. The first pauses after reading "nothing credited yet": `[201, 400]`. Without the Lease lock, 10/10 fail: `[201, 201]`, ₹18,000 credited.
- **R-void A:** a credit note pauses before its commit; a void waits, then gets `VOID_BLOCKED`. A void without the Lease lock, 10/10 fail. When piece 24 ran it, it voided an invoice with money paid on it; since piece 25a the `Invoice_void` CHECK refuses that write, so the mutant now gives a 500.
- **R-void B:** a void pauses after its checks; a credit note waits, then gets `INVALID_STATUS`. A credit note without the Lease lock, 10/10 fail: a credit note on a VOID invoice.
- **R-ctr** (an issue never waits while holding the Counter): a void pauses holding its invoice's row. A charge on the same lease, which has credit to spend on that invoice, waits on the Lease, *before* the Counter, so a charge on **another lease** finishes meanwhile. With a void that skips the Lease lock, 10/10 fail: the first charge takes the Counter, waits on the invoice row, and the other lease's charge is stuck behind it.
- **R-apply:** a credit note on November pauses before its commit while the monthly job bills December. The job waits, then pays December from the credit; none is left beside an unpaid invoice.
  - **Both lock mutants survive, 0/10** (the credit note or the job without its explicit Lease lock), as predicted. Other locks still make the two queue: the credit note has already updated the lease's balance, which locks the Lease row, and the job's new invoice has a foreign key to the Lease (KEY SHARE, which conflicts with `FOR UPDATE`). Each then applies credit after its own write, so whichever runs second sees the other's work. The explicit lock is proved by the races above; this one guards the outcome.

**The invoice as a PDF (piece 72)** (`invoices.pdf.ts`, `invoices.pdf.data.ts`, `invoices.pdf.draw.ts`; shared with receipts: `lib/pdf.ts`, `lib/sendPdf.ts`, `lib/businessDetails.ts`):
- **Drawn at each request, never stored,** like the receipt. An invoice is immutable, but what has been paid or credited isn't, so the footer says "As of" when.
- **It says what it's worth.** VOID, CLOSED and CREDITED (credited in full) are printed across the page, with a sentence under the title. A part that was credited gets the sentence and the credit notes, no stamp. CREDITED never says "nothing is owed": the credit may have gone to another invoice, so the balance line has the last word.
- **The Owner and the tenant get the same page,** so it leaves out what the tenant mustn't see: why an invoice was voided (the Owner's own note), payment references, Razorpay ids, failed and reversed payments. These aren't read from the database at all.
- **"Paid" is added up from the payments listed,** so the rows always come to the total shown, even if a payment lands between two reads.
- **Everybody on the lease is billed,** the primary tenant first (Rule 9).

### Payments
| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | /payments/:id/check | O | Ask Razorpay now: paid, in progress, released or a capture problem. **Built (piece 34b)** |
| POST | /razorpay-refunds/:id/check | O | Ask Razorpay now about one refund through Razorpay. **Built (piece 38b)**; see §5 "Refunds through Razorpay" |
| GET | /payments | O | List (`?from&to&method&status&payerTenantId&leaseId&buildingId&internal&captureProblem&lateCapture`). **Built (piece 25b; `captureProblem` in 31b; `lateCapture` in 34a)** |
| POST | /invoices/:id/payments | O | Record an offline payment `{method, amountPaise, paidOn, payerTenantId, requestId, reference?}` — excess becomes credit. **Built (piece 25b)** |
| POST | /payments/:id/reverse | O | Reverse an offline or CREDIT payment `{reason}`. **Built (piece 25c)** |
| POST | /payments/:id/resolve-capture-problem | O | The Owner has dealt with a capture that didn't match `{note}`. **Built (piece 34a)** |
| POST | /payments/:id/refund-capture-problem | O | Send a capture problem's money back through Razorpay, no body. **Built (piece 38c)**; see §5 "Refunds through Razorpay" |
| ~~POST~~ | ~~/payments/:id/refund~~ | O | **Dropped (piece 38):** a payment is never refunded as a whole. Money is refunded from the deposit or the lease's credit, with `method: 'RAZORPAY'` and the payment as `sourcePaymentId` |
| GET | /payments/:id/receipt | O | Receipt PDF, to download. 404 when the payment has no receipt number. **Built (piece 36)** |
| POST | /me/invoices/:id/pay | T | Start an online payment `{amountPaise, confirmNeedsCheck?}`: what Razorpay's window needs. **Built (piece 35a)** |
| POST | /me/payments/:id/verify | T | After paying: check the signature, then ask Razorpay, so the tenant knows at once (the webhook and the poll remain the backstop). **Built (piece 35b)** |
| GET | /me/payments | T | Payments on my leases, with payer names (`?leaseId&mine=true`). **Built (piece 33)** |
| GET | /me/payments/:id | T | One payment, the same shape as a list row (member only). **Built (piece 33)** |
| GET | /me/payments/:id/receipt | T | The same PDF, for every member of the payment's lease. **Built (piece 36)** |
| POST | /webhooks/razorpay | Public (HMAC-verified) | Razorpay events → 200 `{ received: true }`; 400 bad signature, 413 over 100 KB. **Built (piece 32b, §4.4)** |

**Offline payments (piece 25b)** (`src/modules/payments/`):
- **`POST /invoices/:id/payments`** (strict body) → **201** `{ payment, invoice, created: true, credit: { createdPaise, applied: [{ invoiceId, number, paymentId, amountPaise }], balancePaise, sweptPaise } }`.
  - **Body:** `method` (CASH, UPI_DIRECT, BANK_TRANSFER: nobody can type in a Razorpay or credit payment), `amountPaise`, `paidOn` (`YYYY-MM-DD`), `payerTenantId`, `requestId` (a uuid), and `reference` (optional, 1–100: the Owner may not have the UTR at hand).
  - **Steps:** an unlocked read for the `leaseId` (404) → the payer's Tenant `FOR SHARE` → Lease `FOR UPDATE` → is this `requestId` already recorded? → the invoice and its pending payments (`readPayable`) → the checks → the `RCPT-` number (the last lock) → the payment → `payInvoice` → any excess as OVERPAYMENT and `applyLeaseCredit` → audit.
  - **Refusals:** VOID, and CLOSED since piece 26b, 409 `INVALID_STATUS`; `paidOn` after the Owner's today and a payer who isn't on the lease, both 400 at their fields and reported together. A refusal uses no receipt number.
  - **No archived-member check**, and ENDED leases are fine: a payment only lowers what a lease owes.
- **`requestId` makes a retry safe.** The form creates it once, when it opens. Without it a double click, or a retry after a timeout, would find nothing owed and quietly turn money nobody received into credit.
  - The same id with the same invoice, amount, method, day and payer → **200** with the first payment, `created: false` and `credit: null`; nothing is written. `reference` isn't compared.
  - The same id with any of those different → 400 at `requestId`.
  - The check comes before every other one, so a retry never depends on what the invoice has become since.
  - On one lease the Lease lock makes the second request see the first. On two leases at once it can't, so the unique index decides, and its P2002 becomes the same 400 (R-dup2).
- **`distributePayment`** (`payments.distribute.ts`, piece 31a) is where a successful payment's money goes once its split is decided: the applied part through `payInvoice`, the excess to an OVERPAYMENT row and `applyLeaseCredit`. `recordPayment` and `applyCapturedPayment` use it. It's its own file because `credit.apply.ts` imports `payInvoice` from `payments.settle.ts`, so the two would import each other.
- **`payInvoice`** (`payments.settle.ts`) is what every successful payment does to its invoice: `recordPayment`, `applyCapturedPayment` and `applyLeaseCredit` all go through it. It adds to `paidPaise`, recomputes the status, and on a DEPOSIT invoice writes the COLLECTION and the deposit's new balance and status. A deposit that isn't PENDING or HELD is a 409 `INVALID_STATUS` (not reachable: `end` closes its invoice, and credit skips it).
- **SPEC rule 8:** the audit row `PAYMENT_RECORDED_OFFLINE` holds the ledger rows the payment caused: `deposit` (collected, new balance and status), `creditCreatedPaise` and `creditApplied`. The other callers of `applyLeaseCredit` (`INVOICE_ISSUED`, `CREDIT_NOTE_ISSUED`) list a DEPOSIT invoice in `creditApplied` like any other; its `paymentId` leads to the COLLECTION row.
- **`GET /payments`**: newest recorded first (by id, so a backdated entry shows where it was recorded). `from` and `to` are on `paidOn`, both included; `to` before `from` is 400 at `to`. `internal=false` hides CREDIT and DEPOSIT_ADJUSTMENT rows, for a "money received" screen. Each row has the payer, invoice, lease, flat, floor and building, so the UI makes no calls per row.
- **The invoice detail** gains `pendingPaise`, `availablePaise` (the form can say "₹3,000 of this will become credit" before saving), `members` (the payer dropdown, primary first), `deposit { id, status, balancePaise, requiredPaise }` on DEPOSIT invoices, and the `RECORD_PAYMENT` action on every status but VOID and CLOSED. Its `payments` have `paidOn` in place of `paidAt`, plus `payer`, `reference`, `creditedPaise`, `reversedAt` and `reversalReason`.

**Race tests (piece 25b)** (`payments.races.test.ts`), each 10× on the real code (all pass) and 10× on a mutant (all fail). A payment pauses right after `readPayable`, the read that decides how it's split:
- **R-pay2:** two ₹7,000 payments on a ₹10,000 invoice: `[201, 201]`, ₹7,000 + ₹3,000 applied and ₹4,000 credit. Without the Lease lock the first writes from a stale read, and `Invoice_money` refuses it: 500.
- **R-paycn:** a ₹10,000 payment, then a ₹4,000 credit note: the invoice is PAID by the payment and the ₹4,000 waits as credit. Without the Lease lock: 500.
- **R-payvoid:** a payment, then a void: `[201, 409 VOID_BLOCKED]`. Without the Lease lock the void goes through and the payment gets a 500 from the `Invoice_void` CHECK.
- **R-payarch:** an archive holds the payer's Tenant; the payment waits for it holding nothing: archive 409, payment 201. Without the payer lock the payment holds the Lease and wants the Tenant while the archive wants the Lease: Postgres reports a deadlock and one of them gets a 500.
- **R-dup:** the same request twice: `[201, 200]`, one payment. Without the Lease lock the second doesn't see the first.
- **R-dup2:** the same `requestId` on two leases: `[400, 201]`, one payment, one receipt number used. With the P2002 not mapped: 500.

**Reversals (piece 25c)** (`payments.reverse.ts`):
- **`POST /payments/:id/reverse`** `{ reason }` (strict; 1–500) → **200** `{ payment, invoice, credit: { changePaise, applied, balancePaise, sweptPaise } }`. `changePaise` is what the reversal itself did to the lease's credit: negative when an overpayment's credit was taken back, positive when a CREDIT payment's was returned.
  - **Steps:** an unlocked read for the lease (404) → Lease `FOR UPDATE` → the payment and its invoice, read again (`readReversal`) → the checks → the payment becomes REVERSED → `unpayInvoice` → the credit ledger row → `applyLeaseCredit`, unless it was a CREDIT payment (§2.7) → audit.
  - **No Tenant lock**, unlike recording one: nothing here writes a tenant reference, so no foreign key reaches for a Tenant row.
  - **Refusals**, in this order: `NOT_REVERSIBLE`; already reversed, 409 `INVALID_STATUS` ("RCPT-2026-000001 is already reversed."); a deduction outside IN_SETTLEMENT, 409 `INVALID_STATUS`; an archived member, 409 `ARCHIVED` (the lease would owe money again); a deposit collection on an invoice a deposit change CLOSED, 409 `INVALID_STATUS` (piece 28e, §2.7); `CREDIT_SPENT`; `DEPOSIT_SPENT` (piece 27d; on a live deposit after a release, 28e); a deposit collection once the deposit is SETTLED, 409 `INVALID_STATUS` ("This lease's deposit is SETTLED, so money collected for it can't be reversed: the settlement is final.").
- **The payment keeps its amount, day and receipt number.** The invoice page still lists it, with the reason, and the corrected entry is a new payment with the next number.
- **The status condition is a second guard:** the UPDATE is `WHERE id = … AND status = 'SUCCEEDED'`, and no row changed means 409. A plain payment's reversal writes no ledger row, so without it nothing in the database would stop the same payment being taken off its invoice twice.
- **`unpayInvoice`** (`payments.settle.ts`) mirrors `payInvoice`. It's skipped when the payment was all credit: that payment never touched its invoice, which may be VOID by now.
- **Ledger rows are dated the day of the reversal**, not `paidOn`: the original rows keep the day the money arrived, and corrections never change a past day's statement.
- **SPEC rule 8:** `PAYMENT_REVERSED` holds the reason and every ledger row it caused: `deposit`, `deduction`, `creditReturn` (both rows of a returned sweep, piece 27d), `creditChangePaise`, `creditApplied`, `creditSweep`.
- **`allowedActions: ['REVERSE']`** on each payment, by method and status, and by its deposit for a deduction (only while IN_SETTLEMENT) or a deposit collection (not once SETTLED, piece 27d; not on an invoice a deposit change CLOSED, piece 28e). List items carry `invoice.status` for this. Spent credit, released deposit money, a spent deposit or an archived member shows up as a 409 on the click, as `RAISE_CHARGE` does.

**Corrections during settlement (piece 27d)** (`payments.reverse.ts`, `payments.settle.ts`, `credit/credit.sweep.ts`; tests in `payments.corrections.*.test.ts` and `credit.late.routes.test.ts`). Rules in §2.7.
- **Steps added to a reversal:** when the credit it takes back is missing, `traceSpentCredit` finds where it went. Anything that paid an invoice or was refunded is named (`CREDIT_SPENT`); the swept rest is returned while IN_SETTLEMENT. Then what leaves the deposit (a collection's applied amount, plus the return) is checked against its balance (`DEPOSIT_SPENT`), before anything is written. `returnSweep` writes `CREDIT_RETURN` and `SETTLEMENT_RETURN` before the credit `REVERSAL`, so the lease's credit never dips below 0 within the transaction.
- **Locks:** unchanged, the Lease only. The deposit rows are written under it.
- **R-corrref** (`payments.corrections.races.test.ts`): reversing a ₹60,000 deposit payment, paused after `readReversal`, vs refunding the same ₹60,000. Real code, 10/10: `[200, 400]`, "The deposit has ₹0 left.": the refund waited for the Lease. Without the reversal's Lease lock, 10/10 fail with `[500, 201]`: the refund commits and the reversal's write breaks `Deposit_balance`.
- **Mutants run once each:** 16. One survived the first pass: overwriting the `closedAt` of an invoice `end` had already closed, because the faked clock gave both the same instant. The test now moves the clock forward 5 minutes (within the 15-minute token) and catches it.

**Race tests (piece 25c)** (`payments.reverse.races.test.ts`), each 10× on the real code (all pass) and 10× on mutants:
- **R-spent:** a charge has spent the credit but hasn't committed; reversing its source waits, then gets `CREDIT_SPENT`: `[201, 409]`. Without the Lease lock, 10/10 fail: it reads the old balance, and `Lease_money` (`≥ 0`) refuses the write with a 500.
- **R-rev2:** one ₹4,000 payment reversed twice at once, beside a ₹5,000 one: one 200, one 409, and ₹5,000 still paid. With neither the Lease lock nor the status condition, 10/10 fail with `[200, 200]`: the payment is taken off twice and no constraint objects.
  - **Each guard alone is enough, so each single mutant survives, 0/10.** Without the lock, the second UPDATE waits on the payment row and then matches nothing (covered by the condition). Without the condition, the second request reads REVERSED under the lock.
- **R-revarch:** a reversal pauses after reading "nobody is archived"; the member's archive waits on the Lease, then sees the unpaid invoice: `[200, 409 ARCHIVE_BLOCKED]`. Without the Lease lock, 10/10 fail with `[200, 200]`: an archived tenant owes money.

**Online payments (piece 31b)** (`payments/payments.capture.ts`, `payments/payments.fail.ts`, `lib/savepoint.ts`; tests in `payments.capture.test.ts`, `payments.fail.test.ts`, `payments.afterEnd.test.ts`, `payments.capture.races.test.ts`). Two functions finish an online payment. They have no endpoint: the webhook (32b, §4.4) calls the first; `syncOrder` (34b) calls both, for the poll, the Owner's check, a repeated checkout (35a) and `verify` (35b).
- **`applyCapturedPayment(tx, paymentId, { razorpayPaymentId, orderId, amountPaise, currency, paidAt }, actor)`** takes the caller's transaction, so the webhook stores its event and does this together, or neither. It answers one of:
  - `APPLIED { receiptNumber, appliedPaise }`;
  - `ALREADY_APPLIED`: the same Razorpay payment again, nothing written;
  - `OTHER_CAPTURE`: already paid by a different Razorpay payment, nothing written;
  - `MISMATCH { problem }`: §3.3. FAILED and flagged the first time, nothing written after that.
- **Steps:** Lease `FOR UPDATE` → read the payment again (`lockPayment`) → already flagged, then already paid → compare order, currency, amount (`captureMismatch`) → the split → receipt number and SUCCEEDED → `distributePayment` → audit `PAYMENT_SUCCEEDED`.
- **The split.** `readPayable` leaves out this payment's own reservation (`{ except }`): counted, a full payment would apply ₹0. A roommate's still counts. The invoice takes 0 if it's VOID or CLOSED, or a DEPOSIT invoice whose deposit isn't PENDING or HELD, because `payInvoice` would reopen the first and refuse the second.
- **Values.** `paidAt` is the Razorpay payment's `created_at`, the moment the tenant started paying, and `paidOn` its day in the Owner's time zone. Razorpay documents no time for the capture itself (piece 32a), and this one is the same whether the webhook or the poll reports it. *Trade-off:* started at 23:58 and finished at 00:02 counts as the earlier day. The receipt number uses the year it's recorded, as offline: paid on 31 December and recorded on 1 January gives `paidOn` 2026-12-31 and `RCPT-2027-…`. `failureReason` is cleared (the audit row keeps it), so a paid row never reads "card declined".
- **The savepoint** (`undoIfNull`, one caller). The update that marks the payment SUCCEEDED says `WHERE status IN (PENDING, FAILED) AND captureProblem IS NULL`. The Lease lock means it always finds its row; this is the second layer. If it ever changed 0 rows, the receipt number just taken would leave a gap, so number and update sit inside a `SAVEPOINT`: both are undone, the payment is read again, and the answer is `ALREADY_APPLIED`.
  - *Never an error,* because the webhook would answer 500 and Razorpay would retry.
  - *Instead of rolling the whole transaction back:* the caller's own rows, the webhook's event above all, stay, and no caller needs a retry loop. The cost is three raw SQL statements.
- **`failPendingPayment(tx, paymentId, { reason, actor })`** → `FAILED`, or `NOT_PENDING { status }` with nothing written when something else finished it first. It frees the reservation, runs `applyLeaseCredit` and audits `PAYMENT_FAILED`. `failureReason` keeps Razorpay's own reason if there is one, unless the caller passes a better one (34b); the audit row always has ours.
- **What the Owner sees:** every payment row (list, invoice page, lease page) has `failureReason` and `captureProblem`, null on an ordinary payment. `GET /payments?captureProblem=true` lists the flagged ones that aren't resolved (since 34a). The portal never shows `captureProblem`, only the status `NEEDS_CHECK` (piece 33).
- **`POST /payments/:id/resolve-capture-problem`** (piece 34a, `payments/payments.resolve.ts`) `{ note }` (strict; 1–500) → **200** `{ payment }`.
  - *Refused:* 404 for an unknown id; 409 `INVALID_STATUS` "This payment has no capture problem." or "This was already resolved on 2026-12-20." (the Owner's day). A double click gets the second one, and the first note stays.
  - *One conditional update,* `WHERE captureProblem IS NOT NULL AND captureResolvedAt IS NULL`, with the audit row `CAPTURE_PROBLEM_RESOLVED` in the same transaction. No Lease lock, because no money moves.
  - *The payment row* gains `captureResolvedAt`, `captureResolutionNote` and the action `RESOLVE_CAPTURE_PROBLEM` while it's unresolved. The tenant sees an ordinary FAILED payment afterwards, and never the note.
  - *Race R-resolve2,* two at once: one 200, one 409, one audit row. 10/10. Without the condition, and with a check before an unconditional update, 10/10 fail: both answer 200 and the second note replaces the first.
- **`POST /payments/:id/check`** (piece 34b, `payments/payments.check.ts`), no body → **200** `{ outcome, payment, invoice, releasableAt }`:

| `outcome` | The payment now | `releasableAt` |
|---|---|---|
| `PAID` | SUCCEEDED, by this check or before it | null |
| `IN_PROGRESS` | PENDING: the bank has approved it, and it's under 60 minutes old | 60 minutes after the order |
| `NOT_PAID` | FAILED, the invoice is free; `failureReason` says why | null |
| `CAPTURE_PROBLEM` | FAILED and flagged, resolved or not | null |

  - *`outcome` is read from the payment as stored afterwards,* not from what the check did, so it's right when a webhook got there first. A payment that has succeeded is answered without asking Razorpay.
  - *Nothing approved by the bank: released at once,* even a minute after the tenant opened checkout. If they pay after that, it's a late capture.
  - *Refused:* 404; 409 `INVALID_STATUS` for an offline, internal or refunded payment; 502 `GATEWAY_ERROR` when Razorpay doesn't answer in the first 60 minutes (nothing has changed).
  - *The audit row names the Owner,* for a capture too: their click caused it.
  - *`allowedActions`* has `CHECK` on a PENDING payment, and on a FAILED one that was never flagged: "I paid, but it says failed" gets an answer at once, and after 7 days this is the only way to find the money.
- **`lateCapture`** (piece 34a) on every Owner payment row: an online, SUCCEEDED payment with an excess. Checkout never takes more than the invoice has free and reserves it, so an excess means the reservation was already gone. Late money that still fitted isn't marked: there's nothing to do about it. `GET /payments?lateCapture=true` lists them (it compares two columns of the row, with Prisma's field references).
- **`GET /leases?creditToRefund=true`** (piece 34a): ENDED, credit above 0, and the deposit SETTLED or absent. Mostly money that arrived late. It's the rule behind the lease's REFUND_CREDIT action (`canRefundCredit`), written once more as a database filter beside it; the tests check that the two agree. A lease leaves the list once its credit is refunded. An archived member doesn't hide it.
- **A rent payment still pending when the lease ended** (30b lets it end). December's ₹31,000 is being paid, the last day is 5 December, the deposit is ₹60,000. The ₹26,000 credit note joins the deposit, ₹86,000. Whatever happens the Owner keeps ₹5,000, for five days:

| What happens | December | The deposit | Goes back |
|---|---|---|---|
| It succeeds | PAID | ₹86,000 | ₹86,000 (at most ₹55,000 until it's known) |
| It fails | Deducted | ₹55,000 | ₹55,000 |
| It fails, December is deducted, then the money arrives | Already PAID, takes 0 | ₹31,000 swept in: ₹86,000 | ₹86,000 |
| The same, once the deposit is SETTLED | Already PAID, takes 0 | Stays SETTLED | ₹55,000, then ₹31,000 from the lease's credit |

- **Races,** each 10× on the real code and 10× on mutants:
  - **R-cap2**, one capture reported twice at once: one `APPLIED`, one `ALREADY_APPLIED`, one receipt number. As with R-rev2, each guard alone is enough: the Lease lock removed, 0/10 fail; the status condition removed, 0/10 fail; both removed, 10/10 fail with `APPLIED` twice, the invoice paid twice for one payment.
  - **R-capfail**, capture vs failure: capture first, `NOT_PENDING`; failure first, the capture is a late one. Without the Lease lock both orders fail 10/10, on the CHECKs `Invoice_money` and `Payment_captured`.
  - **R-capend**, a late capture of the rest of the deposit vs `end`: capture first, it's collected; `end` first, it's swept in as credit. ₹60,000 in the deposit either way. Without the Lease lock both orders fail 10/10.
  - **R-caparch**, a late capture vs archiving its payer: capture first, the archive is refused (`ARCHIVE_BLOCKED`, there's credit to refund); archive first, the capture still succeeds. A capture that also locks the Tenant *after* the Lease: 10/10 deadlock (`40P01`) in the first order. Without the Lease lock that order fails 10/10 too.
- **Mutants run once each:** 23, all caught in the end. *The status condition removed* is caught by a test that hands the function an outdated read: it answers `APPLIED` with `RCPT-2026-000002`, where the real code answers `ALREADY_APPLIED`, keeps the caller's `WebhookEvent` row and leaves the Counter at 1. *The savepoint's rollback removed* leaves the Counter at 2. Two mutants first survived and showed weak tests: CLOSED not treated as taking nothing (the deposit's own check hid it, so a deposit change that closes a part-paid invoice is now tested), and R-caparch's Tenant lock (the test paused after both locks; it now pauses right after the Lease).

**Checkout (piece 35a)** (`payments/payments.checkout.ts`, `payments.checkout.reads.ts`, `checkoutRateLimit.ts`; tests in `payments.checkout.routes.test.ts`, `payments.checkout.races.test.ts`). `POST /me/invoices/:id/pay { amountPaise, confirmNeedsCheck? }` → **201** for a new order, **200** for one returned again: `{ created, paymentId, orderId, keyId, amountPaise, currency, businessName, invoiceNumber, payer { name, email, phone }, expiresAt, timeoutSeconds }`. Everything Razorpay's window needs in one call; `timeoutSeconds` is its `timeout` option, so a wrong clock on the tenant's phone doesn't matter.
- **Five steps:**
  1. *Check, without locks* (`checkPayable`): mine and visible (else 404), not PAID, VOID or CLOSED (409 `INVALID_STATUS`), no open capture problem (409 `PAYMENT_NEEDS_CHECK`), the amount fits (400). A typo stops here and never costs the tenant their earlier order.
  2. *The rate limit.*
  3. *My earlier order on this invoice,* if any: `syncOrder`, then a decision from what's stored (§2.7).
  4. *The check again* if step 3 released something (waiting credit may have paid part of the invoice), then *the Razorpay order, with no transaction open.*
  5. *One transaction:* the payer's Tenant `FOR SHARE`, the Lease `FOR UPDATE`, the same check, the insert.
- **Why the order comes before the payment:** no lock is held while Razorpay answers, and every PENDING payment has its order id. If step 5 refuses, the order is abandoned: nobody was given its id, so nobody can pay it.
- **Under the lock Razorpay can't be asked.** If another click of mine has just stored an order, the same amount gets that order back; another amount is 409 `PAYMENT_IN_PROGRESS`.
- **`syncOrder` can be told `'never'` to release** (`ReleaseAfter = number | 'never'`). With it the 60-minute limit is off as well: checkout goes on using the order it asks about.
- **When Razorpay doesn't answer:** creating the order, "You haven't been charged". Asking about an *earlier* order, the message doesn't promise that, because that payment may have gone through.
- **The `receipt`** is the invoice number and 8 random characters: Razorpay refuses a repeated one, and an invoice can be paid in parts.
- **An ended lease can pay** what it still owes. **No check for an archived member:** an unpaid invoice blocks archiving, so under both locks an invoice that can be paid means nobody on its lease is archived.
- **Races,** each 10× on the real code (10/10) and 10× on mutants:
  - **R-pay2on,** two roommates each pay it all: one order, one 400 naming the other.
  - **R-dblclick,** the same part payment twice: one payment, its order id for both (201 and 200). **R-twotabs,** two amounts at once: one 201, one 409. With my own order not looked up under the lock, both fail 10/10: two payments.
  - **R-paycred,** a checkout and a credit note: checkout first, the credit waits beside the reservation; credit first, only the rest can be paid.
  - **R-payend,** a checkout and each of `end`, back-out, renewal activation and deposit change, on the deposit invoice: checkout first, the action answers 409 `PAYMENT_IN_PROGRESS`; action first, the checkout answers 409 `INVALID_STATUS`.
  - **R-payarchon,** a checkout and archiving the payer: checkout 201, archive 409 `ARCHIVE_BLOCKED`, in either order. Without the Tenant lock, checkout first: 10/10 deadlock.
  - *Without the Lease lock* all of the above except R-payarchon fail 10/10, in both orders. A first mutant that took the lock on another connection still waited for the action, so it only failed when the checkout was first; deleting the lock showed both.
- **Mutants run once each:** 43, of which 42 were caught: my own order counted (in `pay` and in the portal), a roommate's not counted, each repeat of the check left out, the order created under the lock, the 10 and 30 minutes moved, `0` and `'never'` swapped, the question not asked, asked for a resolved payment or hidden by the flag, the limit before the checks, every 4xx a refusal. The last one, leaving out an explicit `createdAt`, changed nothing: Prisma fills `now()` from the server's clock, so that line was removed.

**Verify (piece 35b)** (`payments/payments.verify.ts`; tests in `payments.verify.routes.test.ts`, `payments.story.test.ts`). `POST /me/payments/:id/verify { razorpayPaymentId, razorpaySignature }` → **200** `{ outcome, payment, invoice }`, the last two as `GET /me/payments/:id` and `GET /me/invoices/:id` return them. Razorpay's window gives the browser those two values when the tenant has paid.
- **Who:** only the payer, for their own online payment. A roommate's, a cash one or an unknown id is 404: nobody else was handed a signature.
- **The signature** is checked with the order id *we* stored; one sent by the browser is refused as an unknown field (400). Wrong: 400 "We couldn't confirm this payment. If you were charged, it will appear here within about 30 minutes.", logged with the payment id. Nothing changes and Razorpay isn't asked.
- **Then `syncOrder` with `'never'`,** the tenant as the actor. They have just paid, so an order that isn't collected yet is never given up on here, however old it is. A payment that has already succeeded isn't asked about.
- **`outcome` comes from what's stored afterwards,** whoever stored it:

| `outcome` | When | The UI says |
|---|---|---|
| `PAID` | It has succeeded, through this call or a webhook before it | "₹15,000 received", with the receipt number |
| `CONFIRMING` | Not collected yet, or Razorpay didn't answer. Also a payment we had already given up on (`FAILED`): it's accepted when the money comes | "We're confirming your payment. Don't pay again." |
| `NEEDS_CHECK` | Razorpay took something else than we asked for (§3.3) | "The Owner will look at it" |

- **No answer from Razorpay is `CONFIRMING`, not 502:** the signature already proves they paid, and an error would make them pay again. Only `GatewayError` is treated this way; a bug of ours is still a 500.
- **No rate limit.** It reaches Razorpay only with a valid signature, which only Razorpay can make, and stops asking once the payment has succeeded.
- **Safe to repeat.** While `CONFIRMING`, the UI polls `GET /me/payments/:id`, which never calls Razorpay.
- **The whole story** (`payments.story.test.ts`) runs the real endpoints and jobs, with `expectLedgerConsistent` after every step: two roommates pay ₹31,000 in two parts, one after walking away from an order; its webhook comes twice; the lease ends and the deposit is settled; the walked-away order turns out to be paid after all and only the daily re-check finds it; the credit is refunded and both tenants are archived. After the refund the lease leaves `creditToRefund`; the payment stays under `lateCapture`, which is history, not a to-do list.
- **Mutants:** 26 run once each, all caught: the signature not checked or checked against another order, the wrong secret, asking before the check, releasing after 0 or 30 minutes, gateway errors passed on, every error swallowed, roommates or offline payments allowed, each outcome mixed up, the system as the actor; and on the story tests, credit left unused after a release, a late capture refused or overpaying, the jobs looking at the wrong payments.

**Receipts (piece 36)** (`payments/payments.receipt.ts`, `payments.receipt.data.ts`, `payments.receipt.draw.ts`, `lib/pdf.ts`; fonts in `backend/assets/fonts/`; tests in `payments.receipt.data.test.ts`, `payments.receipt.draw.test.ts`, `payments.receipt.routes.test.ts`). `GET /payments/:id/receipt` and `GET /me/payments/:id/receipt` → 200 with a PDF, built each time and never stored (§2.4).
- **Who has one:** a payment with a `receiptNumber`. That's the only rule: money that arrived has a number, nothing else does. So cash, UPI, bank transfers and captured online payments have a receipt, also after they're reversed or refunded. Credit and deposit payments, and online ones that are PENDING, FAILED or `NEEDS_CHECK`, are 404 "Receipt not found"; a payment that isn't there, or isn't mine, is 404 "Payment not found".
- **Who may download it in the portal:** every member of the payment's lease, whoever paid (`myPaymentWhere`), also once the lease has ended. Somebody who joined at a renewal can't reach the lease before it.
- **One document for both.** The Owner will forward theirs, so a fuller Owner's copy would hand the tenant what the portal leaves out. Razorpay ids, the reversal reason and the Owner's other notes aren't read at all.
- **Three parts:** `receiptData` turns rows into plain strings and holds every rule; `renderReceipt` only places them on an A4 page; `renderPdf` knows fonts and files, so agreements use it too (group G).
- **What's printed:** number, the day the money arrived (`paidOn`, so a January number can carry a December day), payer, flat and address, invoice and what it was for, method, reference, amount, and the split between the invoice and the lease's credit. A part of ₹0 isn't printed. **No balance:** it changes with the next payment, and a receipt must say the same every time.
- **REVERSED** is stamped across the page, over the text, and said in a sentence under the header for black-and-white prints and screen readers. It gives its day in the Owner's time zone, never its reason. A copy downloaded earlier can't be recalled. (The REFUNDED stamp went in piece 38a: no payment is REFUNDED any more. 38c adds one line per refund through Razorpay, and the receipt stays valid.)
- **Finished in memory, then sent.** If drawing fails the answer is an ordinary JSON 500; a stream would already have answered 200 and then sent half a file. Headers: `application/pdf`, `attachment; filename="RCPT-….pdf"`, `no-store`. The PDF's own title is the receipt number.
- **Fonts:** Noto Sans Regular and Bold (unhinted, 430 KB each, SIL Open Font License, `OFL.txt` beside them), because PDF's built-in fonts have no ₹. Read once at startup, so a missing file stops the app then. `lib/pdf.ts` looks for the nearest `assets/fonts` at or above its own folder, which works from `src/` under tsx and from `dist/src/` after a build. tsc doesn't copy them: a deployment must ship `backend/assets`.
- **One page, always.** The longest texts the API accepts are cut with "…" before they can push anything off the page; the payer's name and the reference never are. Line breaks inside a text become commas.
- **Rate limit:** 30 PDFs a minute per person, invoices, receipts and agreements together (piece 82, §10). Until then there was none: about 35 ms per receipt through the whole API (at most 51 ms in 200), against a limit of 100 ms agreed for adding one. Drawing takes about 26 ms of that and holds up other requests meanwhile, so ten at once take about 0.3 s.
- **Hindi (group G):** `writeText` (`lib/pdfText.ts`), below under Documents.
- **Limits:** other Indian scripts (Tamil, Bengali…) have no font here, so a name written in one prints as empty boxes. Business, tenant and flat names are today's, also on old receipts. It's not a tax document: the Owner's PAN isn't stored.
- **Testing a PDF without comparing bytes:** the rules are tested on `receiptData`; for the file, a helper watches what is drawn, counts pages and looks for glyph 0, the box a font draws for a character it lacks. How it looks needs eyes.
- **Mutants:** 30 run once each, all caught: the lease filter removed or narrowed to the payer, the number not checked, only SUCCEEDED allowed, each split line wrong, zero lines printed, the reversal day in UTC, each stamp missing, the reference rule removed on either side or widened to any `pay_`, each header changed, a built-in font, the title, no height limits. No races: nothing is written.

**The Razorpay client (piece 32a)** (`lib/razorpay.ts`, `lib/razorpaySignature.ts`, `config/razorpayEnv.ts`; the fake in `src/test/fakeRazorpay.ts`). The only code that talks to Razorpay, over plain `fetch`. The webhook (32b) uses its signature check and payment schema; 34 uses the fetch, 35a the order, 35b the checkout signature.
- **`PaymentGateway`** is a Strategy, as the Mailer: `createOrder({ amountPaise, receipt })` → `{ orderId }`, and `fetchOrderPayments(orderId)` → every attempt on it. Since piece 38a also `refundPayment({ razorpayPaymentId, amountPaise, idempotencyKey })` → `ACCEPTED` with the refund, or `REFUSED` with Razorpay's words, and `fetchPaymentRefunds(razorpayPaymentId)` → every refund of one payment, ours or not (§5 "Refunds through Razorpay"). Never called inside a money transaction, because a lock would be held for as long as Razorpay takes.
- **An order** is in INR and captured automatically, with both expiry periods at 7200 minutes (5 days).
- **Answers go through Zod,** which keeps only id, order, status, amount, currency, time and failure reason. The payer's email, phone and UPI id never enter our code. `count=100` is sent with the list, because Razorpay's general default is 10.
- **When it goes wrong:**

| What happened | Thrown | The client sees |
|---|---|---|
| No full answer within 10 seconds (the body included), a network error, 5xx | `GatewayError` (an `AppError`), logged by the client because `errorHandler` doesn't log those | 502 `GATEWAY_ERROR` |
| A 429 (piece 38d): Razorpay is there and asks us to slow down | `GatewayBusyError`, a subclass of `GatewayError` with `retryAfterSeconds` (the `Retry-After` header in seconds; Razorpay's docs promise none, so 60 without it). Logged as a warning | 503 `GATEWAY_BUSY` with `Retry-After` |
| It hasn't been answering, so it isn't asked (piece 81, §10) | `GatewayPausedError`, a subclass of `GatewayBusyError` | 503 `GATEWAY_BUSY` with `Retry-After` |
| A 400 on **creating an order** (piece 35a), e.g. above our account's maximum, which its docs don't state | `PaymentRefusedError` (an `AppError`), with Razorpay's own description logged | 400 `PAYMENT_REFUSED`, at `amountPaise` |
| A 400 on **a refund** (piece 38a): too little in our Razorpay balance, too old, a dispute | Nothing thrown: `{ outcome: 'REFUSED', reason }` with Razorpay's own description, also logged. Our books already hold the refund, so the caller undoes it | (38c) 201 with a warning |
| A 409 on **a refund**: a request with this key is still being handled (or, measured 2026-12-23, a *different* body with a used key, which our sends can't be) | `GatewayError`: no clear answer, so the poll asks again with the same key | 502 `GATEWAY_ERROR` |
| Any other 4xx (wrong keys, a request it refuses), or a 200 we don't recognise | a plain `Error` with Razorpay's own words | 500 |

  - `GATEWAY_ERROR` means trying again may help; `GATEWAY_BUSY`, trying again after a while will. `PAYMENT_REFUSED`: another amount may.
  - **`GatewayBusyError extends GatewayError`,** so every caller that already treats "no clear answer" correctly stays correct without a change (a refund stays REQUESTED; checkout says nobody was charged). Where the difference matters, the subclass is checked first: `instanceof GatewayError` is true for both. The last row would fail again: it's our bug or our config.
  - The answer is checked with `safeParse`. A `ZodError` that escaped would become a 400 "Validation failed", blaming the tenant.
  - No retry inside the client. An order whose creation timed out may exist, but nobody has its id, so nobody can pay it.
- **Signatures:** HMAC-SHA256, in hex. Checkout signs `orderId|paymentId` with the API key secret, and `orderId` must be the one *we* stored. A webhook signs its raw bytes with its own secret. Compared with `timingSafeEqual` after a length check, as hex text: decoded, a good signature followed by `zz` would pass, because Node stops decoding at the first invalid character.
- **Tests:** the client runs against a local HTTP server, so `fetch`, the timeout (100 ms there) and the login header are real. The checkout signature is tested with the example in Razorpay's own docs. `vitest.config.ts` sets made-up keys, so the real ones never reach a test.
- **Mutants:** 19 of 19 caught: no timeout, or one that ends with the headers; network errors, 5xx and 429 each not mapped; every 4xx mapped; a `ZodError` escaping; seconds read as milliseconds; manual capture; no `count`; the secret in a log and in an error; the length check or the comparison removed; decoded bytes compared; order and payment swapped; a live key, a key with something before it, and an empty secret accepted.

**Refunds through Razorpay (piece 38, built in 38a–c)** (`refunds/razorpayRefund.finish.ts`, from 38b `razorpayRefund.report.ts`, `.sync.ts`, `.reconcile.ts`, `.check.ts`, from 38c `razorpayRefund.source.ts`, `.send.ts`, `.views.ts`, `captureProblemRefund.ts`; the client's `refundPayment` and `fetchPaymentRefunds`; tests in `razorpayRefund.finish.test.ts`, `razorpayRefund.finish.races.test.ts`, `razorpayRefunds.constraints.test.ts`, `lib/razorpay.test.ts`, from 38b `razorpayRefund.reconcile.test.ts`, `razorpayRefunds.check.routes.test.ts`, `razorpayRefund.sync.races.test.ts`, `webhooks/webhooks.refunds.routes.test.ts`, from 38c `razorpayRefunds.request.routes.test.ts`, `captureProblemRefund.routes.test.ts`, `razorpayRefunds.races.test.ts`). Razorpay sends money back to the card or UPI account it came from, out of our Razorpay balance. Our books and Razorpay can't change in one transaction, so the order is fixed:
- **Books first, then Razorpay.** A refund through Razorpay is a deposit or credit refund (27c) with `refundMethod RAZORPAY`, written under 27c's locks and caps, plus a `RazorpayRefund` row in state REQUESTED. Committed. Only then is Razorpay asked, with no transaction open. The other order could send money out and then find the books can't record it (the credit was spent meanwhile): money gone with no record. This way the worst case is a refund that was undone, which is visible, numbered and explained. (The saga pattern: each step has its undo.)
- **The payment is never touched.** It stays SUCCEEDED and its receipt valid; `REFUNDED` is retired (`Payment_not_refunded`). So a failure never has to *re-apply* a payment, which the unique `(paymentId, type)` index would refuse. The ledger rows are keyed by their own number, request id and `reversesId`, so the Owner can try again with a new refund.
- **`RazorpayRefund`** holds what changes: `state` REQUESTED → PENDING → PROCESSED, or FAILED; Razorpay's `razorpayRefundId`; `failureReason`; `requestedAt`, `processedAt`, `failedAt`. Its id is the **idempotency key** (`X-Refund-Idempotency` header), and is also put in the refund's `notes` as `rentflo_refund_id`, so the poll and the webhook can tell our refunds from ones made in the dashboard. Made before the call and committed with it, so a timeout or a crash can be repeated safely.
- **`finishRazorpayRefund(tx, refundId, report, actor)`** is the one way a refund moves. The request itself, the webhook (38b), the poll (38b) and the Owner's check (38b) all end here. It takes the Lease lock (the deposit's lease, the credit's lease, or the payment's for a capture problem), reads the row again, then moves it with a conditional `UPDATE … WHERE state = <what it read>`:

| Report | Moves from | Also |
|---|---|---|
| pending | REQUESTED | stores `rfnd_…` |
| processed | REQUESTED, PENDING | `processedAt`; audit `RAZORPAY_REFUND_PROCESSED`; a capture problem's refund resolves the problem |
| failed | REQUESTED, PENDING, PROCESSED | `failedAt`, `failureReason`; the refund is undone (below); audit `RAZORPAY_REFUND_FAILED` with what was written |
| anything else | — | `UNCHANGED`, nothing written: the report is old news, from another path |
| processed after FAILED, or another `rfnd_…` than ours | — | `CONFLICT` with a sentence for the log; nothing written. Our books already undid it, or something is mixed up |

- **Undoing a failure, without asking anyone.** The reason is "Razorpay couldn't send it: <Razorpay's words>", never anything a person typed.
  - **Credit refund:** a credit `REFUND_REVERSAL` (`reversesId`), then `applyLeaseCredit`, so the money pays what the lease owes now and the rest waits to be refunded (`creditToRefund` lists it).
  - **Deposit refund while the deposit is IN_SETTLEMENT:** a deposit `REFUND_REVERSAL`, as 27c's own reversal writes.
  - **Deposit refund, deposit SETTLED meanwhile** (only possible after PROCESSED, Razorpay's final "Reversed"): never back into a finished settlement, which must hold ₹0 (`Deposit_settled`). A credit `REFUND_RETURN` puts it on the lease's credit instead, linked from `RazorpayRefund.returnCreditTransactionId`, and `creditToRefund` lists the lease. The deposit and its statement stay as they were. (User change 2, 2026-12-22.)
  - **A payee archived meanwhile:** undone all the same. The Owner's own reversal is refused then (27c), but money that never left is the tenants' whatever happened since: the late-capture exception to SPEC rule 6 again, and `creditToRefund` shows it.
  - **A capture problem's refund:** nothing to undo, since that money was never in our books. If it had already been PROCESSED, it had resolved the problem, and resolving is final: the failure is logged as an error for somebody to send the money back by hand.
- **A capture problem's refund** (38c starts one) has no ledger row and no RFD number. `RazorpayRefund_one_capture_refund` allows one REQUESTED, PENDING or PROCESSED refund per payment (two clicks at once can't send it back twice), and another after a failure. Processed, it resolves the problem with the note "Refunded through Razorpay (rfnd_…)." It never overwrites a resolution the Owner made first.
- **Why the lock and the conditional update both:** the lock makes the read current and keeps the ledgers' balances consistent with every other writer; the condition is the second layer, as in `applyCapturedPayment`. Without the state check a failure reported twice would be undone twice, which the unique `reversesId` refuses with a 500.
- **Mutants:** 30 in the code, 29 caught. The survivor is the conditional update made unconditional: under the lock the read is already current, so it can't change any result (a second layer by design). 19 CHECK mutants, all caught (§2.5).
- **Race R-rfin** (`razorpayRefund.finish.races.test.ts`): the webhook and the poll report one failure at once. One FAILED, one UNCHANGED, one reversal. Real code 10/10; the lock removed fails 10/10 (the poll no longer waits); the state check and the condition removed fail 10/10 on `CreditTransaction_reversesId_key`.
- **Hearing back (38b).** Three paths, one function. The webhook's `refund.*` events (§4.4) and `syncRazorpayRefund(refundId, { now, actor })`, which the poll (`reconcile-refunds`, §4.2) and the Owner's check both call:
  - **Look first, send second.** List the payment's refunds (`fetchPaymentRefunds`) and find ours by `rfnd_…` id or by the key in its notes. Found: finish it from its status, so a refund that's already there is never asked for again.
  - **None, and REQUESTED for more than 2 minutes:** send again with the same key. The request gives up after 10 seconds and then finishes the refund itself, so after 2 minutes nothing can still be on its way, and a refund still REQUESTED got no clear answer or the app stopped in between. Refused → undone at once with Razorpay's words. No answer → it stays REQUESTED; the poll counts it in `noAnswer` (since 38d; `errors` before) and the check answers 502. A 429 → 503 `GATEWAY_BUSY` from the check, and the poll stops (below).
  - **None, but PENDING or PROCESSED:** Razorpay gave us its id, so it should list it. `CONFLICT`, logged, nothing changed.
  - **Payment or amount differ** from our row (by key, so it shouldn't happen): `CONFLICT`, nothing booked on a guess.
  - **FAILED is never asked about:** final, and never sent again.
  - Razorpay's refund has **no failure reason**, so a failure it reports is undone with "Razorpay couldn't send it: Razorpay gave no reason." A refusal when asked (a 400) has its own words.
  - **The poll asks PENDING refunds every 15 minutes once they're an hour old,** for the 3–5 working days Razorpay takes, normally a few hundred requests per refund. Cheap at this scale; the webhook normally answers first.
- **`POST /razorpay-refunds/:id/check`** (O, no body) → **200** `{ kind, razorpayRefund, problem, deposit | lease | payment }`, from what's stored after the check, so it's right also when a webhook finished it a moment earlier:
  - `kind` is `DEPOSIT` (with `deposit`, as `GET /deposits/:id`), `CREDIT` (with `lease`, its `creditBalancePaise` and `allowedActions`) or `CAPTURE_PROBLEM` (with `payment`, as in `GET /payments`). A discriminated union, so the screen that asked redraws without another call.
  - `razorpayRefund`: `id`, `number` (RFD-…, null for a capture problem), `state`, `amountPaise`, `sourcePaymentId`, `razorpayRefundId`, `failureReason`, `returnedAsCredit` (a deposit refund that failed after SETTLED: the money is the lease's credit, not the deposit's), `requestedAt`, `processedAt`, `failedAt`.
  - `problem`: a sentence when Razorpay's answer can't be true of this refund; nothing changed.
  - **404** unknown or malformed id; **502** `GATEWAY_ERROR` when Razorpay doesn't answer, nothing changed. Audited as the Owner.
- **Mutants (38b):** 30 of 30 caught. *Webhook:* Razorpay's own refunds not ignored; a dashboard refund counted as acted; `refund.failed` not handled; a failure reported without its reason; lookup by `rfnd_…` id or by key removed; the key not checked as a UUID (a 500); another payment or amount accepted; a conflict or mismatch not reported; the refund's fields not stored. *Sync:* the lookup skipped; our key ignored in the list; a new key per send; no 2-minute wait; PENDING sent again; FAILED asked about; a mismatch ignored; Razorpay's refusal words dropped. *Poll:* PENDING asked at once, or before 2 minutes; PROCESSED asked; stops at the first error; a failure miscounted; newest first. *Check:* the problem dropped; `returnedAsCredit` wrong; acting as SYSTEM; no 404.
- **Rate limits and silence (piece 38d)** (`razorpayRefund.reconcile.ts`; tests in `razorpayRefund.reconcile.test.ts`). Found in the real run: RFD-2026-000005 got HTTP 429 on three polls in a row, counted as "didn't answer" and logged as "refund failed" and "Payments job failed".
  - **The counts say why:** `noAnswer`, `rateLimited` (the refund that got the 429 and the ones the run didn't ask), `errors` (a bug), and `pausedUntil`. **Only `errors` fail the job** (`refundPollProblem`); the worker's failure line names the job, not the queue.
  - **A 429 stops the run.** Our account's limit is shared with tenants' checkouts, so the poll mustn't spend it.
  - **Then it pauses, longer each time:** after the 1st rate-limited run in a row the next scheduled run goes ahead (15 minutes), after the 2nd one run is skipped (30), from the 3rd an hour (60). Razorpay's `Retry-After` wins if it's longer; never above an hour. Razorpay's docs ask for exponential or stepped backoff. A run that asks and meets no 429 resets it; so does a run with nothing due, so a 429 days later isn't called an outage.
  - **One minute of slack:** the schedule starts each run a little late, by different amounts. A run due as the pause ends goes ahead.
  - **In the worker's memory** (`RefundPollState`), not Redis or the database: a restart forgets it, which costs one call at most. No migration.
  - **A person isn't paused by a 429:** the Owner's check and a new refund's own send make one call each, with someone waiting. That's what finished RFD-2026-000005.
  - **Loud when it lasts,** since those runs no longer fail the job. From the 4th rate-limited run in a row (an hour and more), one error line a run: "Refund poll has been rate-limited by Razorpay for over an hour; N refund(s) waiting". A refund Razorpay hasn't answered about for an hour (counted from the first run that got no answer, in memory too): "Refund poll: Razorpay hasn't answered about N refund(s) for over an hour" with their ids. Everything shorter is a warning.
  - **A new refund met by a 429:** 201 with warning **`RAZORPAY_BUSY`** "RFD-… is recorded, but Razorpay is getting too many requests right now, so it isn't sent yet. The app sends it within the hour; you can also check it." Razorpay turned the request away before making anything, and the poll sends it with the same key.
  - **Mutants:** 20 of 20 caught, with a control lane passing: 429 thrown as a plain `GatewayError`; `Retry-After` ignored by the client, by the pause, or not sent to our client; either poll not stopping at a 429; the pause ignored, uncapped, without slack, or not reset by a clean run or by an empty one; no-answer counted as an error; either job failing on Razorpay's trouble; each loud line missing, the rate-limit one from the 3rd run, the silence clock restarted each run or not cleared on an answer; the send warning as no answer.
- **What Razorpay answers for a repeated key (measured in the real run, 2026-12-23).** The same `X-Refund-Idempotency` with an identical body (amount, speed and notes) → **200 with the original refund** (the same `rfnd_…`). The same key with any difference → **409** "Different request with the same idempotency key has already been processed." Neither made a second refund.
  - **Our sends are always identical:** the key is the row's id, and the amount, `speed: 'normal'` and the notes come from that row, which never changes. So a repeat of ours gets the 200 and finishes from the original refund, and the 409 for a different body can't come from our code. The client still reads a 409 as "no clear answer" (the table above): the in-progress case, and the safe reading if the impossible one ever happened.
  - **Why still look first:** it's a read, so a lost answer is found without a second POST, and Razorpay doesn't say how long it remembers a key.
- **Race R-rsend2** (`razorpayRefund.sync.races.test.ts`): the poll and the Owner's check reach one REQUESTED refund together, and both look before either sends, so both see nothing and both send. Looking first can't stop that; the idempotency key does. One refund at Razorpay, PROCESSED once, one audit row. Real code 10/10; a new key per send fails 10/10 (two refunds at Razorpay).
- **Asking for one (38c): `method: 'RAZORPAY'` on `POST /deposits/:id/refunds` and `POST /leases/:id/credit/refunds`.**
  - **The body** is a Zod `discriminatedUnion` on `method`: 27c's manual body, unchanged, or `{ requestId, amountPaise, method: 'RAZORPAY', sourcePaymentId }`, strict, so no `payeeTenantId`, `paidOn` or `reference` (400). The app fills those in: the payee is whoever made the source payment, the day is today, and `reference` is null (the `rfnd_…` id lives on `RazorpayRefund`).
  - **Locks, as 27c:** the payer is read unlocked (`sourcePayer`; a payment's payer never changes) and locked `FOR SHARE` before the lease chain (deposit) or the lease (credit). Then the replay check, then 27c's checks and caps, then the source.
  - **The source** (`checkSource`, under those locks; every refusal is 400 at `sourcePaymentId`):

    | Refused when | Message |
    |---|---|
    | Unknown, or not on this lease (credit) or its renewal chain (deposit) | "Choose an online payment made on this lease." |
    | Not RAZORPAY and SUCCEEDED | "Only an online payment that went through can carry a refund back. Refund by cash, UPI or bank transfer instead." |
    | Made by someone not on the lease the refund comes from | "Whoever made this payment isn't on this lease, so the money can't go back through it." |
    | Paid more than 180 days ago (Razorpay says 6 months; a little under, so we never ask for one it would refuse) | "Razorpay can't refund a payment more than 6 months old. Choose a later payment, or refund by bank transfer." |
    | More than its **room**: its amount less every refund through it that hasn't FAILED | "At most ₹7,000 of RCPT-… can still go back through Razorpay." (₹0 left: "All of RCPT-… has gone back through Razorpay already. Choose another payment.") |

    The room can't change between the check and the write: every refund through a payment is made and finished under its lease's lock (race R-rsrc).
  - **201** `{ …27c's response, razorpayRefund, warnings }`: written and committed first (the REFUND row, its RFD number and a `RazorpayRefund` REQUESTED), then `sendRazorpayRefund` asks Razorpay with the row's id as the key, outside any transaction, and finishes the refund with the answer (`finishRazorpayRefund`). `razorpayRefund` is the check's view (below) as it stands after that; null for a manual refund, whose `warnings` is always `[]`.
    - Accepted, pending or processed: stored, no warning.
    - Refused: undone at once, still **201**, with warning **`RAZORPAY_REFUSED`** "Razorpay refused RFD-2026-000007 (₹10,000): <Razorpay's words>. It was undone, so the money is back where it was. Refund it another way, or try again later." The statement shows the refund and its reversal.
    - Rate-limited (`GATEWAY_BUSY`, piece 38d): the same, with warning **`RAZORPAY_BUSY`** (above, "Rate limits and silence").
    - No answer (`GATEWAY_ERROR`): it stays REQUESTED and in the books, with warning **`RAZORPAY_NO_ANSWER`** "RFD-… is recorded, but Razorpay didn't answer. The app asks again within 15 minutes; you can also check it." The poll sends it again with the same key.
    - Any other error after the commit is a 500; the refund is REQUESTED and the poll sends it later.
  - **A repeated `requestId`** with the same source and amount: **200** `created: false`, where it stands now, and **nothing sent** (the poll owns unfinished ones). Another source: 400 at `requestId`, as 27c.
  - **The Owner never reverses one:** 409 `NOT_REVERSIBLE` "RFD-… went through Razorpay, so it's undone only if Razorpay reports that it failed. Check it to see where it stands." Only Razorpay's failure undoes it.
  - **Audit:** one row per refund, 27c's `DEPOSIT_TRANSACTION_CREATED` / `CREDIT_TRANSACTION_CREATED` with `method: RAZORPAY` and `razorpayRefundRowId`. `RAZORPAY_REFUND_REQUESTED` is written only for a capture problem's refund, which has no ledger row.
- **A capture problem, refunded (38c): `POST /payments/:id/refund-capture-problem`** (O, no body) → **201** `{ payment, razorpayRefund, warnings }`, `payment` as a `GET /payments` row.
  - **Before any lock:** 404 unknown; 409 `INVALID_STATUS` without an open problem ("This payment has no capture problem to refund.", or "This capture problem was resolved on 2026-12-20, so it has been dealt with."). Then Razorpay is asked which payment it captured on the order (`fetchOrderPayments`), not parsed from the problem's text: none captured any more (refunded in the dashboard), more than one, or not in rupees → 409 `INVALID_STATUS`, to sort out in the dashboard; Razorpay down → 502, nothing written.
  - **Under the Lease lock:** still open; no REQUESTED or PENDING refund for it (409 **`REFUND_IN_PROGRESS`**); no SUCCEEDED payment whose `reference` holds that `pay_…` id as a whole word (409 **`RECORDED_BY_HAND`** "RCPT-2026-000031 records this money by hand. Reverse that first if it was a mistake, or resolve this problem."). Then the row, for Razorpay's full captured amount, and the audit. A unique violation on `RazorpayRefund_one_capture_refund` is the same 409: the check should always see the first, and the index is the backstop (race R-cpdbl).
  - Sent as above. Refused: the warning ends "The capture problem stays open." and both actions are offered again. Processed: it resolves the problem itself.
- **Resolving a capture problem** (34a) takes the Lease lock now and is refused while that payment's refund is unfinished: 409 `REFUND_IN_PROGRESS` "₹4,000 of this is on its way back through Razorpay. Wait for it, or check it: processed, it resolves this problem itself." (race R-cpres). Resolving is final, so a refund still in flight could then never resolve it.
- **What waits for an unfinished refund (38c).** A REQUESTED or PENDING refund may still fail and be undone, and the undo must never be refused:
  - **Settle:** 409 `REFUND_IN_PROGRESS` "RFD-2026-000002 (₹10,000) through Razorpay isn't finished yet. Check, or wait: Razorpay takes up to 5 working days." Checked under the chain's locks, after the status check (race R-rsettle).
  - **Archiving a member of the lease:** a new blocker, "refunds through Razorpay in progress: RFD-…", fix "wait for Razorpay to finish the refunds" (race R-rarch). A deposit refund also keeps the deposit unsettled, which blocks too.
- **UI fit (38c):**
  - **Deposit statement:** a REFUND through Razorpay gains `razorpay { id, state, razorpayRefundId, failureReason, returnedAsCredit }` (only on those rows, so 27c's rows read as before). `allowedActions` never has `REVERSE` on it, and has `CHECK` while it's unfinished (`POST /razorpay-refunds/:razorpay.id/check`). The deposit drops `SETTLE` while any refund is unfinished, even at ₹0.
  - **Credit statement:** the same, on `refund.razorpay`, with `allowedActions` `REVERSE` (manual, not undone) or `CHECK`.
  - **`GET /payments`:** `refundablePaise` on every row: null unless RAZORPAY and SUCCEEDED, 0 once too old, otherwise the room. So the refund form lists its sources without another call. `captureRefund` (before piece 48) is the latest refund of a capture problem, `{ id, state, amountPaise, razorpayRefundId, failureReason, returnedAsCredit }`, or null: its `id` is for the check below, also after a reload, and a failed one stays, as why the problem is open again. Owner only, like the problem. An open capture problem offers `RESOLVE_CAPTURE_PROBLEM` and `REFUND_CAPTURE_PROBLEM`, and neither while its refund is unfinished.
  - **Portal** (piece 37): the tenant's refund row gains `razorpay: { state: ON_ITS_WAY | SENT | FAILED }`, never Razorpay's ids or its reason. `method` is `RAZORPAY` and `reference` null.
  - **Receipt** (piece 36): one sentence per refund through the payment that hasn't failed, oldest first. Processed: "Razorpay sent ₹3,000 back to the same account on 17 December 2026 as a refund of the lease's deposit (RFD-2026-000002)." Otherwise: "₹5,000 is on its way back to the same account through Razorpay, as a refund of the lease's deposit (RFD-2026-000001)." ("credit" for a credit refund.) No stamp, and the receipt stays valid: the money did arrive. A capture problem's payment has no receipt (no receipt number).
- **The undo's note** gets a full stop when Razorpay's words lack one: "Razorpay couldn't send it: Account is closed." (`withFullStop`).
- **Mutants (38c):** 35 in the code, 34 caught. *Source:* the 6-month check, another lease's payment, a payer not on the lease, the room unchecked or counting failed refunds. *Requests:* a Razorpay refund reversible by the Owner (deposit, credit); never sent (deposit, credit); a replay sent again; a replay with another source accepted; the key not the row's id; no answer as a 500; a refusal without its warning or its full stop; the body not strict. *Capture problem:* a resolved one accepted; one recorded by hand not detected, or a longer id matched; any attempt taken as the captured one; resolve's guard removed. *Guards and views:* settle's and archive's guards; REVERSE or no CHECK on a Razorpay row; SETTLE while waiting; the credit view's REVERSE; an old payment refundable; capture-problem actions while refunding; failed refunds on the receipt; `rfnd_…` sent to tenants; pending shown as sent; PROCESSED counted as unfinished; the undo's note without its full stop. **The survivor** removes the `method !== 'RAZORPAY'` test from the source check. It's equivalent: an offline payment never has a `razorpayPaymentId` (30a's CHECK), so the next condition of the same `if` refuses it.
- **Races (38c)** (`razorpayRefunds.races.test.ts`), each 10× on the real code (all pass) and 10× on a mutant:
  - **R-rsrc:** two ₹10,000 deposit refunds through one ₹17,000 payment; the first pauses after measuring the room. `[201, 400]`, the 400 saying ₹7,000 is left. Without the chain's locks: `[201, 201]`, ₹20,000 sent back through ₹17,000.
  - **R-rsettle:** a Razorpay refund pauses holding the chain; settle waits, then gets 409 `REFUND_IN_PROGRESS`. Without the guard: 200, SETTLED with a refund that may still fail.
  - **R-rarch:** a credit refund pauses holding the payer `FOR SHARE` and the lease; archiving the payer waits (no deadlock), then 409 `ARCHIVE_BLOCKED`. Without the blocker: 200.
  - **R-cpdbl:** two capture-problem refund clicks: `[201, 409 REFUND_IN_PROGRESS]`, one row, one request to Razorpay. The in-lock check removed still passes 10/10 (the index answers, mapped to the same 409); the check and the mapping removed fail 10/10 with `[201, 500]`.
  - **R-cpres:** a capture-problem refund pauses under the lock; resolve waits, then 409, and the problem stays open for the refund to resolve. Resolve without the lock fails 10/10: it resolves first, and the Owner's refund is refused.

**Tenant portal invoices and payments (piece 33)** (`invoices/myInvoices.service.ts`, `payments/myPayments.service.ts`; tests in `invoices.me.routes.test.ts`, `payments.me.routes.test.ts`):
- **Whose:** every read starts from `myLeaseWhere` (§2.6): an invoice's lease, or a payment's invoice's lease. Access follows the lease, not the payer, so roommates see each other's payments, and someone who joined at a renewal doesn't see the lease before it. Another tenant's, an unknown or a malformed id is the same 404.
- **Filters are ANDed with that,** so they can only narrow: a `leaseId` that isn't mine gives an empty list. `?tenantId=` isn't a parameter.
- **`GET /me/invoices`** → `{ items, nextCursor }`, newest first. A row: `id, number, type, status, overdue, issueDate, dueDate, periodStart, periodEnd, totalPaise, paidPaise, balancePaise, pendingPaise, availablePaise, canPay, lease { id, status }, flat { number }, floor { number, label }, building { name }`.
  - `unpaid=true` is "what I owe": ISSUED and PARTIALLY_PAID, which `status` alone can't say in one call.
  - `availablePaise` is the most *this* tenant can pay: balance − the **others'** payments in progress; 0 when VOID or CLOSED. Their own isn't taken off (since piece 35a, §2.7): counting it took the Pay button away from somebody who had only closed the window. So roommates can get different numbers, and `pendingPaise` (everybody's) plus `availablePaise` can be more than the balance. It's what was true when the page loaded: checkout checks again under the lock.
  - `canPay`: at least ₹1 available, Razorpay's minimum (`MIN_ONLINE_PAYMENT_PAISE`).
- **`GET /me/invoices/:id`** → `{ invoice }`: adds `lines`, `daysBilled`, `daysInMonth`, `creditNotes [{ number, amountPaise, reason, occurredOn }]` and `payments`.
- **`GET /me/payments`** → `{ items, nextCursor }`, and **`/me/payments/:id`** → `{ payment }`: `id, method, status, amountPaise, appliedPaise, creditedPaise, paidOn, receiptNumber, reference, payer { name, isMe } | null, failureReason, reversedAt, createdAt, invoice { id, number, type, status }`, lease and place. On the invoice page, the same without the last group. `receiptNumber` is set exactly when there is a receipt (36).
- **`NEEDS_CHECK`, a status only the portal has:** a FAILED payment with a `captureProblem` the Owner hasn't resolved. Computed in the view, never stored. "Failed" would make the tenant pay again, and here their money was taken. No reason is sent, and `failureReason` is null: an older "card declined" would be wrong. Everyone on the lease sees it. An ordinary FAILED stays FAILED. Once resolved (34a) it's an ordinary FAILED too, but `failureReason` stays null: money was still taken.
- **`failureReason` only for the person who paid:** "insufficient funds" is nobody else's business.
- **A `reference` that holds a Razorpay payment id is sent as null (since piece 36).** The Owner records a capture that didn't match by hand, with that id as the reference (§3.3), and until then everyone on the lease could read it. `tenantReference` (`payments.rules.ts`) looks for a whole word, `pay_`, `order_` or `rfnd_` and 14 letters or digits, so "rent pay_december" stays. (`order_` and `rfnd_` since piece 37: a refund made in Razorpay's dashboard has an `rfnd_` id.) The Owner's endpoints still send it.
- **Never sent:** tenant, flat, building, line and credit note ids; Razorpay ids; `captureProblem`; `captureResolutionNote`, `reversalReason` and `voidReason` (the Owner's notes on a mistake, which may name another tenant); `allowedActions`; contact details. A credit note's `reason` is sent, because it explains the bill.
- **No N+1:** each list is one `findMany`. Prisma turns it into one SQL statement per related table, whatever the number of rows; tests count the statements in the `pg` driver for one row and for five.

### Deposits
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /deposits | O | List (`?status`) |
| GET | /deposits/:id | O | Detail with ledger |
| POST | /deposits/:id/deductions | O | `{requestId, invoiceId, amountPaise}` (IN_SETTLEMENT) |
| POST | /deposits/:id/refunds | O | `{requestId, amountPaise, method, paidOn, payeeTenantId, reference}` (IN_SETTLEMENT), or since piece 38c `{requestId, amountPaise, method: 'RAZORPAY', sourcePaymentId}` |
| POST | /deposits/:id/refunds/:refundId/reverse | O | `{reason}` (IN_SETTLEMENT) |
| POST | /deposits/:id/settle | O | IN_SETTLEMENT → SETTLED (balance must be 0) |

**Built in piece 27b:** list, detail, deductions (and undoing one through `POST /payments/:id/reverse`), settle. **Piece 27c:** refunds and undoing one, below. The tenant's view is `GET /me/leases/:id/deposit` (piece 37, below).

- **`GET /deposits`** `?status`, `limit`, `cursor`: keyset pages by id. Each item: `requiredPaise`, `balancePaise`, `waitingCreditPaise`, `status`, `settledAt`, `lease { id, status, moveOutDate, endedAt }`, flat, floor and building names, `primaryTenant`. No extra calls for a list row.
- **`GET /deposits/:id`** → `{ deposit }`, read at REPEATABLE READ (one snapshot for the deposit, its statement and the unpaid invoices). Adds `tenants`, `depositInvoice`, `totals { collected, transferred, credit, deducted, refunded, released }` (all positive except `transferred`, which is net: positive on a renewal's deposit, negative on the one it came from, piece 28b; `released` since piece 28a), `outcome` (FULLY_REFUNDED, PARTIALLY_REFUNDED, FORFEITED, TRANSFERRED, NOTHING_HELD; null until SETTLED), the statement oldest first with `balanceAfterPaise` and `allowedActions: ['REVERSE']` on a SUCCEEDED deduction while IN_SETTLEMENT, and `settlement` (null unless IN_SETTLEMENT).
- **`settlement`** comes from one pure function, `planSettlement` (`deposits.rules.ts`). Unpaid RENT and CHARGE invoices of the deposit's lease and every lease it renews (piece 28c), oldest first (due date, then id, the order credit uses). Waiting credit covers its own lease's invoices first, then what's left of it joins the deposit (as the sweep does), and the deposit covers the rest, each up to the invoice's `availablePaise` (what's owed minus online orders in progress). Each row: `invoiceId`, `number`, `type`, `description`, `lease { id, startDate, current }`, `dueDate`, `duePaise`, `fromCreditPaise`, `proposedPaise`. Totals: `unpaidPaise`, `refundDuePaise` (deposit + credit − unpaid, at least 0), `shortfallPaise` (the opposite).
- **`allowedActions`:** `DEDUCT` when something is proposed from the deposit; `SETTLE` when `planSettlement.canSettle`: the balance is ₹0 **and** the unpaid invoices would absorb all the waiting credit (no refund due). Example: ₹0 held, ₹5,000 credit, ₹8,000 unpaid shows SETTLE, and settling applies the ₹5,000 and sweeps nothing. With more credit than is unpaid, SETTLE is hidden (`REFUND` comes in 27c).
- **`POST /deposits/:id/deductions`** `{ requestId, invoiceId, amountPaise }` (strict) → 201 `{ deposit, payment, created: true }`, or 200 `{ …, created: false }` with the first result for a repeated `requestId`.
  - **Steps:** unlocked read of the deposit's lease (404) → Lease `FOR UPDATE` → replay check → deposit status → the invoice → today → **`applyLeaseCredit` first**, so the action matches the proposal → the invoice's payable amount → the balance, read again → a SUCCEEDED `DEPOSIT_ADJUSTMENT` payment (no receipt, no payer, dated today) → `payInvoice` → `DEDUCTION −x` with that `paymentId` → audit `DEPOSIT_TRANSACTION_CREATED` on DEPOSIT, with the credit applied and swept first.
  - **No Tenant lock and no Counter:** no row it writes points at a tenant, and a deduction has no number.
  - **Refusals:** a used `requestId` with a different body, 400 at `requestId` (a unique violation from a concurrent twin maps to the same 400); not IN_SETTLEMENT, 409 `INVALID_STATUS` ("This lease hasn't ended, so its deposit isn't being settled yet (it's HELD)." / "This deposit is SETTLED, so nothing more can be deducted from it."); unknown invoice, 404 at `invoiceId`; an invoice of a lease outside the chain, 400 at `invoiceId` ("INV-2026-000950 is an invoice of another lease."); the DEPOSIT invoice, 409 at `invoiceId`; nothing left to pay (or paid by the credit just applied), 409 `INVALID_STATUS` at `invoiceId`; over the invoice or the deposit, 400 at `amountPaise` ("INV-2026-000012 has ₹4,000 left to pay.", "The deposit has ₹3,000 left.").
- **Undoing a deduction:** `POST /payments/:id/reverse` on the DEPOSIT_ADJUSTMENT payment, while IN_SETTLEMENT. The invoice is owed again, `DEDUCTION_REVERSAL +x` puts the money back, and waiting credit is **not** re-applied (it would pay the invoice the Owner just reopened). The audit gains `deduction`. After SETTLED: 409 "This deposit is SETTLED, so its deductions can't be undone."
- **`POST /deposits/:id/settle`**, no body → 200 `{ deposit, warnings }`. Lease lock → status → `applyLeaseCredit` → balance + swept > 0 is 409 `DEPOSIT_NOT_EMPTY` (the rollback undoes the sweep) → `updateMany WHERE status = 'IN_SETTLEMENT' AND balancePaise = 0` → SETTLED with `settledAt` → audit DEPOSIT_SETTLED (`unpaidPaise`, `creditApplied`). Unpaid invoices left: warning `UNPAID_INVOICES` "The tenants still owe ₹4,000 on INV-2026-000012. They can't be archived until it's paid." **A separate action, never automatic at ₹0:** SETTLED is final, and the balance can touch ₹0 while a correction is still due.
- **Races** (10× real, 10× mutant):
  - **R-ded2:** two ₹8,000 deductions, ₹10,000 held: `[201, 400]`, ₹2,000 left. Without the Lease lock: `Deposit_balance` refuses, 500.
  - **R-dedpay:** a deduction and a ₹5,000 payment on one ₹5,000 invoice: `[201, 201]`, the payment becomes credit and is swept back into the deposit. Without the Lease lock: `Invoice_money` refuses, 500.
  - **R-setcn:** settle vs a ₹2,000 credit note on a paid invoice: settle first, the credit stays on the lease (a credit refund, 27c). Without settle's lock, the note commits first and settle gets 409; without the lock and the conditional update, `Deposit_settled` refuses, 500.

**After a renewal (piece 28c)** (`leases/leases.chain.ts` `readLeaseChain`, `renewalStartOf`; `deposits.reads.ts` `readUnpaid`; `deposits.rules.ts` `planSettlement`; `payments.reverse.ts`; `payments.settle.ts`; `tenantArchival.service.ts`)
- **The chain:** `readLeaseChain` follows `previousLeaseId` from the deposit's lease back to the first lease, oldest first, one query per hop. Unlocked: a lease's `previousLeaseId` is set when the renewal is created and never changes. Every lease before a live or ended one was ENDED by its renewal's activation, the only way a renewal goes live, so its deposit moved on.
- **Settlement across the chain:** the unpaid list, the deductions, the refund cap and settle's warning cover every lease of the chain. Each settlement row carries `lease { id, startDate, current }`, so the screen can mark "from the previous lease".
  - **Credit never crosses leases.** `planSettlement` works in the same two steps as `applyLeaseCredit` and the sweep: waiting credit pays its own lease's invoices, then what's left joins the deposit, and the deposit pays the rest, older leases included. Example: ₹0 held, ₹5,000 credit, nothing owed on the renewal and ₹3,000 on the old lease: the plan proposes deducting ₹3,000 (from the swept credit) and refunding ₹2,000.
  - **Deductions** may pay any RENT or CHARGE invoice of the chain. One outside it is "another lease's" (400 at `invoiceId`). The DEPOSIT_ADJUSTMENT payment is on the old invoice; the DEDUCTION row is in the renewal's deposit.
  - **Old waiting credit** (on an older lease, only after a CREDIT payment there was reversed) isn't in the plan: it stays on that lease for a credit refund (27c), and the archive guard lists it. Rare, and nothing is lost.
- **Locks:** deduct, refund and settle lock the whole chain `FOR UPDATE`, oldest first (`lockLeaseChain`): each reads or writes the older leases' invoices, and a charge or payment there would otherwise change what is owed under them. Undoing a refund keeps the deposit's own lease only: it puts money back and reads nothing an older lease could change.
- **Undoing a deduction on an old invoice:** `POST /payments/:id/reverse` finds the deposit through the payment's DEDUCTION row (`readReversal`), not through the invoice's lease, whose own deposit is SETTLED. It locks the invoice's lease, then the deposit's (both ids read unlocked first; neither ever changes). The payment list shows `REVERSE` on it while that deposit is IN_SETTLEMENT (it already looked at the deduction's own deposit).
- **Money that moved can't be reversed on the old lease** (decision 4 of piece 28's plan):
  - *An overpayment whose credit moved:* `traceSpentCredit` treats the credit `TRANSFER_OUT` like a sweep (both take everything there is; a lease has one or the other, never both). CREDIT payments between the overpayment and the transfer are named first; if the transfer still accounts for some of the gap: 409 `CREDIT_SPENT` "₹4,000 of the credit from RCPT-2026-000001 moved to the renewal (from 2026-12-01) when it was activated, so this payment can't be reversed. If the money never arrived, raise a charge on the renewal for it."
  - *A payment into the old deposit:* 409 `INVALID_STATUS` "This lease's deposit moved to its renewal (from 2026-12-01), so money collected for it can't be reversed here. If it never arrived, raise a charge on the renewal for it." (`uncollectDeposit` looks for the deposit's `TRANSFER_OUT`; a deposit settled any other way keeps "the settlement is final"). The payment list already hides `REVERSE` once the deposit is SETTLED (27d).
- **Archive guard, a last day still to come:** an ENDED lease whose `moveOutDate` is after today blocks archiving its members: "Can't archive this tenant while they have a last day still to come: flat 101 (until 2026-11-30). First wait until their last day has passed." Only a renewed lease can have one (`end` takes a last day up to today), so this is the roommate who leaves at the renewal. **The last day itself doesn't block,** as `end` lets the Owner record today as the last day and archive at once. Today is read after the archive's locks.
- **UI fit:** the deposit statement's TRANSFER_IN row has `fromLease { id, startDate }` and the TRANSFER_OUT row `toLease { id, startDate }`; every other row has both null. The settlement rows' `lease` marks the older leases' invoices. The refusals name the renewal's start date.
- **Races** (`deposits.chain.races.test.ts`; 10× real, 10× mutant):
  - **R-chainded:** a ₹10,000 deduction on the old lease's November, paused after reading the invoice, and a ₹10,000 payment on it. Real: the payment waits for the old lease, then finds November paid, and all of it becomes credit on the old lease: `[201, 201]`, 10/10. Deduction locking only the deposit's lease: 10/10 fail: the payment doesn't wait, pays November in full, and the deduction then pays it again from its earlier read, so `Invoice_money` refuses it (500).
  - **R-chainarch:** §1 "Two or more leases".
- **Mutants run once each:** 13, 12 caught: the older leases' invoices left out of the unpaid list; credit paying an older lease's invoice in the plan; the credit left over not joining the deposit in the plan; an invoice outside the chain accepted; the reversal using the invoice's lease's deposit instead of the deduction's; the two transfer refusals generic; the archive blocker missing, and blocking the last day itself; settle's warning and the refund cap reading only the current lease; the transfer links missing on the statement.
  - **Survived: the reversal of an old-invoice deduction without the deposit's lease lock.** It's equivalent today, and no test can tell it apart: the reversal only adds money to the deposit, and the one thing it decides (the deposit is still IN_SETTLEMENT) changes only through `settle`, which locks the whole chain and so queues on the old lease anyway. The lock stays: every writer of a deposit holds its lease (§1 money rows), and without it the reversal would rely on `settle` happening to lock more than it writes.

**Refunds (piece 27c)** (`deposits.refund.ts`, `credit/credit.refund.ts`; shared body and checks in `modules/refunds/`)
- **`POST /deposits/:id/refunds`** and **`POST /leases/:id/credit/refunds`**, the same strict body: `{ requestId, amountPaise ≥ 1, method: CASH | UPI | BANK_TRANSFER, paidOn, payeeTenantId, reference? }`. (Since piece 38c the body is a union on `method`, and `RAZORPAY` takes `sourcePaymentId` instead: §5 "Refunds through Razorpay". This body is unchanged; the responses gain `razorpayRefund: null` and `warnings: []`.) `reference` (the UTR) is required for UPI and BANK_TRANSFER, 400 at `reference`. → 201 `{ …, refundId, created: true }`, or 200 `created: false` for a repeated `requestId`. The deposit one returns `{ deposit }` (the settlement screen); the credit one `{ lease, credit }` (the lease page, with the credit applied first).
- **Steps:** unlocked read for the lease → the recipient's Tenant `FOR SHARE` → Lease `FOR UPDATE` → replay check (both refund tables: the same `requestId` on another refund, or on the other kind, is a 400 at `requestId`; so is a unique violation from a twin on another lease) → status → today → `paidOn` from the move-out day (for a backed-out lease that isn't a renewal, the day they backed out: piece 28d) to today and a recipient on the lease, both reported together → **`applyLeaseCredit` first** → the cap → the REFUND Counter (last) → the `REFUND` row (number, request id, payee, method, reference, dated `paidOn`) → audit (`DEPOSIT_TRANSACTION_CREATED` on DEPOSIT, or `CREDIT_TRANSACTION_CREATED` on LEASE, with the credit applied and swept first).
- **Numbers:** `RFD-2026-000001`, one series for both kinds, numbered in the year recorded (as receipts). A cash refund has no UTR, so this is its only reference. A refusal uses no number.
- **Deposit refund cap:** `planSettlement`'s `refundDuePaise` after the credit is applied. 400 at `amountPaise`: "At most ₹43,000 can be refunded: INV-2026-000912 still needs ₹17,000. Deduct that first, or credit it if you're waiving it.", "Nothing can be refunded yet: …", or "The deposit has ₹0 left." Only while IN_SETTLEMENT (409 `INVALID_STATUS` otherwise).
- **Credit refund:** the lease must be ENDED ("This lease is ACTIVE, so its credit pays its next bill. …") and its deposit SETTLED or absent ("This lease's deposit is being settled, and credit on the lease joins it. Refund it from the deposit."). Cap: the credit left after paying unpaid invoices ("₹2,000 of credit is left on this lease, after paying INV-2026-000001.").
- **Recipient:** any member, archived or not: a refund only lowers what's owed to the tenants, and is the way out of the state Phase 5's obligation describes (§6 item 20).
- **Undoing one:** `POST /deposits/:id/refunds/:refundId/reverse` and `POST /leases/:id/credit/refunds/:refundId/reverse`, `{ reason }`. For a wrong amount, the wrong roommate, or a transfer that bounced. Writes `REFUND_REVERSAL +x` with `reversesId` (unique: once at most, also in the database); a second try is 409 "RFD-2026-000001 is already reversed."; an id that isn't this deposit's or lease's refund is 404. A deposit refund only while IN_SETTLEMENT ("This deposit is SETTLED, so its refunds can't be undone."). A credit refund's reversal refuses an archived member (409 `ARCHIVED`) and then applies the credit to anything unpaid. Lease lock only: the reversal names no tenant and takes no number.
- **Mutants run once each (piece 27c):** 33, all caught. Three survived the first pass and each got a test: a credit refund numbered by `paidOn`'s year, and the archive guard listing credit on a live lease with no deposit or beside a deposit being settled.
- **Signs:** the deposit ledger writers take positive amounts and sign them from `DEPOSIT_SIGN` (`deposits.rules.ts`); a test evaluates the live `DepositTransaction_sign` CHECK over every type and both signs and compares.
- **UI fit:** the deposit screen's `allowedActions` gains `REFUND` when `refundDuePaise > 0`; each REFUND row carries `number`, `refundMethod`, `reference`, `payee`, `reversedById` and `REVERSE` while it can be undone; a REFUND_REVERSAL row carries `reversesId`. The lease page's `allowedActions` gains `REFUND_CREDIT` exactly when a credit refund would be accepted (ENDED, credit > 0, deposit SETTLED or absent). The credit statement's rows gain `refund { id, number, method, reference, payee }` (on a reversal, the refund it undid), `reversedById` and `allowedActions`.
- **Races** (10× real, 10× mutant):
  - **R-ref2:** two ₹40,000 refunds from ₹60,000: `[201, 400]`, "The deposit has ₹20,000 left." Without the Lease lock: `Deposit_balance` refuses, 500.
  - **R-refdup:** one body sent twice at once: `[201, 200]`, one refund. Without the replay check, the unique index still stops a second refund: `[201, 400]`.
  - **R-refarch:** a credit refund vs an archive of its recipient: the archive waits on the Tenant, then finds nothing owed, `[201, 200]`. Without the refund's Tenant lock: a deadlock (the archive holds the Tenant and waits for the Lease; the payee foreign key waits for the Tenant), which Prisma reports as `TransactionWriteConflict`, a 500.
  - **R-refsweep (run, not committed):** a ₹10,000 refund paused after its first deposit read, then a ₹2,000 credit note on a paid month, with ₹1,000 of credit already waiting. Real code, 10/10: `[201, 201]`, the refund sweeps the ₹1,000 and the note its ₹2,000. **Without the refund's Lease lock, 10/10 still pass:** `[201, 201]`, the note sweeps all ₹3,000 and the refund finds none, with the same balances and a consistent ledger. That is exactly the result of running the note first and the refund second, a legal order, so no check can tell it apart. It can't fail because the refund decides nothing from what it read before the pause: `sweepCredit` re-reads the credit and writes it relatively in the next statement, a gap no pause can reach. The test was not kept; R-ref2 tests the refund's Lease lock instead.

**Tenant portal deposit and credit (piece 37)** (`deposits/myDeposits.service.ts`, `credit/myCredit.service.ts`, `leases/myLeases.reads.ts`, `refunds/myRefunds.ts`; tests in `deposits.me.routes.test.ts`, `credit.me.routes.test.ts`)
- **Under the lease:** both belong to exactly one, so there is no `/me/deposits`. `/me/leases` already lists each lease with its deposit's status.
- **One read is the whole access rule.** `readMyLeases` reads every lease this tenant may see (`myLeaseWhere`). The requested one isn't there: 404 "Lease not found". A row that points at another lease gets a link only if that one is there too. So an id is sent only when its page opens for this person.
- **`GET /me/leases/:id/deposit`** → `{ deposit }`; 200 with `null` when the lease has none (a 404 means "not your lease").
  - `status, requiredPaise, balancePaise, toCollectPaise, unpaidInvoices [{ id, number, balancePaise }], creditBalancePaise, settledAt, outcome, totals`, lease and place, and `statement`, whole, oldest first.
  - `toCollectPaise` is 0 unless PENDING: after the lease ends, nobody collects the rest. `unpaidInvoices` are the DEPOSIT invoices to pay it on. `requiredPaise: 0` is a deposit `end` made only to settle leftover credit.
  - A row: `id, type, amountPaise` (signed), `balanceAfterPaise, occurredOn`, and what applies: `payment { id, method, receiptNumber, payer { name, isMe } | null }` on money paid in, or that payment reversed; `invoice { id, number, type, description, earlierLease }` on a deduction, or it undone; `refund { number, method, reference, payee { name, isMe }, undone }`; `fromLease` / `toLease { id, startDate }` on a transfer.
- **`GET /me/leases/:id/credit`** `?limit&cursor` → `{ balancePaise, items, nextCursor }`, newest first. A row: the same basics, `invoice { id, number, type }`, `payment { id, method, payer }`, `creditNoteNumber`, `refund`, `reason`. The running balance comes from `readBalancesAfter` (`credit.balance.ts`), shared with the Owner's statement.
- **Roommates see the same**, except `isMe`, a refund's `reference`, and details of leases they aren't on:

| Person | Old lease | Renewal |
|---|---|---|
| On both | SETTLED, `TRANSFERRED`; the last row links to the renewal | The first row links back |
| Left at the renewal | The same, without the link | 404 |
| Joined at the renewal | 404 | "Carried over", without a link. A deduction that paid the older lease's invoice (28c): amount, `type` and `earlierLease: true`; `id`, `number` and `description` are null |

- **A refund's `reference` only for its payee:** they need the UTR to find the money, and it's free text that may hold their UPI ID. It goes through `tenantReference` too.
- **`reason` is sent on two credit types only** (`tenantReason`):
  - *CREDIT_NOTE:* it explains the bill and is already on the invoice page.
  - *TRANSFER_IN:* always the app's own wording, and the only thing that tells the two kinds apart. `transferCredit` is the only code that writes one, called twice, both from `moveToRenewal` (`leases.renew.activate.ts`): "Credit from the previous lease", and "Deposit from the previous lease above the new ₹40,000". **A new caller mustn't pass text the Owner typed.**
- **Not sent:** every other reason (undoing a payment, deduction or refund; changing the deposit), `endNote`, roommates' ids and contact details, Razorpay ids, `captureProblem`, the settlement proposal. **No expected refund while IN_SETTLEMENT:** the Owner may still add a charge, so a figure would read as a promise.
- **The leak test** types a marker into the deposit-change reason (twice), the reasons for undoing a payment, a deduction and a refund, the renewal's terms and the end note, all through the real endpoints. It checks each is stored, then looks for them, everybody's ids, emails and phones, and the Razorpay ids in the lease list, deposit and credit answers of all three people in the table. The reasons for undoing a credit payment and a credit refund are covered by exact comparisons in `credit.me.routes.test.ts`.
- **One snapshot:** REPEATABLE READ, like the Owner's reads. Even one Prisma call is a SQL statement per table, and at READ COMMITTED each sees the latest commits.
- **Races** (10× real, 10× without the snapshot):
  - **R-mydep:** `end` sweeps ₹5,000 of credit into the ₹60,000 deposit between the two reads. Real: 10/10, the state before. Mutant: 10/10 fail, ₹70,000 in all: the ₹5,000 shows twice.
  - **R-mycred:** a ₹2,000 credit note lands between the balance and the rows. Real: 10/10. Mutant: 10/10 fail, the running balances are ₹2,000 short.
- **Mutants:** 40, all caught. Two survived the first pass and each got a check: a transfer link on every row, and a rent invoice listed among the deposit's `unpaidInvoices`.

### Maintenance
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /maintenance | O | Newest first (`?status&open&buildingId&flatId&priority&category&limit&cursor`). `open=true`: OPEN and IN_PROGRESS |
| POST | /maintenance | O | Raise `{ requestId, flatId or buildingId, title, description, category, priority? }` → `{ request, created }` |
| GET | /maintenance/:id | O | Detail with timeline, expenses and their total |
| PATCH | /maintenance/:id | O | Vendor, schedule, priority, category |
| POST | /maintenance/:id/start | O | OPEN → IN_PROGRESS |
| POST | /maintenance/:id/resolve | O | → RESOLVED `{note}` |
| POST | /maintenance/:id/cancel | O | OPEN → CANCELLED `{reason}` |
| POST | /maintenance/:id/close | O | RESOLVED → CLOSED (Owner-raised requests) |
| POST | /maintenance/:id/comments | O | Add a comment |
| GET | /me/maintenance | T | My household's requests (`?status&open&limit&cursor`) |
| POST | /me/maintenance | T | Raise `{ requestId, leaseId, … }` (must be a live lease I'm on) |
| GET | /me/maintenance/:id | T | Detail with timeline |
| POST | /me/maintenance/:id/cancel | T | Withdraw (OPEN only) |
| POST | /me/maintenance/:id/confirm | T | RESOLVED → CLOSED |
| POST | /me/maintenance/:id/reopen | T | RESOLVED → OPEN `{reason}` (≤ 7 days) |
| POST | /me/maintenance/:id/comments | T | Add a comment |
| POST | /me/maintenance/:id/attachments | T | Add a photo (Documents, below) |

**Built (group F)** (`src/modules/maintenance/`). Every write answers with the whole request, so a screen never has to load it again.
- **Whose request it is.** It hangs on the lease that was live when it was raised, not on the flat. If it hung on the flat, the next tenants would read what the last ones wrote. A renewal is a new lease for the same household, so `householdLeases` walks up `previousLeaseId` (a recursive query): whoever is on the renewal sees the requests of the leases before it too, a roommate who joined at the renewal included. Whoever has left keeps reading their own lease's requests, and can't act.
- **One filter for all of it:** `myRequestWhere`. Anything outside it is a 404, as if it didn't exist, on every `/me/maintenance` route. The photos go through the same function: `lockMyRequest` when one is added, the filter when one is opened.
- **What a tenant isn't shown:** ids of people and places, what it cost, roommates' phone numbers. The vendor's name and number they do see: they open the door to them.
- **An empty flat's request, or a common area's** (`leaseId` null), is the Owner's alone. There's nobody on it to tell or to protect.
- **The Owner can't close a tenant's request.** They resolve it; the tenant confirms, or it closes after 7 days. Their own requests they close themselves.
- **`requestId`** is required on both forms: the same id again answers 200 with `created: false`; the same id with another title, text or person is a 400 at `requestId`. Two at the same moment: the unique index decides, and the loser answers with the winner's request.
- **Locks:** raising takes Flat → Tenant → Lease `FOR SHARE` (§1), so it waits for an archive or a move-out and then sees it (409 `ARCHIVED` or `INVALID_STATUS`). Every other write locks the request's own row.
- **Races** (`maintenance.races.test.ts`; 10/10 on the real code, each mutant without its lock fails 10/10): a raise against the flat's archive and against the lease's end; five starts at once; a tenant's confirmation against the nightly job, both ways round.

### Documents (direct-to-Cloudinary upload, so the file never passes through our server)
| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | /documents/upload-signature | O | `{ category, <one parent id> }` → `{ upload: { url, fields, publicId, maxBytes } }`. The browser posts `fields` and the file to `url` |
| POST | /documents | O | Register it: `{ publicId, originalFilename, category, visibleToTenant?, <the same parent id> }` → 201 `{ document }` |
| GET | /documents | O | Newest first (`?buildingId&flatId&tenantId&leaseId&maintenanceRequestId&expenseId&category&archived&limit&cursor`). Each row names its parent |
| GET | /documents/:id/url | O | `{ url, expiresAt }`, five minutes. Archived ones too |
| PATCH | /documents/:id | O | `originalFilename`, `category`, `visibleToTenant` |
| POST | /documents/:id/archive | O | Archive. There's no unarchive |
| POST | /me/documents/upload-signature | T | `{ maintenanceRequestId }` → the same, for one photo |
| POST | /me/maintenance/:id/attachments | T | Register the photo `{ publicId, originalFilename }` → 201 `{ request }` |
| GET | /me/documents | T | My personal documents and my leases', while they're shown and not archived |
| GET | /me/documents/:id/url | T | `{ url, expiresAt }`; also for a photo on my household's request |

**Built (group G)** (`src/modules/documents/`, `src/lib/cloudinary.ts`). Everything was tested against a fake: there's no Cloudinary account yet. What to check on the first real run is in HANDOFF §9.
- **Two halves.** `signUpload`: we choose the file's name and sign it. `checkUpload`: the browser says "it's there", and we ask Cloudinary what really arrived.
- **What the signature fixes:** the name (so the folder), the formats, `type=authenticated` and `overwrite=false`. Changing any of them breaks it, and it's valid for an hour. It can't fix the size, so a file that's too big is refused when it's registered.
- **Whose upload it is, is in its name:** `rentflo/<kind of parent>/<parent id>/<hash of the uploader's user id>/<random>`. Registering accepts only names from the folder of this parent and this person. So a file uploaded for somebody else's request, or by a roommate, is refused without a lookup table. Hashed, because the name shows in every link and a tenant mustn't learn a roommate's id.
- **Real type and size:** `findUpload` asks Cloudinary's Admin API, never the browser. What's stored (`mimeType`, `sizeBytes`) is its answer; the file's name is only for show.
- **`authenticated`, not `private`:** a `private` file's resized copies are public. `authenticated` protects both.
- **PDFs are "images" there.** Cloudinary keeps them under that type, and only then reports a format, so `resourceType` is always IMAGE. RAW stays unused.
- **The order when a photo is added:** access → our folder → not registered yet → Cloudinary → access again under the request's row lock, count, insert. Access comes first, so somebody else's request tells nothing and costs nothing. Cloudinary is asked with no lock held. The second check catches a request closed, or a fifth photo saved, in between.
- **A link is made only from a row read through the reader's own filter.** Making one is a local signature, no call. Whoever holds it can open the file until it runs out, logged in or not, which is why it lasts five minutes. Archiving a document or turning `visibleToTenant` off stops new links at once.
- **Photos come with their request:** `attachments` in both request details, each with its `link`, so a page with five photos needs one call and not six.
- **Which paper goes where** (`placeProblems`, and the CHECK `Document_category`): SIGNED_AGREEMENT on a lease, ID_PROOF on a tenant, EXPENSE_RECEIPT on an expense, MAINTENANCE_PHOTO (never a PDF) on a request, OTHER anywhere. LEASE_AGREEMENT is never uploaded. Archived parents take documents: papers arrive after a tenant has left.
- **No Cloudinary account:** the three settings are all there or all missing. Missing, the API starts and says so, and only the file endpoints answer 503 `FILES_NOT_SET_UP`.
- **Unregistered uploads stay in Cloudinary.** Nobody can open them, and a tenant gets at most 20 signatures an hour. *Trade-off:* no clean-up job that deletes files.
- **Not audited** (SPEC rule 8 doesn't list documents). The row says who uploaded it and when.
- **Races** (`documents.races.test.ts`; 10/10 on the real code, each mutant fails 10/10): the sixth photo waits for the fifth and is refused; one file registered twice at once; a request cancelled while Cloudinary is being asked.

**The agreement** (`leases.agreement.ts`, `.content.ts`, `.draw.ts`).
- **What's frozen is the text,** not a file and not the inputs. `agreementContent` turns the lease and the settings into every string that's printed, and `freezeAgreement` stores that as JSON inside the activation transaction: one insert into our own database, no request to anybody. If the activation is rolled back, so is the agreement. A clause reworded in the code changes future agreements only.
- **Why not store the PDF:** it would need Cloudinary inside, or right after, a transaction that must not wait for anyone, and a failure would leave a lease without its agreement. The layout may still change; the words can't.
- **Leases active before group G** have no text from their activation. `freezeLate` writes one at the first download, with `atActivation: false` and the sentence "Prepared on …, from the records of that day. It is not the text from the day the lease was activated (…)." Two first downloads at once: `ON CONFLICT DO NOTHING`, then both read the one that stands.
- **A draft** is written new each time, stamped DRAFT on every page and never stored. **A cancelled lease** has none: 409 `INVALID_STATUS`.
- **On it:** names, the flat and its address, dates, amounts, the clauses, the Owner's own terms, and lines to sign on. No phone numbers, emails or ids. The clauses were drafted by a programmer, not a lawyer.
- **The clauses say what the app does** (due day, billing by the day with both end days counted, no late fee, carrying a deposit over to a renewal, no rent for tenants who back out before the start). A change to those rules has to change them too.
- **Two things only the Owner can keep:** the rest of the deposit goes back within 30 days of the flat being handed back, and a cancellation charge exists only if the further terms name one. The app neither counts the days nor checks the terms.

**Hindi in PDFs** (`lib/pdfText.ts`). pdfkit draws a text in one font, Noto Sans has no Devanagari and Noto Sans Devanagari has no Latin letters. So `writeText` cuts a text into runs of one script, breaks the lines itself (between letters if a word is too long, never inside one), and stands every run on the same baseline. fontkit joins the letters (प् + र + ि = प्रि). A text without Devanagari takes the same path as before. A PDF carries the Hindi fonts only when it uses them.

### Expenses
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /expenses | O | Newest entry first (`?from&to&category&buildingId&flatId&maintenanceRequestId&includeVoided&limit&cursor`) |
| POST | /expenses | O | Create, with a required `requestId` → `{ expense, created }` |
| GET | /expenses/:id | O | Detail. Its receipts: `GET /documents?expenseId=` |
| PATCH | /expenses/:id | O | Edit (audited) |
| POST | /expenses/:id/void | O | `{reason}` |

**Built (group F)** (`src/modules/expenses/`).
- **What it was for** (`resolvePlace`): a flat brings its building, a maintenance request its flat and building. Places that contradict each other are a 400 at the field, both when creating and when editing. Archived ones are fine: last month's repair is still a cost after the building is closed.
- **Not after today** (the Owner's calendar): a cost that hasn't happened would count in a report before it does.
- **Edits are audited with only what changed,** and an edit that changes nothing writes no row. A void needs a reason, keeps the row, leaves every total, and is final (409 `INVALID_STATUS`): to undo it, enter the expense again.
- **`requestId`** works as for payments; the same id with another amount, day, category or text is refused.

### Announcements
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /announcements | O | Newest first, drafts included (`?archived&buildingId&limit&cursor`) |
| POST | /announcements | O | Create a draft `{ title, body, buildingId, isPinned?, expiresAt? }`. `buildingId` is required; null means every building |
| PATCH | /announcements/:id | O | Edit |
| POST | /announcements/:id/publish | O | Publish and email the tenants living there → `{ announcement, emailed, warnings }` (`NO_RECIPIENTS`) |
| POST | /announcements/:id/archive | O | Archive |
| GET | /me/announcements | T | `{ items }`: published, unexpired, for the buildings of my live leases plus those for all; pinned first |

**Built (group F)** (`src/modules/announcements/`).
- **`state`** (DRAFT, PUBLISHED, EXPIRED, ARCHIVED) is worked out from the times, never stored, so nothing has to run when one expires.
- **Published once:** the row lock makes two clicks one publication and one round of emails. Afterwards the text can be corrected without another email, but **the building is fixed** (409 at `buildingId`): moving it would show it to people who never got the email.
- **Only for whoever lives there now.** Somebody who has moved out sees none, not even those for every building. There's no `/me/announcements/:id`: the list carries the text.
- **Not audited:** nothing about money or access (SPEC rule 8).

### Dashboard
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /dashboard | O | How many things wait for the Owner (`?expiringWithinDays=0–365`, 30 if left out). **Built (piece 50)** |
| GET | /razorpay-refunds | O | Every refund through Razorpay, newest first (`?unfinished&limit&cursor`). **Built (piece 50)** |

**`GET /dashboard`** (`src/modules/dashboard/`) → `{ counts, unbilledMonths: [{ month: "2026-12", leases }] }`. Read-only, no table of its own. Each count is a list's own filter counted:

| Count | The list it equals |
|---|---|
| `leasesNeedingEnding` | `GET /leases?needsEnding=true` |
| `leasesExpiring` | `GET /leases?expiringWithinDays=N` |
| `renewalsReady` | `GET /leases?renewalReady=true` |
| `rentUnbilled` | `GET /leases?rentUnbilled=true` |
| `leasesWithCreditToRefund` | `GET /leases?creditToRefund=true` |
| `overdueInvoices` | `GET /invoices?overdue=true` |
| `captureProblems` | `GET /payments?captureProblem=true` |
| `depositsInSettlement` | `GET /deposits?status=IN_SETTLEMENT` |
| `unfinishedRefunds` | `GET /razorpay-refunds?unfinished=true` |
| `openMaintenance` (group H) | `GET /maintenance?open=true` |
| `webhookProblems` (group H) | `GET /webhook-events?open=true` |

- **A count and its list can't disagree, because they are one function.** `leaseWhere` (`leases.filters.ts`), `invoiceWhere`, `paymentWhere`, `depositWhere`, `refundWhere`, `requestWhere` and `webhookEventWhere` turn a list's query into a Prisma `where`; the list adds paging, the dashboard counts it. A test reads every list one row at a time and compares.
- **One snapshot, one today:** all the counts run in one REPEATABLE READ transaction, with the settings and the clock read once. At READ COMMITTED a lease ended between two counts could be in both or in neither.
- **`expiringWithinDays`** is a parameter so that the page sends the number its own list uses.
- **`GET /leases?rentUnbilled=true`:** live leases with a day to bill and no RENT invoice, in any status (a VOID one waived the month), for **last month, or this month once the generation day has come**. It's how the Owner notices that the worker is down; last month alone would stay silent for weeks. Rows carry `unbilledMonths` (`["2026-11", "2026-12"]`), and only with this filter. At most two extra queries, whatever the number of rows.
  - *"Generate rent" can clear it:* `POST /invoices/generate` bills any month up to the current one, also before the generation day.
  - *On the generation day itself* the count is high until the job's first run of the day (half past midnight): the rent is due and not billed yet.
  - *Months before last month* aren't counted: the lease's "Generate rent" page lists them, and ending the lease warns about them (`UNBILLED_MONTHS`). Ended leases aren't either.
  - *A rent that rounds to ₹0* is never billed (`notBillable`), so such a lease would stay on the list. It takes a rent of a few paise, so it doesn't happen in practice.
- **`GET /leases?renewalReady=true`:** renewal drafts whose old lease is live and whose `activatableFrom` has come. `activatableFrom` works on one renewal; a filter needs a bound for the start date, so `lastReadyStart(today)` is the same rule turned round: the 1st of next month. A test compares the two for every pair of days over 16 months.
- **`GET /razorpay-refunds`:** a row is the refund's `RazorpayRefundInfo` plus `kind` (DEPOSIT, CREDIT, CAPTURE_PROBLEM), `number` (null for a capture problem), `amountPaise`, its three times, `payee`, `depositId`, `lease`, `flat`, `building`, the `invoice` its payment was for, and `allowedActions` (`CHECK` while unfinished). The lease is the one the refund is on: a renewed lease's deposit can go back through a payment of the lease before it.
- **Late online payments aren't counted.** `GET /payments?lateCapture=true` lists them, but nothing marks one as dealt with: the money became credit, and the payment stays "late" for good. The count would only ever grow, and a number that never goes down is one people stop reading. What a late payment leaves to do is counted already, as credit to refund on an ended lease.
- **Mutants (50):** 77 of 77 caught, in three lanes, each checking its unmutated control first. *Months:* a VOID month not billed; any invoice type counted as rent; each end of the month off by one; a day after the generation day, or always; last month or this month left out; the start and move-out days off by one. *Time:* UTC's or India's today instead of the Owner's. *Renewals:* a day early, a day late, 30 days ahead instead of the 1st of next month, any old lease. *Filters:* every shared filter dropped, flipped or off by one. *Dashboard:* no snapshot, counts outside it, a fixed number of days, a month with nothing missing listed. *Access:* tenants let in, on both endpoints. A charge that has a billing period needed a new check. One mutant showed code that did nothing (the payee read from the ledger, always whoever paid), which was removed.

### Analytics and reports
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /analytics/summary | O | One month (`?month=2026-12`, else this one): billed, cash, income, expenses, net, occupancy, outstanding. **Built (group H)** |
| GET | /analytics/collections-trend | O | Month by month (`?months=1–36`, 12 if left out; this month is the last). **Built (group H)** |
| GET | /analytics/occupancy | O | In all and per building (`?from&to`). **Built (group H)** |
| GET | /analytics/expenses-breakdown | O | By category, the largest first (`?from&to`). **Built (group H)** |
| GET | /reports/:type | O | A download, `?format=pdf\|xlsx&from&to`; `type` is `monthly-collections`, `income`, `expenses`, `occupancy` or `tenants`. **Built (group H)** |

**What the figures mean** (`src/modules/analytics/`; SPEC "Reports"):
- **Cash** is what reached or left the Owner's hands: payments by a real method, on `paidOn`. Refunds to tenants are apart. It's split into what it paid: rent and charges, deposits, and more than was owed (credit).
- **Income** is what the Owner earned: rent and charges on the day they were paid, whatever paid them, so credit and the deposit count too. A deposit itself never does.
- **A credit note lowers income only by the part that became the lease's credit.** The part that lowered an unpaid balance was never income.

  | Rent of ₹15,000 | Income |
  |---|---|
  | Credit note ₹5,000 while unpaid, then ₹10,000 paid | ₹10,000 |
  | ₹15,000 paid, then credit note ₹5,000 | ₹10,000 |
  | …and that credit pays another invoice | ₹15,000 |

  - *How it's told apart* (`ownInvoiceParts`): a credit note is always credit first, and that credit pays its own invoice in the same transaction. So the next row of the lease's ledger is that payment, or there was nothing to pay. That part is left out of both the payment and the note, on the same day.
- **A reversal counts in the month it was made.** A November payment undone in December stays in November and lowers December, because November's figures may be in the accountant's books by then. The same for a refund that's undone.
- **Net** = income − expenses (by `incurredOn`, voided ones left out).
- **They reconcile, on any day and over any period:** cash received − refunds = income + change in credit held + change in deposits held. A test checks it for every day and month of a whole move-out story: overpaid, credited, reversed, deducted, refunded, undone. The summary carries `heldChange`, so a screen can show it.
- **Months are the Owner's.** `paidOn`, `occurredOn`, `incurredOn` and `issueDate` are the Owner's days already. Only a reversal has a moment, and it's turned into the Owner's day. Tested half a minute before and after midnight at a month's end. *Limit:* after the Owner changes the time zone, an old reversal made close to midnight can move to the day beside it.
- **`outstanding` is as of now,** also when a past month is asked for: what was owed then isn't stored.
- **Occupancy** = days let ÷ days available, up to today (`occupancy.ts`).
  - A flat is available from the day it came into the app to the day it was archived; a day it was let always counts as available, because leases are often entered with a start before the flat was.
  - Every day of a lease counts, the last one too, whether or not the rent was paid. Drafts and cancelled leases don't count.
  - `percent` is null when nothing could be let: 0% would say that every flat stood empty.
- **Ranges:** both days or neither (else 400 at the missing one), at most 366 days. Neither: this month so far. A month that hasn't begun is a 400 at `month`.
- **One snapshot:** an answer's queries run in one `REPEATABLE READ` transaction with one "today". Two years take as many queries as one month.
- **Cached** for up to 5 minutes, and cleared by every write (§4.7).

**Reports** (`src/modules/reports/`):
- **One document, two drawers.** `reports.build.ts` makes a `ReportDocument` (notes, tables, cells with a kind), and `reports.pdf.ts` or `reports.excel.ts` draws it, so the two files can't disagree. The rows are the same entries the analytics add up, and a total is summed from the rows listed, so a report's total is the screen's figure.
- **Excel** (`exceljs`): an "About" sheet and one sheet per table. An amount is a number in rupees (the only place paise become a fraction), a date is a date, and **text is always text**. A name or description that starts with `=`, `+`, `-` or `@` is stored as a string, in a cell formatted as text, so it never becomes a formula. Tested in the file's own XML too: no `<f>` in it.
- **PDF:** A4 landscape, page numbers, the header row again on each page. Hindi prints, as on receipts.
- **Always read fresh, never from the cache:** a file is kept and handed on.
- **The tenant list is about now,** so dates are refused (400 at `from`). Rent and what's owed belong to the lease, so they stand beside its primary tenant only, and the totals are right.
- Sent as an attachment with `Cache-Control: no-store`, named like `income-2026-12-01-to-2026-12-17.xlsx`.
- **Libraries:** `exceljs` 4.4.0 asks for old versions of `unzipper` and `uuid` with known problems, so `package.json` pins newer ones (`overrides`), as it does `effect` and `mysql2` for the Prisma CLI. An approved exception to "no overrides"; each version was at least 7 days old. **Look at the four again whenever `prisma` or `exceljs` is updated.** Backend `npm audit`: 0.

### Audit and notifications
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /audit-logs | O | Who changed what (`?entityType&entityId&action&from&to&limit&cursor`). **Built (group H)** |
| GET | /notification-logs | O | "Was the reminder sent?" (`?userId&invoiceId&limit&cursor`). **Built (group H)** |

**Built (group H)** (`src/modules/logs/`). Both are the Owner's alone, newest first, and read-only: no endpoint changes or deletes a log.
- **`/audit-logs`** rows: `at`, `action`, `actor { type, id, name }`, `entity { type, id, label }`, `before`, `after`, `reason`, `ip`. `label` is what people call it ("101, Sunrise Apartments", "INV-2026-000012"), from one query per kind of record on the page. A deleted record's name comes from its last row. `from` and `to` are the Owner's days, both included.
- **`/notification-logs`** rows: `type`, `status`, `to { userId, name, role }`, `email`, `invoice`, `attempts`, `nextAttemptAt` (only while queued), `error`, `createdAt`, `sentAt`. Never `data`, what the email is written from.
- **No tokens, links or password data.** None is written to these tables in the first place, and `redact.ts` is the last guard: a field whose name says password, token, secret, hash, link and so on is `[hidden]`, at any depth, and so is any web address or code of 40 characters or more inside a text. A test reads both logs after invites, resets and an email change.
- Changes made to a tenant's profile aren't audited (SPEC rule 8), nor are emails sent directly (invites): those aren't in the email queue.

### Razorpay messages
| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | /webhook-events | O | Newest first; `?open=true` for those with a problem nobody has dealt with. **Built (group H)** |
| POST | /webhook-events/:id/resolve | O | `{ note }`: dealt with. **Built (group H)** |

**Built (group H)** (`src/modules/webhooks/webhookEvents.*.ts`, beside the webhook itself, which is public and at `/webhooks/razorpay`). Before this a problem was only in the server's log: a refund made in Razorpay's dashboard, a second capture on one order, a message we couldn't read.
- **A row:** `eventType`, `receivedAt`, `processedAt`, `error`, `razorpay { orderId, paymentId, refundId }` (to look it up in Razorpay's dashboard), our `payment` with its invoice and lease when there is one, `resolved { at, by, note }`, and `allowedActions` (`RESOLVE`).
- **Resolving changes nothing in the books.** It's a note to oneself, required, 1–500 characters. 409 `INVALID_STATUS` when there was no problem or it's been dealt with. One conditional update, so of two clicks one resolves it. No audit row: the event's own row says who, when and what.
- **The dashboard counts the open ones,** which is why resolving had to come with the list: a count that can never go down is one people stop reading.

---

## 6. Edge cases and open questions

**Handled by the design**
- *Two roommates or two tabs paying at once:* the Lease lock and reservation mean the second order sees the first one's reservation. Together they can't exceed the balance.
- *Late capture after expiry, balance already paid:* the money is accepted, the excess becomes credit, and the Owner is alerted (§2.7).
- *Owner records ₹25,000 cash on a ₹20,000 invoice:* ₹20,000 is applied and ₹5,000 becomes credit, which lands on the next invoice automatically.
- *Webhook arrives before the checkout callback, or twice, or never:* all paths go through `applyCapturedPayment`, which is idempotent. If it never arrives, the reconciliation poll catches it.
- *Server down on the 1st:* the hourly billing job catches up within the hour once the worker is back, any day of the month (§4.5). Down across a whole month boundary: only the current month is billed; the run's log shows `previousMonthUnbilled`, and the Owner generates the earlier month from the lease page (open item 15).
- *Move-out recorded after the full month was billed:* a credit note for the unused days. It's applied to that invoice if unpaid. Otherwise it's swept into the deposit settlement, where it can offset damages or be refunded.
- *Damages exceed deposit + credit:* the Owner raises a CHARGE invoice on the ended lease for the shortfall.
- *Concurrent lease activation for the same flat:* the Flat `FOR UPDATE` makes the second wait; it then sees the first's ACTIVE lease and gets 409 `FLAT_OCCUPIED` (piece 22, race R1). The partial unique index is the backstop, with its own message.
- *A roommate leaves mid-term:* this is a renewal with the new roster. The deposit and credit are transferred.
- *Two flat numbers "101" on different floors of the same building:* not prevented in the DB (uniqueness is per floor). The service returns a `FLAT_NUMBER_IN_BUILDING` warning (§5 Flats).
- *Tenant disabled while logged in:* disable-login revokes every session after its commit, and `/auth/me` refuses at once; an access token already issued stays valid for at most 15 minutes. A login or refresh in flight at that moment is caught too: login re-checks `loginEnabled` after creating its session, refresh re-reads it (§5 "Tenant management").

**Known risks and limitations (accepted)**
- *Owner lockout by email limit:* **fixed in group E** (10 per email and address, 100 per email overall, §5 "Rate limiting"). What's left: somebody with 10 addresses can still block one login for 15 minutes. A password reset gets past it.
  - *Alternatives considered:* CAPTCHA after N failures (stops scripts but adds friction and a third-party service), or a "known device" cookie set after a successful login that exempts that browser from the email limit (needs a signed cookie and its own revocation).
- *IPv6:* **counted per /64 since group E.** A network that has a /56 or /48 still has many /64s; the limit per email covers that.
- *Shared IPs:* tenants behind one carrier-grade NAT or hostel IP share the 20-per-15-minutes IP budget. Fine at this app's scale.
- *Fixed-window burst:* up to 2× the limit can land around a window boundary (end of one window + start of the next). Acceptable for login.
- *Access tokens outlive logout:* after logout or logout-all, an access token already issued stays valid for up to 15 minutes, because verifying it needs no Redis or DB lookup. The frontend must drop its in-memory token on logout. Fix if needed: a per-user token version in Postgres checked by `requireAuth` (one lookup per request), or a short-lived denylist in Redis.
- *Lost refresh response:* if a refresh succeeds but its response never arrives, the client still holds the old cookie. Resending it within 10 s gets 409; after that it looks like reuse, the family is revoked and the user must log in again. The price of rotation with reuse detection.
- *Logout-all audit gap:* sessions revoked but no `LOGOUT_ALL` row if the Postgres commit fails after the Redis revoke (see "Refresh, logout and logout-all").
- **Email in production needs a verified domain at Resend.** Without `RESEND_API_KEY` and `EMAIL_FROM` neither process starts: better than a production app whose invites silently never arrive. The free plan sends 100 a day; what's over waits for the next day.
- *Invite email can fail after the commit:* the tenant and a live token exist but no email arrived. The Owner sees `emailSent: false` (create) or 502 (re-send) and re-sends. Kept out of the email queue on purpose, so the Owner hears at once.
- *A mistyped new address* gives a stranger nothing: confirming needs the tenant's current password (§5 "Changing a tenant's email"). It would when the change happens at once, because the login is off or has no password yet: check the address before turning the login on or sending the invite.
- *A receipt email can go missing if writing its row fails* (group E): it's logged, the payment stands, and the receipt can always be downloaded.
- *Two quick re-sends send two emails:* both succeed (one after the other under the row lock), but only the later link works; the earlier one is already expired. The email should say it replaces any earlier invite, and the frontend should disable the button while a request is pending. Capped at 5 per hour per tenant.
- *Archived tenant's email is still taken:* creating a new tenant with it gives 409 `EMAIL_TAKEN`, whose message says to unarchive them. Unarchive (then enable-login) is the way back, not a second account. If the address was wrong on that account, changing its email frees it (group E).
- *No tenant hard delete (decision, piece 12):* every tenant already has history outside the money tables (`TENANT_INVITED` audit rows, invite `AuthToken` rows, maybe a sent email), and archive covers "created by mistake" (hidden, can't log in). The real pain, a typo'd email stuck on an archived account, is fixed by changing its email (group E). If it's ever needed: only with no `LeaseTenant`, `Payment`, `Document` or `MaintenanceRequest` rows and no password ever set; FK `Restrict` gives `DELETE_BLOCKED` otherwise.
- *Archive's Lease `FOR SHARE` was untested until Phase 4.* **Done in piece 20:** races "Rule 4, order A" and "order B" (§5 Invoices).
- *Redis fails after an accept commits:* the answer is 500, but the password is set and the token used, so the link no longer works. **The future frontend must tell the tenant to log in with their new password instead of retrying the link** (retrying gives the generic 400, which would wrongly suggest asking for a new invite).
- *Disable-login's revoke can fail after the commit:* the answer is 200 with `sessionsRevoked: false` and existing sessions live until their next refresh (the access token ≤ 15 minutes). The frontend should say "existing sessions will end within 15 minutes". Enable-login revokes again before re-enabling, so such a session can't come back.
- *Tenant search scans the table:* `ILIKE '%text%'` can't use a b-tree index. Fine for one landlord's few hundred tenants; if it ever matters, a `pg_trgm` GIN index on name, email and phone makes it indexable.
- *Invite accepts record when, not from where:* no audit row, so the accepting IP isn't stored (see "Accepting an invite").
- *The duplicate-number warning can miss a race:* two flats "101" created at the same moment on two floors of one building each check before the other commits, so neither warns. The warning is advice and the database doesn't enforce it, so this is accepted; the next edit of either number shows it.
- *Flats can't move to another floor:* a real flat never moves, and moving one with lease history would silently change the address on past agreements and receipts. A data-entry mistake (no history yet) is fixed by deleting and recreating the flat (piece 10's hard delete).
- *No DB CHECK on Flat's default money fields:* `defaultRentPaise` and `defaultDepositPaise` are pre-fill defaults, not financial records, so Zod alone guards them (≥ 1 and ≥ 0). The real figures on `Lease` already have `Lease_money`. Add a CHECK in a later migration if another writer appears.
- *The archive guard's message names at most 10 flats:* the rest are counted ("and 2 more"). The Owner can find the occupied ones with `GET /flats?buildingId=…&occupancy=occupied`; DRAFT leases are listed by `GET /leases?status=DRAFT&flatId=…` (piece 13). No structured `details` field for now.
- *Hard delete cascades only through empty children:* if any flat or floor underneath has history, nothing is deleted. The Owner archives instead; there is no partial delete.
- *One audit row per entity in a cascade:* archiving a building with 500 flats writes about 500 rows (one `createMany`). Accepted: it keeps each record's history complete through the `(entityType, entityId, createdAt)` index.

**Open (decide later, not blocking the schema)**
1. **Onboarding existing tenants from Excel.** A backdated lease (`startDate` months ago) is billed from the current month only at activation, and the earlier months are generated from the lease page (`POST /invoices/generate`, piece 21; the `BACKDATED_START` warning says which). Do we need a bulk import?
2. **GST invoices.** Not applicable to most individual landlords. Revisit if needed. Credit notes and gapless numbering already match GST's shape.
3. **Deposit share for a departing roommate.** On renewal the whole deposit is transferred. A partial refund to the person leaving would need a REFUND allowed while HELD.
4. **Per-person rent split.** Currently joint liability only. A split would need per-member invoice lines or allocations.
5. **Utility billing.** The `UTILITY` line kind exists, but meter readings and the rate setup are not designed.
6. **Breached-password check.** *Built in group E* (§5 "Passwords"), as NIST SP 800-63B recommends.
7. **A draft whose `endDate` is already past.** *Resolved in piece 22:* activation refuses it (409 `TERM_ENDED` at `endDate`, with the Owner's today); ending today is allowed. Creating one is still allowed.
8. **A reason when cancelling a draft.** *Done in group H:* optional, in its own column (`endNote` means something else).
9. **Changing the move-out date in one call.** *Done in group H* (§5 "Changing the move-out date"). A second `notice` is still refused (409).
10. **DB CHECK that NOTICE and ENDED leases have a `moveOutDate`** (and others don't): `(status IN ('NOTICE', 'ENDED')) = ("moveOutDate" IS NOT NULL)`. *Done in piece 26a* (`Lease_move_out`, §2.5).
11. **A "past move-out, needs ending" list** (NOTICE leases with `moveOutDate < today`). *Done in piece 26b:* `GET /leases?needsEnding=true`.
12. **Phase 4 obligations from piece 15:** when `end` is built, extend the `MOVE_OUT_PASSED` message to point at recording the move-out. *Done in piece 26b.* *(The other half, validating the settings `timezone`, is done: piece 19, §5 Settings.)*
13. **Phase 4 obligations from piece 16 (renewal activation):** *Resolved in piece 28b* (§5 "Activating a renewal"). Under the source's lock, refuse unless the source is still ACTIVE or NOTICE (a renewal draft whose source ended by move-out can't be activated); re-check that the renewal starts after the source's start; set the source's `moveOutDate` to the day before the renewal starts, replacing a notice date; handle a renewal that starts before today (a holdover renewal): the source's already-billed days after its new `moveOutDate` get a credit note and the renewal's first month is prorated.
14. **Piece 26 obligation from piece 22:** once `end` exists, the `FLAT_OCCUPIED` refusal on activate should also point at ending the live lease. *Done in piece 26b.*
15. **Missed whole months on the dashboard (from piece 23).** The monthly job bills only the current month; a month missed entirely (worker down across a month boundary) shows only as `previousMonthUnbilled` in the job's log. The Owner dashboard (Phase 6) should show "Rent for M not billed for N leases" with one query, "live leases with a billable day in M and no RENT invoice for M" (the job's `billableIn` + `rentInvoiceIn`), linking to each lease's generate. *Done in piece 50, for this month too:* `GET /leases?rentUnbilled=true` and `GET /dashboard` (§5 "Dashboard").
16. **Piece 25 obligations from piece 24:**
    - *Reversing a CREDIT payment has no ledger row to write.* It must give credit back (`+`), but `CreditTransaction_sign` allows REVERSAL only as a negative. **Resolved in piece 25a:** the new type `APPLIED_REVERSAL` (§2.5).
    - The online reservation, the webhook and the reconciliation poll take the **Lease** `FOR UPDATE` first, never an invoice row on its own (§1 Lock order).
    - When a pending payment fails, its reservation is released: call `applyLeaseCredit`, so credit that had to wait is used then rather than at the next issue. **Moved to Phase 5:** nothing can create or fail a pending payment until then. The order: Lease lock → FAILED → `applyLeaseCredit`. **Done in piece 31b** (`failPendingPayment`).
    - Paying a DEPOSIT invoice writes the deposit COLLECTION. Once that exists, credit may pay DEPOSIT invoices too. **Done in piece 25b.**
17. **Changing a deposit that was billed wrongly.** *Resolved in piece 28e* (§5 "Changing the deposit"). A DEPOSIT invoice can't be credited or voided (409 `DEPOSIT_INVOICE`). **Decided with piece 27's plan, built in piece 28:** `POST /leases/:id/deposit-amount { depositPaise, reason }`. Nothing paid yet: void the invoice and issue a new one. Raised after a payment: a top-up DEPOSIT invoice for the difference. Lowered below what was paid: the excess becomes credit. It waits because top-up deposit invoices are piece 28's work, and settlement doesn't depend on it: that uses what was collected, not what was asked for.
18. **Credit at move-out (piece 26):** `end` sweeps the credit left on the lease into the deposit. *Done in piece 26b.* A credit note on an already ENDED lease leaves credit behind too: it's swept while the deposit is IN_SETTLEMENT. *Done in piece 26c.* Once SETTLED, or with no deposit, it stays on the lease to be refunded from the credit ledger (piece 27, §2.7). *Done in piece 27c* (`POST /leases/:id/credit/refunds`, and archive blocked until it's refunded).
19. **Obligations from piece 25:**
    - *Phase 5 (online payments):* checkout inserts a payment with a payer, so it locks that Tenant `FOR SHARE`, then the Lease (§1). A capture calls `payInvoice`, never writes the invoice itself. **The capture: done in piece 31b.** It locks only the Lease, because it updates a payment instead of inserting one (§1). **Checkout: done in piece 35a** (race R-payarchon).
    - *Piece 26 (`end`):* decide what an unpaid DEPOSIT invoice means once the deposit is IN_SETTLEMENT. Until then `payInvoice` refuses to collect on one (409), and that refusal would also stop `applyLeaseCredit`, so `end` must apply credit *before* the deposit leaves PENDING or HELD, and a later issue on that lease must not find an unpaid DEPOSIT invoice. **Done in piece 26b:** credit is applied first, the invoice becomes CLOSED, and `applyLeaseCredit` skips one that isn't.
    - *Pieces 26 and 27 (settlement), from 25c:* reversing a collection is refused (409) once the deposit is IN_SETTLEMENT or SETTLED, because the balance being settled must not change underneath. A wrong deposit payment found at that point therefore has no way to be undone yet; the settlement pieces must provide one, or say in the message what to do instead. **Done in piece 27d:** allowed while IN_SETTLEMENT (the invoice becomes CLOSED), refused once SETTLED as final.
    - *Pieces 26 to 28, from 25c:* `CREDIT_SPENT` must name every way credit can be used. CREDIT payments: 25c. The sweep into the deposit: **done in piece 26c.** Refunds (piece 27) and transfers (piece 28) must be added with the pieces that write them. **Credit refunds: done in piece 27c. Transfers: done in piece 28c.** Piece 27 also decides how a DEPOSIT_ADJUSTMENT payment is undone: **done in piece 27b** (`reverse`, while IN_SETTLEMENT, writing `DEDUCTION_REVERSAL`).
    - *Piece 28 (renewal):* the new lease's Deposit row must exist before its top-up DEPOSIT invoice is issued, or waiting credit has no deposit to be collected into.
20. **Obligations from piece 26b:**
    - *Phase 5 (online payments):* `end` closes a deposit invoice without looking for an online payment in progress on it, because none can exist yet. Phase 5 must decide: refuse to end while one is pending, or fail it first. **Done in piece 30b:** refused (§5 "An online payment in progress"). A late capture on a CLOSED invoice becomes credit: **done in piece 31b.**
    - *Piece 27 (settlement):* sweep any credit still waiting, then settle only at balance 0 (**done in piece 27b**); correct a wrong deposit payment (**done in piece 27d**); refund credit that appears after SETTLED, and check for such credit before archiving a tenant (**done in piece 27c**).
    - *Phase 5 (online payments), from piece 27's plan:* piece 27c refuses new money on a lease with an archived member (409 `ARCHIVED`), so that an archived tenant is never owed anything. **An online payment that succeeds there can't be refused: the money has arrived.** The capture must accept it, never fail or retry forever, and leave the Owner a way out: unarchive the tenant and refund the credit, with a dashboard warning that says so. **Done in piece 31b, and simpler than this:** the credit can be refunded without unarchiving anyone, because piece 27c already lets a refund go to an archived member. The warning: **done in piece 34a** (`GET /leases?creditToRefund=true`, `lateCapture`).
    - *Phase 5 (online payments), from piece 28:* an online payment in progress must be refused, or failed first, before (a) a renewal's activation closes the old lease's deposit invoice, (b) a back-out closes the lease's, and (c) a deposit change voids or closes the open one. The deposit change already refuses with 409 while one is pending (tested with a fake order row); activation and back-out don't look yet, as `end` doesn't. **Done in piece 30b:** all four refuse.
    - *Piece 28 (renewal):* activating a renewal ends the old lease itself (`endReason = RENEWED`) and transfers the deposit. It doesn't call `end`, but can reuse `planMoveOut` for the days after the new `moveOutDate`. If it takes two Counter rows, the order is the same: credit notes first.
21. **A tenant who backs out before moving in.** *Resolved in piece 28d* (§5 "Backing out before the start"). An ACTIVE lease whose `startDate` is still in the future can't be undone: cancel is for a DRAFT only, and notice and `end` both refuse a last day before the start. Until the start date the lease stays live, so the flat can't be let to anyone else and the tenant can't be archived. *Today's way round:* wait for the start date, end the lease that day, and credit the one day's rent by hand. *Candidate fix (piece 27 or 28):* let `end` accept such a lease with no day lived, crediting all the rent billed, and settle the deposit as usual. It needs a `moveOutDate` before `startDate`, which the CHECK `Lease_dates` refuses today, so the fix includes a migration or a separate end reason. **Decided with piece 27's plan, built in piece 28:** a separate end reason, `BACKED_OUT`, with `moveOutDate` the day before the start (no day lived, so all the rent is credited), as the one exception in `Lease_dates`. It waits because piece 28 is what makes a *renewal* ACTIVE before its start; there the old lease has ended and its deposit has moved, so one rule has to cover both.
22. **An invoice as a PDF.** *Resolved in piece 72* (§5 Invoices). It had been in the API tables since Phase 0 and on no list until group H compared the tables with the code.


---

## 7. Interview questions this design invites

**Data modelling**
1. Why is Lease↔Tenant an explicit `LeaseTenant` join model rather than an implicit Prisma M:N? → *the join has data (role, addedAt) and its own rules (one primary).*
2. What is a composite primary key, and why `@@id([leaseId, tenantId])` instead of a surrogate `id`?
3. How do you guarantee "exactly one PRIMARY per lease"? → *a partial unique index gives at most one; the service check at activation gives at least one. A CHECK can't see other rows.*
4. Why isn't occupancy stored on Flat?
5. Why UUIDv7 over autoincrement or UUIDv4?
6. Why nullable FKs plus a `num_nonnulls(...) = 1` CHECK on Document, instead of `entityType + entityId`?
7. Why does AuditLog have *no* foreign keys?
8. Why `@db.Date` for due dates? What goes wrong with timestamps in IST vs UTC?
9. Why `onDelete: Restrict` everywhere, and what is Prisma's default for optional relations?
10. How would this schema change to support multiple owners (multi-tenancy)?

**Money and billing**

11. Why integer paise? Why not `Decimal`? When would Int32 overflow?
12. Walk through the proration formula and its invoice lines. Why multiply before dividing? Test a 31-day month, February, and same-month move-in and move-out.
13. Why are issued invoices immutable? How do you correct one? → *credit notes and supplementary invoices.*
14. Why is "overdue" derived instead of stored?
15. Why are invoice numbers allocated from a Counter row rather than a Postgres sequence?
16. Why is a rent increase or roommate change a renewal rather than an edit?

**Payments, credit and idempotency**

17. How do you stop two roommates from overpaying an invoice at the same time? → *The Lease `FOR UPDATE` plus reservations.* Why is a check without a lock not enough?
18. Why can an online payment still create credit, and how would authorise-then-capture remove that?
19. Credit ledger vs a PaymentAllocation table: what does each make easy or hard?
20. Why is credit scoped to the lease and not the tenant?
21. Why is applying credit modelled as a Payment row? What does that mean for the "cash collected" report?
22. What makes the Razorpay webhook handler idempotent?
23. Why is the webhook the source of truth and not the frontend callback?
24. What happens if the webhook never arrives? Why does a FAILED payment become SUCCEEDED on a late capture?
25. Why must the webhook route use the raw body?
26. How do you stop a cron job from emailing the same reminder twice, now that there are several recipients per invoice?

**Ledgers and auditing**

27. Why ledgers instead of balance columns? How do you keep a cached balance correct? → *same transaction, a CHECK ≥ 0, and you can reconcile with `SUM`.*
28. Why two ledger tables instead of one generic `LedgerEntry`?
29. Why write audit rows in the same transaction instead of with a Prisma middleware?

**State machines and API**

30. Why action endpoints (`POST /leases/:id/activate`) instead of `PATCH {status}`?
31. How do you prevent two concurrent requests from both transitioning the same record?
32. Why is the deposit outcome (refunded/forfeited) not a state?

**Security and infrastructure**

33. How does lease-membership scoping on `/me` routes prevent IDOR? Why return 404 instead of 403?
34. Refresh-token rotation: what is reuse detection, and why use Redis instead of a DB table?
35. Why direct-to-Cloudinary signed uploads? How do you stop a tenant registering someone else's file?
36. Why are invite/reset tokens stored hashed? Why scrypt (or argon2) for passwords and not SHA-256?
37. Which constraints live in the database vs in Zod, and why do both? Which rules *can't* the database enforce here?
38. Prisma can't express partial indexes or CHECKs. How do you add them without Prisma trying to drop them later?
39. The billing job runs hourly but bills monthly. Why hourly, and what makes the extra 23 runs a day cheap and safe?
40. Two billing runs overlap. Walk through why there is still one invoice, and what the unique index adds if the lock were missing.
41. Why one transaction per lease instead of one for the whole run? What does a failure cost in each design?
42. Why doesn't the job bill months it missed entirely? Where does the Owner find out?
43. Why does the worker validate only three env vars, and why does it need its own Redis connections?
44. Why is lowering an invoice a credit note and not an edit? What's left to see afterwards?
45. Two credit notes of ₹10,000 and ₹8,000 reach a ₹15,000 invoice at once. What stops them both, and why can't a CHECK do it?
46. Why must a writer lock the Lease and not just the invoice row? What happens to *other* leases' invoices if one doesn't?
47. An invoice has nothing paid and nothing pending, but can't be voided. How did it get there, and what would go wrong?
48. The credit statement reads in REPEATABLE READ. What could a reader see at READ COMMITTED?
49. The Owner double-clicks "Record payment", or retries after a timeout. What happens, and what would happen without `requestId`?
50. Why does recording a payment lock the payer's Tenant row, when it never changes it? Why before the Lease?
51. A tenant pays ₹12,000 on a ₹10,000 invoice. Where does the ₹2,000 go, and which rows record it?
52. The deposit is ₹60,000 and ₹20,000 arrives. What state is the deposit in, and why isn't it HELD?
53. Why is a receipt numbered in the year it's recorded and not the year the money arrived?
54. A payment was entered wrongly. Why reverse it instead of editing or deleting it? What does the reversal write?
55. After reversing a CREDIT payment, why isn't the credit applied again straight away? When will it be used?
56. Two requests reverse the same payment at once. Which two guards stop it counting twice, and why keep both?
57. The credit a payment created has been spent. Why refuse the reversal instead of undoing everything that depended on it?
58. December was billed in full and the tenant leaves on the 10th. Why a credit note and not an edited invoice, and why is its amount a difference of two prorated rents?
59. Ending a lease takes two counters. Why does the order matter, and how would you prove it can't deadlock?
60. Why doesn't the app end a lease by itself when the notice date passes?
61. The deposit was never paid and the tenant has left. What happens to its invoice, and why not VOID?
62. The preview and the real action must agree. How does the code make sure of that, and what if something changed in between?
63. A tenant withdraws notice after the month was billed short. Why does the app warn instead of billing the rest?
64. Credit can appear after a lease has ended. Where does it go, and why is that decided inside `applyLeaseCredit` and not in each caller?
65. Why isn't a SETTLED deposit reopened when credit appears later?
66. A payment's credit was partly used on an invoice and partly swept into the deposit. How does the app work out which part is which, when credit isn't tagged by source?
67. Why is settling a separate action instead of happening automatically when the balance reaches ₹0?
68. A deduction is a Payment row plus a deposit ledger row. Why model it as a payment at all, and not just as a ledger row?
69. The settlement screen proposes deductions, and the deduction endpoint checks amounts. How do you make sure the two never disagree?
70. Why does a deduction apply waiting credit before it checks the invoice, and what does the Owner see if that credit paid it?
71. A deduction inserts a unique `requestId` without holding a Counter. Why can't that deadlock?
72. Two deductions race on a ₹10,000 deposit. Which lock decides the winner, and what does the database do if that lock is removed?
73. Why does undoing a deduction not re-apply the waiting credit?
74. Why is a refund capped at what's left after the unpaid invoices, and what does the Owner do to waive a debt instead?
75. A refund locks its recipient's Tenant row before the Lease. What would deadlock without that, and with which other action?
76. Why do refunds get their own document numbers when UPI transfers already have a UTR?
77. "An archived tenant owes nothing and is owed nothing." Why isn't checking at archive time enough, and which actions keep it true afterwards?
78. A sign table in code and a CHECK in the database say the same thing. How does a test keep them from drifting apart?
79. A planned race test could never fail. How did you notice, and why is a test that can't fail worse than no test?
80. A refund that really went out was paid from credit that came from a wrong payment. Why not just reverse the refund?
81. A wrong deposit payment is reversed after the lease ended. Why does the deposit invoice become CLOSED instead of owed again?
82. Reversing an overpayment takes its swept credit back out of the deposit automatically. Why isn't that the "silent cascade" `CREDIT_SPENT` exists to prevent?
83. Why does the reversal return swept credit to the lease *before* writing the credit REVERSAL, when both happen in one transaction?
84. `DEPOSIT_SPENT` lists rows newest first until the gap is covered. Why newest first, and why must undone rows never appear?
85. A test compared a timestamp before and after an action under a faked clock, and a mutant survived. Why, and why couldn't the fix be "move the clock an hour"?
86. Lowering a deposit releases the excess to the lease's credit instead of refunding it. What does that save, and when would a refund be right?
87. Why does a raised deposit bill "new − held" rather than "new − old"? Give a case where the two differ.
88. A deposit payment can't be reversed once its invoice was CLOSED by a deposit change, but can be on an invoice that's merely PAID. What invariant does each choice protect?
89. The deposit-change race fails with a CHECK violation when the lock is removed. What does that say about the CHECK, and why isn't the CHECK enough on its own?
90. A mutant that reordered two writes survived. How do you decide whether a surviving mutant is a missing test or an equivalent mutant?
91. Your app and Razorpay can't share a transaction. Which do you change first when refunding, and what does each order risk?
92. A refund through Razorpay failed after your books recorded it. Why undo the refund instead of putting the payment back?
93. What does Razorpay's idempotency key protect against that your own `requestId` doesn't?
94. Why is a Razorpay refund's state a table of its own rather than columns on the ledger row?
95. Razorpay reports a refund failed after the deposit was settled. Why does the money become lease credit instead of going back into the deposit?
96. The lock and a conditional `UPDATE … WHERE state = …` guard the same step, and removing the condition alone changes nothing. Why keep both?
97. The poll looks up a refund before sending it again. Why isn't looking first enough without the idempotency key, and why isn't the key enough without looking first?
98. Why does the poll wait 2 minutes before sending a REQUESTED refund again, and what decides that number?
99. A webhook reports a refund the app can't find. Why store and log it instead of booking it, and why ignore one whose payment has `captured: false`?
100. The webhook acts on the refund's status, not the event's name. What goes wrong if events arrive out of order and you trust the name?
101. A refund through Razorpay that Razorpay refuses still answers 201. Why not a 4xx, and what does the client need in the response to show it?
102. The refund body is a discriminated union on `method`. What does that give you over one object with optional fields, both at runtime and in TypeScript?
103. Two refunds through one payment can each fit its room on their own but not together. Where is the room checked, and what makes that check safe?
104. Why can't the deposit be settled, or the payer archived, while a refund through Razorpay is pending?
105. A unique index already stops a second capture-problem refund. Why check under the lock too, and what does each layer give the user?
106. Why is a capture problem's money never refunded while a hand-recorded payment holds the same `pay_…` id, and why match it as a whole word?
107. Why isn't Razorpay's 429 the same outcome as "Razorpay didn't answer"?
108. Why does the poll stop the whole run at the first 429 instead of going on to the next refund?
109. The backoff lives in the worker's memory. What does a restart cost, and why is that acceptable here?
110. Why doesn't the Owner's Check obey the poll's pause?
111. Why answer the Owner 503 and not 429 when Razorpay rate-limits us?
112. Razorpay not answering no longer fails the BullMQ job. What do you lose, and what replaces it?
113. The API sends money as integer paise and people type rupees. Where does the conversion happen, and why not `Math.round(parseFloat(x) * 100)`?
114. Why does the client wrap only a `TypeError` from `fetch` as "no connection", and let an `AbortError` through?
115. Your frontend types mirror the backend by hand. Why not import them, and how do you notice when they drift?
116. Why is a calendar day kept as a "YYYY-MM-DD" string in the browser instead of a `Date`?
117. Your component tests fake `fetch`. What do they prove, and what can only a run against the real API show?
118. Where does the access token live in the browser, and how does a page reload stay logged in?
119. Why is the refresh single-flight, and what would two refreshes with one cookie do here?
120. Why is it safe to send a POST again after a 401, why only once, and why never for `/auth/*`?
121. What is an open redirect, and how does the login page's `from` avoid one?
122. Why does logout wait for the server before dropping the token?
123. Why count Retry-After down against a deadline instead of subtracting one each second?
124. Why does the app retry a failed read but never a failed write, and which errors does it retry?
125. A money input: what does the form hold while the Owner types, what does the API get, and why does a server error at `rentPaise` still land under the input?
126. Why does the Settings form send only the fields the Owner changed?
127. When is a new `requestId` made, and why is it kept after a refusal?
128. Why does a confirm dialog refuse to close while its request is out?
129. Cursor paging with an infinite query: what is the cache key, and what happens when a filter changes?
130. Why does every building or floor write mark the whole `property` cache out of date, and why after a refusal too?
131. Deleting the building that is on screen: why does that one write refresh only the lists?
132. The archive dialog can't say how many flats it will take; the answer's `cascade` says afterwards. What would a count beforehand need from the API, and is it worth it?
133. `DELETE_BLOCKED` → "Archive instead": who decides that a row has history, and why is the button hidden for something already archived?
134. Why is "Show archived" in the address for the buildings list, but on-page state for a building's floors?
135. The flats list keeps four filters in the address. What does that give you over `useState`, and what must the page do with a value nobody chose (`?occupancy=haunted`)?
136. A blank rent is `""` in the form, left out of a POST and `null` in a PATCH. Why three different things?
137. Why is the invite token after the `#`, and why remove it from the address once it's read?
138. The accept request gets no answer. What may have happened on the server, and what should the page say?
139. Accepting an invite logs the tenant in. Why does this app log them out again, and what happens to an Owner logged in in the same browser?
140. Adding a tenant answers 201 though the invite email failed. Why not a 5xx, and what does the screen do with it?
141. Why does the tenant search wait for Enter instead of searching on every key?
142. A flat's usual rent fills in the new lease's form. What must happen when the Owner picks another flat after typing a rent, and how does the form tell the two cases apart?
143. Every lease write answers with the whole lease. What does the frontend do with it, and why not just refetch?
144. Why does the "End lease" page check `allowedActions` once instead of on every render?
145. Activating a lease gets no answer. Why is "try again" the wrong thing to say, and how does the page find out what happened?
146. Why does the activation page read a preview the server will work out again anyway?
147. How does the "End lease" page make sure the Owner confirms what they were shown, and not another day's numbers?
148. ₹20,000 of a ₹30,000 deposit is held and it changes to ₹40,000. How much is billed, and why not ₹10,000?
149. A tenant is paying the deposit online while the Owner ends the lease. What do the server and the screen each do?
150. A credit note has no `requestId`. What does the page do when it gets no answer, and why not simply let the Owner press the button again?
151. The button is disabled while a request is out. How could a double click still have sent a charge twice, and what stops it?
152. After a payment, which cached screens can still be trusted? How does one rule cover them all?
153. The Owner records a payment, the answer is lost, they reload the page and type it again. Why is it recorded once? What if they type a different amount?
154. When does a request id change, and why not after a refusal?
155. Razorpay answers 429 while the Owner checks a payment. What does the screen say, and why is "failed" wrong?
156. Why does the result of "Check payment" stay in a dialog instead of on the row?
157. A refund goes through but its answer is lost. The deposit is read again and shows ₹0 to refund. Why must the form not use that new limit?
158. Razorpay is busy when the Owner asks for a refund. What is stored, what does the screen say, and who sends the refund in the end?
159. Two kinds of refund share one form but have different, strict bodies. How do the schema and the types keep the fields of one out of the other?
160. Why is a statement never sorted by date?
161. How do you make sure a number on the dashboard equals the length of the list it opens?
162. Nine counts, one request. Why run them in one REPEATABLE READ transaction, and what could go wrong without it?
163. Why not let the browser add up the pages of a list?
164. The billing worker has been down since the 1st. How does the Owner find out, and why wasn't checking last month enough?
165. A rule works on one record (`activatableFrom`) and you need it as a database filter. How do you write it twice without the two drifting apart?
166. You move a billing rule into a shared file. How do you show that billing didn't change?
167. The dashboard's request fails. Why is showing 0 worse than showing nothing?
168. Why are late payments left off the dashboard?
169. A payment commits and the server dies before its receipt email is sent. How does the tenant still get it, and why isn't sending inside the transaction the answer?
170. Resend's answer gets lost. How do you avoid both a missing and a second email?
171. Writing the email row fails inside a payment's transaction. Why isn't try/catch enough in Postgres, and what is?
172. A payment has to lock the payer's User row. Why before the receipt number, and who would wait otherwise?
173. "Forgot password" says the same for every email. How could it still give away who has an account, and what stops that?
174. Somebody logs in with the old password at the very moment it's reset. How do you make sure they don't stay in?
175. How can you check a password against a list of breached ones without telling anybody the password?
176. Why does an email change wait for a link for some tenants and happen at once for others?
177. Ten wrong passwords used to lock the Owner out. How do you stop guessing without giving strangers that power?
178. Why count IPv6 addresses by their /64?
179. A tenant confirms a new email with a link sent to it. Why isn't the link enough?
180. The next tenants move into a flat. How do you make sure they never see the last ones' maintenance requests, while a renewed household keeps its own?
181. What is a recursive query, and why does this one always end?
182. A tenant asks for a request that isn't theirs. Why 404 and not 403?
183. Buttons are driven by `allowedActions`. Why does the server check the same rule again when one is pressed?
184. A tenant confirms a repair at the moment the nightly job closes it. What happens, step by step?
185. Why `FOR NO KEY UPDATE` instead of `FOR UPDATE` on a row that others point at or that points at others?
186. Why is an expense voided instead of deleted, and why can't a void be undone?
187. An announcement is edited after its emails went out. Why no second email, and why can't its building change?
188. The browser uploads straight to Cloudinary. What stops it from uploading anything, anywhere?
189. A tenant registers a file that somebody else uploaded. Where exactly is that caught, without a table of uploads?
190. Why ask Cloudinary for the type and size when the browser already told you?
191. Access is checked twice around the Cloudinary call. What breaks if you drop the first check? The second?
192. A signed link works for anyone who has it. How do you keep that safe, and what does archiving a document change?
193. Why store the agreement's text and not the PDF, or the names and amounts it was made from?
194. Why is the agreement frozen inside the activation transaction, when invites are sent after it?
195. A lease was activated before agreements existed. What do you give the tenant, and why does the document say so?
196. Why does a Hindi name print as empty boxes with a Latin font, and what does "shaping" mean?
197. Cash received and income differ in most months. Why are both right, and how do you prove that no rupee is missing between them?
198. A ₹5,000 credit note lowers income in one case and not in another. When, and how does the code tell the two apart?
199. A payment from November is undone in December. Which month changes, and why not November?
200. How do you clear a cache so that a slow read can't put the old numbers back? Why isn't deleting the key enough?
201. Why clear the cache after the commit and not inside the transaction? What if the server dies in between?
202. Why is the clearing wrapped around `$transaction` instead of being called by each service? What does that miss?
203. Why is today's date part of the cache key, and why not the time zone?
204. A payment is reversed at 23:59:30 on 31 December in India. It's still 31 December in London and in UTC. When would the month come out wrong?
205. A tenant is called `=HYPERLINK("http://…")`. What happens when the Owner opens the Excel report, and why?
206. How do you make sure that the PDF, the Excel file and the screen show the same total?
207. Occupancy: why count days and not flats, and why is it empty and not 0% for a month without flats?
208. The same request id arrives with another amount. Why refuse it instead of answering with the first charge?
209. The same request id arrives for two leases at the same moment. The Lease lock doesn't help. What does?
210. Nothing secret is written to the audit log, so why hide things when it's read?
211. When is it right to pin a library's dependency with `overrides`, and what does it cost later?
212. An invoice never changes, so why isn't its PDF stored? What would be wrong about yesterday's copy?
213. A tenant asks for another household's invoice by its id. Why 404 and not 403?
214. Two failures were counted and one message is stored. How do you find out who lost it, and when do you stop?
215. How does the demo data get eight months of history without a single made-up total?
216. Why run migrations as a separate step before the API starts, and not when the API starts?
217. The worker has no port. How does anything know that it's alive? What does "healthy" not tell you?
218. Docker restarts what crashed. Why not what's unhealthy, and why not catch every error and carry on?
219. What stops a secret from ending up in a Docker image, and how do you prove that none did?
220. A container runs as an ordinary user on a read-only disk. What does each of the two prevent?
221. Why does the API have to know how many proxies are in front of it? What goes wrong with one too many?
222. When is a backup a backup? What does the test compare, and what isn't in it?
223. You restore yesterday's copy. Which payments are missing, and how do you get them back?
224. Why pin a GitHub Action to a commit instead of a version, and what can a job with read-only permissions still do?
225. The database stops answering during a COMMIT. Was the payment saved? What do you tell the person, and what makes a second try safe?
226. When may a server answer "try again"? Why is a timeout on a read different from one on a write?
227. Redis did what it was told, but its answer got lost. Why does that look like a stolen refresh token, and how do you tell the two apart?
228. A client library sends unanswered commands again by itself. When does that help, and what did it break here?
229. What does a circuit breaker do that a timeout doesn't? Which errors must not open it?
230. The API and the worker each have their own breaker. What does that cost, and what would sharing the state cost?
231. Razorpay is down for two hours. What happens to a payment that has been pending for an hour?
232. The login limit refuses when Redis is down and the PDF limit lets you through. Why not the same?
233. You're given a request id by the caller. Why throw it away?
234. How does an email sent an hour later still know which request caused it?
235. What do p50 and p95 tell you, and why does "ten at once" say something else than "one at a time"?
236. Every single request is fast, and ten reports at once fail. What's the bottleneck, and why doesn't an index help?
237. Why does making reports one at a time not make the last person wait longer than before? Why must the wait come before the transaction?
238. Node waits for a database without blocking. Why does drawing a PDF block everybody, and what are three ways out?
239. A third party's script runs in your page. What can it do, and why doesn't removing its `<script>` tag help?
240. Why load Razorpay's script before creating the order, and not after?
241. The browser says "paid". Why isn't that enough, and what do you show until you know?
242. Why is "failed" the most dangerous word on a payment screen?
243. Why is it safe to send `verify` again and again, and `pay` not in the same way?
244. What does a Content-Security-Policy stop, and what not? How do you find out that it's blocking your own payment provider?
245. One app, two roles. What keeps a tenant away from the Owner's data, and why isn't it the router?
246. Two people use one browser. Name three places where the first one's data could show up for the second.
247. A page reload cut off a token refresh, and the login was gone. Why, and why did no unit test find it?
248. Why does a reset link carry its token after the `#`? What else could leak it?
249. After a lost answer, why lock the form instead of only disabling the button?

## 8. Frontend (from piece 39a)

One React app with two sides, the Owner's and the tenant's: React 19, Vite, React Router, TanStack Query, React Hook Form + Zod, Tailwind and shadcn/ui (Base UI). Pieces 39–51 (the Owner) and 85–90 (the tenant portal, paying; HANDOFF §3). This section grows with each piece; it's the technical record, as §5 is for the API.

**Layout** (`frontend/src/`): `lib/` (the API client in three layers, `http.ts` → `session.ts` → `api.ts`; the auth context, form helpers, money, dates), `api/` (one file per area: types and TanStack Query hooks; `common.ts` for `Page<T>`, `Warning` and `usePagedList`, `statuses.ts` for the status lists), `pages/` (a folder per area from piece 41, `pages/buildings/`; the first screens, login and settings, stay single files), `components/` (shared; `components/ui/` is shadcn's generated code, left as generated and outside Prettier), `test/` (helpers).

**The API client: one request** (`lib/http.ts`, piece 39a; was `lib/api.ts`'s `apiFetch` until 39b split it)
- `sendRequest<T>(path, { method, body, query, headers, signal })` calls `${VITE_API_BASE_URL}/api/v1${path}`. `VITE_API_BASE_URL` is empty in development: the Vite dev server proxies `/api` and `/health` to the backend with the path unchanged, which the refresh cookie's Path needs, and the browser sees one origin, so no CORS.
- **`credentials: 'include'`** on every request, so the refresh cookie is sent and stored also when the API is on another origin in production. Only `/api/v1/auth/*` ever receives it (the cookie's Path).
- **Query strings** leave out `null` and `undefined` (an unset filter is absent; the API reads an empty `?status=` as a 400). A body is sent as JSON with its `Content-Type`; a request without one has none.
- **Responses are typed, not checked.** `T` is chosen by the caller and the JSON is returned `as T`. The types are written by hand in `src/api/`, mirroring §5's views. Importing them from `backend/src` would make the frontend typecheck backend code, Prisma's generated client included. Drift is caught by typed test fixtures and the click-through after each piece.
- **Errors are checked**, because they are the one shape read without knowing the endpoint, and may not come from the API at all:

  | What happened | Thrown |
  |---|---|
  | A non-2xx answer in our shape `{ error: { message, code?, details? } }` | `ApiError { status, code, message, details, retryAfterSeconds }`. `details` is `[]` when the server sent none; `retryAfterSeconds` comes from `Retry-After` in whole seconds (anything else, such as an HTTP date, is ignored rather than guessed) |
  | A non-2xx answer in any other shape (a proxy's HTML 502) | `ApiError` with "The server gave an unexpected answer (HTTP 502). Try again in a minute." |
  | `fetch` rejected with a `TypeError`: no answer (offline, API down, CORS) | `NetworkError`, with the `TypeError` as `cause`. For a write it means "we don't know whether it was saved" |
  | `fetch` rejected with anything else (an `AbortError` when TanStack Query cancels, a bug) | Passed on unchanged, so a cancel isn't shown as an outage and a bug isn't hidden as one |
  | 204 | Resolves to `undefined` (`apiFetch<void>`) |

- Screens never call it directly: they call `apiFetch` (below), which adds the access token. Only `session.ts` calls it, for the `/auth` requests that work by password or cookie. Three files so imports run one way: `http.ts` ← `session.ts` ← `api.ts`.

**Auth in the browser** (`lib/session.ts`, `lib/api.ts`, `lib/auth.ts`, `components/AuthProvider.tsx`, `RequireRole.tsx`, `AppShell.tsx`, `pages/LoginPage.tsx`; piece 39b)
- **The access token lives in `session.ts`'s memory only** (§5 Auth). The refresh cookie `rf_rt` is HttpOnly with Path `/api/v1/auth`: page JavaScript never sees it, and the browser sends it only there.
- **Page load:** `AuthProvider` calls `POST /auth/refresh` before anything needs a login, and the app shows "Checking your session…" (never the login form, so it doesn't flash) until it answers: 200 → signed in, with the token and `user`; 401 → signed out; no answer or a 5xx → "Couldn't reach the server" with Try again, because "couldn't check" isn't "logged out".
- **Single-flight refresh** (`refreshSession`): one shared promise while a refresh is running. StrictMode's double effect, or several queries getting 401 at once, send one request. A second request with the same cookie would get 409 `REFRESH_CONFLICT` (rotated a moment ago) or, after the server's 10-second grace, look like a stolen cookie and revoke the session.
- **409 `REFRESH_CONFLICT`** (another tab rotated the cookie): wait 500 ms, then try once more. The other tab's answer carries the new cookie and may not have reached the browser yet; sending at once could carry the old one again. A second conflict is thrown.
- **`apiFetch`: a 401 `TOKEN_EXPIRED` or `INVALID_TOKEN` → refresh → send the request again, once.**
  - Safe for a POST: `requireAuth` refused it before any handler ran, so nothing was written.
  - **Never for `/auth` or anything under it** (login, refresh, logout, logout-all, invite accept). Their 401 means a wrong password or no session; a refresh can't fix that, and a wrong password would rotate the cookie for nothing. "Log out everywhere" needs a fresh token after a quiet quarter of an hour, so it refreshes first on purpose (`logoutEverywhere`), not by this retry.
  - Not `UNAUTHENTICATED` (no token sent): the app refreshes before any screen runs, so that's a bug, not an expiry.
  - The token changed while the request was out (another request refreshed): sent again with the new one, no second refresh.
  - The refresh says there is no session: `endSession()` → `AuthProvider` empties the query cache and shows the login page with "Your session has ended. Please log in again.", remembering the page. The refresh got no answer: that error is thrown and the session is left alone.
  - The second answer is final, whatever it is: no loop.
- **`RequireRole`** is a layout route around each side of the app: checking → the spinner; unreachable → Try again; signed out → `/login?from=<this page>` (`replace`, so Back doesn't return to it); the wrong role → their own home; the right one → the screen. A `never` check makes a new state a compile error until handled. More under "Two sides of one app".
- **Login** (`LoginPage`, React Hook Form + Zod with the backend's rules: email trimmed, ≤ 254, valid; password 1–128). Errors through `applyApiError` (`lib/forms.ts`): field details under their inputs, anything else in the banner as the server wrote it (`INVALID_CREDENTIALS`, `LOGIN_DISABLED`, `RATE_LIMITED`). 429 disables the button with "Try again in N s" (`useRetryAfter`). After login the app goes to `from` if it is a page of this app (`safeFrom`) and on this person's side (`landingFor`), otherwise to their home: `//host`, `/\host`, `https://…` and `/login…` go to Home instead, so a crafted link can't send somebody freshly logged in to another site (an open redirect).
- **`useRetryAfter`** counts against a deadline on the clock, re-read every 250 ms, rather than subtracting one per tick: browsers slow timers in background tabs, and a tab that comes back must show the real time left.
- **Logout** (`AppShell`): `POST /auth/logout`, and only when the server has ended the session is the token dropped and the query cache emptied (a failed logout leaves the cookie working, so it says "Couldn't log out" and stays). **Log out everywhere** asks first (an alert dialog), then refresh → `POST /auth/logout-all` → the login page. Pages already open on other devices keep working until their access token expires (up to 15 minutes; §6).
- **TanStack Query retries** (`lib/queryClient.ts`, `createQueryClient`, used by `main.tsx`):
  - **Reads (queries):** no answer (`NetworkError`) or a 5xx is tried twice more, 1 s then 2 s later. A 4xx isn't (it won't change). Anything else is a bug in the app and isn't either: a retry would only hide it for 3 seconds.
  - **Writes (mutations): never sent again by the library** (`retry: 0`, written out though it's TanStack Query's default, so a later version can't change it). A write with no answer or a 5xx may have been saved; sending it again could record a payment twice. The screen says so and the Owner decides (piece 40: retry by hand with the same `requestId` where there is one).
  - The one automatic resend of a write is `apiFetch`'s after a 401 `TOKEN_EXPIRED` or `INVALID_TOKEN` (above): `requireAuth` refused it before any handler ran.
  - `queryClient.test.ts` checks these with the app's real client, through `apiFetch` and the fake API, on fake timers. Screen tests (`renderWithApp`) turn retries off.
- **Navigation** lists only screens that exist; each piece adds its own, as `allowedActions` never offers an action whose endpoint isn't built.
- **Another tab logs out:** this tab finds out at its next refresh. **Another tab logs in as somebody else:** the next refresh comes back as them, and this tab starts again at their home (below). No BroadcastChannel for now.

**Money** (`lib/money.ts`, piece 39a)
- `formatPaise`: "₹1,50,000", "₹1,500.50", "-₹500". Exactly the backend's `formatRupees` (hand-written Indian grouping, no Intl), so an amount on a page and inside a server message read the same. It throws on anything that isn't whole paise: a rounded guess would hide a bug.
- `parseRupeesToPaise`: what someone typed → `{ ok: true, paise } | { ok: false, message }`. Accepts "15000", "15,000", "1,50,000.5", a leading ₹ and spaces; refuses a third decimal ("Use at most 2 digits after the decimal point."), more than Int32 max ("The most is ₹2,14,74,836.47."), minus signs, exponents and misplaced commas. **No floating point:** the rupee and paise digits are read separately and combined as integers, because `1.13 * 100` is `112.99999999999999`. Zero passes; whether a field allows it is the form's rule.
- `paiseToRupeesInput`: paise → what an input starts with ("15000.50", no grouping). Reads back to the same paise.

**Dates** (`lib/dates.ts`, piece 39a)
- **A calendar day stays a "YYYY-MM-DD" string.** `new Date('2026-12-23')` is UTC midnight, which a browser west of Greenwich shows as the 22nd. `formatDate` ("23 Dec 2026") and `formatMonth` ("December 2026") work on the digits, with the backend's fixed English month names; `isIsoDate` is the backend's rule (a real calendar day in exactly that form). Each throws on a malformed value rather than showing it.
- **Instants** (timestamps such as `processedAt`) are shown in the **Owner's time zone** from Settings, not the browser's: `formatDateTime(iso, timeZone)` → "23 Dec 2026, 4:05 pm". Intl does the zone arithmetic; only its digits are used. `todayIn(timeZone)` is the backend's `todayIn`, for a default "paid on".

**Forms: the kit** (piece 40; `components/`, `lib/forms.ts`, `lib/useRequestId.ts`, `api/common.ts`)
- **Every form** is React Hook Form + a Zod schema with the backend's rules and the app's own words, checked before sending; the server checks again. **Form field names are the API's body keys**, so `applyApiError` puts `details` at `["rentPaise"]` or `["lines", 2, "amountPaise"]` under the right input with no renaming.
- **`FormErrorBanner`**: the message at the top of a form or dialog (what no field took, or a refusal that isn't about a field). Takes `children` for an action that belongs to the message (piece 46's "Check payment").
- **`SubmitButton`**: disabled while the request is out (no double send), while `useRetryAfter` counts down ("Try again in 30 s"), and for the form's own reason (nothing changed). The login page uses it too.
- **`WarningsNotice`**: a successful write's (or a preview's) `warnings`, each as the server wrote it, with `role="status"` (announced politely; shadcn's Alert defaults to `alert`). It stays until dismissed: "these months were never billed" is something to act on.
- **`MoneyInput` and `rupeesSchema`:** the field holds the text as typed ("1,50,000.5"); the schema turns it into paise on submit with `parseRupeesToPaise` (refusing bad text, three decimals, above Int32 and, unless `allowZero`, zero). Under the input, the amount as it will be saved ("₹1,50,000.50"), so a missing zero shows before sending. It reads the field through `useController`; a form whose schema transforms declares three types, `useForm<z.input<…>, unknown, z.output<…>>`.
- **`DateInput` and `isoDateSchema`:** the browser's date picker, whose value is always "YYYY-MM-DD" whatever it displays, so a day never becomes a `Date` (§8 Dates). Blank is one message, not two (`abort: true`).
- **`ConfirmDialog`** (Base UI's AlertDialog): the parent opens it; `onConfirm` returns a promise. While it's out, both buttons are disabled and Escape is ignored, so the dialog can't close on an answer nobody would see. Success closes it; a refusal keeps it open with the reason (`errorText`) and a Retry-After countdown; each opening starts clean. `errorAction` (piece 41) puts a button under a refusal that has its own way out (`DELETE_BLOCKED` → "Archive instead"); it's given the error and returns the button or null.
- **`DoneNotice` and `noticeFrom`** (piece 41): "it's done" with `role="status"`, for a result the page doesn't show by itself (what an archive took with it). An action that ends on another page hands its notice over in the router's history state, `navigate(to, { state: { notice } })`; `noticeFrom(location.state)` checks the shape, since that state is `unknown`.
- **`useRequestId`:** a uuid (`crypto.randomUUID`, which needs https or localhost) for what is being recorded, kept across retries, a closed form, a reload (piece 48) and a refusal (nothing was recorded under it), renewed only after a success. The same id with another body is the API's 400 at `requestId`, which then tells the Owner the first attempt was recorded (§5 Payments).
- **`StatusBadge kind=… status=…`:** a word and a colour per status. The kind is needed because one value means different things (PENDING: "Awaiting payment", "Not fully collected", "Pending"). The table is checked against the status lists in `api/statuses.ts` with `satisfies`, so a new status is a type error until it has a word.
- **`useFormError`** (piece 42): what every form does around its request: clear the last refusal, send, put a new refusal under its fields or in `banner`, and count a Retry-After down. `placeRefusal` lets a form show one its own way (`FLAT_NUMBER_TAKEN` under the number). The forms from pieces 39–41 keep their own copies of this.
- **Optional fields** (piece 42, `lib/forms.ts`): `optionalRupeesSchema`, `optionalWholeNumberSchema` and `optionalTextSchema` turn a blank into `null`. Then `withoutNulls` builds a POST (blank = left out) and `pickChanged` a PATCH (only changed fields; blank = `null` = clear it).
- **`usePagedList` + `LoadMore`:** a cursor-paged list as one infinite query. The filters are part of the cache key (another filter is another list) and are sent with every page; `nextCursor: null` ends it. A failed next page keeps the rows shown and offers Try again.
- **`LoadError`:** a page whose read failed (after the two retries), with the reason and Try again.
- **Not built:** a "leave without saving?" prompt. React Router's `useBlocker` needs a data router (`createBrowserRouter`); switching is a later choice if the demo needs it.

**Settings** (piece 40; `pages/SettingsPage.tsx`, `api/settings.ts`)
- `GET /settings` fills the form; `PATCH /settings` sends **only the fields the Owner changed** (React Hook Form's `dirtyFields`). Sending all five would write back this page's copy of the others, undoing a change saved meanwhile in another tab.
- The answer is the saved row: it replaces the cached copy (`setQueryData`, no second GET) and becomes the form's starting point (`reset`), so Save is disabled again until the next change and "Saved." shows until then.
- The billing days are 1–28 selects (no invalid input possible), sent as numbers. "The due day must be on or after the generation day" is checked before sending, under the due day, and checked again when the generation day changes (`deps`). The server's version (the other day changed in another tab) lands under the day that was sent.
- The time zone is a text input with the browser's zones as suggestions (`Intl.supportedValuesOf`), checked like the backend's `isTimeZoneName`. "Last changed" is shown in the Owner's zone.
- The form is its own component, created once the settings have loaded: `useForm` reads `defaultValues` once, so a background refetch never overwrites what is being typed.

**Buildings and floors** (piece 41; `pages/buildings/`, `api/property.ts`)
- **Screens:** `/buildings` (the list), `/buildings/new`, `/buildings/:id` (the building, its actions and its floors), `/buildings/:id/edit`. Floors are added and edited in a dialog on the building's page: there's no `GET /floors/:id`, and the detail already has every floor.
- **The list** pages with `usePagedList` + `LoadMore`. "Show archived" is `?archived=true` in the page's own address, so a reload or a shared link keeps it and Back undoes it; the API gets the same flag. An archived row has an "Archived" badge.
- **The detail is always read with `?archived=true`,** and the page hides archived floors itself behind "Show archived floors (N)": no second request when it's ticked, and N is known. An archived building shows every floor, read-only (they were archived with it), and no Edit or Add floor.
- **Writes refresh by one rule:** `usePropertyWrite` invalidates everything under `['property']` **on settle**, success or refusal. An archive changes the building, its floors and its list row at once, so one rule can't miss one; and a 409 such as "already archived" means the page was out of date (another tab), so it's read again. The promise is returned, so the dialog closes once the page shows the new state. **Deleting a building is the exception:** it marks only the lists, because refetching the building on screen would show "not found" before the page leaves for the list.
- **A 404 on a building wins over a cached copy:** a building deleted since (another tab, or Back after deleting) shows "Building not found" with a link to the list, not stale details or "Try again".
- **Archive and unarchive** ask first (ConfirmDialog), then say what the cascade did, from the answer: "Archived Sunrise Apartments, with 2 floors and 5 flats." The dialog explains beforehand what goes with it and that unarchiving brings back only what was archived with it; the count isn't known until then (the detail has no flat counts; piece 42 lists flats). `ARCHIVE_BLOCKED` keeps the dialog open with the server's message, which names the flats and their leases.
- **Delete** asks first and says it's for undoing a mistake. `DELETE_BLOCKED` keeps the dialog open with the server's message and an "Archive instead" button that opens the archive dialog, unless the row is archived already. Deleting the building leads to the list with "Deleted …"; deleting a floor stays on the page.
- **Forms:** add and edit share `BuildingForm`, with the backend's rules in the app's words (PIN code: 6 digits, the first not 0, spaces dropped as the server does). Adding leaves out a blank second address line; editing sends only the changed fields (as Settings), a cleared second line as `null`, which is how PATCH says "remove it". An archived building's edit page says to unarchive first instead of showing the form. The floor dialog suggests one above the highest floor (archived ones count: their numbers stay taken), sends a blank name as nothing on add and as `null` on edit, and can't close while saving.
- **`FLOOR_NUMBER_TAKEN`** is a 409 without `details`, but about one field, so the floor dialog puts its message under the number rather than in the banner. (The backend could send `details: [{ path: ['number'] }]` instead; left as it is, since the code is enough.)
- **Fixtures:** `src/test/fixtures.ts` has typed factories (`aBuilding`, `aFloor`, `aBuildingDetail`), so a test names only what matters to it, and a type change in `src/api/` breaks the tests built on that shape.

**Flats** (piece 42; `pages/flats/`, `api/property.ts`, `components/BuildingFloorPicker.tsx`)
- **Screens:** `/flats` (the list), `/flats/new`, `/flats/:id`, `/flats/:id/edit`. A floor's number on the building's page links to the list filtered to that floor.
- **The list's filters** (building, floor, occupancy, archived) are all in the address, so that link is just the same page, and a reload or Back keeps them. Choosing another building lets go of the floor. An occupancy that isn't one is ignored, not sent (the API would refuse it). Rows show who lives there, the lease's status and the last day under notice, from `currentLease`: no request per row.
- **`BuildingFloorPicker`** serves the filter and "Add a flat". It loads every building (`fetchAllPages`, 100 a page), since a `<select>` can't "load more", and the chosen building's floors from its detail. "Add a flat" offers live ones only and keeps the choice in the address, so the list's "Add flat" arrives with the place filled in.
- **The flat's page** has its details, its leases (`leaseHistory`, newest first, drafts included) and the same archive, unarchive and delete as a building. Under an archived floor or building it says to unarchive that first, instead of offering an Unarchive the server would refuse.
- **`warnings` from a create or edit** (`FLAT_NUMBER_IN_BUILDING`) travel to the flat's page in the router state beside the notice (`warningsFrom`, which checks each one) and stay until dismissed.
- A lease's term links to its page (since piece 44), its tenants' names to theirs (piece 43, `TenantLinks`).

**Tenants and invites** (piece 43; `pages/tenants/`, `api/tenants.ts`)
- **Screens:** `/tenants` (search and "Show archived", both in the address), `/tenants/new`, `/tenants/:id` (details, login, every lease with their role), `/tenants/:id/edit`.
- **The search is sent when submitted,** not on every key: each one is a table scan on the server, and one request per search needs no debounce.
- **The refresh rule is shared:** `useAreaWrite(areaKey, write)` in `api/common.ts` (invalidate the area on settle), used by `api/property.ts` and `api/tenants.ts`. Reads go stale at once, so another area's pages read again when opened.
- **Adding a tenant** succeeds even when the invite email fails (201, `emailSent: false`). The notice says so and points to "Send a new invite"; it never suggests adding them again, which would only hit `EMAIL_TAKEN`.
- **`EMAIL_TAKEN`** goes under the email with a link to the list searched for that address, archived tenants included, so an archived one can be found and unarchived. A direct "Unarchive" button is possible since group E (`error.tenant`) and still to be built.
- **Which actions show** follows the server's own rules: an invite only while the login is on and there's no password; for an archived tenant, only Unarchive. Every refusal (`ARCHIVE_BLOCKED` with its reasons, `EMAIL_SEND_FAILED`, 429) stays in the dialog.
- **`sessionsRevoked: false`** after turning a login off or archiving: "a page they already have open may work for up to 15 minutes". Unarchiving says the login is still off; turning on a login with no password says to send an invite.
- **Times** (last login, invite expiry) are in the Owner's zone from Settings (`DateTime`), a dash until that's known: the browser's zone could show another day.
- **Phones** are checked with the backend's rule, sent as `+91…` and shown as "+91 98765 43210" (`lib/phone.ts`).
- **`ButtonLink`**: a link that looks like a button. `buttonVariants()` alone keeps two conflicting border classes, so "outline" links had no border; `cn` keeps the last, as `<Button>` does. Only a real browser showed it: jsdom applies no Tailwind.

**Accepting an invite** (piece 43; `pages/AcceptInvitePage.tsx`; public, outside `RequireRole`)
- **The token** (`useLinkToken` since piece 85) is read from the `#` once, kept in the page's state, then taken out of the address with `navigate(…, { replace: true })`, which is the router's `history.replaceState`: no new history entry, no reload, nothing left for a screenshot or the Back button. Calling `replaceState` directly would leave the router thinking the hash is still there. A newer link opened in the same tab changes only the `#`, so the page watches for one.
- **It leads straight into the portal** (piece 85): accepting logs the tenant in. Until then their session was ended at once, because there was nowhere to go.
- **An Owner logged in in this browser is warned first:** accepting replaces the refresh cookie, so their session here ends. Afterwards the cache is emptied and the app shows them logged out.
- **No answer or a 5xx is "we couldn't tell":** the server commits the password before it creates the session, so the link may be used up with the password set. The page says to try logging in before asking for a new invite, and keeps saying it if a second try gets `INVALID_INVITE`. (The Owner couldn't send one: `INVITE_NOT_ALLOWED` once there's a password.)
- **The button waits for the page-load refresh,** which uses the same cookie.
- The password is 12–128 characters, never trimmed. The repeat is checked here and not sent.

**Leases I: lists, drafts and the lease's page** (piece 44; `pages/leases/`, `api/leases.ts`)
- **Screens:** `/leases`, `/leases/new` (a flat's "New lease" adds `?flatId=`), `/leases/:id`, `/leases/:id/edit`, `/leases/:id/tenants`.
- **The list's views** are one table, `LEASE_VIEWS`: the statuses, and the lists that ask for something (needs ending, last day in 30 days, credit to refund; since piece 51 rent not billed and renewals to activate). The address holds the view's name (`?view=needs-ending`), not the API's filters; a name that isn't one shows all.
- **Every lease write answers with the whole lease, and `useLeaseWrite` uses that:** the answer replaces the cached lease, and the other lease reads are only marked out of date (`refetchType: 'none'`), to be read when next shown. Refetching at once would make an "End lease" page ask for the preview of a lease that has just ended, and flash a refusal before leaving. After a refusal everything on screen is read again, as elsewhere.
- **`LeaseActionPage`** is the frame of every page that does one thing to a lease: it reads the lease and shows the form only if `allowedActions` has the action. That's decided once, when the page opens: checked on every render, a form would vanish the moment it worked.
- **The flat's usual amounts fill in when a flat is chosen,** and again when another is, except an amount the Owner typed. A flat with none leaves the field blank: a deposit nobody entered must not become ₹0, which means "no deposit". `resetField` makes the filled-in amount the field's starting point, so React Hook Form's `dirtyFields` still means "typed".
- **The last day** has "11 months" and "12 months" buttons, and the length is spelled out ("11 months, both days included"), so a year typed wrong shows. `addMonths` and `termEnd` follow the backend's rule: 31 Jan + 1 month is 28 Feb.
- **The roster:** the first tenant added is the primary; others can be made primary. The form holds ids only, in the API's own shape, so a refusal at `["coTenantIds", 1]` shows beside that person.
- **Editing sends only the changed terms.** The flat never changes, and the tenants have a page of their own because the API replaces a whole roster at once.
- **The lease's page** shows a button only for an action the server listed. Money (what's owed, deposit, credit, the latest invoices and payments) shows once the lease has been active.
- **Zod 4 refuses `.pick()` on an object with a `.refine()`** (the rule might need a field that was left out), and throws when the module loads, so the whole app would have failed to start. `rosterSchema` is picked from the plain object, and the date rule is added after.

**Leases II: activate, notice, renew** (piece 45; `ActivateLeasePage`, `LeaseNoticePage`, dialogs on `LeasePage`)
- **Activating shows `activate-preview` first:** the deposit and rent that will be billed, and for a renewal what ending the current lease writes (`MoveOutPlan`), what moves across and the top-up. It's a page, not a dialog: it issues numbered invoices and there's a lot to read. The button is off while the preview is being read again.
- **A preview is never kept** (`gcTime: 0`), so a page can't open on last week's numbers. The server plans again under its locks anyway.
- **Afterwards** the lease's page says what happened to each tenant's invite (`activatedText`). One that couldn't be sent says where to send it again; the lease is active either way.
- **`LeaseRefusal`** shows a refused preview or write: the server's message, with a link when the code has a way out (`TERM_ENDED` → edit the draft, `NO_PRIMARY_TENANT` → change tenants, `FLAT_OCCUPIED` → the flat).
- **No answer, or a 5xx, from one of these writes** says "we couldn't tell if that was saved", never "try again". The error also reads the preview again, so if the write had gone through, the page says so ("This lease is ACTIVE…").
- **A renewal draft with no Activate button says why:** the day it can be activated from (`activatableFrom`), or that the lease it renews has already ended.
- **Notice** suggests the earliest day the lease asks for, counted from today in the Owner's time zone as the server does. An earlier day is allowed, and the server's warning follows to the lease's page.
- **Withdraw and renew are dialogs.** Renew leads to the new draft. The server lists `RENEW` even when there's a renewal already, so the page shows the link to it instead of the button.

**Leases III: end, back out, change the deposit** (piece 46; `EndLeasePage`, `BackOutLeasePage`, `ChangeDepositPage`)
- **Ending is previewed for the very day being confirmed.** The day is in the preview's cache key, the button names it ("End the lease on 20 Dec 2026"), and it's off until that day's preview has arrived. Another day starts again.
- **The day is filled in only from a notice.** Otherwise it's blank, never today: rent is settled to it, and a default nobody looked at would be a wrong bill. A year half typed (`0002-12-20`) asks nothing.
- **A day the server refuses** (after today, before the start) comes back as the preview's 400, shown under the date. The rule isn't copied into the browser.
- **`EndingSummary`** shows the credit notes, new invoices and the closed deposit invoice in the server's own words, what's owed and held, and the warnings. Afterwards `endedText` says what was written and that the deposit is to be settled.
- **Backing out** is the same page without a date: the last day is always the day before the first.
- **Changing the deposit has no preview endpoint, so the form works it out** (`depositChangeText`) from what the deposit holds: new − held is billed, not new − old, and held − new becomes credit. The notice afterwards comes from the server's `depositChange`. The same amount is refused before sending.
- **`PAYMENT_IN_PROGRESS` has "Check payment" in place.** `useCheckDepositPayments` finds the pending payments on the deposit invoice (when activating a renewal, the lease it renews has it), asks Razorpay about each, then reads the leases again, refused previews included. So once the way is clear, the preview appears by itself. The Owner still presses the button: a check never leads to an ending by itself. Still in progress shows the time from which it can be let go.
- **One place for refusals:** the preview's comes before the write's, because it was read again after the write was refused.

**Invoices** (piece 47; `src/pages/invoices/`, `api/invoices.ts`, `api/money.ts`)
- **One refresh rule for money** (`useMoneyWrite`): a payment on one invoice can change the lease's credit, other invoices and the deposit, so after any money write nothing read before it is trusted. The records in the answer go on screen at once, answers that aren't on screen are forgotten (no page opens on an old amount), and those on screen are read again behind the "done" message. After a refusal, or no answer, they're read again too. Lease writes use the same `forgetMoney`.
- **The three ways a write can fail look different** (`WriteRefusal`): a refusal in the server's words, red; no answer or a 500, "we couldn't tell" (`isUnsure`); `GATEWAY_BUSY` and `GATEWAY_ERROR`, amber "Try again later" (`isGatewayTrouble`), because nothing changed.
- **A charge and a credit note are sent once** (`useSentOnce`, piece 86; below). Until then they had no `requestId`, so after no answer the button stayed off until the Owner had looked. Generating rent and voiding need none of that: a month is billed once, and a second void is refused.
- **A double click sends one request.** Disabling the button isn't enough: it takes a render, and a fast answer can arrive between the two clicks, just before the page changes. `useFormError`'s `submit` ignores a call while one is out, and with `once: true` after a success too. A test with `dblClick` found it.
- **`ActionDialog`** is for an action that takes at most a reason (void; reverse, settle and resolve later). The result stays in the dialog, because the row it was about may have changed or left the list.
- **Voiding rent says before the click** that the month is waived for good, which the server only says afterwards (`RENT_MONTH_WAIVED`).
- **A credit note's form says what it will do** (`creditNoteEffect`): what comes off this invoice, up to `availablePaise` (what's owed less online payments in progress), and what becomes credit. The cap is `creditablePaise`, checked again by the server.
- **Generate rent** (`/leases/:id/rent`) offers only the lease's months without an invoice, up to this month or the move-out's, oldest first. Waived months are listed with the way out: a charge.
- **Raise a charge** (`/leases/:id/charge`): 1 to 20 lines with a running total in paise. The total must fit in one invoice, not only each line.
- **A warning that asks for something has a button for it** (`WarningsNotice`'s `leaseId`): `UNBILLED_MONTHS` and `BACKDATED_START` lead to Generate rent, `MONTH_BILLED_SHORT` and `RENT_MONTH_WAIVED` to Raise a charge. When a renewal is activated, the warnings about the lease that ended lead to that lease (`aboutTheirLease`).

**Payments** (piece 48; `src/pages/payments/`, `src/pages/refunds/refundText.ts`, `api/payments.ts`, `api/refunds.ts`)
- **A payment is recorded once** (`useRequestId(key)`). The id belongs to what is being recorded (`payment:<invoice id>`), not to the open form, and stays in the tab's `sessionStorage` until the write is known to have been recorded. A double click, "try again" after no answer, reopening the form and reloading the page all send the same id, and the API answers with the first payment (`created: false`, shown as "had been recorded already"). A refusal keeps the id: nothing was recorded under it.
- **The same id with something else in it** is the API's 400 at `requestId`: the earlier try was recorded after all. The form stops, says so and links to the invoice; the next form opened gets a new id.
- **The amount isn't filled in**, because a number nobody read would be recorded. "All of it" fills in `availablePaise`. `paymentEffect` says what the amount will do: what stays owed, and what becomes credit.
- **`PaymentActions` wraps the list instead of being in it.** After an action the row may leave the list (a capture problem dealt with), and the dialog with the answer must not go with it.
- **"Check payment" and "Check refund"** ask at the click and show the answer in `CheckDialog`. `GATEWAY_BUSY` and `GATEWAY_ERROR` say "Try again later", with the button counting down: they say nothing about the payment.
- **Refund states** are Requested, Pending, Processed and Failed, each with what it means for the money (`stateText`). "Sent back" is said only for Processed. Failed gives Razorpay's reason and where the money is now. A refund recorded but not sent (`RAZORPAY_BUSY`, `RAZORPAY_NO_ANSWER`) is Requested, with the server's warning under it.
- **A capture problem reads "Needs you", not "Failed"**: the tenant's money has gone. Its refund's state and check come from `captureRefund`.
- **Receipts:** a link can't send the access token, so `apiFile` fetches the PDF (with the same refresh after a 401 as `apiFetch`) and `saveFile` saves it as `<receiptNumber>.pdf`. A payment that was undone says "Receipt (reversed)", as the PDF is stamped.
- **The payments list** starts with "Money received", without what deposits and credit paid (`internal: false`): that money had arrived before.

**Deposits, refunds and credit** (piece 49; `src/pages/deposits/`, `src/pages/credit/`, `src/pages/refunds/`, `api/deposits.ts`, `api/credit.ts`)
- **The deposit page follows the settlement:** what's still owed with a Deduct button per invoice, what's to be refunded, then Settle. While Settle isn't offered, `whatsLeft` says why: deduct, refund ₹X, wait for RFD-….
- **Settling is final**, so its dialog says so, and says beforehand if some money stays owed (`shortfallPaise`).
- **A deduction starts as the server's proposal**, which the Owner has just read in the table. `deductLimit` is the most it can be: what the invoice needs after waiting credit has paid it, and what the deposit holds once the rest of that credit has joined it. The server checks it again.
- **One `RefundForm`** for a deposit and for a lease's credit, by hand or through Razorpay. It says which is which: by hand "only records money you have already sent"; through Razorpay "this button moves the money". `refundSchema` is built for each submit from the method chosen, so only the fields on screen are checked, and `refundBody` builds one strict body or the other.
- **The source of a refund through Razorpay** (`useRefundSources`): online payments with something left to send back (`refundablePaise`), by someone on this lease. For a deposit also those of the leases it renews, because the deposit moved with them; for credit only this lease's.
- **A refund or a deduction happens once:** the request id of piece 48 (`refund:deposit:<id>`, `refund:credit:<lease id>`, `deduction:<deposit id>:<invoice id>`), and `once: true`. The id is let go after any recorded refund, also one Razorpay refused (FAILED): it was recorded and undone, so another try is another refund.
- **The limits are kept as they were when the form opened.** After a lost answer the deposit is read again, and if the refund did go through there's ₹0 left to refund. A limit that followed it would refuse the retry that tells the Owner it worked.
- **Undo** (REVERSE) is for a refund paid by hand, or a deduction (undone as the payment it made). A refund through Razorpay has only Check refund, and only while it's Requested or Pending.
- **`StatementTable`** shows both statements in the order the API gives them. Never sorted by date: a payment entered late has an earlier date than the row above it, and the running balance only adds up in recorded order.

**Home and refunds** (piece 51; `pages/HomePage.tsx`, `pages/home/homeCounts.ts`, `pages/refunds/RefundsPage.tsx`, `api/dashboard.ts`)
- **"Needs attention":** `HOME_COUNTS` is one table with each count's words and the list it opens, most pressing first. A count above 0 is a card, the whole card a link; the zeros are a quiet line below, still linked.
- **Each link opens the list the server counted.** Tests click every card and compare the list's request with that count's filter; the backend's test compares the same filters with the counts.
- **A failed read is an error with a retry, never a 0.** The error is checked before the data, so counts from before a failed refresh don't stay on screen either.
- **Nothing is kept** (`gcTime: 0`): coming back after ending a lease never shows the old count while the new one loads.
- **`/leases?view=unbilled`** shows which months are missing, with a link to "Generate rent". **`/leases?view=renewals`** lists the renewals to activate.
- **`/refunds`:** Not finished (first), Finished, Everything. The Check dialog belongs to the page, not the row: a refund that has just finished leaves the list, and its answer must stay. `refunds` is one of the areas a money write refreshes.

**Two sides of one app** (piece 85; `App.tsx`, `lib/auth.ts`, `components/RequireRole.tsx`, `TenantShell.tsx`)
- **The portal is everything under `/my`;** every other screen is the Owner's. The same address means the same thing to everybody, and one look at it says whose side it is.
- **The router decides what's shown, never what's allowed.** Whoever changes the app's code in their browser gets the other side's empty screens: the API checks the role on every request.
- **The other side's address leads home,** typed, from an old link, or as `from` after logging in (`landingFor`). Somebody who logged out themselves gets a plain `/login`: the next person here may be another one.
- **Whoever comes or goes, the query cache is emptied before the screen changes:** login, invite, logout, a session that ends. So nothing of the first person's can be drawn for the second, not even for one frame.
- **An answer that comes too late is thrown away.** A request notes whose it is; if somebody else is logged in when it's answered, it ends in `SessionChangedError` and never reaches the new person's cache.
- **The refresh cookie belongs to the browser, not to the tab.** If somebody else logs in in another tab, this tab's next refresh comes back as them. The tab then loads itself again at their home and says "You're now logged in as …, from another tab."
- **A page load of our own waits for a refresh that's out** (`reloadPage`, `finishRefresh`). A load cuts requests off. A refresh cut off has changed the cookie on the server and not in the browser, and the old one soon counts as stolen. The browser check of piece 90 found this; no jsdom test could.

**The pages behind our emails** (piece 85; `ResetPasswordPage`, `ConfirmEmailPage`, `ForgotPasswordPage`, `lib/useLinkToken.ts`)
- **The token comes after the `#`,** which browsers send to no server: not into an access log, not into another site's Referer. `useLinkToken` takes it out of the address before the first paint and before the first request, and keeps it only in the page's state. It's sent once, in the body of a POST.
- **Nothing is spent by opening a link.** Mail programs open links to look at them. The token is only used when somebody presses the button.
- **A new password logs everybody out** on that account, this browser too. **A new email address** asks for the current password as well, and logs nobody out.
- **"Forgot password?" says the same for every address.** Otherwise the form would tell strangers who lives here.

**Sent once** (piece 86; `lib/useSentOnce.ts`, `components/UnsureNotice.tsx`; the charge and credit note forms)
- **After an unknown answer the details are locked,** and there are two ways on: send the same again, or look and say "It isn't there: let me change it". Only the second one starts a new request id.
- **What's sent again is what was sent before,** not what the form holds now. If the first try was saved, the API answers with that record; if not, it's saved now. Never two.
- **A clear refusal unlocks too** (400, 404, 409): nothing was saved. "Log in again", "too many tries" and "busy" don't: they say nothing about the first try.
- **`SERVER_BUSY` is no unknown answer.** It means that nothing was saved, so the form says so and counts down.

**The tenant portal** (pieces 87 and 88; `pages/portal/`, `api/my….ts`)
- **Home** is what's due now, over all leases, each bill with its Pay link, and the lease they live on: the first ACTIVE or NOTICE one of `/me/leases`.
- **The API decides what a tenant sees;** the screens add only words. `portalText.ts` holds them, with tests: "Not completed" and never "Failed", because a payment we gave up on may still arrive; "You" for oneself and the name for a roommate.
- **`NEEDS_CHECK`** says "don't pay again; the Owner will contact you", to a roommate with the payer's name.
- **The deposit's and the credit's statements stay in the order they were recorded.** By date, the running balance wouldn't add up. A row without an id is plain text, not a link.
- **Made for a phone:** cards instead of tables, one column, nothing wider than 360 px.

**Paying** (piece 89; `PayInvoicePage`, `payText.ts`, `lib/razorpayScript.ts`, `lib/confirmPayment.ts`, `components/PaymentConfirmation.tsx`)

*The order of things.* Pay → Razorpay's script is loaded → our server makes the order (`POST /me/invoices/:id/pay`) → their window → `verify` → our server is asked until it's certain. **The script comes first:** if it can't be loaded, no order exists and no amount is reserved. The window opens only with a key that starts with `rzp_test_`; the API refuses others too.

*Razorpay's script runs with our page's rights.* While it's in memory it can read the page and send requests as the tenant. So:
- It's never in `index.html`: only pressing Pay adds it, and only on that screen.
- **Leaving the payment screen loads the page from the server again.** In a single-page app a script stays in memory when its page goes; taking the `<script>` tag away changes nothing. The router's state survives, so a message for the next page does too.
- **Not while a payment is being confirmed:** a load would drop the proof that Razorpay's window handed us. It happens as soon as that's done.

*The security header.* If the Content-Security-Policy blocks anything of Razorpay's, nobody pays: a window that works by half could take money and not tell us. A `securitypolicyviolation` before the window opens means that no order is made; one while it's open closes it. The page says so, and names what was blocked.

*"Paid" in the window isn't "paid".* The browser can be told anything, so only our server's answer counts, checked by signature and amount (§3.3).
- **`verify` is sent again until it's answered,** after 3, 5, 10, 20 and then every 30 seconds. That's safe: it only makes our server look. Afterwards the payment is looked at every 4 seconds, later every 20.
- **It's kept above the pages,** in a provider around the routes, so it carries on while the tenant reads something else. A line at the top of the portal says so.
- **If the tab is closed, nothing is lost:** the webhook or the worker's poll finishes the payment without the browser (§4.4, §4.6).
- **`paid` still counts after `closed`:** a payment approved in the last second.

*What the page says.* Every sentence is in `payText.ts`. Three rules: never "failed" unless it's certain; never "you haven't been charged" unless it's certain; every unclear state says whether paying again is safe.

| What happened | What it says | Charged? |
|---|---|---|
| The script didn't load | Couldn't be loaded, nothing was started | No |
| Our header blocked it before the window | Our security settings blocked it. Tell the Owner | No |
| Our header blocked part of the open window | We closed it. If you had approved a payment, don't pay again | Maybe |
| No answer to "start a payment" | We couldn't tell whether it was started. Pay again continues the same one | No, no window opened |
| Razorpay or our server is busy | Try again later | No |
| The window was closed, or a card was declined | No payment has reached us. If you did pay, don't pay again | Probably not |
| An earlier payment has just arrived | Your earlier payment has arrived | Yes, that one |
| A payment on this bill needs the Owner's check | Its amount and payer, and "Pay anyway" | Not by this |
| Paid, and our server is looking | We're confirming. Don't pay again | Yes |
| Paid, and our server doesn't answer | We couldn't confirm it yet. Don't pay again. We keep asking | Yes |
| Confirmed | ₹… received, the receipt's number | Yes |
| Captured, but not what we asked for | Needs a check by the Owner. Don't pay again | Yes |
| Not completed after all | Not completed. If you were charged, don't pay again | Probably not |

*Keyboard and screen reader.* Razorpay's window leaves the focus nowhere when it goes, so what came of paying takes it, and a screen reader reads it out from there. On other pages of the portal the result is announced politely (`role="status"`), without moving anybody.

**The Content-Security-Policy** (piece 90; `frontend/csp.ts`, `deploy/Caddyfile`)
- **What it stops:** a script or frame from anywhere but us and Razorpay, inline scripts, sending data to another address, our pages inside somebody's frame. **What it doesn't:** anything Razorpay's own script does on the payment screen. That's why the script is thrown out afterwards.
- **`*.razorpay.com`** for frames, requests and pictures: their documentation names no list. Scripts only from `checkout.razorpay.com`.
- **`style-src 'unsafe-inline'`** stays: Razorpay's script and our components set styles on elements. Inline scripts aren't allowed.
- **Written down twice, tested to be equal:** Caddy sends it in production, `npm run preview` on one's own machine (`csp.test.ts`). The dev server has none, because Vite's reload code is an inline script.
- **Cloudinary isn't in it yet.** The first screen that shows or uploads a file (group K) has to add its addresses.

**The browser check, `npm run smoke:j`** (piece 90; `backend/src/smoke/groupJ.ts`, about a minute)
- The demo data, the real API and worker, and the built app behind the real Caddyfile, in headless Chrome. It's driven over Chrome's own protocol with Node's WebSocket (`chrome.ts`), so there's no library.
- **Razorpay is a stand-in at both ends:** a fake API (`razorpay.ts`) and a fake window (`desk.ts`). Its real window is checked by the real run (HANDOFF §11).
- **Every row of the table above,** the header blocking things, the script gone after leaving, two people in one browser, link tokens in no address, log or Referer, lost answers, a payment with the keyboard only, names for a screen reader, 360 px.
- **Pictures only after checks:** the expected text is there, the console is quiet, nothing is wider than the screen, every field has a name. They land in `backend/smoke-j/index.html`, which git ignores.
- It needs Docker and Chrome. `CHROME_PATH` says where Chrome is, if it isn't in the usual place.

**Testing** (piece 39a)
- Vitest in jsdom (`vite.config.ts`'s `test` block), Testing Library and user-event, jest-dom's matchers (`src/test/setup.ts`).
- **No test reaches a server.** `mockApi` (`src/test/mockApi.ts`) replaces `fetch` with a table of `"METHOD /path"` → reply (one reply for every call, or a list answered in order; `{ networkError: true }` rejects as a browser does offline). It records every request, so tests check what was sent: body, headers, query, credentials. An unexpected call fails the test with its name. Vitest restores the real `fetch` after each test (`unstubGlobals`).
- `mockApi` also takes a function as a reply, called with the request, which may wait before answering (to hold a request in flight while the test does something else).
- `renderWithApp` renders a screen with a fresh QueryClient (retries off), a MemoryRouter and the `AuthProvider`: signed in as a test Owner by default (no refresh call), or `auth: 'refresh'` to start as a page load does. `LocationProbe` shows the router's address, so tests check where a redirect went.
- **Headings are real headings:** shadcn's `CardTitle` is a `<div>`, so pages put an `<h1>` inside it; the tests find pages by role and name, as a screen reader would.
- No MSW and no Playwright (decided with the plan, 2026-12-23): the fake is 80 lines. What only a browser can show is `npm run smoke:j` (piece 90, below), without a library.
- **Mutants (39a):** 20 of 20 caught. *Money:* rupees × 100 in floating point; commas kept; the Int32 limit off by one; three decimals accepted; western grouping; paise not padded; fractions formatted. *Dates:* every hundredth year a leap year; 0 instead of 12 o'clock; today in UTC; month 13 accepted; 31 days in April. *Client:* every error called a NetworkError; cookies not sent cross-origin; details dropped; any Retry-After accepted; Retry-After ignored; null sent in the query; a 204 read as JSON; a Content-Type without a body.
- **Mutants (39b):** 26 of 26 caught, plus the backend's (Retry-After not exposed: caught). *apiFetch:* `/auth/*` refreshed; `/authors` counted as an auth route; `UNAUTHENTICATED` refreshed; no retry after the refresh; retrying in a loop; the session not ended; the retry sent with the old token; a refresh although the token was already replaced. *Session:* not single-flight; no retry on `REFRESH_CONFLICT`; the retry without waiting; 401 thrown instead of "no session"; the token dropped before the server ended the session; logout-all without refreshing first. *Provider and guard:* the cache kept on logout, and when the session ends; a tenant's login kept; "unreachable" shown as logged out; the page we were going to forgotten; a tenant let in. *Login and shell:* `//host` accepted as `from`; the button usable during Retry-After; field details not placed; unknown paths dropped; a new error keeping the old countdown; log out everywhere without asking. The loop mutant first hung the run (a chain of promises never yields to the timers, so even the test timeout can't fire); its test now lets the fake refresh answer only once, so a second refresh fails at once (4.5 s). *Retries (after the click-through):* 9 of 9 caught: mutations retried twice, or by the query rule; queries tried 3 or 1 more times; 4xx retried; no answer not retried; `>` for `>=` on the count; the old rule (anything but a 4xx, so app bugs too); query retries off. Removing `mutations: { retry: 0 }` alone survives, as expected: 0 is the library's default, and the line is there so a later version can't change it.
- **Mutants (41):** 33 of 33 caught, each run's unmutated control passing first. *List and detail:* the archived flag never sent; `?archived=true` in the address ignored; archived floors not asked for; the screen not refreshed after a write; the deleted building asked for again; a 404 shown as "Try again"; the notice from the previous page dropped. *Archive and delete:* the cascade counts mixed up; deleting staying on the page; "Archive instead" offered for something archived, or never; `errorAction` ignored. *Building form:* a blank second line sent; a cleared one sent as `""`; every field sent; Save enabled with nothing changed; PIN spaces kept; a server detail on the PIN not placed; the name not trimmed; an archived building offered for editing. *Floors:* archived floors always shown, or hidden in an archived building; actions on an archived building; the suggested number not one above; `FLOOR_NUMBER_TAKEN` in the banner; a blank name sent; a cleared one sent as `""`; the number sent though unchanged, or as text; the range not checked; the dialog closing while saving. *Helpers:* anything accepted as a route notice; "0 flat". The first run had five copies going at once and the control itself failed on a timed-out `waitFor`; three copies, each checking its control first, ran clean in 55 s.
- **Mutants (43, accept-invite and its session only; since group A, mutants are for logic and money, not plain screens):** 19 of 19 caught. *Token:* left in the address; removed with a new history entry; read again after it's gone; a newer link ignored; an empty one accepted. *Password:* a mismatch accepted; compared after trimming; too short sent. *Uncertainty:* no answer, or a 500, not counted; a 4xx counted; the hint dropped on a later `INVALID_INVITE`; `INVALID_INVITE` always hidden. *Session:* the tenant's kept; a failed logout reported as a failed accept; the Owner's token kept after one; the cache and the signed-in state kept; no warning; the button usable during the session check. Two survived at first (the Owner's token, the session check) and got a test each.
- **Mutants (44–46, lease money and dates only):** 42 of 42 caught, in three lanes, each checking its unmutated control first (75 s). *Dates:* a term one day long; 31 Jan + 1 month not clamped; the last day not counted; the notice period from UTC's today, or off by one; the last day before the first accepted, or equal to it refused. *Amounts:* ₹0 rent accepted; ₹0 deposit refused; a flat with no usual deposit giving ₹0; rent and deposit swapped; a typed amount overwritten, or never refilled; a filled-in amount counted as typed; every term sent on an edit. *Previews:* confirming with none, with a refused one, or while it's read again; another day's shown; asked again after success; not read again after a refusal; an active lease's day filled in; a half-typed year asked about; the date's refusal shown nowhere. *Deposit:* new − old billed; "exactly held" called a release; the same amount accepted; VOID and CLOSED mixed up. *Refusals and checks:* no answer shown as an ordinary error; the older error shown; the check on the wrong lease, on rent payments too, not reading again, or leaving the refusal. *Afterwards:* credit notes not added up; the settlement not mentioned; the backdated months not mentioned; the answer not cached.
- **Mutants (47–49, amounts, balances, limits, request ids, refund states and refresh rules only):** 134 of 135 caught, in three lanes, each checking its unmutated control first, plus 4 of 4 for the backend's `captureRefund`. *Invoices:* what comes off an invoice taken from the wrong amount; the credit note's cap off by one or absent; a charge's total not capped, or its rupees read as paise; a month past the move-out offered; a double click on each form; a charge sent again after no answer; `GATEWAY_BUSY` counted as "may have happened"; old lists kept; the warnings' links mixed up. *Payments:* a new id on reopening, on every render, or never; the id let go after any refusal; "recorded" said for a repeat; "All of it" taken from the balance; a future day; ₹0; today in UTC; writes retried; busy shown as a failure; a failed refund called processed. *Deposits and refunds:* the limits off by one, or following what's read again after a lost answer; the source payment's limit ignored; the wrong body per method; no payee, UTR or source asked for; sources with nothing left, of someone else, or of the wrong leases; credit counted twice or forgotten in `deductLimit`; one id for every invoice; a deduction undone as a refund; the check sent the wrong id; Settle always offered; the shortfall not said. Fourteen survived at first; thirteen got a test. The last can't change anything: without `once` on the deduct dialog, the result replaces the form anyway.
- **Mutants (40):** 31 of 31 caught. *Settings:* every field sent, not only the changed ones; the name not trimmed; the form not reset after saving; Save enabled with nothing changed; the time zone or the day order not checked; a server detail on a day not placed; the days sent as text; no re-check of the due day; Try again doing nothing. *ConfirmDialog:* Escape closing it while pending; Cancel usable while pending; staying open after success; closing on failure; the old error kept on reopening; no countdown on 429. *Paging:* filters dropped on later pages; the filter not in the cache key; only the last page shown; never a next page; a button on the last page. *Kit:* zero allowed everywhere; two messages for a blank date; `errorText` ignoring details; a new `requestId` on every render; `renew` doing nothing; offsets accepted as time zones; warnings announced as an alert; deposit PENDING read as a payment's; `SubmitButton` ignoring its own reason; the money field not marked invalid.
- **Mutants (89, paying only):** 19 of 19 caught, and the 60 tests of paying ran 10 times without a failure. *Starting:* the order made before the script is loaded; no second look for a block; a window opened on another page; a live key accepted; `confirmNeedsCheck` always sent; "we couldn't tell" shown as a refusal. *Window:* a payment dropped because it came after `closed`; a block ignored; no reload after one in the open window; no time limit of our own. *Confirming:* Pay offered meanwhile; an unknown answer to `verify` taken as a refusal; given up after nine tries; "not completed" shown as paid; Retry-After ignored; the asking dropped with the message; carried on for the next person. *Leaving:* no page load; a page load while confirming. Two survived at first and got stronger tests.

## 9. Production, CI and demo data

Group I. How to do things is in [deploy/README.md](../deploy/README.md); this is why they are as they are. **Nothing has been deployed.**

### The build and the images
- **`npm run build`** compiles to `dist/` with `tsconfig.build.json`, without tests, smoke scripts and demo data. `rewriteRelativeImportExtensions` is on because Prisma's generated client imports `./enums.ts`, which Node wouldn't find next to the compiled files.
- **One backend image, four uses:** the API, the worker, the migrations and the first Owner. They share their code, so they can't be of different versions. *Trade-off:* it holds the Prisma CLI, most of its 930 MB, which only the migrations need.
- **`frontend/`'s image** is Caddy with the built app in it. Caddy also sends the Content-Security-Policy (§8).
- **What goes in is a list.** Each `.dockerignore` shuts everything out and names what may enter, so a forgotten `.env`, key or dump can't slip in. The other way round, a list of what to leave out, fails the day somebody makes a file it doesn't know. Smoke I puts a canary `.env` beside the code and looks for it in every layer.
- **Code belongs to root, the app runs as `node`:** it can read its code and not change it.

### `deploy/compose.yml`
- **Order:** Postgres healthy → `migrate` finished without an error → API and worker → web. Migrations are a step of their own: two processes that both migrate at their start would race, and an app must not run on half a schema.
- **Every container** has an ordinary user, no Linux privileges (`cap_drop: ALL`; Caddy may open ports 80 and 443), a read-only disk and `no-new-privileges`. Postgres and Redis are on an `internal` network, with no way in or out.
- **Each gets the settings it needs and no more.** The worker never sees the secret that signs logins, nor the webhook's.
- **One address for the app and the API,** through Caddy. The refresh cookie is `SameSite=Strict`, so it needs that. `TRUST_PROXY=1`: Caddy is the one proxy, so the address it reports is the visitor's, and a made-up `X-Forwarded-For` earns no new login tries (tested in smoke I).
- **Live Razorpay keys are refused in production too:** `razorpayEnv.ts` accepts only `rzp_test_…`, whatever `NODE_ENV` is. Taking real money has to be a change to the code, not to a setting.

### Restarts and health
- **A crash:** `restart: unless-stopped` starts it again. No handler that catches everything and carries on: after an unknown error the state can't be trusted.
- **The API is healthy** when `/health` answers, which asks Postgres and Redis.
- **The worker answers no requests,** so it touches a file after every finished job, and the check looks at its age (at most five minutes; the email job finishes every ten seconds). A worker that is running but stuck counts as unhealthy.
- **Unhealthy isn't restarted.** Compose only reports it. An alert is the host's job (deploy/README.md).

### Backups
- **Daily, 14 days,** written under another name until `pg_restore` can read it, so a half-written file never counts. Old ones go only after a new one worked.
- **Restoring never touches the live database.** It fills a new, empty one, in one transaction; swapping the two is a separate step, and the old one stays.
- **Tested as a restore, not as a file:** smoke I restores into an empty database and compares every table row by row, the constraints and the indexes; then copies a backup off the machine, puts it on "another", restores and swaps, and the app runs on it.
- **The limits:** same disk until somebody copies them away; up to a day of changes lost; Redis (logins) and the files at Cloudinary aren't in it.

### GitHub Actions
`.github/workflows/ci.yml`, on every push to main, every pull request and once a week: the backend's checks and tests on a real Postgres and Redis, whether the migrations and the schema agree, the tests with a frozen Postgres and Redis (§10), the frontend's checks, tests and build, smoke I, and `npm audit` on its own.
- **No secret at all.** The tests set made-up keys themselves. So nothing can leak, and a stranger's pull request can run everything.
- **`permissions: contents: read`,** and the checkout doesn't keep its token. The actions are pinned to a commit: a tag can be moved to other code.

### Demo data
`npm run db:demo` (`src/demo/`). Eight months of a small landlord's life, up to the moment it's run.
- **It isn't inserted, it's lived.** The script moves the clock day by day, sends the app's own HTTP requests, and runs the worker's own nightly and morning jobs in between. Every total, receipt number, audit row and email comes from the code that makes them in real life. Rows written by hand would break the constraints or, worse, not quite add up.
- **Nothing leaves the machine:** Razorpay is the tests' fake, no mail is sent, and any other address is refused.
- **It refuses** unless `NODE_ENV` says `development` or `test`, and unless every table is empty. The tables are read from Postgres, so a new one can't be forgotten.
- **Its test** writes it at five awkward moments (a month's end, a leap day, near midnight…) and checks that cash and income agree in every month.

---

## 10. When something doesn't answer (group R)
Postgres, Redis or an outside service can refuse a connection, which is easy, or take it and then say nothing, which isn't: without a limit a request waits for ever. Pieces 78 to 83 give every wait an end, and an honest answer afterwards. No new library.

### Time limits (`src/lib/timeLimits.ts`, piece 79)
| Waiting for | At most | What happens then |
|---|---|---|
| A connection to Postgres, from the pool or a new one | 5 s | Nothing was sent, so nothing was saved |
| One running query, COMMIT included | 10 s | The connection is thrown away. Postgres undoes an open transaction when it notices; a COMMIT may have worked |
| One Redis command | 2 s | It may have run all the same |
| Any sign of life from Redis while commands wait | 5 s | A new connection |

- **They mean "broken", not "slow".** The slowest query measured with five years of data took 45 ms, the highest of five runs (below).
- **Work that takes long keeps its time, because the limit is for one query.** The monthly bills are one short transaction per lease. A report is up to 95 short queries, and its transaction keeps the 5 seconds it always had. Migrations, backups and restores run in programs of their own with connections of their own, and have no limit. Nor have the queues' connections to Redis: a worker that waits for work is waiting, not broken.
- **In our process, not in Postgres** (`statement_timeout`): a frozen Postgres can't keep time either.
- **Redis is never sent the same command twice** (`autoResendUnfulfilledCommands: false`). ioredis sends unanswered commands again after it reconnects. For a counter or a used-up token that's a second time, not a retry.

### What the caller is told
**"Try again" only when it's certain that nothing was saved.** `requestContext.ts` remembers for each request whether anything that may be saved was sent; `noAnswer.ts` recognises an error that means "no answer"; `errorHandler` puts the two together.

| What happened | Answer |
|---|---|
| No connection; the transaction never started; a request that only reads | 503 `SERVER_BUSY`, `Retry-After: 5` |
| A write was sent, or a transaction that may write had started, and then no answer came | 500 `OUTCOME_UNKNOWN`: look first |

- **On the careful side:** a transaction that broke off before its COMMIT was certainly undone, but gets "we can't tell" too. Telling the two apart would mean trusting that no COMMIT was on its way.
- **Safe to send again after `OUTCOME_UNKNOWN`:** whatever has a `requestId` (payments, charges, credit notes, deductions, refunds, expenses, repairs). The same id gives one record, however often it's sent. Tested with a COMMIT that worked while its answer was lost, for a payment and a charge.
- **The logs show Postgres's own sentence and no values** (`safeError.ts`): Prisma's message quotes what was sent.

### When Redis did it and the answer was lost
| Command | Without care | Now |
|---|---|---|
| Swapping a refresh token | The browser comes back with the used token. After 10 seconds that's "a stolen token", and the session ends | The swap is taken back, at once or as soon as Redis answers. A mark on the new token stops a swap that arrives even later. A token that really is used twice still ends the session |
| Logging out | It can't be told whether the session is gone | 500 `OUTCOME_UNKNOWN`; pressing again works in both cases |
| Counting a login attempt | Counted, but nobody knows the count | Nobody gets in, and it counts once |
| Forgetting the attempts after a login | The login would fail although it's finished | Logged in; the count runs out by itself |
| Clearing the analytics | Old figures | The write answers success. Old figures end 5 minutes after the write at the latest (§4.7) |

**Known limit:** a swap still to be taken back is kept in the API's memory. If the API restarts before Redis answers again, that browser has to log in once more.

### Circuit breakers (`src/lib/circuitBreaker.ts`, piece 81)
After several calls in a row without an answer the service isn't asked for a while. Then one call goes through, and decides.

| Service | Opens after | For | Meanwhile |
|---|---|---|---|
| Razorpay | 5 | 30 s | 503 `GATEWAY_BUSY`. Payments and refunds stay as they are |
| Cloudinary | 5 | 30 s | 503 `GATEWAY_BUSY`. The upload can be saved later |
| Resend | 5 | 60 s | Emails wait in the queue, and no try is used up |
| Breached passwords | 3 | 60 s | Passwords are accepted without this check, as before when it didn't answer |

- **A failure is** a timeout, a network error or a 5xx. A refusal is an answer, and so is a 429: it shows that the service works.
- **The state is in memory, one breaker per service in each process.** The API and the worker find out for themselves, which costs a few calls per outage. Shared in Redis, every payment would need another Redis call, and Redis could take the breaker down with it. A restart asks again.
- **An open breaker never fails a payment or a refund,** and never releases a pending payment: that needs a real question that got no answer. Each pause ends with one, so in a long outage payments older than 60 minutes are still released, only more slowly.
- **The polls recover by themselves:** they stop for this run, and the next one is the next question.
- **An answer that comes in after the breaker changed doesn't count:** it says how things were. A breaker that only counts would be closed by one slow answer from before the outage.
- **Mutants:** 6 of 6 caught 10/10: every call goes through while one is testing, a late answer counts, a late failure counts, an `await` before the test call is marked, payments released while paused, the poll treating a pause as a 429.

### Limits per person (`src/middleware/limitPerUser.ts`, piece 82)
| What | At most | Key |
|---|---|---|
| Invoice, receipt and agreement PDFs, together | 30 a minute | `user:rl:pdf:<userId>` |
| Reports, in any format | 10 a minute | `user:rl:report:<userId>` |
| "Check with Razorpay", payments and refunds together | 30 in 5 minutes | `user:rl:gateway-check:<userId>` |
| Saving an uploaded file (Cloudinary is asked about each) | a tenant 20 an hour, the Owner 100 | `user:rl:upload:<userId>` |

429 `RATE_LIMITED` with `Retry-After`. **When Redis is down they let the request through,** with a line in the log. They protect speed. The login and checkout limits protect passwords and money, and refuse.

### One id from the request to its email (piece 80)
- **We always make it** (a UUID). One sent by the caller is neither used nor logged: it could be anything, a phone number or a line that looks like a log entry. Returned as `X-Request-Id`, so a person can quote it. Only `POST /auth/password/forgot` has none: its answers must be the same whether the email is known or not, to the last header.
- **In every log line** as `[<id>]` (`requestContext.ts`, `AsyncLocalStorage`; `tagLogs.ts` adds it to `console`), and one line per request: method, the route's *pattern*, status, milliseconds and role. No address, search text, IP or user id.
- **Into the worker through the database:** the email's row keeps the id (`NotificationLog.traceId`), and the email is sent and logged under it. Resend gets it as a tag. A scheduled job has an id of its own, and its emails carry that one.

### Tests with a frozen service (`npm run test:frozen`)
A Postgres and a Redis in containers of their own, stopped with `docker pause`, and a proxy that swallows an answer after the command has run. In files of their own (`src/frozen/`), because `npm test` shares one database and one Redis. GitHub runs them too. They use shorter limits, except for one test that waits the real 10 and 2 seconds.

### Speed (`npm run bench`, piece 78)
Measured on 2026-12-28, four full runs: before group R, after, after, before. **Group R costs nothing that can be measured:** over all 53 measured calls, "after" divided by "before" is 1.00 for p50 and 1.01 for p95.
- **Machine:** a MacBook Air (Apple M4, 10 cores, 16 GB), macOS 26.5.1. Node 24.22.0, the API as **one process**. Docker 29.9.2 with 10 CPUs and 8.3 GB.
- **Settings:** PostgreSQL 17.12 as the image comes (`shared_buffers` 128 MB, `work_mem` 4 MB, 100 connections, `fsync` and `synchronous_commit` on), Redis 7 as it comes, 10 connections per process.
- **Data:** five years, made up: 200 flats, 1,070 leases, 967 users, 14,444 invoices, 16,114 payments, 38,345 audit rows, 70,084 emails.
- **How:** up to 100 calls of each, one after another; then as many with 10 at once. The times are the caller's, over HTTP on the same machine, so **no network is in them**, and Razorpay and Cloudinary are fakes that answer at once.
- **What counted as slow** was fixed before measuring: a p95 over 150 ms (300 for the home page, analytics and PDFs, 2,000 for reports), or a lock held over 50 ms.

In ms, the worse of the two runs after group R:

| What | p50 | p95 | p95, 10 at once | Queries | Lock held, p95 |
|---|---|---|---|---|---|
| The Owner's home page | 9.8 | 16 | 38 | 17 | – |
| Analytics of a month, not cached | 44 | 59 | 279 | 70 | – |
| The same, cached | 1.1 | 1.3 | 3.7 | 1 | – |
| Twelve months of collections, not cached | 124 | 131 | 1,256 | 62 | – |
| Invoices, first page | 3.3 | 6.3 | 22 | 9 | – |
| Tenants, search | 3.6 | 5.4 | 17 | 8 | – |
| One lease, with everything on it | 4.6 | 7.5 | 34 | 33 | – |
| Record a payment | 12 | 18 | 104 | 52 | 8.9 |
| Start an online payment | 9.8 | 12 | 68 | 20 | 3.9 |
| Razorpay's message: paid | 8.8 | 12 | 170 | 26 | 9.9 |
| Raise a charge | 10 | 14 | 110 | 39 | 9.0 |
| Log in | 130 | 166 | 738 | 2 | – |
| An invoice as a PDF | 32 | 37 | 517 | 14 | – |
| Collections of a year, Excel | 269 | 313 | 2,635 | 95 | – |
| Collections of a year, PDF | 715 | 768 | 7,039 | 95 | – |

- **Everything else** (38 more lists, details, reports) is faster than the limits too. The lists take 1 to 8 ms at p95.
- **Logging in** is the only one near its limit. In one of the four runs its p95 was over it (166 ms; 131 to 137 in the others). It's scrypt, which has to be slow: that's what makes guessing expensive.
- **The monthly bills:** 188 leases in 1.2 to 1.3 seconds, 3,011 queries, the longest lock 35 ms.
- **The number of queries doesn't grow with the data:** the same with a fifth of it. (The audit log asks once per *kind* of record on the page, so there it depends on the page.) The most is 95, for a report of twelve months.
- **The one thing that failed: ten yearly PDF reports at once,** 3 to 13 of 40 in every run. One such PDF keeps the only thread busy for most of its 0.7 seconds. While others were drawn, a report's transaction couldn't go on, and its 5 seconds ran out. No query is slow, so an index wouldn't have helped. Fixed in piece 84, next.

### One report at a time (piece 84)
`src/lib/oneAtATime.ts`, a line in this process's memory; `reports.controller.ts` stands in it.
- **The wait comes before everything:** no connection, no transaction and no query until it's your turn. Ten together were never faster than ten in a row, because they share one thread.
- **At most 10 wait, for at most 20 seconds.** Otherwise 503 `SERVER_BUSY`: "Other reports are being made right now. Try again in a few seconds."
- **Whoever hangs up leaves the line.** If it was already their turn, the report isn't drawn.
- **The next one always gets its turn:** after an error, and after 15 seconds of a report that hangs ("This report is taking too long…"). 15 is less than 20, so whoever stands behind it still gets a turn. Work can't be stopped from outside, only left behind; its database time ends by itself (5 seconds for its transaction, 10 for a query).
- **What it can't stop** is code that never gives the thread back: then no timer runs either. Nothing in a report loops without an end.
- **Ten at once, before and after** (40 yearly PDFs, runs in the order before, after, after, before):

| | Refused | p95 |
|---|---|---|
| Collections | 4 and 3 of 40 → **0 and 0** | 5.9 and 6.1 s → 6.6 and 6.6 s |
| Income | 3 and 3 of 40 → **0 and 0** | 5.5 and 5.6 s → 6.7 and 6.2 s |

One report alone takes as long as before. The refused ones used to end early, which made the old times look better.

### Drawing a report with pauses (piece 84b)
A yearly PDF used to be drawn in one go of about 465 ms, and nothing else ran meanwhile. `src/lib/breather.ts` now lets the other requests in between two rows, once 2 ms have passed since the last time.

**What one yearly report does to somebody else's click** (60 clicks each, spread evenly over the time it takes, in ms; before → after for the PDF):

| Click | Meanwhile | p50 | p95 | Longest | Lock held, p95 |
|---|---|---|---|---|---|
| Home | nothing | 8 | 17 | 19 | – |
| Home | a yearly PDF | 210 → **45** | 509 → **75** | 538 → **88** | – |
| Home | a yearly Excel file | 22 | 103 | 109 | – |
| Record a payment | nothing | 11 | 13 | 46 | 7 |
| Record a payment | a yearly PDF | 254 → **87** | 560 → **118** | 1,305 → **161** | 25 → 75 |
| Record a payment | a yearly Excel file | 37 | 124 | 130 | 101 |

- **The longest the PDF report keeps the thread for itself: about 465 → 44 ms.** What's left is reading its data and finishing the file. The bench measures it (`npm run bench -- A beside`, last column). The report takes as long as before, 0.67 s.
- **Why every 2 ms and not every 15:** one click is ten or more short questions to Postgres, one after another, and the answer to each waits for the next pause. At 15 ms the longest block was already down to 54 ms, and Home still took 200 ms.
- **What it costs:** a payment's lock is held a little longer beside a PDF (75 ms), because the payment's own questions now go in between. Before, the whole payment waited in front of the lock instead. Only another write on the same lease notices.
- **`setImmediate`, not a resolved promise:** a promise goes on before Node looks at the network at all.
- **The file is the same, byte for byte,** with a pause at every row and with none (`reports.pdf.test.ts`; also compared once with the code from before).
- **No connection and no lock while it's drawn:** the snapshot's transaction is over by then. A test asks Postgres.
- **Excel is unchanged:** its library writes the file in one go, up to 85 to 125 ms.
