# RentFlo — Product Spec

## Problem
Individual landlords manage everything using Excel sheets, WhatsApp messages, notebooks
and paper agreements. RentFlo centralizes the complete workflow into a single application.

## Target users

### Primary: Owner (individual house owner)
Typically owns 1–5 buildings, multiple floors, multiple flats, 10–100 tenants.

Current pain points: Excel tracking, manual rent reminders, paper agreements,
WhatsApp communication, no analytics, no centralized document storage.

Owner can:
- Manage multiple buildings
- Manage floors inside buildings
- Manage flats
- Manage tenants
- Track leases
- Generate rental agreements
- Collect rent online
- Store documents
- Manage maintenance requests
- Track expenses
- View financial analytics
- Receive automated reminders
- Post announcements

### Secondary: Tenant
Tenant can:
- Log in (owner-invited only)
- View lease
- Pay rent
- View payment history
- Download receipts and invoices
- Raise maintenance requests (complaints)
- View announcements

## Architecture decisions

| Area | Decision |
|---|---|
| Tenancy model | Single Owner, single deployment, no data isolation layer |
| Owner cardinality | Exactly one Owner row, seeded — no public signup |
| Flat ↔ Tenant | Many-to-many via Lease; each lease has a roster (LeaseTenant) of one primary tenant + co-tenants (roommates) |
| Tenant history | Mutable current state; historical accuracy preserved via immutable Lease/Invoice/Payment records |
| Floor | Real entity |
| Roles | Owner, Tenant only |
| Tenant onboarding | Owner-invited |
| Passwords | At least 12 characters and in no known data breach (Have I Been Pwned; if it doesn't answer, the password is accepted). Forgotten ones are reset by an emailed link |
| Sessions | Redis refresh tokens, rotation, current-device logout, logout-all |
| Billing | Fixed-day monthly invoicing, proration, no late fees — grace-period reminder engine instead |
| Payments | Multiple partial payments per invoice, idempotent webhook handling, reconciliation polling. Online payments capped at the remaining balance; offline excess becomes lease credit |
| Invoices | Immutable once issued, made of invoice lines; corrections via credit notes or supplementary invoices |
| Documents | Private Cloudinary (`authenticated` files) + backend-signed links that last 5 minutes. The rental agreement is drawn by our server and isn't stored there |
| Maintenance | 5-state workflow with reopen path, Vendor as free text |
| Notifications | Hybrid cron + event-triggered |
| Analytics | Real-time Postgres + Redis cache-aside, cleared after every write |
| Deletion | Entity-specific archival/deactivation rules, financial records never deleted |
| Audit | Lightweight audit log for financial/business-critical changes |
| Extra entities | Deposit (own lifecycle), lease credit (ledger), Announcement (building-scoped), Expense |
| Money | Stored as integer paise |
| Payment gateway | Razorpay (test mode) |
| Future | SMS and WhatsApp notifications |

## Reports
Export formats: PDF, Excel.
- Monthly Collections
- Income
- Expenses
- Occupancy
- Tenant List

What the figures mean:
- **Cash** is money received from tenants, deposits included, and money paid back to them.
- **Income** is rent and charges on the day they're paid, by a payment, by credit or from the deposit. A deposit is not income. A credit note lowers income only by the part that became the lease's credit; that part is income again when the credit pays another invoice.
- **A payment that's undone** counts in the month it was undone, not in the month it was made: last month's figures don't change afterwards.
- Cash received − money paid back = income + the change in credit and deposits held for tenants.
- **Occupancy** is days let ÷ days available, up to today.
- Months, days and "today" follow the Owner's time zone.
- In Excel, amounts are numbers in rupees and dates are dates.

## Tenant portal
- View lease
- Download receipts and invoices
- View payment history
- Pay rent
- Raise complaints (maintenance requests)
- View announcements

## Business rules — DECIDED (Phase 0)
Details, state machines and schema: [ARCHITECTURE.md](ARCHITECTURE.md).

1. **Invoice generation and due date.** Rent invoices are generated on the **1st**, for the current month, and are **due on the 5th**. Both days live in `AppSettings` (allowed range 1–28, due ≥ generation day).
   - At activation, the current month's rent is billed (prorated) if the lease starts this month or started earlier; a lease starting in a later month is billed by the monthly job when that month starts. Earlier months of a backdated lease are generated from the lease page.
   - Off-cycle invoices (activation, deposit, manual) are due `dueDay − generationDay` days (default 4) after issue.
   - The billing job runs hourly and catches up if a run was missed, within the month; earlier months are generated from the lease page.
2. **Proration.** `amount = round(monthlyRentPaise × daysBilled ÷ daysInMonth)`, using the actual days in that month. Rounding is half up: a half paisa rounds up.
   - Days are inclusive: both the move-in and the move-out day are billed.
   - A full month is exactly the rent.
   - Invoices store `periodStart`, `periodEnd`, `daysBilled` and `daysInMonth`.
   - **The final month is settled to the actual last day.** Days billed after it come back as a credit note, days lived but not billed become a charge or the month's invoice, and an issued invoice is never edited. If a notice is withdrawn, or its last day moved later, after the month was billed only to the noticed day, the Owner is told to raise a charge for the rest.
   - A partial month is shown as two lines: the full `RENT` line, plus a negative `PRORATION_ADJUSTMENT` line equal to `prorated − rent`.
   - **Backing out before the start:** tenants who never moved in owe no rent. Up to and including the start day, the lease ends with no day lived (its last day is the day before the start): every rent invoice is credited in full, and the deposit is settled as at move-out (refunded, or a cancellation charge deducted). A renewal that went live before its start can be backed out of the same way; the lease it renewed stays ended. Refunds can be dated from the day they backed out, except after backing out of a renewal: the tenants still live there until the old lease's last day, so its refunds wait for that day.
3. **Reminder schedule (bounded, then manual).** Tenant emails go out at 09:00 in the Owner's time zone: the morning after the invoice is issued (the same morning if it was issued before 09:00), on D0 (the due date), D+3, and D+7 (marked final). An invoice due the morning it's announced gets one email, not two.
   - On D+7 the Owner also gets an overdue digest, listing every overdue invoice.
   - The Owner also hears about a lease ending within 30 days that isn't being renewed, a move-out date that has passed, and an online payment that needs a look.
   - Whoever pays gets the receipt number by email right away.
   - After that, automatic reminders stop. The Owner can send a manual reminder, limited to 1 per invoice per day.
   - Reminders go only while `balance > 0`.
   - An invoice shows as overdue from D+1. Overdue is derived from the due date, not a stored status, and there's no fee.
4. **Maintenance workflow.** States: `OPEN → IN_PROGRESS → RESOLVED → CLOSED`, plus `OPEN → RESOLVED` for quick fixes.
   - `OPEN → CANCELLED`: the tenant withdraws, or the Owner rejects with a reason.
   - `RESOLVED → OPEN`: the tenant reopens within 7 days.
   - RESOLVED closes when the tenant confirms, or automatically after 7 days.
   - Vendor name, phone and scheduled date are optional free text.
   - **A request belongs to the household that had it.** Everybody on the lease sees it and can act on it, and a renewal carries it on. The flat's next tenants never see it, and tenants who moved out can only read theirs. Requests for an empty flat or a common area are the Owner's alone.
   - Only the tenants (or the 7 days) close a request a tenant raised; the Owner closes their own.
   - Each change of status emails the other side. Comments and edits don't, nor does the automatic close: the "resolved" email gives its date.
   - An archived flat or building takes no new requests.
5. **Deposit (ledger).** Each deposit has an append-only ledger: `COLLECTION`, `DEDUCTION` (pays an unpaid invoice: rent, or damages raised as a `CHARGE`), `REFUND`, `TRANSFER_IN/OUT` (renewal), `CREDIT_TRANSFER` (unused lease credit brought into the move-out settlement), `RELEASE` (held above a lowered amount, moved to the lease's credit), and the rows that undo them: `REVERSAL`, `DEDUCTION_REVERSAL`, `REFUND_REVERSAL`, `CREDIT_RETURN`.
   - States: `PENDING → HELD → IN_SETTLEMENT → SETTLED`. The outcome (fully or partially refunded, forfeited) is derived from the ledger.
   - **On renewal** the deposit moves to the new lease (`TRANSFER_OUT/IN`), topped up or partly turned into credit if the new amount differs. Each lease's unpaid invoices stay its own, but the final settlement of the last lease in the chain covers all of them: its deposit can pay any of them. Money that moved can't be reversed on the old lease; a charge on the renewal corrects it.
   - Collection uses a DEPOSIT-type invoice, so it reuses the Razorpay and offline payment flow. It can be paid in parts: the deposit stays `PENDING` until all of it is in, then becomes `HELD`.
   - **Changing the amount** on a live lease (billed wrongly, or renegotiated) needs a reason. The deposit invoice still being collected stops: voided if nothing was paid on it, `CLOSED` if some was. A higher amount is billed as a new deposit invoice for the difference between the new amount and what the deposit holds. A lower one releases what it holds above the new amount to the lease's credit (`RELEASE`), which pays the next invoices. A payment on a deposit invoice closed this way can't be reversed, nor one whose money was released: if it never arrived, the Owner raises a charge.
   - **While a tenant is paying the deposit invoice online,** the Owner can't end the lease, back out of it, activate its renewal or change the deposit: each would stop that invoice. They wait until the payment has succeeded or failed. A rent payment in progress stops none of these.
   - **When the lease ends**, the deposit stops being collected: an unpaid or part-paid deposit invoice is `CLOSED`, and what was paid (plus unused lease credit) goes to settlement. With nothing in it, the deposit is `SETTLED` at once.
   - Refunds are recorded manually (a UTR is required for UPI and bank transfers), one per recipient, and numbered `RFD-2026-000001` in one series for deposit and credit refunds. A refund is at most what's left once the lease's unpaid invoices are paid: waiving a debt is a credit note. A refund entered wrongly or that bounced is undone with a reason, while the deposit is being settled.
   - Credit that appears after the deposit is SETTLED, or on an ended lease that had no deposit, is refunded from the lease's credit.
   - The Owner may record **offline payments** (cash, direct UPI, bank transfer) against any invoice.
6. **Archival (guarded cascade).** Archiving a Building or Floor archives everything under it in one transaction, but only if no flat underneath has an ACTIVE, NOTICE or DRAFT lease.
   - **An archived tenant owes nothing and is owed nothing.** A Tenant can be archived only with no live or draft lease, no unpaid invoice, no unsettled deposit and no credit left to refund, on any lease they are on, as primary or co-tenant. Unpaid means ISSUED or PARTIALLY_PAID, and because of joint liability a shared invoice blocks every member of its lease, ended leases included. Unsettled means any deposit status but SETTLED. Archiving also disables login, expires pending invites and revokes all sessions. Unarchiving leaves login disabled; enabling it is a separate step. Afterwards, no money may be added to a lease with an archived member, on either side: a charge, a payment, a credit note or an undone refund is refused until the Owner unarchives them. **One exception:** an online payment that arrives late is accepted, because Razorpay has already taken the money. What the invoice can't take becomes credit, and the Owner refunds it without unarchiving anyone.
   - Unarchive restores what the cascade archived: the cascade writes **one** timestamp to every row it archives, and unarchiving a Building or Floor also unarchives the children whose `archivedAt` equals the parent's. A child archived separately earlier keeps its own timestamp and stays archived.
   - A child can't be unarchived while its parent is archived.
   - Archiving something already archived, or unarchiving something that isn't archived, is refused (409) rather than silently accepted.
   - Hard delete is allowed only when no history references the row, which foreign keys with `Restrict` enforce. Deleting a Building or Floor also deletes its floors and flats in one transaction, provided none of them has history; otherwise nothing is deleted.
7. **Expense fields.**
   - **Fields:** category (fixed enum: REPAIRS, MAINTENANCE, UTILITIES, PROPERTY_TAX, INSURANCE, CLEANING, SECURITY, LEGAL, OTHER), amount (paise), incurredOn (date), description, payee, payment method.
   - **Optional links:** building, flat, maintenance request, receipt documents. They have to fit together: a flat's expense is also its building's. Archived buildings and flats still take expenses.
   - The date can't be in the future.
   - **Edits and deletion:** edits are audited. Deleting is a *void* with a reason, and voided expenses are left out of reports. A void can't be undone.
8. **Audit log (curated, same transaction).** Each entry is written in the same database transaction as the change. Logged actions:
   - **Lease:** create, edit, activate, notice (and a change of its last day), withdraw notice, end, cancel (with the reason, if one was given)
   - **Invoice:** issue, credit note, void
   - **Payment:** succeeded, failed, offline recorded, reversed, refunded
   - **Deposit:** every ledger transaction and settlement. A transaction caused by a payment is recorded in that payment's entry, or in the entry of the action that applied the credit.
   - **Lease credit:** every ledger transaction, recorded in the entry of the action that caused it (a credit note's entry and an invoice issue's entry list the credit they applied)
   - **Expense:** create, edit, void
   - **Archival:** archive, unarchive, hard delete (one row per entity changed, including each child a cascade touches). Archiving a tenant whose login is on also writes a login-disable row.
   - **Tenant and security:** tenant invite, login disable/enable, password reset and change, a tenant's email change (asked for, and done), logout-all. Disabling also expires any pending invite and ends every session; enabling sends no invite. Tenant profile edits are not audited.
   - **Settings:** changes
   - Only the Owner can read the log, and nobody can change it. It never shows a password, a token or a link.
9. **Roommates.** A lease has one **primary** tenant and any number of **co-tenants**.
   - The roster is editable in DRAFT and frozen once ACTIVE. A roommate change mid-term is a renewal.
   - One invoice per period covers the full rent for the whole lease (joint liability).
   - Any member can pay, and the payer is recorded on each payment.
   - Reminders go to every member.
   - All members have the same portal access to the lease, its invoices, payments, deposit, credit, lease documents and the flat's maintenance requests. Personal documents (ID proofs) stay private to their owner.
10. **Overpayments and lease credit.** An invoice is never overpaid.
    - **Online:** a payment can't exceed the remaining balance minus amounts reserved by other in-progress payments. This is checked under a row lock.
    - **Offline:** the Owner records the day the money arrived, who paid and how. A paid invoice still takes a payment (rent handed over early). Excess on an Owner-recorded payment becomes **lease credit**, stored in an append-only ledger (`OVERPAYMENT`, `CREDIT_NOTE`, `APPLIED`, `REFUND`, `TRANSFER_IN/OUT`, `SETTLEMENT_TRANSFER`, `REVERSAL`, `APPLIED_REVERSAL`, `REFUND_REVERSAL`, `SETTLEMENT_RETURN`).
    - **Reversing:** an offline or credit payment entered wrongly is reversed with a reason, never edited or deleted. The invoice is owed again and the ledgers get opposite rows. If the credit the payment created has been used, the payments that used it must be reversed first. Credit freed by a reversal waits on the lease until credit is next applied.
    - **Applying credit:** it's applied automatically to the lease's oldest unpaid invoice, a deposit invoice included (a credit note's credit to its own invoice first), otherwise to the next invoice issued.
    - **At move-out:** credit is settled **together with the deposit**. Remaining credit first pays any unpaid invoices, the deposit invoice included. The rest is moved into the deposit ledger (`CREDIT_TRANSFER`), where it can be offset against damages (`DEDUCTION`) or refunded (`REFUND`) as one balance. If the lease had no deposit, a settlement-only Deposit is created. Credit that appears later joins the deposit too while it's being settled; after that, or if there was no deposit, it stays on the lease to be refunded. Damages beyond deposit + credit are billed as a `CHARGE` invoice. On renewal, credit waiting at activation is transferred to the new lease instead; credit that appears on the old lease afterwards stays there (it pays that lease's invoices, and the rest is refunded). Credit never pays another lease's invoices.
    - **Late online captures:** a capture that arrives after its order expired can't be refused. If the balance was paid meanwhile, its excess also becomes credit and the Owner is alerted.
11. **Invoices are immutable once issued.**
    - The Owner and the lease's tenants can download one as a PDF. A void, closed or credited invoice says so across the page.
    - Each invoice is made of lines: `RENT`, `PRORATION_ADJUSTMENT`, `DEPOSIT`, `UTILITY` (future) and `OTHER`.
    - A reduction is a **credit note** (lease credit linked to the invoice). An increase is a supplementary `CHARGE` invoice.
    - A form for either that's sent twice makes one, as for payments.
    - An invoice can be voided only when nothing has been paid on it, no payment is in progress and no credit note has been issued on it. Voiding a rent invoice waives that month; a wrong amount needs a credit note.
12. **Documents** belong to exactly one parent: building, flat, tenant, lease, maintenance request or expense. This is enforced by a database CHECK.
    - **Files:** PDF, JPG, PNG or WebP, at most 10 MB. Their real type and size are checked when they're saved. A document is archived, never deleted.
    - **Tenants see** their own personal documents and their leases' documents, only while the Owner shows them and they aren't archived. They may upload only photos, on their household's maintenance requests: at most 5 per request, together.
    - **The rental agreement** isn't uploaded. Its whole text, clauses included, is frozen when the lease is activated, so a name, address or setting changed later never changes it. A lease that was active before agreements existed gets one prepared at its first download, which says when, and that it isn't the text from activation. A draft's is stamped DRAFT and only the Owner sees it.
    - **It promises** to return what's left of the deposit within 30 days of the flat being handed back, and, to tenants who withdraw before the start, the deposit less any cancellation charge named in the further terms. The app doesn't enforce either: the Owner records the refund.
    - Names and addresses may be in Hindi, in English or in both, on receipts and agreements.
13. **A tenant's email address** is changed by the Owner; the tenant sees it but can't edit it.
    - A tenant who can log in confirms the new address by a link sent to it (valid 24 hours) **and their current password**, and keeps using the old one until then. If they forgot the password, the Owner turns the login off, changes the email, and turns it back on. One who can't (no password yet, login off, archived) gets the new address at once, which also frees an address stuck on an archived account.
    - The old address is told that it's no longer used, without the new one. Invites and reset links sent earlier stop working.
    - Only the Owner is told that an address belongs to somebody else, and to whom. A tenant never learns that another account exists.
14. **Announcements** go to one building or to all, as a draft first. Publishing shows one in the portal and emails everybody living there, once. Later corrections send no email, and its building can't change any more. It disappears when it expires or is archived. Only tenants on a live lease see any.
