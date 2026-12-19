-- Stage 4.3B: Company Profile Contact Fields, Private Logo Reference & First-Login Password Change
-- Additive migration only. Preserves 0001-0007 intact.

ALTER TABLE platform_users
    ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE organization_settings
    ADD COLUMN IF NOT EXISTS business_email TEXT,
    ADD COLUMN IF NOT EXISTS contact_phone TEXT,
    ADD COLUMN IF NOT EXISTS logo_storage_key TEXT;
