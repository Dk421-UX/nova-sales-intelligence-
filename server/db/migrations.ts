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
}
