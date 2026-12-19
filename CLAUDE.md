# RentFlo — Project Context

RentFlo is a property management app for a single landlord (Owner) and their Tenants.
It replaces Excel sheets, WhatsApp messages, notebooks and paper agreements.

Full product spec: docs/SPEC.md. Read it before any task.
Architecture decisions (once written): docs/ARCHITECTURE.md.

## Stack
Backend: Express.js + TypeScript, Prisma, PostgreSQL, Redis, BullMQ, Zod for validation.
Frontend: React + Vite + TypeScript, React Router, TanStack Query, React Hook Form + Zod,
Tailwind + shadcn/ui.
Services: Razorpay (test mode), Cloudinary (private), Resend for email,
pdfkit for PDFs, ExcelJS for Excel exports.
Local dev: PostgreSQL and Redis run via docker-compose.

## Repo layout
- backend/  — Express API (routes → controllers → services → Prisma, one folder per module)
- frontend/ — React app (Owner dashboard + Tenant portal)
- docs/     — SPEC.md, ARCHITECTURE.md, decision notes

## My level
- This is my resume project. I must understand every line. Build one small piece at a
  time, explain key decisions, and list what an interviewer might ask about it.
- I've used Express and React before but I'm rusty. Briefly refresh concepts when they
  matter (middleware, hooks, etc.), but don't over-explain basics.
- I'm new to TypeScript and want to learn it through this project. When a TypeScript
  feature appears for the first time (interfaces, types, generics, enums, union types,
  utility types like Partial/Pick, type narrowing), explain it in 2–3 lines with why
  we're using it here.
- Prefer simple, readable code and types over clever ones. Avoid `any`; if a type gets
  complicated, explain it.
- When I hit a type error, explain what it means before fixing it.

## Rules
- Plan before coding: explain the approach and edge cases, wait for my OK, then implement.
  - Every plan from Phase 3 on includes a 'UI fit' section: for each endpoint, does the
    response give a screen what it needs without extra calls (display names and statuses
    for lists, ids for links, counts for badges, warnings a form can show), and are error
    codes and messages specific enough for a form to show next to the right field? Flag
    any shape that would force the UI to make N+1 calls or guess.
- Never delete financial records (Invoice, Payment, Lease, Deposit). Use archival.
- Money is stored as integer paise, never floats.
- All payment webhook handling must be idempotent.
- Write tests for billing, proration and payment logic.
- Never commit secrets. Use .env files and keep .env.example up to date.
- Follow the existing folder structure; don't add new libraries without asking me.
- After each task, tell me what to commit and suggest a commit message.
- When writing commit messages, never add a Co-Authored-By line or any
  attribution trailer. I commit under my own name.

## Testing
- Claude never runs tests against `rentflo_test` or the dev database (`rentflo`).
  `rentflo_test` belongs to my `npm test`. Two runs on one database empty each other's
  tables (setup.ts TRUNCATEs before every test), so both runs fail at random.
- For its own runs, Claude creates a throwaway `*_test` database (e.g.
  `rentflo_scratch27_test`), applies the migrations with `prisma migrate deploy`, and
  points `TEST_DATABASE_URL` at it. It drops the database when it is done.
- Redis too: setup.ts runs FLUSHDB before every test. My `npm test` uses db 1; Claude's
  runs set `TEST_REDIS_URL` to db 2 (`redis://localhost:6379/2`). The guard refuses db 0.
- Parallel test runs each use their own throwaway Redis container; db 2 is for a single run.
- The full `npm test` is mine to run.


  ## Project documentation (Notion)
Notion workspace: https://app.notion.com/p/3ca9946c2b1b808ab1f2d0ca99500990
After every piece of work, BEFORE suggesting the commit, update Notion:
1. Implementation Log: one row per piece (what was built, key files, commit message,
   how it was verified). Set Status and Phase.
2. Decision Log: one row per real decision (chosen, alternatives, why, trade-off).
   If a decision replaces an older one, mark the old row Superseded.
3. Problems & Solutions: one row per bug, blocker or design flaw found (symptom,
   root cause, fix, lesson). Tick Hardest if it would make a good interview story.
4. How It Works: update the section for the part that changed, in plain language.
5. API Documentation: add or update every endpoint that was created or changed.
6. Design & Strategy Patterns: add any pattern that appears for the first time.
7. Interview Prep: add the interview questions this piece raises, with short hints.
Then tell me in 2–3 lines what you updated. docs/ARCHITECTURE.md stays the technical
source of truth; Notion is the narrative and interview layer.