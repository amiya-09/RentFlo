#!/bin/bash
# Puts one backup into a new, empty database next to the live one, which it never touches:
#
#   docker compose exec backup bash /scripts/restore.sh                       lists the backups
#   docker compose exec backup bash /scripts/restore.sh <file> <new database>
#
# Looking at it first and then swapping the two is in README.md here.
set -euo pipefail

FOLDER=${BACKUP_FOLDER:-/var/lib/postgresql/data/dumps}
FILE=${1:-}
DATABASE=${2:-}

if [ -z "$FILE" ]; then
  ls -lh "$FOLDER"
  exit 0
fi
if ! [[ "$DATABASE" =~ ^[a-z][a-z0-9_]*$ ]]; then
  echo "Give the new database a name: small letters, digits and _." >&2
  exit 2
fi
# A name without a folder is one of ours.
[ -e "$FILE" ] || FILE="$FOLDER/$FILE"
pg_restore --list "$FILE" > /dev/null

if [ "$(psql -d postgres -Atc "SELECT count(*) FROM pg_database WHERE datname = '$DATABASE'")" = 0 ]; then
  createdb "$DATABASE"
fi
TABLES=$(psql -d "$DATABASE" -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")
if [ "$TABLES" != 0 ]; then
  echo "Refused: $DATABASE already has $TABLES tables. Restore into an empty database." >&2
  exit 1
fi

# All of it or none of it.
pg_restore --exit-on-error --single-transaction --no-owner --dbname="$DATABASE" "$FILE"
echo "Restored $(basename "$FILE") into $DATABASE:"
psql -d "$DATABASE" -c 'SELECT
  (SELECT count(*) FROM "User") AS users,
  (SELECT count(*) FROM "Lease") AS leases,
  (SELECT count(*) FROM "Invoice") AS invoices,
  (SELECT count(*) FROM "Payment") AS payments,
  (SELECT max("createdAt") FROM "AuditLog") AS last_change'
