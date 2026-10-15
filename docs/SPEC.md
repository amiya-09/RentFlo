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
- Download receipts
- Raise maintenance requests (complaints)
- View announcements

## Architecture decisions

| Area | Decision |
|---|---|
| Tenancy model | Single Owner, single deployment, no data isolation layer |
| Owner cardinality | Exactly one Owner row, seeded — no public signup |
| Flat ↔ Tenant | Many-to-many via Lease |
| Tenant history | Mutable current state; historical accuracy preserved via immutable Lease/Invoice/Payment records |
| Floor | Real entity |
| Roles | Owner, Tenant only |
| Tenant onboarding | Owner-invited |
| Sessions | Redis refresh tokens, rotation, current-device logout, logout-all |
| Billing | Fixed-day monthly invoicing, proration, no late fees — grace-period reminder engine instead |
| Payments | Multiple partial payments per invoice, idempotent webhook handling, reconciliation polling |
| Documents | Private Cloudinary + backend-authorized signed URLs |
| Maintenance | 5-state workflow with reopen path, Vendor as free text |
| Notifications | Hybrid cron + event-triggered |
| Analytics | Real-time Postgres + Redis cache-aside, event-based invalidation |
| Deletion | Entity-specific archival/deactivation rules, financial records never deleted |
| Audit | Lightweight audit log for financial/business-critical changes |
| Extra entities | Deposit (own lifecycle), Announcement (building-scoped), Expense |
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

## Tenant portal
- View lease
- Download receipts
- View payment history
- Pay rent
- Raise complaints (maintenance requests)
- View announcements

## Business rules — TO DECIDE (resolve in Phase 0)
- Invoice generation day of month (e.g., 1st) and due date
- Proration formula for mid-month move-in / move-out (e.g., daily rate = rent ÷ days in month)
- Grace-period reminder schedule (e.g., D-3, D0, D+3, D+7)
- Maintenance states and allowed transitions (e.g., Open → Assigned → In Progress → Resolved → Closed, with Resolved → Open as reopen)
- Deposit lifecycle (collected → held → partially/fully refunded or adjusted)
- Archival rules: when a building, floor, flat or tenant can be archived (e.g., not while an active lease exists)
- Expense entity fields (category, amount, date, building/flat, receipt document)
- Which actions are written to the audit log