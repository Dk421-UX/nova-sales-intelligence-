-- Stage 5.6: Narrow SECURITY DEFINER Webhook Tenant Resolver
-- Additive PostgreSQL migration only. Historical migrations 0001-0017 remain untouched.
-- Allows unauthenticated provider webhook callbacks (e.g. Meta WhatsApp, Email, SMS, Telegram)
-- to resolve ONLY the single matching provider configuration by verified sender_identifier or
-- provider_message_id WITHOUT weakening FORCE ROW LEVEL SECURITY on comm_provider_configs
-- or comm_execution_items. Callers MUST still verify cryptographic webhook signatures
-- before writing any tenant-scoped event.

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
