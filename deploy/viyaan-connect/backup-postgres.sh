#!/usr/bin/env sh
# VIYAAN CONNECT — Automated PostgreSQL Backup Script (Compressed + Optional AES-256 Encryption)
# Usage: BACKUP_ENCRYPTION_PASSPHRASE="..." ./deploy/viyaan-connect/backup-postgres.sh
set -eu

BACKUP_DIR="${BACKUP_DIR:-./deploy/viyaan-connect/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
CONTAINER="${PG_CONTAINER:-postgres}"
PG_USER="${POSTGRES_USER:-viyaan_migrator}"
PG_DB="${POSTGRES_DB:-viyaan_prod}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

mkdir -p "$BACKUP_DIR"
OUT_FILE="$BACKUP_DIR/${PG_DB}_${STAMP}.dump"

if [ "${BACKUP_REQUIRE_ENCRYPTION:-false}" = "true" ] && [ -z "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]; then
  echo "[Backup] Refusing unencrypted backup because BACKUP_REQUIRE_ENCRYPTION=true." >&2
  exit 2
fi

echo "[Backup] Dumping PostgreSQL database '$PG_DB'..."
docker exec "$CONTAINER" pg_dump -U "$PG_USER" -d "$PG_DB" -Fc --no-owner --no-acl > "$OUT_FILE"

if [ -n "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]; then
  openssl enc -aes-256-cbc -pbkdf2 -salt -in "$OUT_FILE" -out "${OUT_FILE}.enc" -pass env:BACKUP_ENCRYPTION_PASSPHRASE
  rm -f "$OUT_FILE"
  OUT_FILE="${OUT_FILE}.enc"
  echo "[Backup] Encrypted backup created: $OUT_FILE"
else
  echo "[Backup] Unencrypted custom-format backup created: $OUT_FILE"
fi

find "$BACKUP_DIR" -type f -name "${PG_DB}_*.dump*" -mtime +"$RETENTION_DAYS" -delete
echo "[Backup] Retention cleanup complete (kept last ${RETENTION_DAYS} days)."
