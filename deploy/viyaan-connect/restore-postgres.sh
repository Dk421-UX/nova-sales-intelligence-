#!/usr/bin/env sh
# VIYAAN CONNECT — Verified PostgreSQL Restore Script
# Usage: ./deploy/viyaan-connect/restore-postgres.sh <dump_file> <target_database>
set -eu

DUMP_FILE="${1:?Usage: restore-postgres.sh <dump_file> <target_database>}"
TARGET_DB="${2:?Target database name is required}"
CONTAINER="${PG_CONTAINER:-postgres}"
PG_USER="${POSTGRES_USER:-viyaan_migrator}"

if [ ! -f "$DUMP_FILE" ]; then
  echo "[Restore] Backup file does not exist or is not a regular file: $DUMP_FILE" >&2
  exit 2
fi

case "$TARGET_DB" in
  postgres|template0|template1|'')
    echo "[Restore] Refusing protected PostgreSQL system database target: '$TARGET_DB'." >&2
    exit 2
    ;;
esac

# pg_restore --clean is intentionally destructive to the target database.  A
# target echo prevents an operator typo from replacing the wrong environment.
: "${RESTORE_CONFIRM_TARGET:?Set RESTORE_CONFIRM_TARGET to the exact target database name before restoring.}"
if [ "$RESTORE_CONFIRM_TARGET" != "$TARGET_DB" ]; then
  echo "[Restore] RESTORE_CONFIRM_TARGET does not match target database '$TARGET_DB'." >&2
  exit 2
fi

# Restore rehearsals must default to an isolated database.  A real production
# restore remains possible only through an explicit, reviewed break-glass flag.
case "$TARGET_DB" in
  *test*|*testing*|*staging*|*stage*|*restore*|*verify*) ;;
  *)
    if [ "${ALLOW_PRODUCTION_RESTORE:-false}" != "true" ]; then
      echo "[Restore] Refusing non-test/non-staging target '$TARGET_DB'. Set ALLOW_PRODUCTION_RESTORE=true only for an approved production recovery." >&2
      exit 2
    fi
    ;;
esac

if [ "$(docker inspect --format '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)" != "true" ]; then
  echo "[Restore] PostgreSQL container '$CONTAINER' is not running." >&2
  exit 2
fi

WORK_FILE="$DUMP_FILE"
if echo "$DUMP_FILE" | grep -q '\.enc$'; then
  : "${BACKUP_ENCRYPTION_PASSPHRASE:?BACKUP_ENCRYPTION_PASSPHRASE is required to decrypt .enc backups}"
  WORK_FILE="$(mktemp)"
  trap 'rm -f "$WORK_FILE"' EXIT
  openssl enc -d -aes-256-cbc -pbkdf2 -in "$DUMP_FILE" -out "$WORK_FILE" -pass env:BACKUP_ENCRYPTION_PASSPHRASE
fi

echo "[Restore] Restoring into '$TARGET_DB'..."
docker exec -i "$CONTAINER" pg_restore -U "$PG_USER" -d "$TARGET_DB" --clean --if-exists --no-owner --no-acl < "$WORK_FILE"
echo "[Restore] Completed successfully into '$TARGET_DB'."
