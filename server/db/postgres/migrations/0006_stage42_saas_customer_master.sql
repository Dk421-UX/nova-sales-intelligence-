-- Stage 4.2: SaaS Individual Identity, Organization Onboarding, Invitations,
-- Universal Data Understanding Relationships, Customer Master & Purchase Intelligence.
-- Additive migration only. Preserves 0001-0005 intact.

-- 1. Extend platform_users with global individual credentials & verification lifecycle
ALTER TABLE platform_users
    ADD COLUMN IF NOT EXISTS username TEXT,
    ADD COLUMN IF NOT EXISTS password_hash TEXT,
    ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS email_verification_token_hash TEXT,
    ADD COLUMN IF NOT EXISTS email_verification_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS password_reset_token_hash TEXT,
    ADD COLUMN IF NOT EXISTS password_reset_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_users_username_lower
    ON platform_users (LOWER(username))
    WHERE username IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_platform_users_reset_token
    ON platform_users (password_reset_token_hash)
    WHERE password_reset_token_hash IS NOT NULL;

-- 2. Extend organization_settings with Layer B business & module config
ALTER TABLE organization_settings
    ADD COLUMN IF NOT EXISTS business_category TEXT NOT NULL DEFAULT 'real_estate',
    ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'India',
    ADD COLUMN IF NOT EXISTS enabled_modules JSONB NOT NULL DEFAULT '["ingestion","data_intelligence","customers","purchases","projects","inventory","analytics","ai","team","settings"]'::jsonb,
    ADD COLUMN IF NOT EXISTS custom_config JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 3. Extend imports with dynamic inferred schema metadata
ALTER TABLE imports
    ADD COLUMN IF NOT EXISTS inferred_schema JSONB,
    ADD COLUMN IF NOT EXISTS unmapped_columns_count INTEGER NOT NULL DEFAULT 0;

-- 4. Expiring & revocable organization invitations
CREATE TABLE IF NOT EXISTS organization_invitations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role_keys TEXT[] NOT NULL DEFAULT ARRAY['VIEWER']::text[],
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED')),
    invited_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    accepted_by UUID REFERENCES platform_users(id) ON DELETE SET NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    accepted_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT organization_invitations_email_nonempty CHECK (length(btrim(email)) > 2)
);

