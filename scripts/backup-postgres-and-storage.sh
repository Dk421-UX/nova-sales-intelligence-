#!/usr/bin/env bash
# VIYAAN AI — Production Backup Script (PostgreSQL + private_object_storage)
# Never modifies production data. Writes timestamped archive + SHA-256 manifest.
set -euo pipefail

BACKUP_ROOT="${BACKUP_ROOT:-./deploy/viyaan-connect/backups}"
PG_CONTAINER="${PG_CONTAINER:-viyaan-postgres}"
POSTGRES_DB="${POSTGRES_DB:-viyaan_prod}"
POSTGRES_USER="${POSTGRES_USER:-viyaan_migrator}"
STORAGE_DIR="${STORAGE_DIR:-./private_object_storage}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET_DIR="${BACKUP_ROOT}/${STAMP}"
mkdir -p "${TARGET_DIR}"

echo "[Backup] Starting PostgreSQL custom-format dump (${POSTGRES_DB})..."
if [ -n "${DATABASE_URL:-}" ] && command -v pg_dump >/dev/null 2>&1; then
  pg_dump --format=custom --no-owner --no-privileges --file="${TARGET_DIR}/postgres.dump" "${DATABASE_URL}"
else
  docker exec "${PG_CONTAINER}" pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" --format=custom --no-owner --no-privileges > "${TARGET_DIR}/postgres.dump"
fi

if [ -d "${STORAGE_DIR}" ]; then
  echo "[Backup] Archiving private object storage (${STORAGE_DIR})..."
  tar -czf "${TARGET_DIR}/private_object_storage.tar.gz" -C "$(dirname "${STORAGE_DIR}")" "$(basename "${STORAGE_DIR}")"
else
  echo "[Backup] Notice: ${STORAGE_DIR} not found; skipping storage archive."
fi

echo "[Backup] Generating SHA-256 verification manifest..."
(cd "${TARGET_DIR}" && sha256sum * > SHA256SUMS.txt)

echo "[Backup] Pruning backups older than ${RETENTION_DAYS} days..."
find "${BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d -mtime +"${RETENTION_DAYS}" -exec rm -rf {} +

echo "[Backup] Complete: ${TARGET_DIR}"
echo "[Backup] IMPORTANT: Verify recoverability regularly using scripts/restore-verify-postgres.sh"
