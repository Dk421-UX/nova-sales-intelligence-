-- Stage 5.7: Unified AI Intelligence & Business Analytics — Organization Intelligence Configuration
-- Additive migration only. Preserves historical migrations 0001-0018 intact.
-- Table organization_ai_settings already enforces ENABLE + FORCE ROW LEVEL SECURITY and least-privilege grants.

ALTER TABLE organization_ai_settings
  ADD COLUMN IF NOT EXISTS intelligence_config_json JSONB NOT NULL DEFAULT '{}'::jsonb;
