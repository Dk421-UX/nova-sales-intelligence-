# VIYAAN CONNECT — Database & Multi-Tenant RLS Design

**Phase:** Phase 1 — Database Design  
**Authoritative Database:** Single **PostgreSQL 16** database (preserving full compatibility with existing migrations `0001–0020`, plus matching local SQLite additive migrations `027+` for zero-Docker local dev/test).  
**Zero Duplicate Customer Stores:** Every conversation, portal session, attachment, and consent record references the existing `public.customers(id)` and `public.organizations(id)` tables directly.

---

## 1. Entity Relationship Diagram

```mermaid
erDiagram
  organizations ||--o{ customers : owns
  organizations ||--o{ connect_teams : defines
  organizations ||--o{ connect_conversations : isolates
  customers ||--o{ connect_conversations : participates_in
  connect_teams ||--o{ connect_conversations : queues
  connect_conversations ||--o{ connect_messages : contains
  connect_messages ||--o{ connect_attachments : attaches
  customers ||--o{ portal_auth_tokens : authenticates_via
  customers ||--o{ portal_sessions : holds
  organizations ||--o{ connect_internal_channels : hosts
  connect_internal_channels ||--o{ connect_internal_messages : contains
  organizations ||--o{ connect_notifications : delivers
  organizations ||--o{ connect_workflows : automates
```

---

## 2. Proposed Additive Migration Plan (`0021_viyaan_connect_core.sql` + SQLite `027`)

All historical migrations (`0001–0020`) remain strictly untouched.

### 2.1 Shared Inbox & Customer Messaging Tables
- **`connect_teams`**
  - `id TEXT PRIMARY KEY`, `organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE`, `name TEXT NOT NULL`, `slug TEXT NOT NULL`, `sla_first_response_minutes INTEGER`, `sla_resolution_minutes INTEGER`, `created_at TIMESTAMPTZ`, `UNIQUE(organization_id, slug)`.
- **`connect_team_members`**
  - `team_id TEXT NOT NULL REFERENCES connect_teams(id) ON DELETE CASCADE`, `organization_id UUID NOT NULL`, `user_id UUID NOT NULL`, `role TEXT NOT NULL DEFAULT 'MEMBER'`, `PRIMARY KEY(team_id, user_id)`.
- **`connect_conversations`**
  - `id TEXT PRIMARY KEY`, `organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE`, `customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT`, `channel_type TEXT NOT NULL` (`PORTAL_CHAT | EMAIL_SMTP | WHATSAPP_OFFICIAL | SMS_DLT | TELEGRAM_BOT`), `subject TEXT`, `status TEXT NOT NULL DEFAULT 'OPEN'` (`OPEN | PENDING_CUSTOMER | SNOOZED | RESOLVED`), `priority TEXT NOT NULL DEFAULT 'NORMAL'` (`LOW | NORMAL | HIGH | URGENT`), `assigned_team_id TEXT REFERENCES connect_teams(id) ON DELETE SET NULL`, `assigned_user_id UUID`, `linked_campaign_id TEXT`, `linked_project_id TEXT`, `external_thread_ref TEXT` (Email `Message-ID` root / WhatsApp thread key), `first_response_at TIMESTAMPTZ`, `resolved_at TIMESTAMPTZ`, `last_message_at TIMESTAMPTZ`, `unread_staff_count INTEGER NOT NULL DEFAULT 0`, `unread_customer_count INTEGER NOT NULL DEFAULT 0`, `created_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`.
- **`connect_messages`**
  - `id TEXT PRIMARY KEY`, `organization_id UUID NOT NULL`, `conversation_id TEXT NOT NULL REFERENCES connect_conversations(id) ON DELETE CASCADE`, `sender_type TEXT NOT NULL` (`CUSTOMER | STAFF | SYSTEM`), `sender_id TEXT`, `visibility TEXT NOT NULL DEFAULT 'PUBLIC'` (`PUBLIC | INTERNAL_NOTE`), `channel_type TEXT NOT NULL`, `body_text TEXT NOT NULL`, `body_html_sanitized TEXT`, `client_message_id TEXT` (idempotency), `external_message_id TEXT` (Email `Message-ID` / provider ID), `delivery_state TEXT NOT NULL DEFAULT 'SENT'` (`QUEUED | SUBMITTED | SENT | DELIVERED | READ | FAILED | UNKNOWN`), `execution_item_id TEXT` (links seamlessly to Stage 5.6 `comm_execution_items`), `metadata_json JSONB NOT NULL DEFAULT '{}'`, `created_at TIMESTAMPTZ`, `UNIQUE(organization_id, conversation_id, client_message_id)`.
