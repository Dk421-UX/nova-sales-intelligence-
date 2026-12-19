-- Stage 3.5: Organization identity, user memberships, RBAC permissions, and tenant-context foundation.
-- Additive migration only. Does not modify 0001 or create domain/business tables.

CREATE TABLE IF NOT EXISTS platform_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    auth_subject TEXT NOT NULL UNIQUE,
    email TEXT,
    display_name TEXT,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT platform_users_auth_subject_nonempty CHECK (length(btrim(auth_subject)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_platform_users_email_lower
    ON platform_users (LOWER(email))
    WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS organizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT organizations_slug_format CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$'),
    CONSTRAINT organizations_display_name_nonempty CHECK (length(btrim(display_name)) > 0),
    CONSTRAINT organizations_status_valid CHECK (status IN ('ACTIVE', 'SUSPENDED', 'ARCHIVED'))
);

CREATE INDEX IF NOT EXISTS idx_organizations_status
    ON organizations (status);

CREATE TABLE IF NOT EXISTS organization_settings (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    branding JSONB NOT NULL DEFAULT '{}'::jsonb,
    public_catalog_enabled BOOLEAN NOT NULL DEFAULT false,
    locale TEXT NOT NULL DEFAULT 'en-IN',
    timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT organization_settings_branding_object CHECK (jsonb_typeof(branding) = 'object'),
    CONSTRAINT organization_settings_locale_nonempty CHECK (length(btrim(locale)) > 0),
    CONSTRAINT organization_settings_timezone_nonempty CHECK (length(btrim(timezone)) > 0)
);

CREATE TABLE IF NOT EXISTS organization_memberships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL REFERENCES platform_users(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    invited_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    joined_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT organization_memberships_org_user_unique UNIQUE (organization_id, user_id),
    CONSTRAINT organization_memberships_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT organization_memberships_status_valid CHECK (status IN ('INVITED', 'ACTIVE', 'SUSPENDED', 'REVOKED')),
    CONSTRAINT organization_memberships_version_positive CHECK (version >= 1),
    CONSTRAINT organization_memberships_revoked_timestamp CHECK (
        (status = 'REVOKED' AND revoked_at IS NOT NULL) OR
        (status <> 'REVOKED')
    )
);

CREATE INDEX IF NOT EXISTS idx_org_memberships_user_status
    ON organization_memberships (user_id, status, organization_id);

CREATE INDEX IF NOT EXISTS idx_org_memberships_org_status
    ON organization_memberships (organization_id, status);

CREATE INDEX IF NOT EXISTS idx_org_memberships_active
    ON organization_memberships (organization_id, user_id)
    WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS permissions (
    key TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT permissions_key_format CHECK (key ~ '^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$')
);

CREATE TABLE IF NOT EXISTS organization_roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    is_system BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT organization_roles_org_key_unique UNIQUE (organization_id, key),
    CONSTRAINT organization_roles_org_id_unique UNIQUE (organization_id, id),
    CONSTRAINT organization_roles_key_format CHECK (key ~ '^[A-Z][A-Z0-9_]{1,49}$'),
    CONSTRAINT organization_roles_display_name_nonempty CHECK (length(btrim(display_name)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_org_roles_org_key
    ON organization_roles (organization_id, key);

CREATE TABLE IF NOT EXISTS role_permissions (
    organization_id UUID NOT NULL,
    role_id UUID NOT NULL,
    permission_key TEXT NOT NULL REFERENCES permissions(key) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (role_id, permission_key),
    CONSTRAINT role_permissions_org_role_fk
        FOREIGN KEY (organization_id, role_id)
        REFERENCES organization_roles(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_role_permissions_org_role
    ON role_permissions (organization_id, role_id);

CREATE TABLE IF NOT EXISTS membership_roles (
    organization_id UUID NOT NULL,
    membership_id UUID NOT NULL,
    role_id UUID NOT NULL,
    assigned_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (membership_id, role_id),
    CONSTRAINT membership_roles_org_membership_fk
        FOREIGN KEY (organization_id, membership_id)
        REFERENCES organization_memberships(organization_id, id)
        ON DELETE CASCADE,
    CONSTRAINT membership_roles_org_role_fk
        FOREIGN KEY (organization_id, role_id)
        REFERENCES organization_roles(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_membership_roles_org_membership
    ON membership_roles (organization_id, membership_id);

CREATE INDEX IF NOT EXISTS idx_membership_roles_role
    ON membership_roles (role_id);

INSERT INTO permissions (key, description) VALUES
    ('org:read', 'View organization profile, settings, and workspace metadata'),
    ('org:manage', 'Update organization settings, lifecycle state, and workspace configuration'),
    ('members:read', 'View organization memberships and member role assignments'),
    ('members:manage', 'Invite, activate, suspend, revoke, and manage organization memberships'),
    ('roles:read', 'View organization roles and permission mappings'),
    ('roles:manage', 'Create organization roles and assign or remove role permissions'),
    ('projects:read', 'View organization real-estate projects, layouts, and health metrics'),
    ('projects:write', 'Create, update, configure, and publish organization projects and layouts'),
    ('properties:read', 'View organization inventory, units, and draft property states'),
    ('properties:write', 'Create, update, stage, and archive organization properties'),
    ('imports:apply', 'Upload, preview, and apply bulk Excel/document inventory imports'),
    ('drafts:publish', 'Publish or discard staged inventory and layout draft changes'),
    ('audit:read', 'View immutable organization audit trails and activity logs')
ON CONFLICT (key) DO NOTHING;
