-- Migration 0050: OpenWA Self-Hosted Gateway Provider & Provider-Independent Campaign Platform
-- Strictly additive & reversible migration preserving historical migrations 0001-0049 untouched.
--
-- Purpose:
--   1. Allow `comm_provider_configs` to store `openwa_gateway` under isolated channel_type `WHATSAPP_OPENWA`
--      so a single tenant can hold BOTH Official Meta Cloud API (`WHATSAPP_OFFICIAL`) AND OpenWA Gateway
--      (`WHATSAPP_OPENWA`) simultaneously with AES-256-GCM encrypted secrets & existing FORCE RLS.
--   2. Allow `comm_distribution_batches` to track `WHATSAPP_OPENWA`, `campaign_type`, and `scheduled_for`.
--   3. Extend `public.resolve_comm_webhook_config` (SECURITY DEFINER, search_path = public, pg_temp)
--      to resolve tenant webhook configs via `comm_outbox_messages` and `comm_distribution_items`
--      in addition to `comm_provider_configs` and `comm_execution_items`.
--
-- Rollback Instructions (execute manually ONLY if rolling back before any WHATSAPP_OPENWA rows exist):
--   DELETE FROM public.comm_provider_configs WHERE channel_type = 'WHATSAPP_OPENWA' OR provider_name = 'openwa_gateway';
--   DELETE FROM public.comm_distribution_batches WHERE channel = 'WHATSAPP_OPENWA';
--   ALTER TABLE public.comm_distribution_batches DROP COLUMN IF EXISTS campaign_type, DROP COLUMN IF EXISTS scheduled_for;
--   ALTER TABLE public.comm_provider_configs DROP CONSTRAINT IF EXISTS comm_provider_configs_channel_type_check;
--   ALTER TABLE public.comm_provider_configs ADD CONSTRAINT comm_provider_configs_channel_type_check
--     CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT'));
--   ALTER TABLE public.comm_provider_configs DROP CONSTRAINT IF EXISTS comm_provider_configs_provider_name_check;
--   ALTER TABLE public.comm_provider_configs ADD CONSTRAINT comm_provider_configs_provider_name_check
--     CHECK (provider_name IN ('meta_whatsapp', 'configurable_email', 'india_dlt_sms', 'telegram_bot', 'mock_whatsapp', 'mock_email', 'mock_sms', 'mock_telegram'));
--   ALTER TABLE public.comm_distribution_batches DROP CONSTRAINT IF EXISTS comm_distribution_batches_channel_check;
--   ALTER TABLE public.comm_distribution_batches ADD CONSTRAINT comm_distribution_batches_channel_check
--     CHECK (channel IN ('WHATSAPP_MESSENGER', 'WHATSAPP_CLOUD_API', 'SMS', 'EMAIL'));

