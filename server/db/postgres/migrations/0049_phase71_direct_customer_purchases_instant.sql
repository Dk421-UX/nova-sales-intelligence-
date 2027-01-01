-- Migration 0049: Phase 7.1 — Direct Customer Purchase History Control & Instant Segment Updates
-- Strictly additive & reversible migration preserving historical migrations 0001-0048.
-- Dependency: Requires 0048_phase7_data_management.sql (and 0006/0041/0046).
-- Reversibility: All 3 additive columns and 2 partial indexes are non-destructive and can be rolled back cleanly.

-- 1. Operational Instant Updates source separation on business_updates
ALTER TABLE IF EXISTS public.business_updates
  ADD COLUMN IF NOT EXISTS update_source TEXT NOT NULL DEFAULT 'CAMPAIGN';

CREATE INDEX IF NOT EXISTS idx_pg_bupd_org_source
  ON public.business_updates (organization_id, update_source, created_at DESC)
  WHERE deleted_at IS NULL;

-- 2. Soft-delete / recoverable clear audit columns on customer_purchases
ALTER TABLE IF EXISTS public.customer_purchases
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT;

CREATE INDEX IF NOT EXISTS idx_pg_cust_purchases_org_deleted
  ON public.customer_purchases (organization_id, deleted_at)
  WHERE deleted_at IS NOT NULL;
