-- VIYAAN CONNECT Phase 2: Persistent Sessions, Unified Shared Business Inbox,
-- Teams, Conversations, Messages (PUBLIC vs INTERNAL_NOTE), Attachments & WebSocket Tickets
-- Additive migration only. Preserves historical migrations 0001-0020 intact.

CREATE TABLE IF NOT EXISTS public.staff_refresh_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  organization_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  user_agent_hint TEXT,
  ip_hash TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  replaced_by_session_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.revoked_access_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.connect_teams (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  sla_first_response_minutes INTEGER,
  sla_resolution_minutes INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(organization_id, slug)
);

CREATE TABLE IF NOT EXISTS public.connect_team_members (
  team_id TEXT NOT NULL REFERENCES public.connect_teams(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'MEMBER',
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, user_id)
);

CREATE TABLE IF NOT EXISTS public.connect_conversations (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  channel_type TEXT NOT NULL DEFAULT 'PORTAL_CHAT',
  subject TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN',
  priority TEXT NOT NULL DEFAULT 'NORMAL',
  assigned_team_id TEXT REFERENCES public.connect_teams(id) ON DELETE SET NULL,
  assigned_user_id TEXT,
  linked_campaign_id TEXT,
  linked_project_id TEXT,
  external_thread_ref TEXT,
  first_response_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  last_message_at TIMESTAMPTZ,
  last_message_preview TEXT,
  unread_staff_count INTEGER NOT NULL DEFAULT 0,
  unread_customer_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.connect_messages (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES public.connect_conversations(id) ON DELETE CASCADE,
  sender_type TEXT NOT NULL,
  sender_id TEXT,
  sender_name TEXT,
  visibility TEXT NOT NULL DEFAULT 'PUBLIC',
  channel_type TEXT NOT NULL DEFAULT 'PORTAL_CHAT',
  body_text TEXT NOT NULL,
  client_message_id TEXT,
  external_message_id TEXT,
  execution_item_id TEXT,
  delivery_state TEXT NOT NULL DEFAULT 'SENT',
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(organization_id, conversation_id, client_message_id)
);

CREATE TABLE IF NOT EXISTS public.connect_attachments (
  id TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES public.connect_messages(id) ON DELETE CASCADE,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256_hash TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  uploaded_by_type TEXT NOT NULL,
  uploaded_by_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pg_refresh_sessions_user ON public.staff_refresh_sessions (user_id, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_revoked_tokens_exp ON public.revoked_access_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_pg_connect_conv_inbox ON public.connect_conversations (organization_id, status, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_connect_conv_customer ON public.connect_conversations (organization_id, customer_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_connect_conv_assign ON public.connect_conversations (organization_id, assigned_user_id, assigned_team_id, status);
CREATE INDEX IF NOT EXISTS idx_pg_connect_msg_thread ON public.connect_messages (organization_id, conversation_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_pg_connect_msg_ext ON public.connect_messages (organization_id, external_message_id) WHERE external_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_connect_att_msg ON public.connect_attachments (organization_id, message_id);

-- Grant session/revocation tables to nova_app & nova_worker (auth tables are subject-scoped before tenant selection)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.staff_refresh_sessions TO nova_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.revoked_access_tokens TO nova_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.staff_refresh_sessions TO nova_worker;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.revoked_access_tokens TO nova_worker;
  END IF;
END $$;

-- Enforce strict tenant-level FORCE ROW LEVEL SECURITY on all VIYAAN CONNECT domain tables
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'connect_teams',
    'connect_team_members',
    'connect_conversations',
    'connect_messages',
    'connect_attachments'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I
       USING (organization_id = app_current_organization_id())
       WITH CHECK (organization_id = app_current_organization_id());',
      tbl
    );
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO nova_app;', tbl);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nova_worker') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO nova_worker;', tbl);
    END IF;
  END LOOP;
END $$;
