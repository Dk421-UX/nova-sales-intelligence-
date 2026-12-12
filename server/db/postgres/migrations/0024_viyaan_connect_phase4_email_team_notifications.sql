-- VIYAAN CONNECT Phase 4 — Internal Team Messaging, Unified Notifications & Transactional Email Logs
-- Additive migration preserving 0001-0023 checksums and enforcing FORCE ROW LEVEL SECURITY.

CREATE TABLE IF NOT EXISTS connect_team_channels (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    channel_type TEXT NOT NULL DEFAULT 'TEAM_CHANNEL' CHECK (channel_type IN ('TEAM_CHANNEL', 'DIRECT_MESSAGE')),
    name TEXT NOT NULL,
    team_id TEXT REFERENCES connect_teams(id) ON DELETE SET NULL,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_connect_team_channels_org
    ON connect_team_channels (organization_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS connect_team_channel_members (
    channel_id TEXT NOT NULL REFERENCES connect_team_channels(id) ON DELETE CASCADE,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'MEMBER',
    last_read_at TIMESTAMPTZ,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (channel_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_connect_team_channel_members_user
    ON connect_team_channel_members (organization_id, user_id);

CREATE TABLE IF NOT EXISTS connect_team_messages (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES connect_team_channels(id) ON DELETE CASCADE,
    sender_user_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    body_text TEXT NOT NULL,
    edited_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_connect_team_messages_channel
    ON connect_team_messages (organization_id, channel_id, created_at ASC);

CREATE TABLE IF NOT EXISTS connect_notifications (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    recipient_type TEXT NOT NULL CHECK (recipient_type IN ('STAFF', 'CUSTOMER')),
    recipient_id TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'IN_APP' CHECK (channel IN ('IN_APP', 'EMAIL', 'PUSH')),
    category TEXT NOT NULL DEFAULT 'GENERAL',
    title TEXT NOT NULL,
    body_text TEXT NOT NULL,
    action_url TEXT,
    dedupe_key TEXT,
    status TEXT NOT NULL DEFAULT 'DELIVERED' CHECK (status IN ('QUEUED', 'DELIVERED', 'READ', 'FAILED', 'DISMISSED')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    expires_at TIMESTAMPTZ,
    read_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_connect_notifications_dedupe
    ON connect_notifications (organization_id, recipient_id, dedupe_key)
    WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_connect_notifications_recipient
    ON connect_notifications (organization_id, recipient_type, recipient_id, created_at DESC);

CREATE TABLE IF NOT EXISTS connect_notification_preferences (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('STAFF', 'CUSTOMER')),
    subject_id TEXT NOT NULL,
    in_app_enabled BOOLEAN NOT NULL DEFAULT true,
    email_enabled BOOLEAN NOT NULL DEFAULT true,
    push_enabled BOOLEAN NOT NULL DEFAULT false,
    muted_categories_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (organization_id, subject_type, subject_id)
);

CREATE TABLE IF NOT EXISTS connect_email_logs (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    template_key TEXT NOT NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('QUEUED', 'SENT', 'FAILED', 'SKIPPED_NO_SMTP', 'BLOCKED_CONSENT')),
    provider_message_id TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_connect_email_logs_org
    ON connect_email_logs (organization_id, created_at DESC);

-- Enable & Force Row-Level Security on all Phase 4 tables
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'connect_team_channels',
        'connect_team_channel_members',
        'connect_team_messages',
        'connect_notifications',
        'connect_notification_preferences',
        'connect_email_logs'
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
            connect_team_channels,
            connect_team_channel_members,
            connect_team_messages,
            connect_notifications,
            connect_notification_preferences,
            connect_email_logs
        TO nova_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
            connect_team_channels,
            connect_team_channel_members,
            connect_team_messages,
            connect_notifications,
            connect_notification_preferences,
            connect_email_logs
        TO nova_worker;
    END IF;
END $$;
