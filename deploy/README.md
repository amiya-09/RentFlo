# Running RentFlo on a server

Everything runs on one Linux machine with Docker: PostgreSQL, Redis, the API, the worker, a web server (Caddy) and a daily backup. **It has never been deployed.** `npm run smoke:i` in `backend/` starts this exact setup on your own machine with made-up settings, tests it and throws it away.

Run every command below from this folder.

## Before the first start
1. A machine with Docker and its Compose plugin. Open to the internet: ports 80 and 443. Nothing else needs to be (SSH for you).
2. A domain whose DNS points at the machine.
3. At **Resend**: a verified sender domain and an API key.
4. At **Razorpay**, in **test mode**: API keys, and a webhook to `https://<your domain>/api/v1/webhooks/razorpay` with a secret and these events: `payment.captured`, `order.paid`, `payment.failed`, `refund.created`, `refund.processed`, `refund.failed`. Live keys are refused: the API and the worker don't start with them.
5. At **Cloudinary** (can wait: only files need it): the three values from the dashboard, and "Allow delivery of PDF and ZIP files" switched on in the security settings.

## First start
```bash
cp .env.example .env
chmod 600 .env          # only you can read it
# fill it in; every name is explained there
docker compose up -d --build
docker compose ps       # everything "healthy"; migrate has finished and isn't listed
```

The order takes care of itself: PostgreSQL, then the migrations, then the API and the worker, then the web server. If a migration fails, the API and the worker don't start: `docker compose logs migrate` says why.

**Create the Owner,** once. The password is typed without being shown and isn't saved anywhere:
```bash
read -rs OWNER_PASSWORD && export OWNER_PASSWORD
docker compose run --rm -e OWNER_PASSWORD \
  -e OWNER_EMAIL='you@example.com' -e OWNER_NAME='Your Name' \
  -e BUSINESS_NAME='Your Homes' -e BUSINESS_ADDRESS='Street, City, State PIN' \
  api node dist/prisma/seed.js
unset OWNER_PASSWORD
```
Running it again changes nothing. Then open `https://<your domain>` and log in.

## Updating
```bash
docker compose exec backup bash /scripts/backup.sh now   # a copy from just before
git pull
docker compose up -d --build
```
The API is away for a few seconds. **A migration isn't undone by going back to the old code.** To go back past one, restore the copy made just before.

## Is it well?
```bash
docker compose ps                         # healthy or not
docker compose logs -f --tail 100 api worker
docker inspect -f '{{.Name}} restarted {{.RestartCount}} times' $(docker compose ps -q)
```

- **Crashed** containers start again by themselves, also after the machine restarts.
- **Unhealthy** ones that still run don't: Docker only reports them. `docker compose restart worker` is the way out.
- **Nobody tells you by itself.** Set up two alerts, with whatever your host offers:
  - an uptime monitor on `https://<your domain>/health`. It fails when the API, PostgreSQL or Redis is down;
  - something on the machine that runs `docker compose ps` every few minutes and warns when a container isn't healthy or its restart count grows. `/health` says nothing about the worker or the backup.

| Unhealthy | It means |
|---|---|
| `api` | It, PostgreSQL or Redis doesn't answer |
| `worker` | No job finished for five minutes. No rent is billed and no email goes out |
| `backup` | The newest copy is older than 26 hours |

## Backups
The `backup` container copies the database once a day and keeps 14 days.

**The copies are on the same disk as the database.** If the machine is lost, both are. Fetch them regularly to somewhere else, encrypted: they hold names, phone numbers and password hashes.
```bash
docker compose exec backup bash /scripts/restore.sh          # lists them
docker compose cp backup:/var/lib/postgresql/data/dumps ./dumps
```

**Not in them:**
- `.env`. Keep a copy in a password manager.
- Redis: who is logged in. After a loss, everybody logs in again and the worker sets up its schedule by itself.
- The uploaded files, which are at Cloudinary. The database holds only their names.

## Restoring
Restoring never touches the live database: it fills a new one next to it. Try it now and then, because a backup that nobody has restored is a hope.
```bash
docker compose exec backup bash /scripts/restore.sh rentflo-20270115T031500Z.dump rentflo_restored
```
It prints how many users, leases, invoices and payments are in it, and when the last change was made. To throw a trial away: `docker compose exec postgres dropdb -U rentflo rentflo_restored`.

**To use it,** swap the two. The old one is kept:
```bash
docker compose stop api worker backup
docker compose exec postgres psql -U rentflo -d postgres -v ON_ERROR_STOP=1 \
  -c 'ALTER DATABASE rentflo RENAME TO rentflo_before_restore' \
  -c 'ALTER DATABASE rentflo_restored RENAME TO rentflo'
docker compose up -d
```
This also runs the migrations the copy doesn't have yet.

**Afterwards, everything since the copy is missing:**
- Online payments made since then are in Razorpay's dashboard but not here. The app can't find them by itself, because the orders they belong to are gone. Record each by hand, with its `pay_…` id as the reference.
- Receipts, invoices and refunds made since then may get the same numbers again. Look through `rentflo_before_restore` if it can still be read.

**On a new machine:** do the first start without creating the Owner. Then put a copy in and restore it as above:
```bash
docker compose exec -T backup bash -c 'mkdir -p "$1" && cat > "$1/$2"' - \
  /var/lib/postgresql/data/dumps rentflo-20270115T031500Z.dump < rentflo-20270115T031500Z.dump
```

## What protects it
- No container runs as root or has Linux privileges, and their disks are read-only except for the data. (Caddy may open ports 80 and 443.)
- PostgreSQL and Redis can't be reached from outside, nor reach out.
- No `.env` is in an image: each folder's `.dockerignore` lets in only the files it names. Each container gets only the settings it needs.
- The API trusts one proxy, Caddy, for the visitor's address. **If you put another one in front** (a load balancer, Cloudflare), change `TRUST_PROXY` in `compose.yml` and Caddy's `trusted_proxies` too, or the login limits count everybody as one visitor.

## What it costs
- The backend image is about 930 MB. Most of it is Prisma's command-line tool, which runs the migrations. A separate image for them would make the API's smaller, at the price of a second one to build and keep in step.
- One machine: when it's down, RentFlo is down.
