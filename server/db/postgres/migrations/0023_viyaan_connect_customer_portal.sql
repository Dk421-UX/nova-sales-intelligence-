-- VIYAAN CONNECT Phase 3 — Customer Portal Accounts, Refresh Sessions & Single-Use Auth Tokens
-- Additive migration preserving 0001-0022 checksums and enforcing FORCE ROW LEVEL SECURITY.

CREATE TABLE IF NOT EXISTS portal_customer_accounts (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    email_verified BOOLEAN NOT NULL DEFAULT false,
    is_active BOOLEAN NOT NULL DEFAULT true,
    notification_prefs_json JSONB NOT NULL DEFAULT '{"emailReplies":true,"portalAlerts":true,"campaignUpdates":false}'::jsonb,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT portal_customer_accounts_org_email_uq UNIQUE (organization_id, email),
    CONSTRAINT portal_customer_accounts_org_customer_uq UNIQUE (organization_id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_portal_customer_accounts_org_email
    ON portal_customer_accounts (organization_id, email);

CREATE TABLE IF NOT EXISTS portal_customer_sessions (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    portal_account_id TEXT NOT NULL REFERENCES portal_customer_accounts(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    user_agent_hint TEXT,
    ip_hash TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    replaced_by_session_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_customer_sessions_account
    ON portal_customer_sessions (organization_id, portal_account_id, revoked_at);

CREATE TABLE IF NOT EXISTS portal_auth_tokens (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    portal_account_id TEXT NOT NULL REFERENCES portal_customer_accounts(id) ON DELETE CASCADE,
    token_type TEXT NOT NULL CHECK (token_type IN ('EMAIL_VERIFY', 'PASSWORD_RESET')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_auth_tokens_account
    ON portal_auth_tokens (organization_id, portal_account_id, token_type);

-- Enable & Force Row-Level Security on all Phase 3 portal tables
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'portal_customer_accounts',
        'portal_customer_sessions',
        'portal_auth_tokens'
    ]
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_tenant_isolation', tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL USING (organization_id = app_current_organization_id()) WITH CHECK (organization_id = app_current_organization_id())',
            tbl || '_tenant_isolation',
            tbl
        );
    END LOOP;
END $$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
            portal_customer_accounts,
            portal_customer_sessions,
            portal_auth_tokens
        TO nova_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
            portal_customer_accounts,
            portal_customer_sessions,
            portal_auth_tokens
        TO nova_worker;
    END IF;
END $$;