CREATE INDEX IF NOT EXISTS idx_pg_org_invitations_org_status
    ON organization_invitations (organization_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_org_invitations_email_lower
    ON organization_invitations (LOWER(email), status);

-- 5. Cross-dataset relationship suggestions (Universal Data Understanding)
CREATE TABLE IF NOT EXISTS dataset_relationships (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source_import_id TEXT NOT NULL,
    target_import_id TEXT,
    source_category TEXT NOT NULL,
    target_category TEXT NOT NULL,
    relationship_type TEXT NOT NULL,
    source_column TEXT NOT NULL,
    target_column TEXT NOT NULL,
    confidence DOUBLE PRECISION NOT NULL,
    evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'SUGGESTED' CHECK (status IN ('SUGGESTED', 'CONFIRMED', 'DISMISSED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_dataset_relationships_org_src
    ON dataset_relationships (organization_id, source_import_id, status);

-- 6. Customer Master (Organization-scoped; zero cross-tenant identity leakage or auto-merging)
CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    external_customer_code TEXT,
    customer_name TEXT NOT NULL,
    first_name TEXT,
    last_name TEXT,
    address TEXT,
    city TEXT,
    state TEXT,
    country TEXT,
    customer_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (customer_status IN ('ACTIVE', 'PROSPECT', 'INACTIVE', 'ARCHIVED')),
    verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (verification_status IN ('UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'DISPUTED')),
    notes TEXT,
    source_import_id TEXT,
    source_row_index INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT customers_org_id_unique UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_name
    ON customers (organization_id, LOWER(customer_name));

CREATE INDEX IF NOT EXISTS idx_pg_customers_org_code
    ON customers (organization_id, external_customer_code)
    WHERE external_customer_code IS NOT NULL;

-- 7. Customer Contacts (multiple phones/emails with raw + normalized preservation)
CREATE TABLE IF NOT EXISTS customer_contacts (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    customer_id TEXT NOT NULL,
    contact_type TEXT NOT NULL CHECK (contact_type IN ('PHONE', 'ALTERNATE_PHONE', 'EMAIL', 'ALTERNATE_EMAIL')),
    raw_value TEXT NOT NULL,
    normalized_value TEXT,
    is_primary BOOLEAN NOT NULL DEFAULT false,
    verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (verification_status IN ('UNVERIFIED', 'VERIFIED', 'INVALID')),
    source_import_id TEXT,
    source_row_index INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT customer_contacts_org_customer_fk
        FOREIGN KEY (organization_id, customer_id)
        REFERENCES customers(organization_id, id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pg_customer_contacts_org_cust
    ON customer_contacts (organization_id, customer_id);

CREATE INDEX IF NOT EXISTS idx_pg_customer_contacts_org_norm
    ON customer_contacts (organization_id, contact_type, normalized_value)
    WHERE normalized_value IS NOT NULL;

-- 8. Customer Purchases (transaction records separate from property availability/ownership)
CREATE TABLE IF NOT EXISTS customer_purchases (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL,
    customer_id TEXT NOT NULL,
    purchase_reference TEXT,
    project_id TEXT,
    project_name_raw TEXT,
    property_id TEXT,
    property_number_raw TEXT,
    purchase_date DATE,
    amount NUMERIC(15, 2),
    currency TEXT NOT NULL DEFAULT 'INR',
    transaction_status TEXT NOT NULL DEFAULT 'RECORDED' CHECK (transaction_status IN ('RECORDED', 'BOOKED', 'AGREEMENT_SIGNED', 'COMPLETED', 'CANCELLED', 'PENDING')),
    verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (verification_status IN ('UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'DISPUTED')),
    source_import_id TEXT,
    source_row_index INTEGER,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT customer_purchases_org_customer_fk
        FOREIGN KEY (organization_id, customer_id)
        REFERENCES customers(organization_id, id)
        ON DELETE RESTRICT,
    CONSTRAINT customer_purchases_org_project_fk
        FOREIGN KEY (organization_id, project_id)
        REFERENCES projects(organization_id, id)
        ON DELETE SET NULL,
    CONSTRAINT customer_purchases_org_property_fk
        FOREIGN KEY (organization_id, property_id)
        REFERENCES properties(organization_id, id)
        ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_customer_purchases_org_cust
    ON customer_purchases (organization_id, customer_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pg_customer_purchases_org_proj
    ON customer_purchases (organization_id, project_id);

-- 9. Source Provenance (traceability from normalized entities back to imports/rows/columns)
CREATE TABLE IF NOT EXISTS source_provenance (
    id TEXT PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    import_id TEXT,
    import_row_id TEXT,
    source_filename TEXT,
    source_row INTEGER,
    source_column TEXT,
    raw_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    normalized_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    transformation_notes JSONB NOT NULL DEFAULT '[]'::jsonb,
    manual_corrections JSONB NOT NULL DEFAULT '{}'::jsonb,
    verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_source_provenance_org_entity
    ON source_provenance (organization_id, entity_type, entity_id);

-- Grants to least-privilege application & worker roles
GRANT SELECT, INSERT, UPDATE, DELETE ON
    organization_invitations,
    dataset_relationships,
    customers,
    customer_contacts,
    customer_purchases,
    source_provenance
TO nova_app;

GRANT SELECT, INSERT, UPDATE ON
    dataset_relationships,
    customers,
    customer_contacts,
    customer_purchases,
    source_provenance
TO nova_worker;

-- Enable and FORCE RLS on all 6 new organization-owned tables
ALTER TABLE organization_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS organization_invitations_staff_or_token ON organization_invitations;
CREATE POLICY organization_invitations_staff_or_token ON organization_invitations
    FOR ALL
    USING (
        (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
        OR (
            current_setting('app.invitation_token_hash', true) IS NOT NULL
            AND length(current_setting('app.invitation_token_hash', true)) > 16
            AND token_hash = current_setting('app.invitation_token_hash', true)
        )
    )
    WITH CHECK (
        (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
        OR (
            current_setting('app.invitation_token_hash', true) IS NOT NULL
            AND length(current_setting('app.invitation_token_hash', true)) > 16
            AND token_hash = current_setting('app.invitation_token_hash', true)
        )
    );

ALTER TABLE dataset_relationships ENABLE ROW LEVEL SECURITY;
ALTER TABLE dataset_relationships FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dataset_relationships_staff_isolation ON dataset_relationships;
CREATE POLICY dataset_relationships_staff_isolation ON dataset_relationships
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customers_staff_isolation ON customers;
CREATE POLICY customers_staff_isolation ON customers
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

ALTER TABLE customer_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_contacts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_contacts_staff_isolation ON customer_contacts;
CREATE POLICY customer_contacts_staff_isolation ON customer_contacts
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

ALTER TABLE customer_purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_purchases FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_purchases_staff_isolation ON customer_purchases;
CREATE POLICY customer_purchases_staff_isolation ON customer_purchases
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());

ALTER TABLE source_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE source_provenance FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS source_provenance_staff_isolation ON source_provenance;
CREATE POLICY source_provenance_staff_isolation ON source_provenance
    FOR ALL
    USING (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id())
    WITH CHECK (app_current_tenant_mode() IN ('staff', 'system') AND organization_id = app_current_organization_id());
