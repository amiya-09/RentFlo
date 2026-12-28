# RentFlo

Property management for a landlord with a few buildings, and their tenants. It replaces the spreadsheet, the WhatsApp reminders, the notebook and the paper agreement: rent is billed by itself every month, paid online or by hand, and every rupee can be traced from the bill to the deposit's last refund.

A portfolio project. **The backend is complete. The Owner's core screens and the tenants' are built, some of the newer parts have no screens yet, and it has never been deployed** ([what isn't built](#what-isnt-built-yet)).

## What it does
**For the Owner**
- **Property:** buildings, floors, flats, who lives where, and what's vacant.
- **Leases:** roommates on one lease, drafts, activation, notice, renewal, moving out. A rental agreement as a PDF, its text frozen on the day the lease starts.
- **Billing:** rent on the 1st, by the day for part of a month; extra charges; credit notes. An issued invoice is never edited.
- **Payments:** online through Razorpay (test mode), or cash, UPI and bank transfer recorded by hand. Part payments, overpayments kept as credit, receipts.
- **Deposits:** a ledger from collection to deductions and refunds, carried over when a lease is renewed.
- **The rest:** repairs, expenses, documents and photos, announcements, email reminders, analytics, five reports as PDF and Excel, an audit log.

**For tenants:** their lease and its agreement, invoices, payments with receipts, deposit and credit, and paying online. In the API, without screens yet: reporting a repair with photos, documents, announcements.

## How it's built
```mermaid
flowchart LR
  Browser["React app"] -->|"/api/v1"| API["API<br/>Express"]
  Razorpay -->|webhooks| API
  API --> PG[("PostgreSQL")]
  API --> Redis[("Redis<br/>logins, limits, cache, job queue")]
  Worker["Worker<br/>BullMQ"] --> PG
  Worker --> Redis
  API --> Razorpay
  Worker -->|"asks about unfinished payments"| Razorpay
  Worker -->|emails| Resend
  Browser -->|"files, with our signature"| Cloudinary
  API --> Cloudinary
```

| Part | With |
|---|---|
| API and worker | Node 24, TypeScript, Express 5, Prisma 7, Zod, BullMQ, pdfkit, ExcelJS |
| App | React 19, Vite, React Router, TanStack Query, React Hook Form, Tailwind, shadcn/ui |
| Data | PostgreSQL 17, Redis 7 |

Decisions worth a look, each explained in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md):
- **Money is whole paise,** never a float. Payments, invoices and leases are never deleted: a mistake is reversed, credited or voided.
- **A payment is applied once,** whoever reports it: the webhook, the browser, a job that asks Razorpay, or all three at the same moment (§4.4).
- **The rules live in the database too:** CHECK constraints and partial unique indexes refuse what a bug would let through (§2.5).
- **Row locks in one fixed order,** so that two requests at once never pay twice, let a flat twice or wait for each other for ever (§1).
- **Emails are rows** written with the change they're about, and sent afterwards. A payment never fails because of an email, and none is forgotten (§4.3).
- **Logins:** a 15-minute token in memory and a rotating refresh cookie. Using a stolen one ends the whole session (§5).

```
backend/   src/modules/<area>: routes → controller → service → Prisma. Also the worker, demo data and smoke scripts
frontend/  the React app
deploy/    the production setup: Docker Compose, HTTPS, daily backups
docs/      SPEC (what it should do), ARCHITECTURE (how, and why), HANDOFF (where the work stands)
```

## Run it
You need Node 24 (`nvm use` reads `.nvmrc`) and Docker.

```bash
docker compose up -d            # PostgreSQL on port 5433, Redis on 6379

cd backend
cp .env.example .env            # then fill in what's below
npm install
npx prisma migrate deploy       # creates the tables
npm run db:seed                 # creates the Owner from .env
npm run dev                     # the API, http://localhost:4000
npm run worker                  # in a second terminal: billing, payments, emails

cd frontend                     # in a third one
cp .env.example .env
npm install
npm run dev                     # http://localhost:5173
```

In `backend/.env`, set:
- `JWT_ACCESS_SECRET` and `OWNER_PASSWORD`;
- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`. A free Razorpay account in **test mode** gives the first two. Without paying online, made-up ones do: `rzp_test_none` and any two texts, the webhook's at least 32 characters long. Live keys are refused everywhere, production included.

Emails are printed in the worker's terminal and never sent from development. Cloudinary's values may stay empty; only files are then switched off.

### Demo data
Two buildings, twelve made-up tenants and eight months of history: paid and overdue rent, a renewal, a notice, a move-out with its settlement, repairs, expenses, reports. It's written by the app itself, one day after another, so every number adds up.

It fills only an empty database, and refuses in production. Give it a database of its own, and Redis its own number:
```bash
docker exec rentflo-postgres createdb -U rentflo rentflo_demo
cd backend
export DATABASE_URL=postgresql://rentflo:rentflo@localhost:5433/rentflo_demo REDIS_URL=redis://localhost:6379/3
npx prisma migrate deploy
npm run db:demo                 # prints the logins and one password for all of them
npm run dev                     # in the same terminal, so that it uses this database
```
Its files are only names, so opening one fails.

## Tests
```bash
cd backend && npm test          # needs the containers above and a database rentflo_test
cd frontend && npm test
```
Create that database once: `docker exec rentflo-postgres createdb -U rentflo rentflo_test`.

- **The backend's tests run against a real PostgreSQL and Redis,** through the HTTP API wherever they can. What matters most here is locks, constraints and transactions, and a fake database has none.
- **Razorpay, Resend, Cloudinary and the password-breach check are faked.** Tests never leave the machine and need no secret.
- **Races are forced, not hoped for:** a test stops one request while it holds its lock and starts the other. For money and logins it's then run against code without the lock, where it has to fail.
- **Smoke scripts** (`npm run smoke:e` to `smoke:i` in `backend/`, about a minute each) start the real API and worker on a new database and walk through the main flows. The last one builds the Docker images and tests start order, restarts, and restoring a backup. `npm run smoke:r` freezes the database and Redis while the app runs. `npm run smoke:j` opens the built app in headless Chrome and writes a page with a picture of every screen (it needs Chrome).
- **`npm run test:frozen`** checks what the API answers when Postgres or Redis stops in the middle of a request, in containers of its own.
- **`npm run bench`** fills a new database with five years of made-up data and measures the main routes. The results are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), section 10.
- **GitHub Actions** is set up to run the checks, all tests, the smoke script for the Docker images and `npm audit` on every push, with no secrets.

## Production
[deploy/README.md](deploy/README.md): one machine, Docker Compose, HTTPS, migrations before the start, automatic restarts, a daily backup and how to restore it.

## What isn't built yet
- **Some tenants' screens:** repairs, announcements, documents, their profile, changing the password.
- **The Owner's screens for the newer parts:** repairs, expenses, documents, agreements, announcements, analytics, reports, logs. All are in the API.
- **Never tried for real:** a deployment, sending an email through Resend, storing a file at Cloudinary. Razorpay was tried in test mode: payments, webhooks and refunds.
- **No real money.** Live keys are refused on purpose.
- **Not planned for now:** importing from Excel, GST, splitting rent between roommates, utility bills, SMS and WhatsApp.

The full list, in order, is at the end of [docs/HANDOFF.md](docs/HANDOFF.md).