- **`connect_attachments`**
  - `id TEXT PRIMARY KEY`, `organization_id UUID NOT NULL`, `message_id TEXT NOT NULL REFERENCES connect_messages(id) ON DELETE CASCADE`, `original_filename TEXT NOT NULL`, `mime_type TEXT NOT NULL`, `byte_size INTEGER NOT NULL`, `sha256_hash TEXT NOT NULL`, `storage_key TEXT NOT NULL`, `uploaded_by_type TEXT NOT NULL`, `uploaded_by_id TEXT`, `created_at TIMESTAMPTZ`.

### 2.2 Customer Portal Authentication & Persistent Revocable Sessions
- **`portal_auth_tokens`**
  - `id TEXT PRIMARY KEY`, `organization_id UUID NOT NULL`, `customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE`, `token_hash TEXT NOT NULL UNIQUE`, `delivery_channel TEXT NOT NULL`, `attempt_count INTEGER NOT NULL DEFAULT 0`, `expires_at TIMESTAMPTZ NOT NULL`, `consumed_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`.
- **`portal_sessions`** & **`staff_refresh_sessions`**
  - `id TEXT PRIMARY KEY`, `organization_id UUID NOT NULL`, `subject_id TEXT NOT NULL`, `refresh_token_hash TEXT NOT NULL UNIQUE`, `user_agent_hint TEXT`, `ip_hash TEXT`, `expires_at TIMESTAMPTZ NOT NULL`, `revoked_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`.
  - Solves the in-memory JWT revocation gap identified in Phase 1 Security Audit!

### 2.3 Internal Team Messaging, Notifications, Workflows & Retention
- **`connect_internal_channels`** (`id`, `organization_id`, `name`, `channel_kind` = `PUBLIC_STAFF | PRIVATE_STAFF | DIRECT_MESSAGE`, `created_by`, `archived_at`, `created_at`).
- **`connect_internal_members`** (`channel_id`, `organization_id`, `user_id`, `last_read_message_id`, `PRIMARY KEY(channel_id, user_id)`).
- **`connect_internal_messages`** (`id`, `organization_id`, `channel_id`, `sender_user_id`, `body_text`, `mentions_json`, `linked_entity_type`, `linked_entity_id`, `created_at`, `edited_at`).
- **`connect_notifications`** (`id`, `organization_id`, `recipient_type` = `STAFF | CUSTOMER`, `recipient_id`, `category`, `title`, `body`, `target_url`, `read_at`, `created_at`).
- **`connect_push_subscriptions`** (`id`, `organization_id`, `recipient_type`, `recipient_id`, `endpoint`, `p256dh_key`, `auth_key_encrypted`, `created_at`).
- **`connect_workflows`** & **`connect_workflow_runs`** (`id`, `organization_id`, `name`, `trigger_event`, `conditions_json`, `actions_json`, `is_enabled`, `max_depth`, `created_at`).
- **`connect_retention_policies`** (`organization_id PRIMARY KEY`, `message_retention_days`, `attachment_retention_days`, `auto_anonymize_archived_days`, `updated_by`, `updated_at`).

### 2.4 Additive Extensions to Existing Tables
- `customer_preferences`: add `preferred_language TEXT DEFAULT 'en'`, `quiet_hours_json JSONB DEFAULT '{}'`, `notification_frequency TEXT DEFAULT 'INSTANT'`.

---

## 3. Mandatory Indexes & PostgreSQL RLS Policy Pattern
- **Key Composite Indexes:**
  - `idx_pg_connect_conv_inbox (organization_id, status, last_message_at DESC)`
  - `idx_pg_connect_conv_customer (organization_id, customer_id, last_message_at DESC)`
  - `idx_pg_connect_msg_thread (organization_id, conversation_id, created_at ASC)`
  - `idx_pg_connect_notif_recip (organization_id, recipient_type, recipient_id, read_at, created_at DESC)`
- **PostgreSQL RLS (`FORCE ROW LEVEL SECURITY`) on EVERY new table:**
  - Standard tenant policy: `USING (organization_id = app_current_organization_id()) WITH CHECK (organization_id = app_current_organization_id())`.
  - Grants strictly to `nova_app` (`SELECT, INSERT, UPDATE, DELETE`) and `nova_worker` — **never** superuser or `BYPASSRLS`.
  - Portal Customer Isolation Guard: portal repository transactions set `SET LOCAL app.current_portal_customer_id = $customerId` AND application queries additionally enforce `WHERE organization_id = $1 AND customer_id = $2 AND visibility = 'PUBLIC'` (defense-in-depth).