-- 1. Extend comm_provider_configs CHECK constraints for isolated WHATSAPP_OPENWA + openwa_gateway
DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.comm_provider_configs'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%WHATSAPP_OFFICIAL%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.comm_provider_configs DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.comm_provider_configs
    ADD CONSTRAINT comm_provider_configs_channel_type_check
    CHECK (channel_type IN ('WHATSAPP_OFFICIAL', 'WHATSAPP_OPENWA', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT'));
END $$;

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.comm_provider_configs'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%meta_whatsapp%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.comm_provider_configs DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.comm_provider_configs
    ADD CONSTRAINT comm_provider_configs_provider_name_check
    CHECK (
      provider_name IN (
        'meta_whatsapp',
        'openwa_gateway',
        'configurable_email',
        'india_dlt_sms',
        'telegram_bot',
        'mock_whatsapp',
        'mock_email',
        'mock_sms',
        'mock_telegram'
      )
    );
END $$;

-- 2. Extend comm_distribution_batches for WHATSAPP_OPENWA, campaign_type, and scheduled_for
ALTER TABLE IF EXISTS public.comm_distribution_batches
  ADD COLUMN IF NOT EXISTS campaign_type TEXT,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ;

DO $$
DECLARE
  v_con TEXT;
BEGIN
  SELECT conname INTO v_con
    FROM pg_constraint
   WHERE conrelid = 'public.comm_distribution_batches'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%WHATSAPP_CLOUD_API%'
   LIMIT 1;
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.comm_distribution_batches DROP CONSTRAINT %I', v_con);
  END IF;
  ALTER TABLE public.comm_distribution_batches
    ADD CONSTRAINT comm_distribution_batches_channel_check
    CHECK (channel IN ('WHATSAPP_MESSENGER', 'WHATSAPP_CLOUD_API', 'WHATSAPP_OPENWA', 'SMS', 'EMAIL'));
END $$;

CREATE INDEX IF NOT EXISTS idx_pg_com_provider_msg_id
  ON public.comm_outbox_messages (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pg_cdi_provider_msg_id
  ON public.comm_distribution_items (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- 3. Extend resolve_comm_webhook_config to resolve tenant via outbox & distribution items as well
CREATE OR REPLACE FUNCTION public.resolve_comm_webhook_config(
  p_provider_name TEXT,
  p_sender_identifier TEXT,
  p_provider_message_id TEXT
)
RETURNS TABLE (
  id TEXT,
  organization_id UUID,
  channel_type TEXT,
  provider_name TEXT,
  display_label TEXT,
  is_enabled BOOLEAN,
  sender_identifier TEXT,
  sender_verified BOOLEAN,
  business_account_id TEXT,
  api_version TEXT,
  endpoint_url TEXT,
  encrypted_secret TEXT,
  secret_key_id TEXT,
  encrypted_webhook_secret TEXT,
  webhook_secret_key_id TEXT,
  rate_limit_per_minute INTEGER,
  metadata_json JSONB
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- 1. Direct sender_identifier match (Meta phone_number_id or OpenWA sessionId)
  IF p_sender_identifier IS NOT NULL AND length(trim(p_sender_identifier)) > 0 THEN
    RETURN QUERY
    SELECT
      pc.id, pc.organization_id, pc.channel_type, pc.provider_name, pc.display_label, pc.is_enabled,
      pc.sender_identifier, pc.sender_verified, pc.business_account_id, pc.api_version, pc.endpoint_url,
      pc.encrypted_secret, pc.secret_key_id, pc.encrypted_webhook_secret, pc.webhook_secret_key_id,
      pc.rate_limit_per_minute, pc.metadata_json
    FROM public.comm_provider_configs pc
    WHERE pc.provider_name = p_provider_name
      AND pc.sender_identifier = p_sender_identifier
    LIMIT 1;
    IF FOUND THEN
      RETURN;
    END IF;
  END IF;

  -- 2. Legacy execution item match by provider_message_id
  IF p_provider_message_id IS NOT NULL AND length(trim(p_provider_message_id)) > 0 THEN
    RETURN QUERY
    SELECT
      pc.id, pc.organization_id, pc.channel_type, pc.provider_name, pc.display_label, pc.is_enabled,
      pc.sender_identifier, pc.sender_verified, pc.business_account_id, pc.api_version, pc.endpoint_url,
      pc.encrypted_secret, pc.secret_key_id, pc.encrypted_webhook_secret, pc.webhook_secret_key_id,
      pc.rate_limit_per_minute, pc.metadata_json
    FROM public.comm_execution_items i
    JOIN public.comm_provider_configs pc
      ON pc.organization_id = i.organization_id
     AND pc.channel_type = i.channel_type
    WHERE i.provider_message_id = p_provider_message_id
      AND pc.provider_name = p_provider_name
    LIMIT 1;
    IF FOUND THEN
      RETURN;
    END IF;

    -- 3. Durable outbox match by provider_message_id
    RETURN QUERY
    SELECT
      pc.id, pc.organization_id, pc.channel_type, pc.provider_name, pc.display_label, pc.is_enabled,
      pc.sender_identifier, pc.sender_verified, pc.business_account_id, pc.api_version, pc.endpoint_url,
      pc.encrypted_secret, pc.secret_key_id, pc.encrypted_webhook_secret, pc.webhook_secret_key_id,
      pc.rate_limit_per_minute, pc.metadata_json
    FROM public.comm_outbox_messages m
    JOIN public.comm_provider_configs pc
      ON pc.organization_id = m.organization_id
     AND pc.provider_name = p_provider_name
    WHERE m.provider_message_id = p_provider_message_id
    LIMIT 1;
    IF FOUND THEN
      RETURN;
    END IF;

    -- 4. Distribution item match by provider_message_id
    RETURN QUERY
    SELECT
      pc.id, pc.organization_id, pc.channel_type, pc.provider_name, pc.display_label, pc.is_enabled,
      pc.sender_identifier, pc.sender_verified, pc.business_account_id, pc.api_version, pc.endpoint_url,
      pc.encrypted_secret, pc.secret_key_id, pc.encrypted_webhook_secret, pc.webhook_secret_key_id,
      pc.rate_limit_per_minute, pc.metadata_json
    FROM public.comm_distribution_items di
    JOIN public.comm_provider_configs pc
      ON pc.organization_id = di.organization_id
     AND pc.provider_name = p_provider_name
    WHERE di.provider_message_id = p_provider_message_id
    LIMIT 1;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_comm_webhook_config(TEXT, TEXT, TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_comm_webhook_config(TEXT, TEXT, TEXT) TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_comm_webhook_config(TEXT, TEXT, TEXT) TO nova_worker;
  END IF;
END $$;
