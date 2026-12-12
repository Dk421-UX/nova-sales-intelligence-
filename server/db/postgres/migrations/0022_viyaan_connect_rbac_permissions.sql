-- VIYAAN CONNECT Phase 2 — Additive RBAC Permissions Seed & Existing System Role Backfill
-- Preserves all historical migrations 0001-0021 checksums intact.

INSERT INTO permissions (key, description) VALUES
    ('connect:read', 'View Shared Business Inbox conversations, teams, and internal notes'),
    ('connect:reply', 'Send customer replies and update conversation statuses in Shared Inbox'),
    ('connect:assign', 'Assign conversations to agents or teams in Shared Inbox'),
    ('connect:manage', 'Configure VIYAAN CONNECT teams, routing rules, and inbox administration')
ON CONFLICT (key) DO NOTHING;

-- Backfill existing organization system roles cleanly and idempotently
INSERT INTO role_permissions (organization_id, role_id, permission_key)
SELECT r.organization_id, r.id, p.key
FROM organization_roles r
CROSS JOIN (
    VALUES
      ('OWNER', 'connect:read'),
      ('OWNER', 'connect:reply'),
      ('OWNER', 'connect:assign'),
      ('OWNER', 'connect:manage'),
      ('ADMIN', 'connect:read'),
      ('ADMIN', 'connect:reply'),
      ('ADMIN', 'connect:assign'),
      ('ADMIN', 'connect:manage'),
      ('INVENTORY_EDITOR', 'connect:read'),
      ('INVENTORY_EDITOR', 'connect:reply'),
      ('INVENTORY_EDITOR', 'connect:assign'),
      ('SALES', 'connect:read'),
      ('SALES', 'connect:reply'),
      ('SALES', 'connect:assign'),
      ('ANALYST', 'connect:read'),
      ('VIEWER', 'connect:read')
) AS p(role_key, key)
WHERE r.is_system = true AND r.key = p.role_key
ON CONFLICT (role_id, permission_key) DO NOTHING;
