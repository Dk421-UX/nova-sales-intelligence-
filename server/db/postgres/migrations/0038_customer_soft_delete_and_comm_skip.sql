-- Migration 0038: Safe Customer Soft-Deletion, Assigned Employee & Distribution Batch Skip/Pause
-- Additive migration preserving historical migrations 0001-0037.

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS delete_reason TEXT,
  ADD COLUMN IF NOT EXISTS assigned_to_user_id TEXT;

-- Safely widen customers.customer_status CHECK constraint to allow 'DELETED'
DO $$
DECLARE
  con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'customers'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%customer_status%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE customers DROP CONSTRAINT %I', con_name);
  END IF;
  ALTER TABLE customers
    ADD CONSTRAINT customers_customer_status_check
    CHECK (customer_status IN ('ACTIVE', 'PROSPECT', 'INACTIVE', 'ARCHIVED', 'MERGED', 'DELETED'));
END $$;

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_deleted
  ON customers (organization_id, deleted_at)
  WHERE deleted_at IS NOT NULL;

ALTER TABLE comm_distribution_batches
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;

ALTER TABLE comm_distribution_items
  ADD COLUMN IF NOT EXISTS skipped_at TIMESTAMPTZ;

-- Widen comm_distribution_items.status CHECK constraint to allow 'SKIPPED'
DO $$
DECLARE
  con_name TEXT;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  WHERE t.relname = 'comm_distribution_items'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%MANUALLY_CONFIRMED_SENT%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE comm_distribution_items DROP CONSTRAINT %I', con_name);
  END IF;
  ALTER TABLE comm_distribution_items
    ADD CONSTRAINT comm_distribution_items_status_check
    CHECK (
      status IN (
        'ELIGIBLE',
        'EXCLUDED',
        'QUEUED',
        'PROCESSING',
        'MANUAL_COMPOSER_OPENED',
        'MANUALLY_CONFIRMED_SENT',
        'PROVIDER_ACCEPTED',
        'SENT',
        'DELIVERED',
        'READ',
        'SKIPPED',
        'FAILED',
        'SUPPRESSED',
        'CANCELLED'
      )
    );
END $$;
