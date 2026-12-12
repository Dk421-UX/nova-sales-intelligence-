#!/usr/bin/env sh
# VIYAAN CONNECT — Verified PostgreSQL Restore Script
# Usage: ./deploy/viyaan-connect/restore-postgres.sh <dump_file> <target_database>
set -eu

DUMP_FILE="${1:?Usage: restore-postgres.sh <dump_file> <target_database>}"
TARGET_DB="${2:?Target database name is required}"
CONTAINER="${PG_CONTAINER:-postgres}"
PG_USER="${POSTGRES_USER:-viyaan_migrator}"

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
