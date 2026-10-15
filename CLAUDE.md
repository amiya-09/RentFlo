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
- Never delete financial records (Invoice, Payment, Lease, Deposit). Use archival.
- Money is stored as integer paise, never floats.
- All payment webhook handling must be idempotent.
- Write tests for billing, proration and payment logic.
- Never commit secrets. Use .env files and keep .env.example up to date.
- Follow the existing folder structure; don't add new libraries without asking me.
- After each task, tell me what to commit and suggest a commit message.