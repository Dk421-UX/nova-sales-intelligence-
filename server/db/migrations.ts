import crypto from 'crypto';
import { Database as DatabaseType } from 'better-sqlite3';
import { getDb } from './database.ts';

export function runMigrations(db: DatabaseType = getDb()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[];
  const appliedVersions = new Set(applied.map(a => a.version));

  // Migration 1: Initial schema
  if (!appliedVersions.has(1)) {
    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(1, '001_initial_canonical_schema', new Date().toISOString());
    console.log('[Migration] Applied: 001_initial_canonical_schema');
  }

  // Migration 3: Diya Garden Location to Thiruvallur, Clean Test Projects & Layout Status
  if (!appliedVersions.has(3)) {
    // 1. Correct Diya Gardens Location to Thiruvallur
    db.prepare(`
      UPDATE projects 
      SET location = 'Thiruvallur', city = 'Thiruvallur', updated_at = ?
      WHERE id = 'proj_nova_diya_gardens' OR slug = 'nova-diya-gardens'
    `).run(new Date().toISOString());

    // 2. Cleanly purge any test projects
    const testProj = db.prepare("SELECT id FROM projects WHERE slug = 'nova-test-no-layout' OR id = 'proj_test_no_layout'").get() as any;
    if (testProj) {
      db.prepare('DELETE FROM properties WHERE project_id = ?').run(testProj.id);
      db.prepare('DELETE FROM layouts WHERE project_id = ?').run(testProj.id);
      db.prepare('DELETE FROM project_versions WHERE project_id = ?').run(testProj.id);
      db.prepare('DELETE FROM project_media WHERE project_id = ?').run(testProj.id);
      db.prepare('DELETE FROM buildings WHERE project_id = ?').run(testProj.id);
      db.prepare('DELETE FROM imports WHERE detected_project_id = ?').run(testProj.id);
      db.prepare('DELETE FROM projects WHERE id = ?').run(testProj.id);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(3, '003_diya_garden_location_and_cleanup', new Date().toISOString());
    console.log('[Migration] Applied: 003_diya_garden_location_and_cleanup');
  }

  // Migration 4: Add status column to layouts table if not present
  if (!appliedVersions.has(4)) {
    try {
      const columns = db.prepare("PRAGMA table_info(layouts)").all() as any[];
      const hasStatus = columns.some(c => c.name === 'status');
      if (!hasStatus) {
        db.exec("ALTER TABLE layouts ADD COLUMN status TEXT DEFAULT 'PUBLISHED'");
        db.exec("UPDATE layouts SET status = 'PUBLISHED' WHERE is_active = 1");
        db.exec("UPDATE layouts SET status = 'ARCHIVED' WHERE is_active = 0");
      }
    } catch (e) {
      console.warn('[Migration 4 Warning]:', e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(4, '004_layout_lifecycle_status_column', new Date().toISOString());
    console.log('[Migration] Applied: 004_layout_lifecycle_status_column');
  }

  // Migration 5: Clean customer-facing display names (Preserving IDs and Slugs)
  if (!appliedVersions.has(5)) {
    try {
      db.prepare(`
        UPDATE projects SET name = 'Nova KNG Pudur', updated_at = ?
        WHERE id = 'proj_kng_pudur_opt3' OR slug = 'kng-pudur-option-03'
      `).run(new Date().toISOString());

      db.prepare(`
        UPDATE projects SET name = 'Nova Diya Gardens', updated_at = ?
        WHERE id = 'proj_nova_diya_gardens' OR slug = 'nova-diya-gardens'
      `).run(new Date().toISOString());

      db.prepare(`
        UPDATE projects SET name = 'Nova NCR', updated_at = ?
        WHERE id = 'proj_nova_ncr' OR slug = 'nova-ncr'
      `).run(new Date().toISOString());
    } catch (e) {
      console.warn('[Migration 5 Warning]:', e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(5, '005_clean_customer_project_names', new Date().toISOString());
    console.log('[Migration] Applied: 005_clean_customer_project_names');
  }

  // Migration 6: Rename Nova KNG Pudur to Nova Pinnacle & Update Nova City Location to Thiruvallur
  if (!appliedVersions.has(6)) {
    try {
      // 1. Rename KNG Pudur to Nova Pinnacle
      db.prepare(`
        UPDATE projects SET name = 'Nova Pinnacle', updated_at = ?
        WHERE id = 'proj_kng_pudur_opt3' OR slug = 'kng-pudur-option-03'
      `).run(new Date().toISOString());

      // 2. Correct Nova City location and city to Thiruvallur
      db.prepare(`
        UPDATE projects SET location = 'Thiruvallur', city = 'Thiruvallur', updated_at = ?
        WHERE id = 'proj_nova_city' OR slug = 'nova-city'
      `).run(new Date().toISOString());
    } catch (e) {
      console.warn('[Migration 6 Warning]:', e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(6, '006_rename_nova_pinnacle_and_nova_city_thiruvallur', new Date().toISOString());
    console.log('[Migration] Applied: 006_rename_nova_pinnacle_and_nova_city_thiruvallur');
  }

  // Migration 7: Multi-phase compound unique index for properties (project_id, property_number, section_or_phase)
  if (!appliedVersions.has(7)) {
    try {
      db.exec('DROP INDEX IF EXISTS idx_project_property_num_active');
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_project_property_num_active 
        ON properties(project_id, property_number, coalesce(section_or_phase, '')) 
        WHERE is_superseded = 0 AND is_archived = 0
      `);
    } catch (e) {
      console.warn('[Migration 7 Warning]:', e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(7, '007_multiphase_property_compound_unique_index', new Date().toISOString());
    console.log('[Migration] Applied: 007_multiphase_property_compound_unique_index');
  }

  // Migration 8: Update Nova Hi-Tech location from Coimbatore to Chennai
  if (!appliedVersions.has(8)) {
    try {
      db.prepare(`
        UPDATE projects SET city = 'Chennai', updated_at = ?
        WHERE id = 'proj_nova_hi_tech' OR slug = 'nova-hi-tech'
      `).run(new Date().toISOString());
    } catch (e) {
      console.warn('[Migration 8 Warning]:', e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(8, '008_update_nova_hi_tech_location_to_chennai', new Date().toISOString());
    console.log('[Migration] Applied: 008_update_nova_hi_tech_location_to_chennai');
  }

  // Migration 9: Remove legacy duplicate proj_kng_pudur_opt3 (Canonical is proj_nova_pinnacle)
  if (!appliedVersions.has(9)) {
    try {
      db.prepare("DELETE FROM layouts WHERE project_id = 'proj_kng_pudur_opt3'").run();
      db.prepare("DELETE FROM project_versions WHERE project_id = 'proj_kng_pudur_opt3'").run();
      db.prepare("DELETE FROM properties WHERE project_id = 'proj_kng_pudur_opt3'").run();
      db.prepare("DELETE FROM projects WHERE id = 'proj_kng_pudur_opt3' OR slug = 'kng-pudur-option-03'").run();
      console.log('[Migration] Cleaned legacy duplicate proj_kng_pudur_opt3.');
    } catch (e: any) {
      console.warn('[Migration 9 Warning]:', e.message);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(9, '009_remove_duplicate_kng_pinnacle_project', new Date().toISOString());
    console.log('[Migration] Applied: 009_remove_duplicate_kng_pinnacle_project');
  }

  // Migration 10: Universal Real Estate Data Ingestion Engine extensions (Stage 4.1)
  if (!appliedVersions.has(10)) {
    const addColIfMissing = (table: string, col: string, ddl: string) => {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
      if (!cols.some(c => c.name === col)) {
        db.exec(`ALTER TABLE "${table}" ADD COLUMN ${ddl}`);
      }
    };

    try {
      addColIfMissing('imports', 'dataset_category', `dataset_category TEXT NOT NULL DEFAULT 'PROPERTIES'`);
      addColIfMissing('imports', 'classification_confidence', `classification_confidence REAL NOT NULL DEFAULT 1.0`);
      addColIfMissing('imports', 'lifecycle_status', `lifecycle_status TEXT NOT NULL DEFAULT 'READY_FOR_REVIEW'`);
      addColIfMissing('imports', 'source_storage_key', `source_storage_key TEXT`);
      addColIfMissing('imports', 'source_mime_type', `source_mime_type TEXT`);
      addColIfMissing('imports', 'source_size_bytes', `source_size_bytes INTEGER`);
      addColIfMissing('imports', 'source_sha256', `source_sha256 TEXT`);
      addColIfMissing('imports', 'source_encoding', `source_encoding TEXT`);
      addColIfMissing('imports', 'mapping_config', `mapping_config TEXT`);
      addColIfMissing('imports', 'mapping_template_id', `mapping_template_id TEXT`);
      addColIfMissing('imports', 'profile_summary', `profile_summary TEXT`);
      addColIfMissing('imports', 'duplicate_summary', `duplicate_summary TEXT`);
      addColIfMissing('imports', 'error_count', `error_count INTEGER NOT NULL DEFAULT 0`);
      addColIfMissing('imports', 'warning_count', `warning_count INTEGER NOT NULL DEFAULT 0`);
      addColIfMissing('imports', 'started_at', `started_at TEXT`);
      addColIfMissing('imports', 'completed_at', `completed_at TEXT`);
      addColIfMissing('imports', 'duration_ms', `duration_ms INTEGER`);
      addColIfMissing('imports', 'failure_summary', `failure_summary TEXT`);
      addColIfMissing('imports', 'idempotency_key', `idempotency_key TEXT`);

      addColIfMissing('import_rows', 'validation_tier', `validation_tier TEXT NOT NULL DEFAULT 'VALID'`);
      addColIfMissing('import_rows', 'issues', `issues TEXT NOT NULL DEFAULT '[]'`);
      addColIfMissing('import_rows', 'duplicate_status', `duplicate_status TEXT NOT NULL DEFAULT 'NO_MATCH'`);
      addColIfMissing('import_rows', 'duplicate_matches', `duplicate_matches TEXT NOT NULL DEFAULT '[]'`);
      addColIfMissing('import_rows', 'target_entity_type', `target_entity_type TEXT`);
      addColIfMissing('import_rows', 'target_entity_id', `target_entity_id TEXT`);
      addColIfMissing('import_rows', 'outcome_status', `outcome_status TEXT NOT NULL DEFAULT 'PENDING'`);
      addColIfMissing('import_rows', 'outcome_message', `outcome_message TEXT`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS ingestion_mapping_templates (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT 'default',
          name TEXT NOT NULL,
          dataset_category TEXT NOT NULL,
          column_mappings TEXT NOT NULL DEFAULT '{}',
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, name, dataset_category)
        );

        CREATE TABLE IF NOT EXISTS ingestion_records (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT 'default',
          import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
          import_row_id TEXT,
          dataset_category TEXT NOT NULL,
          entity_key TEXT NOT NULL,
          raw_data TEXT NOT NULL DEFAULT '{}',
          normalized_data TEXT NOT NULL DEFAULT '{}',
          duplicate_status TEXT NOT NULL DEFAULT 'NO_MATCH',
          source_checksum TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, dataset_category, entity_key)
        );

        CREATE TABLE IF NOT EXISTS ingestion_duplicate_candidates (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT 'default',
          import_id TEXT NOT NULL REFERENCES imports(id) ON DELETE CASCADE,
          row_index INTEGER NOT NULL,
          dataset_category TEXT NOT NULL,
          match_tier TEXT NOT NULL,
          signal_type TEXT NOT NULL,
          match_key TEXT NOT NULL,
          existing_entity_type TEXT,
          existing_entity_id TEXT,
          summary TEXT NOT NULL DEFAULT '{}',
          resolution_status TEXT NOT NULL DEFAULT 'OPEN',
          created_at TEXT NOT NULL
        );
      `);
    } catch (e: any) {
      console.warn('[Migration 10 Warning]:', e?.message || e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(10, '010_universal_ingestion_engine', new Date().toISOString());
    console.log('[Migration] Applied: 010_universal_ingestion_engine');
  }

  // Migration 11: Stage 4.2 SaaS Identity, Invitations, Customer Master, Purchases & Provenance
  if (!appliedVersions.has(11)) {
    const addColIfMissing = (table: string, col: string, ddl: string) => {
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
      if (!cols.some(c => c.name === col)) {
        db.exec(`ALTER TABLE "${table}" ADD COLUMN ${ddl}`);
      }
    };

    try {
      addColIfMissing('imports', 'inferred_schema', `inferred_schema TEXT`);
      addColIfMissing('imports', 'unmapped_columns_count', `unmapped_columns_count INTEGER NOT NULL DEFAULT 0`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS saas_users (
          id TEXT PRIMARY KEY,
          auth_subject TEXT NOT NULL UNIQUE,
          username TEXT,
          email TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          email_verified INTEGER NOT NULL DEFAULT 0,
          email_verification_token_hash TEXT,
          email_verification_expires_at TEXT,
          password_reset_token_hash TEXT,
          password_reset_expires_at TEXT,
          is_active INTEGER NOT NULL DEFAULT 1,
          last_login_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS saas_organizations (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS saas_organization_settings (
          organization_id TEXT PRIMARY KEY REFERENCES saas_organizations(id) ON DELETE CASCADE,
          branding TEXT NOT NULL DEFAULT '{}',
          public_catalog_enabled INTEGER NOT NULL DEFAULT 0,
          locale TEXT NOT NULL DEFAULT 'en-IN',
          timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
          business_category TEXT NOT NULL DEFAULT 'real_estate',
          country TEXT NOT NULL DEFAULT 'India',
          enabled_modules TEXT NOT NULL DEFAULT '["ingestion","data_intelligence","customers","purchases","projects","inventory","analytics","ai","team","settings"]',
          custom_config TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS saas_memberships (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES saas_users(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          role_keys TEXT NOT NULL DEFAULT '["VIEWER"]',
          permissions TEXT NOT NULL DEFAULT '["org:read","projects:read","properties:read"]',
          invited_by TEXT,
          joined_at TEXT,
          revoked_at TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS organization_invitations (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          email TEXT NOT NULL,
          role_keys TEXT NOT NULL DEFAULT '["VIEWER"]',
          token_hash TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'PENDING',
          invited_by TEXT,
          accepted_by TEXT,
          expires_at TEXT NOT NULL,
          accepted_at TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS dataset_relationships (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001',
          source_import_id TEXT NOT NULL,
          target_import_id TEXT,
          source_category TEXT NOT NULL,
          target_category TEXT NOT NULL,
          relationship_type TEXT NOT NULL,
          source_column TEXT NOT NULL,
          target_column TEXT NOT NULL,
          confidence REAL NOT NULL,
          evidence TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'SUGGESTED',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customers (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001',
          external_customer_code TEXT,
          customer_name TEXT NOT NULL,
          first_name TEXT,
          last_name TEXT,
          address TEXT,
          city TEXT,
          state TEXT,
          country TEXT,
          customer_status TEXT NOT NULL DEFAULT 'ACTIVE',
          verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
          notes TEXT,
          source_import_id TEXT,
          source_row_index INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_contacts (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001',
          customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
          contact_type TEXT NOT NULL,
          raw_value TEXT NOT NULL,
          normalized_value TEXT,
          is_primary INTEGER NOT NULL DEFAULT 0,
          verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
          source_import_id TEXT,
          source_row_index INTEGER,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_purchases (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001',
          customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
          purchase_reference TEXT,
          project_id TEXT,
          project_name_raw TEXT,
          property_id TEXT,
          property_number_raw TEXT,
          purchase_date TEXT,
          amount REAL,
          currency TEXT NOT NULL DEFAULT 'INR',
          transaction_status TEXT NOT NULL DEFAULT 'RECORDED',
          verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
          source_import_id TEXT,
          source_row_index INTEGER,
          notes TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS source_provenance (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001',
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          import_id TEXT,
          import_row_id TEXT,
          source_filename TEXT,
          source_row INTEGER,
          source_column TEXT,
          raw_values TEXT NOT NULL DEFAULT '{}',
          normalized_values TEXT NOT NULL DEFAULT '{}',
          transformation_notes TEXT NOT NULL DEFAULT '[]',
          manual_corrections TEXT NOT NULL DEFAULT '{}',
          verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
          created_at TEXT NOT NULL
        );
      `);
    } catch (e: any) {
      console.warn('[Migration 11 Warning]:', e?.message || e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(11, '011_stage42_saas_customer_master', new Date().toISOString());
    console.log('[Migration] Applied: 011_stage42_saas_customer_master');
  }

  // Migration 12: Stage 4.3 Data Cleaning, Entity Resolution, Conflict Detection & Customer Merge Remediation
  if (!appliedVersions.has(12)) {
    try {
      const custCols = db.prepare(`PRAGMA table_info(customers)`).all() as Array<{ name: string }>;
      const custColNames = new Set(custCols.map(c => c.name));
      if (!custColNames.has('merged_into_customer_id')) {
        db.exec(`ALTER TABLE customers ADD COLUMN merged_into_customer_id TEXT`);
      }
      if (!custColNames.has('normalized_name')) {
        db.exec(`ALTER TABLE customers ADD COLUMN normalized_name TEXT`);
      }
      if (!custColNames.has('quality_score')) {
        db.exec(`ALTER TABLE customers ADD COLUMN quality_score INTEGER NOT NULL DEFAULT 100`);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS organization_cleaning_rules (
          organization_id TEXT PRIMARY KEY,
          default_country_code TEXT NOT NULL DEFAULT 'IN',
          phone_dial_code TEXT NOT NULL DEFAULT '+91',
          default_currency TEXT NOT NULL DEFAULT 'INR',
          date_format TEXT NOT NULL DEFAULT 'DMY',
          thresholds TEXT NOT NULL DEFAULT '{"exact":90,"strongProbable":70,"possible":48}',
          custom_rules TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS data_quality_issues (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          entity_type TEXT NOT NULL DEFAULT 'CUSTOMER',
          entity_id TEXT NOT NULL,
          field_name TEXT NOT NULL,
          issue_type TEXT NOT NULL,
          severity TEXT NOT NULL DEFAULT 'MEDIUM',
          raw_value TEXT,
          normalized_value TEXT,
          rule_applied TEXT NOT NULL,
          explanation TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'OPEN',
          resolved_by TEXT,
          resolved_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, entity_type, entity_id, field_name, issue_type)
        );

        CREATE TABLE IF NOT EXISTS entity_match_candidates (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          entity_type TEXT NOT NULL DEFAULT 'CUSTOMER',
          left_customer_id TEXT NOT NULL,
          right_customer_id TEXT NOT NULL,
          match_tier TEXT NOT NULL,
          confidence_score INTEGER NOT NULL,
          matching_signals TEXT NOT NULL DEFAULT '[]',
          conflicting_signals TEXT NOT NULL DEFAULT '[]',
          explanation TEXT NOT NULL,
          recommended_action TEXT NOT NULL DEFAULT 'REVIEW_AND_MERGE',
          status TEXT NOT NULL DEFAULT 'DETECTED',
          reviewed_by TEXT,
          reviewed_at TEXT,
          review_notes TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, left_customer_id, right_customer_id)
        );

        CREATE TABLE IF NOT EXISTS field_conflicts (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          entity_type TEXT NOT NULL DEFAULT 'CUSTOMER',
          entity_id TEXT NOT NULL,
          related_entity_id TEXT,
          candidate_id TEXT,
          field_name TEXT NOT NULL,
          left_raw_value TEXT,
          left_normalized_value TEXT,
          left_source_ref TEXT,
          right_raw_value TEXT,
          right_normalized_value TEXT,
          right_source_ref TEXT,
          status TEXT NOT NULL DEFAULT 'OPEN',
          chosen_value TEXT,
          resolved_by TEXT,
          resolved_at TEXT,
          resolution_notes TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, entity_id, related_entity_id, field_name)
        );

        CREATE TABLE IF NOT EXISTS entity_merge_history (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          surviving_customer_id TEXT NOT NULL,
          merged_customer_id TEXT NOT NULL,
          candidate_id TEXT,
          idempotency_key TEXT NOT NULL UNIQUE,
          merge_strategy TEXT NOT NULL DEFAULT '{}',
          snapshot_before TEXT NOT NULL DEFAULT '{}',
          reassigned_contacts_count INTEGER NOT NULL DEFAULT 0,
          reassigned_purchases_count INTEGER NOT NULL DEFAULT 0,
          reassigned_provenance_count INTEGER NOT NULL DEFAULT 0,
          reassigned_enquiries_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'COMPLETED',
          merged_by TEXT,
          merged_at TEXT NOT NULL,
          remediated_by TEXT,
          remediated_at TEXT,
          remediation_notes TEXT
        );

        CREATE TABLE IF NOT EXISTS customer_aliases (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          alias_type TEXT NOT NULL,
          raw_value TEXT NOT NULL,
          normalized_value TEXT,
          source_merge_id TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sq_dq_issues_org ON data_quality_issues(organization_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_match_candidates_org ON entity_match_candidates(organization_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_field_conflicts_org ON field_conflicts(organization_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_merge_history_org ON entity_merge_history(organization_id, surviving_customer_id);
        CREATE INDEX IF NOT EXISTS idx_sq_customer_aliases_org ON customer_aliases(organization_id, customer_id);
      `);
    } catch (e: any) {
      console.warn('[Migration 12 Warning]:', e?.message || e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(12, '012_stage43_data_quality_entity_resolution', new Date().toISOString());
    console.log('[Migration] Applied: 012_stage43_data_quality_entity_resolution');
  }

  // Migration 13: Stage 4.3B Company Profile Contact Fields, Private Logo Storage Key & First-Login Password Change
  if (!appliedVersions.has(13)) {
    try {
      const userCols = db.prepare(`PRAGMA table_info(saas_users)`).all() as Array<{ name: string }>;
      const userColNames = new Set(userCols.map(c => c.name));
      if (!userColNames.has('must_change_password')) {
        db.exec(`ALTER TABLE saas_users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`);
      }

      const settingsCols = db.prepare(`PRAGMA table_info(saas_organization_settings)`).all() as Array<{ name: string }>;
      const settingsColNames = new Set(settingsCols.map(c => c.name));
      if (!settingsColNames.has('business_email')) {
        db.exec(`ALTER TABLE saas_organization_settings ADD COLUMN business_email TEXT`);
      }
      if (!settingsColNames.has('contact_phone')) {
        db.exec(`ALTER TABLE saas_organization_settings ADD COLUMN contact_phone TEXT`);
      }
      if (!settingsColNames.has('logo_storage_key')) {
        db.exec(`ALTER TABLE saas_organization_settings ADD COLUMN logo_storage_key TEXT`);
      }
    } catch (e: any) {
      console.warn('[Migration 13 Warning]:', e?.message || e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(13, '013_stage43_company_profile_and_first_login', new Date().toISOString());
    console.log('[Migration] Applied: 013_stage43_company_profile_and_first_login');
  }

  // Migration 14: Stage 4.4 Customer Relationship & Retention Intelligence
  if (!appliedVersions.has(14)) {
    try {
      const custCols = db.prepare(`PRAGMA table_info(customers)`).all() as Array<{ name: string }>;
      const custColNames = new Set(custCols.map(c => c.name));
      if (!custColNames.has('lifecycle_stage')) {
        db.exec(`ALTER TABLE customers ADD COLUMN lifecycle_stage TEXT NOT NULL DEFAULT 'NEW_CUSTOMER'`);
      }
      if (!custColNames.has('last_interaction_at')) {
        db.exec(`ALTER TABLE customers ADD COLUMN last_interaction_at TEXT`);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS organization_lifecycle_config (
          organization_id TEXT PRIMARY KEY,
          industry_adapter TEXT NOT NULL DEFAULT 'universal',
          stages TEXT NOT NULL DEFAULT '[]',
          inactivity_days INTEGER NOT NULL DEFAULT 60,
          followup_categories TEXT NOT NULL DEFAULT '["General Follow-up","Enquiry Response","Post-Purchase Check-in","Re-engagement"]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_lifecycle_events (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          from_stage TEXT,
          to_stage TEXT NOT NULL,
          reason TEXT NOT NULL,
          evidence TEXT NOT NULL DEFAULT '{}',
          source TEXT NOT NULL DEFAULT 'SYSTEM_RULE',
          recorded_by TEXT,
          occurred_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_activities (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          activity_type TEXT NOT NULL,
          title TEXT NOT NULL,
          details TEXT NOT NULL DEFAULT '{}',
          source TEXT NOT NULL DEFAULT 'SYSTEM',
          dedupe_key TEXT,
          performed_by TEXT,
          provenance_ref TEXT,
          occurred_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(organization_id, dedupe_key)
        );

        CREATE TABLE IF NOT EXISTS customer_segments (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          logic_operator TEXT NOT NULL DEFAULT 'AND',
          conditions TEXT NOT NULL DEFAULT '[]',
          last_member_count INTEGER NOT NULL DEFAULT 0,
          last_evaluated_at TEXT,
          created_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_followups (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          assigned_to_user_id TEXT,
          category TEXT NOT NULL DEFAULT 'General Follow-up',
          title TEXT NOT NULL,
          notes TEXT,
          due_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          idempotency_key TEXT UNIQUE,
          completed_at TEXT,
          cancelled_at TEXT,
          created_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS retention_recommendations (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          recommendation_key TEXT NOT NULL,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          explanation TEXT NOT NULL,
          supporting_evidence TEXT NOT NULL DEFAULT '{}',
          evidence_strength TEXT NOT NULL DEFAULT 'VERIFIED_FACT',
          suggested_action TEXT NOT NULL,
          relevant_date TEXT,
          status TEXT NOT NULL DEFAULT 'OPEN',
          acted_by TEXT,
          acted_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, customer_id, recommendation_key)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_lifecycle_events_org ON customer_lifecycle_events(organization_id, customer_id);
        CREATE INDEX IF NOT EXISTS idx_sq_customer_activities_org ON customer_activities(organization_id, customer_id);
        CREATE INDEX IF NOT EXISTS idx_sq_customer_segments_org ON customer_segments(organization_id);
        CREATE INDEX IF NOT EXISTS idx_sq_customer_followups_org ON customer_followups(organization_id, status, due_at);
        CREATE INDEX IF NOT EXISTS idx_sq_retention_recs_org ON retention_recommendations(organization_id, status);
      `);
    } catch (e: any) {
      console.warn('[Migration 14 Warning]:', e?.message || e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(14, '014_stage44_customer_retention_intelligence', new Date().toISOString());
    console.log('[Migration] Applied: 014_stage44_customer_retention_intelligence');
  }

  // Migration 15: Stages 4.5 + 4.6 Inventory Intelligence & Business Opportunity Engine
  if (!appliedVersions.has(15)) {
    try {
      const projCols = db.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>;
      if (!projCols.some(c => c.name === 'organization_id')) {
        db.exec(`ALTER TABLE projects ADD COLUMN organization_id TEXT NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'`);
      }
      const propCols = db.prepare(`PRAGMA table_info(properties)`).all() as Array<{ name: string }>;
      if (!propCols.some(c => c.name === 'organization_id')) {
        db.exec(`ALTER TABLE properties ADD COLUMN organization_id TEXT NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001'`);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS organization_intelligence_labels (
          organization_id TEXT PRIMARY KEY,
          industry_type TEXT NOT NULL DEFAULT 'real_estate',
          project_label TEXT NOT NULL DEFAULT 'Project',
          inventory_label TEXT NOT NULL DEFAULT 'Property',
          unit_label TEXT NOT NULL DEFAULT 'Unit',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS inventory_status_history (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          property_id TEXT NOT NULL,
          previous_status TEXT,
          new_status TEXT NOT NULL,
          previous_price REAL,
          new_price REAL,
          previous_owner_customer_id TEXT,
          new_owner_customer_id TEXT,
          change_source TEXT NOT NULL DEFAULT 'MANUAL',
          reason TEXT,
          recorded_by TEXT,
          occurred_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS business_opportunities (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          opportunity_key TEXT NOT NULL,
          opportunity_type TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'MEDIUM',
          title TEXT NOT NULL,
          explanation TEXT NOT NULL,
          customer_id TEXT,
          project_id TEXT,
          property_id TEXT,
          supporting_evidence TEXT NOT NULL DEFAULT '{}',
          source_records TEXT NOT NULL DEFAULT '[]',
          evidence_strength TEXT NOT NULL DEFAULT 'VERIFIED_FACT',
          recommended_action TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'NEW',
          reviewed_by TEXT,
          reviewed_at TEXT,
          review_notes TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(organization_id, opportunity_key)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_inv_history_org ON inventory_status_history(organization_id, property_id, occurred_at);
        CREATE INDEX IF NOT EXISTS idx_sq_business_opps_org ON business_opportunities(organization_id, status, priority);
      `);
    } catch (e: any) {
      console.warn('[Migration 15 Warning]:', e?.message || e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(15, '015_stage45_46_inventory_and_opportunity_intelligence', new Date().toISOString());
    console.log('[Migration] Applied: 015_stage45_46_inventory_and_opportunity_intelligence');
  }

  // Migration 16: Stage 4.7 Evidence-Grounded Universal AI Business Intelligence Engine
  if (!appliedVersions.has(16)) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS organization_ai_settings (
          organization_id TEXT PRIMARY KEY,
          provider_type TEXT NOT NULL DEFAULT 'deterministic_only',
          endpoint_url TEXT,
          model_name TEXT,
          external_ai_enabled INTEGER NOT NULL DEFAULT 0,
          max_context_chars INTEGER NOT NULL DEFAULT 6000,
          timeout_ms INTEGER NOT NULL DEFAULT 12000,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_bi_conversations (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_bi_messages (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL REFERENCES ai_bi_conversations(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          answer_type TEXT,
          evidence_strength TEXT,
          evidence_references TEXT NOT NULL DEFAULT '[]',
          calculation_explanation TEXT,
          limitations TEXT NOT NULL DEFAULT '[]',
          suggested_action TEXT,
          executed_operations TEXT NOT NULL DEFAULT '[]',
          provider_used TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_knowledge_documents (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          title TEXT NOT NULL,
          source_type TEXT NOT NULL DEFAULT 'COMPANY_DOC',
          source_ref TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          content_text TEXT NOT NULL,
          chunks TEXT NOT NULL DEFAULT '[]',
          is_stale INTEGER NOT NULL DEFAULT 0,
          uploaded_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sq_ai_bi_conv_org ON ai_bi_conversations(organization_id, user_id, updated_at);
        CREATE INDEX IF NOT EXISTS idx_sq_ai_bi_msg_org ON ai_bi_messages(organization_id, conversation_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_sq_ai_docs_org ON ai_knowledge_documents(organization_id, updated_at);
      `);
    } catch (e: any) {
      console.warn('[Migration 16 Warning]:', e?.message || e);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(16, '016_stage47_ai_business_intelligence', new Date().toISOString());
    console.log('[Migration] Applied: 016_stage47_ai_business_intelligence');
  }

  // Migration 17: SQLite multi-tenant organization_id columns, safe ownership reconciliation, and indexes
  if (!appliedVersions.has(17)) {
    const NOVA_ORG_ID = '00000000-0000-4000-8000-000000000001';
    const QUARANTINE_ORG_ID = 'UNASSIGNED_QUARANTINE';

    const projCols = db.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>;
    if (!projCols.some(c => c.name === 'organization_id')) {
      db.exec(`ALTER TABLE projects ADD COLUMN organization_id TEXT`);
    }

    const propCols = db.prepare(`PRAGMA table_info(properties)`).all() as Array<{ name: string }>;
    if (!propCols.some(c => c.name === 'organization_id')) {
      db.exec(`ALTER TABLE properties ADD COLUMN organization_id TEXT`);
    }

    const auditCols = db.prepare(`PRAGMA table_info(audit_logs)`).all() as Array<{ name: string }>;
    if (!auditCols.some(c => c.name === 'organization_id')) {
      db.exec(`ALTER TABLE audit_logs ADD COLUMN organization_id TEXT`);
    }

    // Reconcile projects with NULL/blank organization_id safely:
    // Only unambiguously identifiable NOVA projects map to NOVA_ORG_ID;
    // any unresolvable legacy project is quarantined and never exposed to arbitrary organizations.
    db.prepare(`
      UPDATE projects
      SET organization_id = ?
      WHERE (organization_id IS NULL OR TRIM(organization_id) = '')
        AND (id LIKE 'proj_nova_%' OR slug LIKE 'nova-%' OR LOWER(name) LIKE 'nova %')
    `).run(NOVA_ORG_ID);

    db.prepare(`
      UPDATE projects
      SET organization_id = ?
      WHERE organization_id IS NULL OR TRIM(organization_id) = ''
    `).run(QUARANTINE_ORG_ID);

    // Properties inherit organization_id from their parent project
    db.exec(`
      UPDATE properties
      SET organization_id = COALESCE(
        (SELECT p.organization_id FROM projects p WHERE p.id = properties.project_id),
        'UNASSIGNED_QUARANTINE'
      )
      WHERE organization_id IS NULL OR TRIM(organization_id) = ''
    `);

    // Audit logs inherit organization_id from their parent project when available
    db.exec(`
      UPDATE audit_logs
      SET organization_id = (SELECT p.organization_id FROM projects p WHERE p.id = audit_logs.project_id)
      WHERE (organization_id IS NULL OR TRIM(organization_id) = '') AND project_id IS NOT NULL
    `);

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sq_projects_org ON projects(organization_id, name);
      CREATE INDEX IF NOT EXISTS idx_sq_properties_org ON properties(organization_id, project_id, status);
      CREATE INDEX IF NOT EXISTS idx_sq_audit_logs_org ON audit_logs(organization_id, created_at);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(17, '017_sqlite_multitenant_organization_columns_and_indexes', new Date().toISOString());
    console.log('[Migration] Applied: 017_sqlite_multitenant_organization_columns_and_indexes');
  }

  // Migration 18: SQLite imports organization_id column, safe ownership reconciliation, and index
  if (!appliedVersions.has(18)) {
    const impCols = db.prepare(`PRAGMA table_info(imports)`).all() as Array<{ name: string }>;
    if (impCols.length > 0) {
      if (!impCols.some(c => c.name === 'organization_id')) {
        db.exec(`ALTER TABLE imports ADD COLUMN organization_id TEXT`);
      }

      // Reconcile existing imports from parent project ownership first
      db.exec(`
        UPDATE imports
        SET organization_id = (SELECT p.organization_id FROM projects p WHERE p.id = imports.detected_project_id)
        WHERE (organization_id IS NULL OR TRIM(organization_id) = '') AND detected_project_id IS NOT NULL
      `);

      // Reconcile imports with org-scoped storage key prefix (orgs/<orgId>/...)
      const remaining = db
        .prepare(`SELECT id, source_storage_key FROM imports WHERE organization_id IS NULL OR TRIM(organization_id) = ''`)
        .all() as Array<{ id: string; source_storage_key: string | null }>;
      const updateImpOrg = db.prepare(`UPDATE imports SET organization_id = ? WHERE id = ?`);
      for (const row of remaining) {
        const m = String(row.source_storage_key || '').match(/^orgs\/([^/]+)\//);
        updateImpOrg.run(m ? m[1] : 'UNASSIGNED_QUARANTINE', row.id);
      }

      db.exec(`CREATE INDEX IF NOT EXISTS idx_sq_imports_org ON imports(organization_id, created_at);`);
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(18, '018_sqlite_imports_organization_scoping', new Date().toISOString());
    console.log('[Migration] Applied: 018_sqlite_imports_organization_scoping');
  }

  // Migration 19: Communications, Channel-Specific Consent & Campaign Automation
  if (!appliedVersions.has(19)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS organization_comm_channels (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        display_label TEXT NOT NULL,
        provider_name TEXT NOT NULL DEFAULT 'meta_cloud_api',
        sender_identifier TEXT,
        business_account_id TEXT,
        is_enabled INTEGER NOT NULL DEFAULT 0,
        webhook_verify_token_hint TEXT,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, channel_type)
      );

      CREATE TABLE IF NOT EXISTS customer_comm_consents (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        consent_status TEXT NOT NULL DEFAULT 'UNSPECIFIED',
        consent_source TEXT NOT NULL DEFAULT 'ADMIN_RECORD',
        consent_notes TEXT,
        updated_by TEXT,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(organization_id, customer_id, channel_type)
      );

      CREATE TABLE IF NOT EXISTS comm_templates (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        purpose TEXT NOT NULL,
        name TEXT NOT NULL,
        provider_template_name TEXT,
        language_code TEXT NOT NULL DEFAULT 'en',
        approval_status TEXT NOT NULL DEFAULT 'DRAFT',
        subject_template TEXT,
        body_template TEXT NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS comm_campaigns (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        purpose TEXT NOT NULL,
        segment_id TEXT,
        template_id TEXT,
        target_project_id TEXT,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        idempotency_key TEXT,
        total_recipients INTEGER NOT NULL DEFAULT 0,
        eligible_count INTEGER NOT NULL DEFAULT 0,
        blocked_consent_count INTEGER NOT NULL DEFAULT 0,
        sent_count INTEGER NOT NULL DEFAULT 0,
        delivered_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        replied_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT,
        approved_by TEXT,
        approved_at TEXT,
        executed_at TEXT,
        cancelled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS comm_messages (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        recipient_address TEXT,
        subject_text TEXT,
        personalized_body TEXT NOT NULL,
        grounding_context TEXT NOT NULL DEFAULT '{}',
        consent_snapshot TEXT NOT NULL DEFAULT 'UNSPECIFIED',
        delivery_status TEXT NOT NULL DEFAULT 'DRAFT',
        provider_message_id TEXT,
        error_message TEXT,
        reply_text TEXT,
        replied_at TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, campaign_id, customer_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sq_comm_consents_org ON customer_comm_consents(organization_id, channel_type, consent_status);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_templates_org ON comm_templates(organization_id, channel_type, approval_status);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_campaigns_org ON comm_campaigns(organization_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_messages_org ON comm_messages(organization_id, campaign_id, delivery_status);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(19, '019_stage5_communications_and_consent', new Date().toISOString());
    console.log('[Migration] Applied: 019_stage5_communications_and_consent');
  }

  // Migration 20: Stage 5.2 Universal Data Intelligence (Sources, Custom Schemas, Catalog, Schema Drift)
  if (!appliedVersions.has(20)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS data_sources (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'FILE_UPLOAD',
        description TEXT,
        connection_status TEXT NOT NULL DEFAULT 'ACTIVE',
        retention_days INTEGER NOT NULL DEFAULT 365,
        data_classification TEXT NOT NULL DEFAULT 'INTERNAL',
        last_file_checksum TEXT,
        last_schema_snapshot TEXT,
        last_synced_at TEXT,
        last_error TEXT,
        owner_user_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS organization_custom_schemas (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        industry_profile TEXT NOT NULL DEFAULT 'universal',
        version INTEGER NOT NULL DEFAULT 1,
        fields_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, entity_key, version)
      );

      CREATE TABLE IF NOT EXISTS data_catalog_assets (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        source_id TEXT,
        asset_type TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        file_checksum TEXT,
        data_classification TEXT NOT NULL DEFAULT 'INTERNAL',
        row_count INTEGER NOT NULL DEFAULT 0,
        column_count INTEGER NOT NULL DEFAULT 0,
        schema_snapshot TEXT NOT NULL DEFAULT '{}',
        quality_summary TEXT NOT NULL DEFAULT '{}',
        lineage_metadata TEXT NOT NULL DEFAULT '{}',
        owner_user_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_drift_events (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        source_id TEXT,
        asset_id TEXT,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        drift_details TEXT NOT NULL DEFAULT '{}',
        review_status TEXT NOT NULL DEFAULT 'PENDING',
        reviewed_by TEXT,
        reviewed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sq_data_sources_org ON data_sources(organization_id, connection_status);
      CREATE INDEX IF NOT EXISTS idx_sq_custom_schemas_org ON organization_custom_schemas(organization_id, entity_key, version);
      CREATE INDEX IF NOT EXISTS idx_sq_catalog_assets_org ON data_catalog_assets(organization_id, asset_type, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_schema_drift_org ON schema_drift_events(organization_id, review_status, created_at);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(20, '020_stage52_universal_data_intelligence', new Date().toISOString());
    console.log('[Migration] Applied: 020_stage52_universal_data_intelligence');
  }

  // Migration 21: Stage 5.3 Customer 360 & Relationship Intelligence (extend customer_aliases + add customer_preferences)
  if (!appliedVersions.has(21)) {
    const aliasCols = db.prepare(`PRAGMA table_info(customer_aliases)`).all() as Array<{ name: string }>;
    if (aliasCols.length > 0) {
      if (!aliasCols.some(c => c.name === 'source_system')) {
        db.exec(`ALTER TABLE customer_aliases ADD COLUMN source_system TEXT`);
      }
      if (!aliasCols.some(c => c.name === 'verification_status')) {
        db.exec(`ALTER TABLE customer_aliases ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'`);
      }
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS customer_preferences (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        preferred_cities TEXT NOT NULL DEFAULT '[]',
        preferred_categories TEXT NOT NULL DEFAULT '[]',
        budget_min REAL,
        budget_max REAL,
        preferred_area_min_sqft REAL,
        preferred_area_max_sqft REAL,
        preferred_facing TEXT,
        preferred_channel TEXT,
        custom_preferences TEXT NOT NULL DEFAULT '{}',
        preference_source TEXT NOT NULL DEFAULT 'STAFF_RECORDED',
        verification_status TEXT NOT NULL DEFAULT 'VERIFIED',
        notes TEXT,
        recorded_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, customer_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sq_customer_preferences_org ON customer_preferences(organization_id, customer_id);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(21, '021_stage53_customer_360_intelligence', new Date().toISOString());
    console.log('[Migration] Applied: 021_stage53_customer_360_intelligence');
  }

  // Migration 22: Stage 5.4 Real-Estate Matching Configurations & Reproducible Matching Runs
  if (!appliedVersions.has(22)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS organization_matching_configs (
        organization_id TEXT PRIMARY KEY,
        config_version INTEGER NOT NULL DEFAULT 1,
        weights TEXT NOT NULL DEFAULT '{"budget":30,"area":25,"location":20,"facing":10,"propertyType":10,"otherPreferences":5}',
        fresh_hours INTEGER NOT NULL DEFAULT 24,
        aging_hours INTEGER NOT NULL DEFAULT 168,
        exclude_stale_inventory INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS property_matching_runs (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        project_scope_id TEXT,
        algorithm_version TEXT NOT NULL DEFAULT 'stage54-v1.0',
        config_version INTEGER NOT NULL DEFAULT 1,
        weights_snapshot TEXT NOT NULL DEFAULT '{}',
        constraints_snapshot TEXT NOT NULL DEFAULT '{}',
        inventory_freshness_summary TEXT NOT NULL DEFAULT '{}',
        candidate_count INTEGER NOT NULL DEFAULT 0,
        matched_count INTEGER NOT NULL DEFAULT 0,
        excluded_count INTEGER NOT NULL DEFAULT 0,
        results_snapshot TEXT NOT NULL DEFAULT '[]',
        exclusions_snapshot TEXT NOT NULL DEFAULT '[]',
        initiated_by TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sq_matching_runs_org_customer ON property_matching_runs(organization_id, customer_id, created_at);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(22, '022_stage54_realestate_matching', new Date().toISOString());
    console.log('[Migration] Applied: 022_stage54_realestate_matching');
  }

  // Migration 23: Stage 5.5 Intelligent Campaign Studio (Planning, Snapshots, Template Versions & Approvals)
  if (!appliedVersions.has(23)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS organization_campaign_policies (
        organization_id TEXT PRIMARY KEY,
        custom_campaign_types TEXT NOT NULL DEFAULT '[]',
        custom_tone_presets TEXT NOT NULL DEFAULT '[]',
        allow_self_approval INTEGER NOT NULL DEFAULT 0,
        require_opt_out_notice INTEGER NOT NULL DEFAULT 1,
        max_audience_size INTEGER NOT NULL DEFAULT 5000,
        allowed_channels TEXT NOT NULL DEFAULT '["WHATSAPP_OFFICIAL","EMAIL_SMTP"]',
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS campaign_studio_campaigns (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        objective TEXT NOT NULL,
        campaign_type TEXT NOT NULL,
        description TEXT,
        selected_channels TEXT NOT NULL DEFAULT '["WHATSAPP_OFFICIAL"]',
        primary_channel TEXT NOT NULL DEFAULT 'WHATSAPP_OFFICIAL',
        audience_config TEXT NOT NULL DEFAULT '{}',
        latest_snapshot_id TEXT,
        template_id TEXT,
        template_version INTEGER,
        language_code TEXT NOT NULL DEFAULT 'en',
        tone_style TEXT NOT NULL DEFAULT 'PROFESSIONAL',
        subject_template TEXT,
        body_template TEXT NOT NULL DEFAULT '',
        approved_factual_notes TEXT,
        personalization_config TEXT NOT NULL DEFAULT '{}',
        target_project_id TEXT,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        validation_summary TEXT NOT NULL DEFAULT '{}',
        created_by TEXT,
        updated_by TEXT,
        approved_by TEXT,
        approved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS campaign_audience_snapshots (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        segment_id TEXT,
        audience_criteria TEXT NOT NULL DEFAULT '{}',
        matching_config_version INTEGER,
        total_matched_crm INTEGER NOT NULL DEFAULT 0,
        eligible_count INTEGER NOT NULL DEFAULT 0,
        excluded_count INTEGER NOT NULL DEFAULT 0,
        opted_out_count INTEGER NOT NULL DEFAULT 0,
        unspecified_consent_count INTEGER NOT NULL DEFAULT 0,
        invalid_contact_count INTEGER NOT NULL DEFAULT 0,
        duplicate_contact_count INTEGER NOT NULL DEFAULT 0,
        members_snapshot TEXT NOT NULL DEFAULT '[]',
        created_by TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS campaign_template_versions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        template_id TEXT NOT NULL,
        version_number INTEGER NOT NULL,
        channel_type TEXT NOT NULL,
        language_code TEXT NOT NULL DEFAULT 'en',
        name TEXT NOT NULL,
        subject_template TEXT,
        body_template TEXT NOT NULL,
        variables_used TEXT NOT NULL DEFAULT '[]',
        is_archived INTEGER NOT NULL DEFAULT 0,
        change_note TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(organization_id, template_id, version_number)
      );

      CREATE TABLE IF NOT EXISTS campaign_approval_history (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        action TEXT NOT NULL,
        previous_status TEXT NOT NULL,
        new_status TEXT NOT NULL,
        actor_id TEXT,
        reason TEXT,
        validation_status_at_action TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sq_studio_campaigns_org_status ON campaign_studio_campaigns(organization_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_sq_audience_snapshots_org_camp ON campaign_audience_snapshots(organization_id, campaign_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_tpl_versions_org_tpl ON campaign_template_versions(organization_id, template_id, version_number);
      CREATE INDEX IF NOT EXISTS idx_sq_approval_hist_org_camp ON campaign_approval_history(organization_id, campaign_id, created_at);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(23, '023_stage55_intelligent_campaign_studio', new Date().toISOString());
    console.log('[Migration] Applied: 023_stage55_intelligent_campaign_studio');
  }

  // Migration 24: Stage 5.6 Enterprise Multi-Channel Communication Execution Engine
  if (!appliedVersions.has(24)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS comm_provider_configs (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        display_label TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 0,
        sender_identifier TEXT,
        sender_verified INTEGER NOT NULL DEFAULT 0,
        business_account_id TEXT,
        api_version TEXT,
        endpoint_url TEXT,
        encrypted_secret TEXT,
        secret_key_id TEXT,
        secret_masked_hint TEXT,
        encrypted_webhook_secret TEXT,
        webhook_secret_key_id TEXT,
        webhook_secret_masked_hint TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, channel_type)
      );

      CREATE TABLE IF NOT EXISTS comm_executions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        audience_snapshot_id TEXT NOT NULL,
        approval_history_id TEXT,
        channel_type TEXT NOT NULL,
        provider_config_id TEXT,
        provider_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'CREATED',
        idempotency_key TEXT NOT NULL,
        execution_config_snapshot TEXT NOT NULL DEFAULT '{}',
        preflight_summary TEXT NOT NULL DEFAULT '{}',
        total_items INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
        created_by TEXT,
        approved_by TEXT,
        started_by TEXT,
        started_at TEXT,
        paused_at TEXT,
        completed_at TEXT,
        cancelled_at TEXT,
        cancel_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS comm_execution_items (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        customer_id TEXT,
        recipient_contact TEXT NOT NULL,
        masked_recipient TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        template_version INTEGER,
        provider_template_name TEXT,
        rendered_subject TEXT,
        rendered_body TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        consent_revalidation_status TEXT NOT NULL DEFAULT 'PENDING',
        dispatch_state TEXT NOT NULL DEFAULT 'PENDING',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        claimed_by TEXT,
        lease_expires_at TEXT,
        next_retry_at TEXT,
        provider_message_id TEXT,
        provider_raw_status TEXT,
        last_error_class TEXT,
        last_error_code TEXT,
        last_error_message TEXT,
        processing_latency_ms INTEGER,
        submitted_at TEXT,
        delivered_at TEXT,
        read_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS comm_delivery_events (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        execution_id TEXT,
        execution_item_id TEXT,
        provider_name TEXT NOT NULL,
        provider_event_id TEXT NOT NULL,
        provider_message_id TEXT NOT NULL,
        normalized_status TEXT NOT NULL,
        raw_status TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT,
        event_timestamp TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        safe_metadata TEXT NOT NULL DEFAULT '{}',
        UNIQUE(organization_id, provider_name, provider_event_id)
      );

      CREATE TABLE IF NOT EXISTS comm_inbound_messages (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT,
        channel_type TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        provider_message_id TEXT NOT NULL,
        sender_contact TEXT NOT NULL,
        masked_sender TEXT NOT NULL,
        message_type TEXT NOT NULL DEFAULT 'TEXT',
        message_text TEXT NOT NULL,
        is_opt_out INTEGER NOT NULL DEFAULT 0,
        opt_out_keyword TEXT,
        resolution_status TEXT NOT NULL DEFAULT 'UNRESOLVED',
        processing_status TEXT NOT NULL DEFAULT 'PROCESSED',
        received_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(organization_id, provider_name, provider_message_id)
      );

      CREATE TABLE IF NOT EXISTS comm_suppressions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT,
        channel_type TEXT NOT NULL,
        normalized_contact TEXT NOT NULL,
        masked_contact TEXT NOT NULL,
        reason TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'WEBHOOK',
        notes TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(organization_id, channel_type, normalized_contact)
      );

      CREATE INDEX IF NOT EXISTS idx_sq_comm_exec_org ON comm_executions(organization_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_items_claim ON comm_execution_items(organization_id, execution_id, dispatch_state, next_retry_at);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_items_provider_msg ON comm_execution_items(provider_message_id);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_items_customer ON comm_execution_items(organization_id, customer_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_events_item ON comm_delivery_events(organization_id, execution_item_id, event_timestamp);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_inbound_org ON comm_inbound_messages(organization_id, resolution_status, received_at);
      CREATE INDEX IF NOT EXISTS idx_sq_comm_suppressions_org ON comm_suppressions(organization_id, channel_type, normalized_contact);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(24, '024_stage56_communication_execution', new Date().toISOString());
    console.log('[Migration] Applied: 024_stage56_communication_execution');
  }

  // Migration 25: Stage 5.7 — Organization Intelligence Configuration (Additive)
  if (!appliedVersions.has(25)) {
    const aiCols = (db.prepare(`PRAGMA table_info(organization_ai_settings)`).all() as any[]).map(c => c.name);
    if (aiCols.length > 0 && !aiCols.includes('intelligence_config_json')) {
      db.exec(`ALTER TABLE organization_ai_settings ADD COLUMN intelligence_config_json TEXT NOT NULL DEFAULT '{}'`);
    }
    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(25, '025_stage57_org_intelligence_config', new Date().toISOString());
    console.log('[Migration] Applied: 025_stage57_org_intelligence_config');
  }

  // Migration 26: Stage 6.7 — Purchase-Date Precision, Configurable Cohorts, Relationship Priority,
  // Customer-Level Campaign Strategies, Bounded Journeys, Layout Calibration & Admin Bulk Checkpoints (Additive)
  if (!appliedVersions.has(26)) {
    const purchaseCols = (db.prepare(`PRAGMA table_info(customer_purchases)`).all() as any[]).map(c => c.name);
    if (purchaseCols.length > 0) {
      if (!purchaseCols.includes('purchase_date_raw')) {
        db.exec(`ALTER TABLE customer_purchases ADD COLUMN purchase_date_raw TEXT`);
      }
      if (!purchaseCols.includes('purchase_date_precision')) {
        db.exec(`ALTER TABLE customer_purchases ADD COLUMN purchase_date_precision TEXT NOT NULL DEFAULT 'UNKNOWN'`);
      }
      if (!purchaseCols.includes('purchase_year')) {
        db.exec(`ALTER TABLE customer_purchases ADD COLUMN purchase_year INTEGER`);
      }
      if (!purchaseCols.includes('purchase_month')) {
        db.exec(`ALTER TABLE customer_purchases ADD COLUMN purchase_month INTEGER`);
      }
    }

    const layoutCols = (db.prepare(`PRAGMA table_info(layouts)`).all() as any[]).map(c => c.name);
    if (layoutCols.length > 0 && !layoutCols.includes('calibration_json')) {
      db.exec(`ALTER TABLE layouts ADD COLUMN calibration_json TEXT NOT NULL DEFAULT '{}'`);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS org_customer_intelligence_config (
        organization_id TEXT PRIMARY KEY,
        cohorts_json TEXT NOT NULL DEFAULT '[]',
        date_basis TEXT NOT NULL DEFAULT 'LATEST_PURCHASE',
        timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
        priority_weights_json TEXT NOT NULL DEFAULT '{}',
        updated_by TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS campaign_customer_strategies (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        recommended_channel TEXT NOT NULL,
        strategy_angle TEXT NOT NULL,
        included_reason TEXT NOT NULL,
        recorded_facts_json TEXT NOT NULL DEFAULT '[]',
        populated_vars_json TEXT NOT NULL DEFAULT '{}',
        missing_vars_json TEXT NOT NULL DEFAULT '[]',
        draft_subject TEXT,
        draft_body TEXT NOT NULL,
        human_edited_body TEXT,
        draft_rationale TEXT NOT NULL,
        requires_human_edit INTEGER NOT NULL DEFAULT 0,
        risks_json TEXT NOT NULL DEFAULT '[]',
        generated_by TEXT,
        updated_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, campaign_id, customer_id)
      );

      CREATE TABLE IF NOT EXISTS campaign_journeys (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        campaign_id TEXT,
        name TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        entry_criteria_json TEXT NOT NULL DEFAULT '{}',
        exit_criteria_json TEXT NOT NULL DEFAULT '{}',
        steps_json TEXT NOT NULL DEFAULT '[]',
        max_messages_per_customer INTEGER NOT NULL DEFAULT 3,
        min_hours_between_messages INTEGER NOT NULL DEFAULT 48,
        max_retries INTEGER NOT NULL DEFAULT 2,
        human_escalation_enabled INTEGER NOT NULL DEFAULT 1,
        created_by TEXT,
        approved_by TEXT,
        approved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS campaign_journey_enrollments (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        journey_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'ACTIVE',
        current_step_index INTEGER NOT NULL DEFAULT 0,
        messages_sent_count INTEGER NOT NULL DEFAULT 0,
        retries_used INTEGER NOT NULL DEFAULT 0,
        last_message_at TEXT,
        next_action_at TEXT,
        exit_reason TEXT,
        history_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, journey_id, customer_id)
      );

      CREATE TABLE IF NOT EXISTS admin_bulk_checkpoints (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        operation TEXT NOT NULL,
        affected_count INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL,
        snapshot_json TEXT NOT NULL DEFAULT '[]',
        result_json TEXT NOT NULL DEFAULT '{}',
        executed_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sq_camp_cust_strat ON campaign_customer_strategies(organization_id, campaign_id, customer_id);
      CREATE INDEX IF NOT EXISTS idx_sq_camp_journeys_org ON campaign_journeys(organization_id, status);
      CREATE INDEX IF NOT EXISTS idx_sq_camp_journey_enroll ON campaign_journey_enrollments(organization_id, journey_id, state);
      CREATE INDEX IF NOT EXISTS idx_sq_admin_bulk_ckpt ON admin_bulk_checkpoints(organization_id, created_at);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(26, '026_stage67_intelligence_campaigns_plots', new Date().toISOString());
    console.log('[Migration] Applied: 026_stage67_intelligence_campaigns_plots');
  }

  // Migration 27: VIYAAN CONNECT Phase 2 — Persistent Refresh Sessions, Token Revocation,
  // Teams, Unified Shared Inbox Conversations, Messages (PUBLIC vs INTERNAL_NOTE) & Attachments (Additive)
  if (!appliedVersions.has(27)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS staff_refresh_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        organization_id TEXT,
        refresh_token_hash TEXT NOT NULL UNIQUE,
        user_agent_hint TEXT,
        ip_hash TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        replaced_by_session_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS revoked_access_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connect_teams (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        description TEXT,
        sla_first_response_minutes INTEGER,
        sla_resolution_minutes INTEGER,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, slug)
      );

      CREATE TABLE IF NOT EXISTS connect_team_members (
        team_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'MEMBER',
        added_at TEXT NOT NULL,
        PRIMARY KEY (team_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS connect_conversations (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        channel_type TEXT NOT NULL DEFAULT 'PORTAL_CHAT',
        subject TEXT,
        status TEXT NOT NULL DEFAULT 'OPEN',
        priority TEXT NOT NULL DEFAULT 'NORMAL',
        assigned_team_id TEXT,
        assigned_user_id TEXT,
        linked_campaign_id TEXT,
        linked_project_id TEXT,
        external_thread_ref TEXT,
        first_response_at TEXT,
        resolved_at TEXT,
        last_message_at TEXT,
        last_message_preview TEXT,
        unread_staff_count INTEGER NOT NULL DEFAULT 0,
        unread_customer_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connect_messages (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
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
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(organization_id, conversation_id, client_message_id)
      );

      CREATE TABLE IF NOT EXISTS connect_attachments (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        original_filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        sha256_hash TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        uploaded_by_type TEXT NOT NULL,
        uploaded_by_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sq_refresh_sessions_user ON staff_refresh_sessions(user_id, revoked_at, expires_at);
      CREATE INDEX IF NOT EXISTS idx_sq_revoked_tokens_exp ON revoked_access_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS idx_sq_connect_conv_inbox ON connect_conversations(organization_id, status, last_message_at);
      CREATE INDEX IF NOT EXISTS idx_sq_connect_conv_customer ON connect_conversations(organization_id, customer_id, last_message_at);
      CREATE INDEX IF NOT EXISTS idx_sq_connect_conv_assign ON connect_conversations(organization_id, assigned_user_id, assigned_team_id, status);
      CREATE INDEX IF NOT EXISTS idx_sq_connect_msg_thread ON connect_messages(organization_id, conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_connect_msg_ext ON connect_messages(organization_id, external_message_id);
      CREATE INDEX IF NOT EXISTS idx_sq_connect_att_msg ON connect_attachments(organization_id, message_id);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(27, '027_viyaan_connect_core', new Date().toISOString());
    console.log('[Migration] Applied: 027_viyaan_connect_core');
  }

  // Migration 28: VIYAAN CONNECT Phase 3 — Customer Portal Accounts, Sessions & Auth Tokens (Additive)
  if (!appliedVersions.has(28)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS portal_customer_accounts (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        notification_prefs_json TEXT NOT NULL DEFAULT '{"emailReplies":true,"portalAlerts":true,"campaignUpdates":false}',
        last_login_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, email),
        UNIQUE(organization_id, customer_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sq_portal_accounts_org_email
        ON portal_customer_accounts(organization_id, email);

      CREATE TABLE IF NOT EXISTS portal_customer_sessions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        portal_account_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        refresh_token_hash TEXT NOT NULL UNIQUE,
        user_agent_hint TEXT,
        ip_hash TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        replaced_by_session_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sq_portal_sessions_account
        ON portal_customer_sessions(organization_id, portal_account_id, revoked_at);

      CREATE TABLE IF NOT EXISTS portal_auth_tokens (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        portal_account_id TEXT NOT NULL,
        token_type TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sq_portal_tokens_account
        ON portal_auth_tokens(organization_id, portal_account_id, token_type);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(28, '028_viyaan_connect_customer_portal', new Date().toISOString());
    console.log('[Migration] Applied: 028_viyaan_connect_customer_portal');
  }

  // Migration 29: VIYAAN CONNECT Phase 4 — Internal Team Messaging, Unified Notifications & Transactional Email Logs (Additive)
  if (!appliedVersions.has(29)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS connect_team_channels (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        channel_type TEXT NOT NULL DEFAULT 'TEAM_CHANNEL',
        name TEXT NOT NULL,
        team_id TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connect_team_channel_members (
        channel_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'MEMBER',
        last_read_at TEXT,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (channel_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS connect_team_messages (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        sender_user_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        body_text TEXT NOT NULL,
        edited_at TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connect_notifications (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        recipient_type TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'IN_APP',
        category TEXT NOT NULL DEFAULT 'GENERAL',
        title TEXT NOT NULL,
        body_text TEXT NOT NULL,
        action_url TEXT,
        dedupe_key TEXT,
        status TEXT NOT NULL DEFAULT 'DELIVERED',
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        expires_at TEXT,
        read_at TEXT,
        delivered_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_connect_notif_dedupe
        ON connect_notifications(organization_id, recipient_id, dedupe_key)
        WHERE dedupe_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS connect_notification_preferences (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        subject_type TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        in_app_enabled INTEGER NOT NULL DEFAULT 1,
        email_enabled INTEGER NOT NULL DEFAULT 1,
        push_enabled INTEGER NOT NULL DEFAULT 0,
        muted_categories_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        UNIQUE(organization_id, subject_type, subject_id)
      );

      CREATE TABLE IF NOT EXISTS connect_email_logs (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        template_key TEXT NOT NULL,
        to_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        status TEXT NOT NULL,
        provider_message_id TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sq_team_msgs_chan ON connect_team_messages(organization_id, channel_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_notif_recip ON connect_notifications(organization_id, recipient_type, recipient_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_email_logs_org ON connect_email_logs(organization_id, created_at);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(29, '029_viyaan_connect_phase4_email_team_notifications', new Date().toISOString());
    console.log('[Migration] Applied: 029_viyaan_connect_phase4_email_team_notifications');
  }

  // Migration 30: VIYAAN CONNECT Phase 5 — AI Suggestions, Bounded Automation Workflows & Privacy Governance (Additive)
  if (!appliedVersions.has(30)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS connect_ai_suggestions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        suggestion_type TEXT NOT NULL DEFAULT 'SUMMARY_AND_DRAFT',
        intent TEXT NOT NULL DEFAULT 'GENERAL_ENQUIRY',
        sentiment TEXT NOT NULL DEFAULT 'NEUTRAL',
        urgency TEXT NOT NULL DEFAULT 'NORMAL',
        topics_json TEXT NOT NULL DEFAULT '[]',
        summary_text TEXT NOT NULL,
        draft_reply_text TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
        generated_by_model TEXT NOT NULL DEFAULT 'deterministic-grounded',
        reviewed_by TEXT,
        reviewed_at TEXT,
        sent_message_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connect_workflows (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        trigger_event TEXT NOT NULL,
        conditions_json TEXT NOT NULL DEFAULT '{}',
        actions_json TEXT NOT NULL DEFAULT '[]',
        is_enabled INTEGER NOT NULL DEFAULT 1,
        max_executions_per_conversation INTEGER NOT NULL DEFAULT 3,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connect_workflow_runs (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        conversation_id TEXT,
        trigger_event TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL,
        actions_executed_json TEXT NOT NULL DEFAULT '[]',
        error_message TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(organization_id, workflow_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS connect_privacy_requests (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        request_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'COMPLETED',
        requested_by TEXT NOT NULL,
        reason TEXT,
        summary_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sq_ai_sugg_conv ON connect_ai_suggestions(organization_id, conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sq_wf_org ON connect_workflows(organization_id, trigger_event, is_enabled);
      CREATE INDEX IF NOT EXISTS idx_sq_wf_runs_org ON connect_workflow_runs(organization_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_sq_priv_req_org ON connect_privacy_requests(organization_id, created_at);
    `);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(30, '030_viyaan_connect_phase5_ai_workflows_privacy', new Date().toISOString());
    console.log('[Migration] Applied: 030_viyaan_connect_phase5_ai_workflows_privacy');
  }

  // Migration 31: Intelligent Data Import Manager — Import Ownership, Progress, Cancellation & Test/Protection Flags (Additive)
  if (!appliedVersions.has(31)) {
    const hasTable = (table: string) =>
      Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table));

    const safeAddCol = (table: string, colDef: string) => {
      if (!hasTable(table)) return;
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
      } catch (err: any) {
        if (!String(err?.message || '').toLowerCase().includes('duplicate column')) throw err;
      }
    };

    const safeCreateIdx = (table: string, sql: string) => {
      if (!hasTable(table)) return;
      try {
        db.exec(sql);
      } catch (err: any) {
        if (!String(err?.message || '').toLowerCase().includes('no such column')) throw err;
      }
    };

    safeAddCol('imports', 'is_test_import INTEGER NOT NULL DEFAULT 0');
    safeAddCol('imports', 'is_protected INTEGER NOT NULL DEFAULT 0');
    safeAddCol('imports', 'cancel_requested INTEGER NOT NULL DEFAULT 0');
    safeAddCol('imports', 'processed_rows INTEGER NOT NULL DEFAULT 0');
    safeAddCol('imports', 'progress_percent INTEGER NOT NULL DEFAULT 0');
    safeAddCol('imports', 'last_heartbeat_at TEXT');
    safeAddCol('imports', 'batch_size INTEGER NOT NULL DEFAULT 100');
    safeAddCol('imports', 'timeout_ms INTEGER NOT NULL DEFAULT 120000');

    safeAddCol('projects', 'source_import_id TEXT');
    safeAddCol('properties', 'source_import_id TEXT');
    safeAddCol('buildings', 'source_import_id TEXT');
    safeAddCol('floors', 'source_import_id TEXT');
    safeAddCol('enquiries', 'source_import_id TEXT');

    safeCreateIdx('imports', `CREATE INDEX IF NOT EXISTS idx_sq_imports_org_test_status ON imports(organization_id, is_test_import, lifecycle_status, created_at);`);
    safeCreateIdx('imports', `CREATE INDEX IF NOT EXISTS idx_sq_imports_org_checksum ON imports(organization_id, source_sha256);`);
    safeCreateIdx('projects', `CREATE INDEX IF NOT EXISTS idx_sq_projects_src_imp ON projects(organization_id, source_import_id);`);
    safeCreateIdx('properties', `CREATE INDEX IF NOT EXISTS idx_sq_properties_src_imp ON properties(organization_id, source_import_id);`);
    safeCreateIdx('buildings', `CREATE INDEX IF NOT EXISTS idx_sq_buildings_src_imp ON buildings(source_import_id);`);
    safeCreateIdx('floors', `CREATE INDEX IF NOT EXISTS idx_sq_floors_src_imp ON floors(source_import_id);`);
    safeCreateIdx('enquiries', `CREATE INDEX IF NOT EXISTS idx_sq_enquiries_src_imp ON enquiries(source_import_id);`);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(31, '031_intelligent_import_manager', new Date().toISOString());
    console.log('[Migration] Applied: 031_intelligent_import_manager');
  }

  // Migration 32: import provenance ownership lookup (additive). The cleanup
  // service uses this index to safely find legacy normalized records that have
  // immutable import provenance but predate source_import_id backfills.
  if (!appliedVersions.has(32)) {
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sq_source_provenance_org_import_entity
        ON source_provenance(organization_id, import_id, entity_type, entity_id);`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sq_import_rows_org_import_target
        ON import_rows(import_id, target_entity_type, target_entity_id);`);
    } catch (err: any) {
      const message = String(err?.message || '').toLowerCase();
      if (!message.includes('no such table') && !message.includes('no such column')) throw err;
    }
    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(32, '032_import_provenance_ownership_lookup', new Date().toISOString());
    console.log('[Migration] Applied: 032_import_provenance_ownership_lookup');
  }

  // Migration 33: High-throughput customer, provenance, contact, purchase & import_rows indexes
  if (!appliedVersions.has(33)) {
    const safeExecIdx = (sql: string) => {
      try {
        db.exec(sql);
      } catch (err: any) {
        const message = String(err?.message || '').toLowerCase();
        if (!message.includes('no such table') && !message.includes('no such column')) throw err;
      }
    };
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customers_org_src_imp ON customers(organization_id, source_import_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customers_org_status_created ON customers(organization_id, customer_status, created_at DESC);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customers_org_norm_name ON customers(organization_id, normalized_name);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customers_org_ext_code ON customers(organization_id, external_customer_code);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customer_contacts_org_cust ON customer_contacts(organization_id, customer_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customer_contacts_org_src_imp ON customer_contacts(organization_id, source_import_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customer_contacts_org_norm_val ON customer_contacts(organization_id, normalized_value);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customer_purchases_org_cust ON customer_purchases(organization_id, customer_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_customer_purchases_org_src_imp ON customer_purchases(organization_id, source_import_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_source_prov_org_entity ON source_provenance(organization_id, entity_type, entity_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_import_rows_target_id ON import_rows(target_entity_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_import_rows_imp_outcome ON import_rows(import_id, outcome_status, row_index);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_merge_history_merged_cust ON entity_merge_history(organization_id, merged_customer_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_ing_rec_org_imp ON ingestion_records(organization_id, import_id);`);
    safeExecIdx(`CREATE INDEX IF NOT EXISTS idx_sq_ing_dup_org_imp ON ingestion_duplicate_candidates(organization_id, import_id);`);

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(33, '033_data_foundation_performance_indexes', new Date().toISOString());
    console.log('[Migration] Applied: 033_data_foundation_performance_indexes');
  }

  // Migration 34: Normalize any legacy non-UUID saas_users / saas_memberships IDs (e.g. 'usr_staff', 'mem_usr_staff_...')
  // so every authenticated staff member receives a valid UUID userId & membershipId in Staff TenantContext.
  if (!appliedVersions.has(34)) {
    const hasUsers = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'saas_users'`).get());
    const hasMems = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'saas_memberships'`).get());
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (hasUsers && hasMems) {
      const nowIso = new Date().toISOString();
      db.exec('PRAGMA foreign_keys = OFF;');
      try {
        const users = db.prepare(`SELECT id FROM saas_users`).all() as Array<{ id: string }>;
        for (const u of users) {
          if (!uuidRe.test(String(u.id || ''))) {
            const nextUid = crypto.randomUUID();
            db.prepare(`UPDATE saas_memberships SET user_id = ?, updated_at = ? WHERE user_id = ?`).run(nextUid, nowIso, u.id);
            db.prepare(`UPDATE saas_users SET id = ?, updated_at = ? WHERE id = ?`).run(nextUid, nowIso, u.id);
          }
        }
        const mems = db.prepare(`SELECT id FROM saas_memberships`).all() as Array<{ id: string }>;
        for (const m of mems) {
          if (!uuidRe.test(String(m.id || ''))) {
            const nextMid = crypto.randomUUID();
            db.prepare(`UPDATE saas_memberships SET id = ?, updated_at = ? WHERE id = ?`).run(nextMid, nowIso, m.id);
          }
        }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }

    const insertMigration = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    insertMigration.run(34, '034_normalize_legacy_saas_uuids', new Date().toISOString());
    console.log('[Migration] Applied: 034_normalize_legacy_saas_uuids');
  }

  // Migration 35: Phase 3 Universal Matching Recommendation Feedback & Outcome Tracking
  if (!appliedVersions.has(35)) {
    const applyM35 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS matching_recommendation_feedback (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          catalog_item_id TEXT NOT NULL,
          industry TEXT NOT NULL DEFAULT 'real_estate',
          run_id TEXT,
          feedback_status TEXT NOT NULL DEFAULT 'PENDING',
          outcome_status TEXT NOT NULL DEFAULT 'OPEN',
          notes TEXT,
          mismatch_reason TEXT,
          match_score_snapshot REAL,
          confidence_snapshot REAL,
          recorded_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sq_mrf_org_customer_created
          ON matching_recommendation_feedback (organization_id, customer_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_mrf_org_item_created
          ON matching_recommendation_feedback (organization_id, catalog_item_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_mrf_org_outcome
          ON matching_recommendation_feedback (organization_id, outcome_status, created_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        35,
        '035_universal_matching_feedback',
        new Date().toISOString()
      );
    });
    applyM35();
    console.log('[Migration] Applied: 035_universal_matching_feedback');
  }

  // Migration 36: Phase 4 Permanent Customer Relationship Spaces & Opaque Token Security
  if (!appliedVersions.has(36)) {
    const applyM36 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS customer_relationship_spaces (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          active_token_version INTEGER NOT NULL DEFAULT 1,
          requires_verification INTEGER NOT NULL DEFAULT 1,
          last_accessed_at TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, customer_id)
        );
        CREATE TABLE IF NOT EXISTS relationship_space_tokens (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          relationship_space_id TEXT NOT NULL REFERENCES customer_relationship_spaces(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          token_version INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          revoked_at TEXT,
          revoked_reason TEXT,
          last_used_at TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS relationship_space_events (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          relationship_space_id TEXT NOT NULL REFERENCES customer_relationship_spaces(id) ON DELETE CASCADE,
          customer_id TEXT NOT NULL,
          idempotency_key TEXT,
          event_type TEXT NOT NULL,
          actor_type TEXT NOT NULL,
          actor_id TEXT,
          device_fingerprint TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sq_crs_org_customer
          ON customer_relationship_spaces (organization_id, customer_id);
        CREATE INDEX IF NOT EXISTS idx_sq_rst_org_space_status
          ON relationship_space_tokens (organization_id, relationship_space_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_rse_org_idempotency
          ON relationship_space_events (organization_id, idempotency_key)
          WHERE idempotency_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_sq_rse_org_space_created
          ON relationship_space_events (organization_id, relationship_space_id, created_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        36,
        '036_customer_relationship_spaces',
        new Date().toISOString()
      );
    });
    applyM36();
    console.log('[Migration] Applied: 036_customer_relationship_spaces');
  }

  // Migration 37: Phase 5 Universal Communication & Notification Infrastructure
  if (!appliedVersions.has(37)) {
    const applyM37 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS comm_outbox_messages (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT,
          channel TEXT NOT NULL,
          provider_name TEXT NOT NULL,
          message_category TEXT NOT NULL DEFAULT 'TRANSACTIONAL',
          recipient_address TEXT NOT NULL,
          template_id TEXT,
          subject TEXT,
          body_text TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          idempotency_key TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          next_retry_at TEXT,
          lease_owner TEXT,
          lease_expires_at TEXT,
          provider_message_id TEXT,
          error_class TEXT,
          error_code TEXT,
          error_message TEXT,
          dead_lettered_at TEXT,
          sent_at TEXT,
          delivered_at TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, idempotency_key)
        );
        CREATE TABLE IF NOT EXISTS comm_outbox_events (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          message_id TEXT NOT NULL REFERENCES comm_outbox_messages(id) ON DELETE CASCADE,
          previous_status TEXT,
          new_status TEXT NOT NULL,
          event_source TEXT NOT NULL,
          provider_event_id TEXT,
          detail TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS comm_api_keys (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          name TEXT NOT NULL,
          key_prefix TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE,
          scopes_json TEXT NOT NULL DEFAULT '["comm:send","comm:read"]',
          rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          last_used_at TEXT,
          revoked_at TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS customer_web_push_subscriptions (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          p256dh TEXT NOT NULL,
          auth_secret TEXT NOT NULL,
          device_label TEXT,
          user_agent TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          last_delivered_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, endpoint)
        );
        CREATE TABLE IF NOT EXISTS customer_notification_preferences (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          whatsapp_enabled INTEGER NOT NULL DEFAULT 1,
          sms_enabled INTEGER NOT NULL DEFAULT 1,
          telegram_enabled INTEGER NOT NULL DEFAULT 1,
          email_enabled INTEGER NOT NULL DEFAULT 1,
          web_push_enabled INTEGER NOT NULL DEFAULT 0,
          quiet_hours_start TEXT,
          quiet_hours_end TEXT,
          timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
          max_messages_per_day INTEGER NOT NULL DEFAULT 5,
          opted_out_all INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, customer_id)
        );
        CREATE TABLE IF NOT EXISTS comm_worker_heartbeats (
          worker_id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT 'RUNNING',
          active_jobs INTEGER NOT NULL DEFAULT 0,
          processed_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          retry_count INTEGER NOT NULL DEFAULT 0,
          avg_latency_ms REAL NOT NULL DEFAULT 0,
          last_heartbeat_at TEXT NOT NULL,
          started_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sq_com_queue_poll ON comm_outbox_messages (status, next_retry_at, created_at);
        CREATE INDEX IF NOT EXISTS idx_sq_com_org_created ON comm_outbox_messages (organization_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_com_org_customer ON comm_outbox_messages (organization_id, customer_id, created_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_coe_org_provider_event ON comm_outbox_events (organization_id, provider_event_id) WHERE provider_event_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_sq_coe_org_msg_created ON comm_outbox_events (organization_id, message_id, created_at ASC);
        CREATE INDEX IF NOT EXISTS idx_sq_cak_org_status ON comm_api_keys (organization_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_cwps_org_customer ON customer_web_push_subscriptions (organization_id, customer_id, status);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        37,
        '037_universal_communication_platform',
        new Date().toISOString()
      );
    });
    applyM37();
    console.log('[Migration] Applied: 037_universal_communication_platform');
  }

  // Migration 38: Phase 6 Universal Intelligence, Conversational Memory, AI Usage & Notification Intelligence Center
  if (!appliedVersions.has(38)) {
    const applyM38 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_memory_items (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          scope_type TEXT NOT NULL,
          customer_id TEXT,
          user_id TEXT,
          memory_kind TEXT NOT NULL,
          content TEXT NOT NULL,
          provenance_source TEXT NOT NULL,
          provenance_ref TEXT,
          confidence REAL NOT NULL DEFAULT 0.7,
          verified_at TEXT,
          retention_expires_at TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          corrected_by TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ai_usage_ledger (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          actor_type TEXT NOT NULL,
          actor_id TEXT,
          provider_type TEXT NOT NULL,
          model_name TEXT,
          fallback_used INTEGER NOT NULL DEFAULT 0,
          prompt_tokens INTEGER NOT NULL DEFAULT 0,
          completion_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          estimated_cost_usd REAL NOT NULL DEFAULT 0,
          latency_ms INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'OK',
          error_code TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS customer_ai_conversations (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          relationship_space_id TEXT,
          title TEXT NOT NULL DEFAULT 'Relationship Assistant',
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS customer_ai_messages (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL REFERENCES customer_ai_conversations(id) ON DELETE CASCADE,
          customer_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          evidence_json TEXT NOT NULL DEFAULT '[]',
          provider_type TEXT,
          model_name TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS viyaan_notifications (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          audience_type TEXT NOT NULL,
          customer_id TEXT,
          user_id TEXT,
          event_type TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'RELEVANT',
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          deep_link TEXT,
          group_key TEXT,
          dedupe_key TEXT,
          is_read INTEGER NOT NULL DEFAULT 0,
          read_at TEXT,
          delivery_channel TEXT NOT NULL DEFAULT 'IN_APP',
          outbox_message_id TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sq_aimem_org_scope ON ai_memory_items (organization_id, scope_type, customer_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_aiusage_org_created ON ai_usage_ledger (organization_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_caic_org_customer ON customer_ai_conversations (organization_id, customer_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_caim_org_conv ON customer_ai_messages (organization_id, conversation_id, created_at ASC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_vnotif_org_dedupe ON viyaan_notifications (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_sq_vnotif_org_audience ON viyaan_notifications (organization_id, audience_type, customer_id, user_id, is_read, created_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        38,
        '038_phase6_universal_intelligence_notifications',
        new Date().toISOString()
      );
    });
    applyM38();
    console.log('[Migration] Applied: 038_phase6_universal_intelligence_notifications');
  }

  // Migration 39: Phase 7 Complete Campaign Lifecycle, Archive, Safe Deletion & Recovery
  if (!appliedVersions.has(39)) {
    const safeAlter = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Column may already exist on migrated databases
      }
    };
    const applyM39 = db.transaction(() => {
      for (const tbl of ['campaign_studio_campaigns', 'comm_campaigns']) {
        const exists = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tbl));
        if (!exists) continue;
        safeAlter(`ALTER TABLE ${tbl} ADD COLUMN scheduled_at TEXT;`);
        safeAlter(`ALTER TABLE ${tbl} ADD COLUMN paused_at TEXT;`);
        safeAlter(`ALTER TABLE ${tbl} ADD COLUMN archived_at TEXT;`);
        safeAlter(`ALTER TABLE ${tbl} ADD COLUMN deleted_at TEXT;`);
        safeAlter(`ALTER TABLE ${tbl} ADD COLUMN deleted_by TEXT;`);
        safeAlter(`ALTER TABLE ${tbl} ADD COLUMN deleted_reason TEXT;`);
        safeAlter(`ALTER TABLE ${tbl} ADD COLUMN previous_status TEXT;`);
      }
      safeAlter(`CREATE INDEX IF NOT EXISTS idx_sq_csc_org_active_status ON campaign_studio_campaigns (organization_id, deleted_at, status, updated_at DESC);`);
      safeAlter(`CREATE INDEX IF NOT EXISTS idx_sq_comm_camp_org_active ON comm_campaigns (organization_id, deleted_at, status, created_at DESC);`);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        39,
        '039_phase7_campaign_lifecycle_and_safe_delete',
        new Date().toISOString()
      );
    });
    applyM39();
    console.log('[Migration] Applied: 039_phase7_campaign_lifecycle_and_safe_delete');
  }

  if (!appliedVersions.has(40)) {
    const applyM40 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webhook_endpoints (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          name TEXT NOT NULL,
          target_url TEXT NOT NULL,
          event_types_json TEXT NOT NULL DEFAULT '["*"]',
          signing_secret_encrypted TEXT NOT NULL,
          signing_secret_prefix TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          max_retries INTEGER NOT NULL DEFAULT 5,
          last_triggered_at TEXT,
          last_success_at TEXT,
          last_error TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS webhook_deliveries (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
          event_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          signature_header TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          http_status INTEGER,
          response_excerpt TEXT,
          error_message TEXT,
          next_retry_at TEXT,
          delivered_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, endpoint_id, event_id)
        );

        CREATE TABLE IF NOT EXISTS organization_onboarding_progress (
          organization_id TEXT NOT NULL,
          step_key TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          updated_by TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (organization_id, step_key)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_wh_ep_org ON webhook_endpoints (organization_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_wh_del_org_ep ON webhook_deliveries (organization_id, endpoint_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_wh_del_retry ON webhook_deliveries (status, next_retry_at);
        CREATE INDEX IF NOT EXISTS idx_sq_onb_org ON organization_onboarding_progress (organization_id, updated_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        40,
        '040_phase8_webhooks_and_onboarding_progress',
        new Date().toISOString()
      );
    });
    applyM40();
    console.log('[Migration] Applied: 040_phase8_webhooks_and_onboarding_progress');
  }

  // Migration 41: VIYAAN CONNECT — Universal Business Update Publishing, Delivery Lifecycle,
  // Granular Notification Categories, Organization Branding Logo, and Saved Transform Recipes
  if (!appliedVersions.has(41)) {
    const safeAlter = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Column may already exist
      }
    };
    const applyM41 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS business_updates (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          category TEXT NOT NULL DEFAULT 'ANNOUNCEMENT',
          image_url TEXT,
          attachment_url TEXT,
          attachment_name TEXT,
          audience_rule TEXT NOT NULL DEFAULT 'INDIVIDUAL',
          target_customer_id TEXT,
          target_project_id TEXT,
          target_location TEXT,
          channels_json TEXT NOT NULL DEFAULT '["PERSONAL_SPACE","WEB_PUSH"]',
          template_id TEXT,
          status TEXT NOT NULL DEFAULT 'DRAFT',
          scheduled_at TEXT,
          published_at TEXT,
          expires_at TEXT,
          archived_at TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS business_update_deliveries (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          update_id TEXT NOT NULL REFERENCES business_updates(id) ON DELETE CASCADE,
          customer_id TEXT NOT NULL,
          rendered_title TEXT NOT NULL,
          rendered_body TEXT NOT NULL,
          relationship_space_url TEXT,
          channel TEXT NOT NULL DEFAULT 'PERSONAL_SPACE',
          delivery_status TEXT NOT NULL DEFAULT 'CREATED',
          outbox_message_id TEXT,
          provider_message_id TEXT,
          error_message TEXT,
          viewed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, update_id, customer_id, channel)
        );

        CREATE TABLE IF NOT EXISTS data_transform_recipes (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          target_entity TEXT NOT NULL DEFAULT 'CUSTOMERS',
          steps_json TEXT NOT NULL DEFAULT '[]',
          date_locale_preference TEXT NOT NULL DEFAULT 'DMY',
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sq_bupd_org_status ON business_updates (organization_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_bupddel_org_cust ON business_update_deliveries (organization_id, customer_id, channel, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_bupddel_org_upd ON business_update_deliveries (organization_id, update_id, delivery_status);
        CREATE INDEX IF NOT EXISTS idx_sq_bupddel_outbox ON business_update_deliveries (outbox_message_id) WHERE outbox_message_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_sq_dtr_org ON data_transform_recipes (organization_id, updated_at DESC);
      `);

      const prefExists = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customer_notification_preferences'`).get());
      if (prefExists) {
        safeAlter(`ALTER TABLE customer_notification_preferences ADD COLUMN category_prefs_json TEXT NOT NULL DEFAULT '{}';`);
      }

      const orgSettingsExists = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'saas_organization_settings'`).get());
      if (orgSettingsExists) {
        safeAlter(`ALTER TABLE saas_organization_settings ADD COLUMN logo_url TEXT;`);
        safeAlter(`ALTER TABLE saas_organization_settings ADD COLUMN tagline TEXT;`);
        safeAlter(`ALTER TABLE saas_organization_settings ADD COLUMN primary_color TEXT;`);
        safeAlter(`ALTER TABLE saas_organization_settings ADD COLUMN support_email TEXT;`);
        safeAlter(`ALTER TABLE saas_organization_settings ADD COLUMN support_phone TEXT;`);
        safeAlter(`ALTER TABLE saas_organization_settings ADD COLUMN website_url TEXT;`);
        // Backfill NOVA tenant settings row with real existing logo asset if blank (tenant data only)
        try {
          db.prepare(
            `UPDATE saas_organization_settings
             SET logo_url = COALESCE(NULLIF(logo_url, ''), '/nova-logo.png'),
                 tagline = COALESCE(NULLIF(tagline, ''), 'Verified Real Estate & Plot Intelligence'),
                 primary_color = COALESCE(NULLIF(primary_color, ''), '#d4af37')
             WHERE organization_id IN (SELECT id FROM saas_organizations WHERE slug = 'nova')`
          ).run();
        } catch {}
      }

      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        41,
        '041_viyaan_connect_business_updates',
        new Date().toISOString()
      );
    });
    applyM41();
    console.log('[Migration] Applied: 041_viyaan_connect_business_updates');
  }

  // Migration 42: VIYAAN CONNECT — Unified Communication Center, Bulk Relationship URL Distribution,
  // Manual vs Automated Delivery Tracking, and Relationship Space Last-Shared Timestamp
  if (!appliedVersions.has(42)) {
    const safeAlter = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Column may already exist
      }
    };
    const applyM42 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS comm_distribution_batches (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          name TEXT NOT NULL,
          purpose TEXT NOT NULL DEFAULT 'RELATIONSHIP_URL_SHARE',
          channel TEXT NOT NULL,
          delivery_mode TEXT NOT NULL,
          subject_template TEXT,
          body_template TEXT NOT NULL,
          template_id TEXT,
          target_project_id TEXT,
          segment_id TEXT,
          status TEXT NOT NULL DEFAULT 'READY',
          total_recipients INTEGER NOT NULL DEFAULT 0,
          eligible_count INTEGER NOT NULL DEFAULT 0,
          excluded_count INTEGER NOT NULL DEFAULT 0,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS comm_distribution_items (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          batch_id TEXT NOT NULL REFERENCES comm_distribution_batches(id) ON DELETE CASCADE,
          customer_id TEXT NOT NULL,
          customer_name TEXT NOT NULL,
          recipient_address TEXT,
          relationship_space_id TEXT,
          relationship_space_url TEXT,
          rendered_subject TEXT,
          rendered_body TEXT NOT NULL,
          channel TEXT NOT NULL,
          delivery_mode TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ELIGIBLE',
          exclusion_reason TEXT,
          outbox_message_id TEXT,
          provider_message_id TEXT,
          error_message TEXT,
          opened_at TEXT,
          confirmed_sent_at TEXT,
          delivered_at TEXT,
          confirmed_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, batch_id, customer_id)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_cdb_org_created ON comm_distribution_batches (organization_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_cdi_org_batch ON comm_distribution_items (organization_id, batch_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_cdi_org_cust ON comm_distribution_items (organization_id, customer_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_cdi_outbox ON comm_distribution_items (outbox_message_id) WHERE outbox_message_id IS NOT NULL;
      `);

      const spaceExists = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customer_relationship_spaces'`).get());
      if (spaceExists) {
        safeAlter(`ALTER TABLE customer_relationship_spaces ADD COLUMN last_shared_at TEXT;`);
      }

      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        42,
        '042_viyaan_connect_distribution_center',
        new Date().toISOString()
      );
    });
    applyM42();
    console.log('[Migration] Applied: 042_viyaan_connect_distribution_center');
  }

  // Migration 43: Safe Customer Soft-Deletion + Assigned Employee + Distribution Batch Pause/Skip
  const m43Exists = db.prepare('SELECT version FROM schema_migrations WHERE version = 43').get();
  if (!m43Exists) {
    const applyM43 = db.transaction(() => {
      const safeAlter = (sql: string) => {
        try {
          db.exec(sql);
        } catch (err: any) {
          if (!String(err?.message || '').includes('duplicate column')) throw err;
        }
      };

      const custExists = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customers'`).get());
      if (custExists) {
        safeAlter(`ALTER TABLE customers ADD COLUMN deleted_at TEXT;`);
        safeAlter(`ALTER TABLE customers ADD COLUMN deleted_by TEXT;`);
        safeAlter(`ALTER TABLE customers ADD COLUMN delete_reason TEXT;`);
        safeAlter(`ALTER TABLE customers ADD COLUMN assigned_to_user_id TEXT;`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_sq_customers_org_deleted ON customers (organization_id, deleted_at);`);
      }

      const batchesExists = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'comm_distribution_batches'`).get());
      if (batchesExists) {
        safeAlter(`ALTER TABLE comm_distribution_batches ADD COLUMN paused_at TEXT;`);
      }

      const itemsExists = Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'comm_distribution_items'`).get());
      if (itemsExists) {
        safeAlter(`ALTER TABLE comm_distribution_items ADD COLUMN skipped_at TEXT;`);
      }

      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        43,
        '043_customer_soft_delete_and_comm_skip',
        new Date().toISOString()
      );
    });
    applyM43();
    console.log('[Migration] Applied: 043_customer_soft_delete_and_comm_skip');
  }

  // Migration 44: Staff Web Push Subscriptions & Notification Preferences (Categories + Sound)
  const m44Exists = db.prepare('SELECT version FROM schema_migrations WHERE version = 44').get();
  if (!m44Exists) {
    const applyM44 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS staff_web_push_subscriptions (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          p256dh TEXT NOT NULL,
          auth_secret TEXT NOT NULL,
          device_label TEXT,
          user_agent TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          last_delivered_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, endpoint)
        );

        CREATE TABLE IF NOT EXISTS staff_notification_preferences (
          organization_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          in_app_enabled INTEGER NOT NULL DEFAULT 1,
          push_enabled INTEGER NOT NULL DEFAULT 1,
          sound_enabled INTEGER NOT NULL DEFAULT 0,
          categories_json TEXT NOT NULL DEFAULT '{"newCustomer":true,"newInquiry":true,"followup":true,"campaignCompleted":true,"campaignFailed":true,"deliveryFailure":true,"integrationDisconnected":true,"importCompleted":true,"importFailed":true,"systemAlert":true}',
          updated_at TEXT NOT NULL,
          PRIMARY KEY (organization_id, user_id)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_staff_push_org_user ON staff_web_push_subscriptions (organization_id, user_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_staff_push_org_status ON staff_web_push_subscriptions (organization_id, status, updated_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        44,
        '044_staff_web_push_and_notif_prefs',
        new Date().toISOString()
      );
    });
    applyM44();
    console.log('[Migration] Applied: 044_staff_web_push_and_notif_prefs');
  }

  // Migration 45: Stage 3B Unified Bulk Campaign Outbox Indexing, Priority & Scheduling
  const m45Exists = db.prepare('SELECT version FROM schema_migrations WHERE version = 45').get();
  if (!m45Exists) {
    const applyM45 = db.transaction(() => {
      const addColSafe = (table: string, colDef: string) => {
        try {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
        } catch {
          // Column already exists
        }
      };
      addColSafe('comm_outbox_messages', 'campaign_id TEXT');
      addColSafe('comm_outbox_messages', 'scheduled_for TEXT');
      addColSafe('comm_outbox_messages', 'priority INTEGER NOT NULL DEFAULT 50');

      addColSafe('business_updates', "target_customer_ids_json TEXT NOT NULL DEFAULT '[]'");
      addColSafe('business_updates', 'target_segment_id TEXT');
      addColSafe('business_updates', "routing_mode TEXT NOT NULL DEFAULT 'EXPLICIT'");
      addColSafe('business_updates', 'destination_url TEXT');
      addColSafe('business_updates', 'audience_snapshot_json TEXT');
      addColSafe('business_updates', 'scheduled_claimed_at TEXT');
      addColSafe('business_updates', 'materialization_cursor INTEGER NOT NULL DEFAULT 0');
      addColSafe('business_updates', 'materialization_total INTEGER NOT NULL DEFAULT 0');
      addColSafe('business_updates', "materialization_status TEXT NOT NULL DEFAULT 'IDLE'");

      db.exec(`
        CREATE TABLE IF NOT EXISTS comm_rate_limit_buckets (
          organization_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          window_bucket TEXT NOT NULL,
          used_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (organization_id, channel, window_bucket)
        );
        CREATE INDEX IF NOT EXISTS idx_sq_com_org_campaign ON comm_outbox_messages (organization_id, campaign_id, status);
        CREATE INDEX IF NOT EXISTS idx_sq_com_sched_priority ON comm_outbox_messages (status, priority DESC, scheduled_for, created_at);
        CREATE INDEX IF NOT EXISTS idx_sq_com_org_priority_due ON comm_outbox_messages (organization_id, priority DESC, created_at);
        CREATE INDEX IF NOT EXISTS idx_sq_com_rate_window ON comm_outbox_messages (organization_id, channel, status, sent_at);
        CREATE INDEX IF NOT EXISTS idx_sq_bupd_sched_due ON business_updates (status, scheduled_at, scheduled_claimed_at);
        CREATE INDEX IF NOT EXISTS idx_sq_bupd_mat_status ON business_updates (materialization_status, scheduled_claimed_at);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        45,
        '045_stage3b_bulk_campaign_outbox',
        new Date().toISOString()
      );
    });
    applyM45();
    console.log('[Migration] Applied: 045_stage3b_bulk_campaign_outbox');
  }

  // Migration 46: Stage 3C + 3D + 3E Customer Engagement Intelligence & Campaign Automation
  const m46Exists = db.prepare('SELECT version FROM schema_migrations WHERE version = 46').get();
  if (!m46Exists) {
    const applyM46 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS customer_reply_classifications (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          direction TEXT NOT NULL DEFAULT 'INBOUND',
          message_text TEXT NOT NULL,
          intent TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 0.5,
          requires_human_review INTEGER NOT NULL DEFAULT 1,
          review_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
          reviewed_intent TEXT,
          reviewed_by TEXT,
          reviewed_at TEXT,
          matched_signals_json TEXT NOT NULL DEFAULT '[]',
          activity_id TEXT,
          followup_id TEXT,
          provider_message_id TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS retention_automation_rules (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          trigger_type TEXT NOT NULL,
          trigger_config_json TEXT NOT NULL DEFAULT '{}',
          channels_json TEXT NOT NULL DEFAULT '["PERSONAL_SPACE","WEB_PUSH"]',
          routing_mode TEXT NOT NULL DEFAULT 'EXPLICIT',
          approval_mode TEXT NOT NULL DEFAULT 'REVIEW_BEFORE_SEND',
          message_title TEXT NOT NULL,
          message_template TEXT NOT NULL,
          destination_url TEXT,
          template_id TEXT,
          status TEXT NOT NULL DEFAULT 'DRAFT',
          last_evaluated_at TEXT,
          evaluation_claimed_at TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS retention_automation_runs (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          rule_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          dedupe_key TEXT NOT NULL,
          channel TEXT NOT NULL,
          outcome TEXT NOT NULL,
          outbox_message_id TEXT,
          reason TEXT,
          evidence_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, rule_id, dedupe_key)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_crc_org_cust ON customer_reply_classifications (organization_id, customer_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_crc_org_review ON customer_reply_classifications (organization_id, requires_human_review, review_status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_crc_org_prov_msg ON customer_reply_classifications (organization_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_sq_rar_org_status ON retention_automation_rules (organization_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sq_rarun_org_rule ON retention_automation_runs (organization_id, rule_id, created_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        46,
        '046_stage3cde_intelligence_automation',
        new Date().toISOString()
      );
    });
    applyM46();
    console.log('[Migration] Applied: 046_stage3cde_intelligence_automation');
  } else {
    try {
      db.exec(`ALTER TABLE retention_automation_rules ADD COLUMN evaluation_claimed_at TEXT;`);
    } catch {}
    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_crc_org_prov_msg ON customer_reply_classifications (organization_id, provider_message_id) WHERE provider_message_id IS NOT NULL;`);
    } catch {}
  }

  // Migration 047: Customer Relationship Space Firebase Cloud Messaging (FCM) Token Registry
  // Additive, isolated to customer Relationship Space; preserves all existing Web Push subscriptions untouched.
  const m47Exists = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 47').get();
  if (!m47Exists) {
    const applyM47 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS customer_fcm_tokens (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          relationship_space_id TEXT,
          token TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          device_label TEXT,
          platform TEXT NOT NULL DEFAULT 'WEB',
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          last_registered_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          last_accepted_at TEXT,
          invalidated_at TEXT,
          last_error_code TEXT,
          last_error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, token_hash)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_cfcm_org_cust_status
          ON customer_fcm_tokens (organization_id, customer_id, status, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_sq_cfcm_org_space_status
          ON customer_fcm_tokens (organization_id, relationship_space_id, status);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        47,
        '047_customer_fcm_push_tokens',
        new Date().toISOString()
      );
    });
    applyM47();
    console.log('[Migration] Applied: 047_customer_fcm_push_tokens');
  }

  // Migration 048: Multi-Tenant Branded Customer PWA, Device Sessions,
  // Distinct Engagement Tracking (opened/viewed/acknowledged), and Smart Recall Jobs
  const m48Exists = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 48').get();
  if (!m48Exists) {
    const safeAlter48 = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Column may already exist
      }
    };
    const applyM48 = db.transaction(() => {
      safeAlter48(`ALTER TABLE business_update_deliveries ADD COLUMN opened_at TEXT;`);
      safeAlter48(`ALTER TABLE business_update_deliveries ADD COLUMN acknowledged_at TEXT;`);
      safeAlter48(`ALTER TABLE business_updates ADD COLUMN recall_policy_json TEXT NOT NULL DEFAULT '{}';`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS relationship_space_device_sessions (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          relationship_space_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          token_version INTEGER NOT NULL DEFAULT 1,
          session_token_hash TEXT NOT NULL UNIQUE,
          device_label TEXT,
          user_agent_hash TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          revoked_at TEXT,
          revoke_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS update_recall_jobs (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          update_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          step_number INTEGER NOT NULL,
          channels_json TEXT NOT NULL DEFAULT '["WEB_PUSH","EMAIL"]',
          stop_on TEXT NOT NULL DEFAULT 'VIEWED',
          scheduled_for TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          outbox_message_id TEXT,
          selected_channel TEXT,
          stop_reason TEXT,
          lease_owner TEXT,
          lease_expires_at TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (organization_id, update_id, customer_id, step_number)
        );

        CREATE INDEX IF NOT EXISTS idx_sq_rsds_org_cust_status
          ON relationship_space_device_sessions (organization_id, customer_id, status, expires_at DESC);

        CREATE INDEX IF NOT EXISTS idx_sq_rsds_space_ver
          ON relationship_space_device_sessions (organization_id, relationship_space_id, token_version, status);

        CREATE INDEX IF NOT EXISTS idx_sq_urj_due
          ON update_recall_jobs (status, scheduled_for);

        CREATE INDEX IF NOT EXISTS idx_sq_urj_org_update_cust
          ON update_recall_jobs (organization_id, update_id, customer_id, status);

        CREATE INDEX IF NOT EXISTS idx_sq_urj_org_cust_sent
          ON update_recall_jobs (organization_id, customer_id, status, updated_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        48,
        '048_branded_pwa_and_smart_recall',
        new Date().toISOString()
      );
    });
    applyM48();
    console.log('[Migration] Applied: 048_branded_pwa_and_smart_recall');
  }

  // Migration 049: Customer Relationship Space 2.0
  // Private Customer Documents + Events, Customer Projects, Additive Booking/Purchase Fields, Safe QR Metadata
  const m49Exists = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 49').get();
  if (!m49Exists) {
    const safeAlter49 = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Column may already exist
      }
    };
    const applyM49 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS customer_documents (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          project_id TEXT,
          booking_id TEXT,
          title TEXT NOT NULL,
          description TEXT,
          category TEXT NOT NULL DEFAULT 'OTHER',
          original_filename TEXT NOT NULL,
          storage_bucket TEXT NOT NULL DEFAULT 'tenant-customer-documents',
          storage_key TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          file_size_bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          version_number INTEGER NOT NULL DEFAULT 1,
          replaced_by_document_id TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          expires_at TEXT,
          uploaded_by TEXT NOT NULL,
          revoked_by TEXT,
          revoked_at TEXT,
          revoke_reason TEXT,
          first_viewed_at TEXT,
          last_downloaded_at TEXT,
          download_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_document_events (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          document_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          actor_type TEXT NOT NULL,
          actor_id TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customer_projects (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          catalog_project_id TEXT,
          title TEXT NOT NULL,
          description TEXT,
          location TEXT,
          city TEXT,
          category TEXT,
          status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
          progress_percent INTEGER NOT NULL DEFAULT 0,
          start_date TEXT,
          expected_completion_date TEXT,
          milestones_json TEXT NOT NULL DEFAULT '[]',
          customer_notes TEXT,
          internal_notes TEXT,
          media_json TEXT NOT NULL DEFAULT '[]',
          archived_at TEXT,
          created_by TEXT NOT NULL,
          updated_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sq_cust_docs_org_cust_status
          ON customer_documents (organization_id, customer_id, status, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_sq_cust_docs_org_proj
          ON customer_documents (organization_id, project_id);

        CREATE INDEX IF NOT EXISTS idx_sq_cust_docs_org_booking
          ON customer_documents (organization_id, booking_id);

        CREATE INDEX IF NOT EXISTS idx_sq_cust_doc_events_org_doc
          ON customer_document_events (organization_id, document_id, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_sq_cust_projects_org_cust_status
          ON customer_projects (organization_id, customer_id, archived_at, updated_at DESC);
      `);
      safeAlter49(`ALTER TABLE customer_purchases ADD COLUMN customer_notes TEXT;`);
      safeAlter49(`ALTER TABLE customer_purchases ADD COLUMN payment_status TEXT;`);
      safeAlter49(`ALTER TABLE customer_purchases ADD COLUMN payment_milestones_json TEXT NOT NULL DEFAULT '[]';`);
      safeAlter49(`ALTER TABLE customer_purchases ADD COLUMN registration_status TEXT;`);
      safeAlter49(`ALTER TABLE customer_purchases ADD COLUMN show_amount_to_customer INTEGER NOT NULL DEFAULT 0;`);
      safeAlter49(`ALTER TABLE customer_purchases ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';`);
      safeAlter49(`ALTER TABLE customer_purchases ADD COLUMN archived_at TEXT;`);
      safeAlter49(`ALTER TABLE customer_relationship_spaces ADD COLUMN qr_download_count INTEGER NOT NULL DEFAULT 0;`);
      safeAlter49(`ALTER TABLE customer_relationship_spaces ADD COLUMN qr_last_downloaded_at TEXT;`);

      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        49,
        '049_customer_relationship_space_2_0',
        new Date().toISOString()
      );
    });
    applyM49();
    console.log('[Migration] Applied: 049_customer_relationship_space_2_0');
  }

  // Migration 050: Phase 6 — Enterprise Communication Scale, Reusable Template Lifecycle & Chunked WhatsApp Distribution
  const m50Exists = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 50').get();
  if (!m50Exists) {
    const safeAlter50 = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Column may already exist
      }
    };
    const applyM50 = db.transaction(() => {
      safeAlter50(`ALTER TABLE comm_templates ADD COLUMN template_scope TEXT NOT NULL DEFAULT 'INTERNAL_CRM';`);
      safeAlter50(`ALTER TABLE comm_templates ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0;`);
      safeAlter50(`ALTER TABLE comm_templates ADD COLUMN archived_at TEXT;`);
      safeAlter50(`ALTER TABLE comm_distribution_batches ADD COLUMN batch_size INTEGER NOT NULL DEFAULT 100;`);
      safeAlter50(`ALTER TABLE comm_distribution_batches ADD COLUMN concurrency INTEGER NOT NULL DEFAULT 4;`);
      safeAlter50(`ALTER TABLE comm_distribution_batches ADD COLUMN materialization_status TEXT NOT NULL DEFAULT 'COMPLETED';`);
      safeAlter50(`ALTER TABLE comm_distribution_batches ADD COLUMN materialization_cursor INTEGER NOT NULL DEFAULT 0;`);
      safeAlter50(`ALTER TABLE comm_distribution_batches ADD COLUMN config_json TEXT NOT NULL DEFAULT '{}';`);
      safeAlter50(`ALTER TABLE comm_distribution_batches ADD COLUMN provider_mode TEXT NOT NULL DEFAULT 'MANUAL_DELIVERY';`);
      safeAlter50(`ALTER TABLE comm_distribution_batches ADD COLUMN worker_claimed_at TEXT;`);
      safeAlter50(`ALTER TABLE comm_distribution_items ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;`);
      safeAlter50(`ALTER TABLE comm_distribution_items ADD COLUMN last_error_code TEXT;`);

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sq_comm_templates_org_scope
          ON comm_templates (organization_id, template_scope, is_archived, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_sq_bud_org_update_status
          ON business_update_deliveries (organization_id, update_id, delivery_status);

        CREATE INDEX IF NOT EXISTS idx_sq_cdi_org_batch_retry
          ON comm_distribution_items (organization_id, batch_id, status, updated_at);

        CREATE INDEX IF NOT EXISTS idx_sq_cdb_org_mat_status
          ON comm_distribution_batches (organization_id, status, materialization_status);
      `);

      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        50,
        '050_phase6_communication_scale',
        new Date().toISOString()
      );
    });
    applyM50();
    console.log('[Migration] Applied: 050_phase6_communication_scale');
  }

  // Migration 051: Phase 7 — Unified Data Management, Recovery/Trash, Storage Reconciliation & Scheduled Bulk Push
  const m51Exists = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 51').get();
  if (!m51Exists) {
    const safeAlter51 = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Column may already exist
      }
    };
    const applyM51 = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS organization_data_retention_policies (
          organization_id TEXT PRIMARY KEY,
          recovery_window_days INTEGER NOT NULL DEFAULT 30,
          notification_history_days INTEGER NOT NULL DEFAULT 90,
          communication_history_days INTEGER NOT NULL DEFAULT 180,
          temporary_records_days INTEGER NOT NULL DEFAULT 14,
          protect_financial_records INTEGER NOT NULL DEFAULT 1,
          protect_audit_logs INTEGER NOT NULL DEFAULT 1,
          updated_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS data_management_jobs (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          operation_type TEXT NOT NULL,
          category TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'QUEUED',
          total_items INTEGER NOT NULL DEFAULT 0,
          processed_items INTEGER NOT NULL DEFAULT 0,
          failed_items INTEGER NOT NULL DEFAULT 0,
          idempotency_key TEXT,
          filter_json TEXT NOT NULL DEFAULT '{}',
          summary_json TEXT NOT NULL DEFAULT '{}',
          error_message TEXT,
          requested_by TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_sq_dm_jobs_org_idem
          ON data_management_jobs (organization_id, idempotency_key)
          WHERE idempotency_key IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_sq_dm_jobs_org_status
          ON data_management_jobs (organization_id, status, created_at DESC);

        CREATE TABLE IF NOT EXISTS data_deletion_audit_logs (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          job_id TEXT,
          operation_type TEXT NOT NULL,
          category TEXT NOT NULL,
          action_mode TEXT NOT NULL,
          affected_count INTEGER NOT NULL DEFAULT 0,
          related_affected_count INTEGER NOT NULL DEFAULT 0,
          files_affected_count INTEGER NOT NULL DEFAULT 0,
          restorable INTEGER NOT NULL DEFAULT 0,
          recovery_expires_at TEXT,
          actor_user_id TEXT NOT NULL,
          actor_label TEXT,
          reason TEXT,
          filter_summary TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sq_dm_audit_org_created
          ON data_deletion_audit_logs (organization_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS storage_cleanup_queue (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          asset_kind TEXT NOT NULL,
          bucket_name TEXT NOT NULL,
          storage_key TEXT NOT NULL,
          entity_id TEXT,
          customer_id TEXT,
          status TEXT NOT NULL DEFAULT 'PENDING',
          attempt_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          requested_by TEXT,
          completed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sq_storage_cleanup_pending
          ON storage_cleanup_queue (organization_id, status, updated_at ASC);
      `);

      safeAlter51(`ALTER TABLE business_updates ADD COLUMN campaign_name TEXT;`);
      safeAlter51(`ALTER TABLE business_updates ADD COLUMN priority TEXT NOT NULL DEFAULT 'NORMAL';`);
      safeAlter51(`ALTER TABLE business_updates ADD COLUMN action_label TEXT;`);
      safeAlter51(`ALTER TABLE business_updates ADD COLUMN icon_url TEXT;`);
      safeAlter51(`ALTER TABLE business_updates ADD COLUMN deleted_at TEXT;`);
      safeAlter51(`ALTER TABLE business_updates ADD COLUMN deleted_by TEXT;`);

      safeAlter51(`ALTER TABLE comm_templates ADD COLUMN deleted_at TEXT;`);
      safeAlter51(`ALTER TABLE comm_templates ADD COLUMN deleted_by TEXT;`);

      safeAlter51(`ALTER TABLE customer_documents ADD COLUMN deleted_at TEXT;`);
      safeAlter51(`ALTER TABLE customer_documents ADD COLUMN deleted_by TEXT;`);
      safeAlter51(`ALTER TABLE customer_documents ADD COLUMN purge_after_at TEXT;`);
      safeAlter51(`ALTER TABLE customer_documents ADD COLUMN storage_delete_status TEXT NOT NULL DEFAULT 'ACTIVE';`);

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sq_bupd_org_scheduled
          ON business_updates (organization_id, status, scheduled_at);
        CREATE INDEX IF NOT EXISTS idx_sq_bupd_org_deleted
          ON business_updates (organization_id, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_sq_comm_templates_org_deleted
          ON comm_templates (organization_id, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_sq_cust_docs_org_deleted
          ON customer_documents (organization_id, deleted_at);
      `);

      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        51,
        '051_phase7_data_management',
        new Date().toISOString()
      );
    });
    applyM51();
    console.log('[Migration] Applied: 051_phase7_data_management');
  }

  // Migration 052: Phase 7.1 — Direct Purchase History Control & Instant Segment Updates
  const m52Exists = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 52').get();
  if (!m52Exists) {
    const safeExec52 = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Legacy partial SQLite test schemas or already-present columns
      }
    };
    const applyM52 = db.transaction(() => {
      safeExec52(`ALTER TABLE business_updates ADD COLUMN update_source TEXT NOT NULL DEFAULT 'CAMPAIGN';`);
      safeExec52(`ALTER TABLE customer_purchases ADD COLUMN deleted_at TEXT;`);
      safeExec52(`ALTER TABLE customer_purchases ADD COLUMN deleted_by TEXT;`);
      safeExec52(`CREATE INDEX IF NOT EXISTS idx_sq_bupd_org_source ON business_updates (organization_id, update_source, created_at);`);
      safeExec52(`CREATE INDEX IF NOT EXISTS idx_sq_cust_purchases_org_deleted ON customer_purchases (organization_id, deleted_at);`);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        52,
        '052_phase71_direct_customer_purchases_instant',
        new Date().toISOString()
      );
    });
    applyM52();
    console.log('[Migration] Applied: 052_phase71_direct_customer_purchases_instant');
  }

  // Migration 053: OpenWA Self-Hosted Gateway Provider & Campaign Platform metadata
  const m53Exists = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 53').get();
  if (!m53Exists) {
    const safeExec53 = (sql: string) => {
      try {
        db.exec(sql);
      } catch {
        // Legacy partial SQLite test schemas or already-present columns
      }
    };
    const applyM53 = db.transaction(() => {
      safeExec53(`ALTER TABLE comm_distribution_batches ADD COLUMN campaign_type TEXT;`);
      safeExec53(`ALTER TABLE comm_distribution_batches ADD COLUMN scheduled_for TEXT;`);
      safeExec53(`CREATE INDEX IF NOT EXISTS idx_sq_com_provider_msg_id ON comm_outbox_messages (provider_message_id) WHERE provider_message_id IS NOT NULL;`);
      safeExec53(`CREATE INDEX IF NOT EXISTS idx_sq_cdi_provider_msg_id ON comm_distribution_items (provider_message_id) WHERE provider_message_id IS NOT NULL;`);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        53,
        '053_openwa_provider_and_campaign_platform',
        new Date().toISOString()
      );
    });
    applyM53();
    console.log('[Migration] Applied: 053_openwa_provider_and_campaign_platform');
  }
}
