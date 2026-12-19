-- Migration 0039: Narrow SECURITY DEFINER Relationship Space Token Resolver
-- Additive PostgreSQL migration preserving historical migrations 0001-0038 untouched.
-- Allows unauthenticated public /api/r/:token resolution under FORCE ROW LEVEL SECURITY
-- by looking up ONLY the single matching ACTIVE SHA-256 token hash without weakening
-- tenant RLS on relationship_space_tokens, customer_relationship_spaces, or customers.
-- Mirrors the exact pattern established in 0018_stage56_webhook_resolver_fn.sql.

CREATE OR REPLACE FUNCTION public.resolve_relationship_token(
  p_token_hash TEXT
)
RETURNS TABLE (
  token_id TEXT,
  token_status TEXT,
  organization_id UUID,
  relationship_space_id TEXT,
  customer_id TEXT,
  space_status TEXT,
  requires_verification BOOLEAN,
  org_slug TEXT,
  org_name TEXT,
  customer_name TEXT,
  customer_city TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR length(trim(p_token_hash)) < 32 THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    t.id AS token_id,
    t.status AS token_status,
    t.organization_id,
    t.relationship_space_id,
    s.customer_id,
    s.status AS space_status,
    s.requires_verification,
    o.slug AS org_slug,
    o.display_name AS org_name,
    c.customer_name,
    c.city AS customer_city
  FROM public.relationship_space_tokens t
  JOIN public.customer_relationship_spaces s
    ON s.id = t.relationship_space_id
   AND s.organization_id = t.organization_id
  JOIN public.organizations o
    ON o.id = t.organization_id
  JOIN public.customers c
    ON c.id = s.customer_id
   AND c.organization_id = s.organization_id
  WHERE t.token_hash = p_token_hash
    AND t.status = 'ACTIVE'
    AND s.status = 'ACTIVE'
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_relationship_token(TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_relationship_token(TEXT) TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT EXECUTE ON FUNCTION public.resolve_relationship_token(TEXT) TO nova_worker;
  END IF;
END $$;
