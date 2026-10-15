# RentFlo

Property management app for a single landlord and their tenants. See [docs/SPEC.md](docs/SPEC.md).

## Prerequisites
- Node 22 or later (`nvm use` reads `.nvmrc`)
- Docker with Compose

## Setup
```bash
# 1. Start PostgreSQL (host port 5433) and Redis (6379)
docker compose up -d

# 2. Backend
cd backend
cp .env.example .env
npm install            # also runs `prisma generate`
npm run dev            # http://localhost:4000

# 3. Frontend (new terminal)
cd frontend
cp .env.example .env
npm install
npm run dev            # http://localhost:5173
```

Open http://localhost:5173 — the page calls `GET /health` and shows Postgres and Redis as `up`.
You can also check the API directly: `curl http://localhost:4000/health`.

## Useful scripts
| Where | Command | What it does |
|---|---|---|
| backend | `npm run dev` | API with auto-restart (tsx watch) |
| backend | `npm run typecheck` / `lint` / `format` | tsc, ESLint, Prettier |
| frontend | `npm run dev` / `build` / `lint` | Vite dev server, production build, oxlint |

## Notes
- Postgres is mapped to host port **5433** so it doesn't clash with a locally installed Postgres on 5432.
- `.env` files are git-ignored; keep the `.env.example` files up to date.
- Stop services with `docker compose down` (add `-v` to also wipe the data volumes).
