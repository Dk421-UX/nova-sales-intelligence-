#!/usr/bin/env bash
# VIYAAN AI — Controlled Restore Verification Script (Separate Test Database Only)
# Verifies backup integrity without touching any production database or storage.
set -euo pipefail

BACKUP_DIR="${1:?Usage: restore-verify-postgres.sh <path-to-timestamped-backup-dir>}"
PG_CONTAINER="${PG_CONTAINER:-viyaan-postgres}"
POSTGRES_USER="${POSTGRES_USER:-viyaan_migrator}"
VERIFY_DB="viyaan_restore_verify_$(date -u +%s)"

if [ ! -f "${BACKUP_DIR}/SHA256SUMS.txt" ] || [ ! -f "${BACKUP_DIR}/postgres.dump" ]; then
  echo "[RestoreVerify] ERROR: Missing SHA256SUMS.txt or postgres.dump in ${BACKUP_DIR}"
  exit 1
fi

echo "[RestoreVerify] Step 1: Verifying SHA-256 checksums..."
(cd "${BACKUP_DIR}" && sha256sum -c SHA256SUMS.txt)

echo "[RestoreVerify] Step 2: Creating isolated verification database ${VERIFY_DB}..."
docker exec "${PG_CONTAINER}" createdb -U "${POSTGRES_USER}" "${VERIFY_DB}"

cleanup() {
  echo "[RestoreVerify] Cleaning up temporary verification database ${VERIFY_DB}..."
  docker exec "${PG_CONTAINER}" dropdb -U "${POSTGRES_USER}" --if-exists "${VERIFY_DB}" || true
}
trap cleanup EXIT

echo "[RestoreVerify] Step 3: Restoring dump into isolated database ${VERIFY_DB}..."
docker exec -i "${PG_CONTAINER}" pg_restore -U "${POSTGRES_USER}" -d "${VERIFY_DB}" --no-owner --no-privileges < "${BACKUP_DIR}/postgres.dump"

echo "[RestoreVerify] Step 4: Checking restored tables and RLS status..."
TABLE_COUNT="$(docker exec "${PG_CONTAINER}" psql -U "${POSTGRES_USER}" -d "${VERIFY_DB}" -tAc "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public';")"
RLS_COUNT="$(docker exec "${PG_CONTAINER}" psql -U "${POSTGRES_USER}" -d "${VERIFY_DB}" -tAc "SELECT COUNT(*) FROM pg_tables WHERE schemaname = 'public' AND rowsecurity = true;")"
echo "[RestoreVerify] Restored public tables: ${TABLE_COUNT} | Tables with RLS enabled: ${RLS_COUNT}"

if [ -f "${BACKUP_DIR}/private_object_storage.tar.gz" ]; then
  echo "[RestoreVerify] Step 5: Verifying private_object_storage archive integrity..."
  tar -tzf "${BACKUP_DIR}/private_object_storage.tar.gz" >/dev/null
  echo "[RestoreVerify] Storage archive verified cleanly."
fi

echo "[RestoreVerify] SUCCESS: Backup ${BACKUP_DIR} restored and verified in isolated database."
