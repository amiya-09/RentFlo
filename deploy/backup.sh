#!/bin/bash
# Copies of the database, one a day, kept for 14 days. Runs in the `backup` container.
#
#   backup.sh every-day   what the container does: a copy whenever the newest is a day old, so
#                         one missed while the machine was off is made at the next start
#   backup.sh now         one copy at once: docker compose exec backup bash /scripts/backup.sh now
#   backup.sh is-recent   the health check: fails when the newest is older than 26 hours
#
# They're on the same machine as the database. Copy them somewhere else too (README.md here).
set -euo pipefail

FOLDER=${BACKUP_FOLDER:-/var/lib/postgresql/data/dumps}
KEEP_DAYS=14
mkdir -p "$FOLDER"

# A finished copy younger than this many minutes?
newer_than() {
  [ -n "$(find "$FOLDER" -name '*.dump' -mmin "-$1" -print -quit)" ]
}

make_one() {
  local file
  file="$FOLDER/rentflo-$(date -u +%Y%m%dT%H%M%SZ).dump"
  # Under another name until it's whole and readable, so a half-written file never counts.
  pg_dump --format=custom --file="$file.part"
  pg_restore --list "$file.part" > /dev/null
  mv "$file.part" "$file"
  echo "Backup made: $file ($(du -h "$file" | cut -f1))"
  # Only after a good one: when backups fail for weeks, the old ones stay.
  find "$FOLDER" -name 'rentflo-*.dump' -mtime "+$KEEP_DAYS" -print -delete
  find "$FOLDER" -name 'rentflo-*.part' -mmin +60 -delete
}

case "${1:-}" in
  now) make_one ;;
  is-recent) newer_than $((26 * 60)) ;;
  every-day)
    while true; do
      # Looked at every 10 minutes, so a failed one is tried again soon.
      newer_than $((24 * 60 - 5)) || make_one || echo "The backup failed; trying again in 10 minutes" >&2
      sleep 600 & wait $!
    done
    ;;
  *) echo "Usage: backup.sh every-day | now | is-recent" >&2; exit 2 ;;
esac
