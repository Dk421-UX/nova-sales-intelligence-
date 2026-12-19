-- Migration 0034: Phase 7 Complete Campaign Lifecycle, Archive, Safe Deletion & Recovery
-- Additive migration preserving historical migrations 0001-0033.
-- Supports Draft, Scheduled, Active, Paused, Completed, Archived, and safe-Deleted states
-- while strictly preserving sent messages, customer records, consents, and audit logs.

ALTER TABLE IF EXISTS campaign_studio_campaigns
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS deleted_reason TEXT,
  ADD COLUMN IF NOT EXISTS previous_status TEXT;

ALTER TABLE IF EXISTS comm_campaigns
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS deleted_reason TEXT,
  ADD COLUMN IF NOT EXISTS previous_status TEXT;

CREATE INDEX IF NOT EXISTS idx_csc_org_active_status
  ON campaign_studio_campaigns (organization_id, deleted_at, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_comm_camp_org_active_status
  ON comm_campaigns (organization_id, deleted_at, status, created_at DESC);
