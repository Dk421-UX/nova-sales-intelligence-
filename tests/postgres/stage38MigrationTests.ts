import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { runNovaMigration } from '../../server/db/postgres/novaMigrationTool.ts';
import { withPostgresTransaction } from '../../server/db/postgres/transaction.ts';
import { createOrganization, resolveTenantContextForSubject } from '../../server/services/tenant/index.ts';

function buildSyntheticSqliteDb(dbPath: string, suffix: string): { adminUserId: string; staffUserId: string } {
  const schemaPath = path.resolve(process.cwd(), 'server/db/schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
  const db = new Database(dbPath);
  const now = '2026-01-15T10:00:00.000Z';

  try {
    db.exec(schemaSql);
    db.exec(`ALTER TABLE projects ADD COLUMN source TEXT DEFAULT 'OFFICIAL_WEBSITE';`);
    db.exec(`ALTER TABLE projects ADD COLUMN official_url TEXT;`);
    db.exec(`ALTER TABLE project_media ADD COLUMN source_type TEXT DEFAULT 'CRM_UPLOAD';`);
    db.exec(`ALTER TABLE project_media ADD COLUMN source_url TEXT;`);
    db.exec(`ALTER TABLE project_media ADD COLUMN is_verified INTEGER DEFAULT 1;`);
    db.exec(`ALTER TABLE project_media ADD COLUMN is_published INTEGER DEFAULT 1;`);
    db.exec(`ALTER TABLE project_media ADD COLUMN uploaded_by TEXT;`);

    // Allow deliberate orphan test fixtures in synthetic SQLite snapshot
    db.pragma('foreign_keys = OFF');

    const adminUserId = `usr-admin-${suffix}`;
    const staffUserId = `usr-staff-${suffix}`;

    db.prepare(
      `INSERT INTO users (id, username, email, password_hash, full_name, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'hash', ?, ?, 1, ?, ?)`
    ).run(adminUserId, `admin_${suffix}`, `admin_${suffix}@example.test`, 'Admin User', 'ADMIN', now, now);

    db.prepare(
      `INSERT INTO users (id, username, email, password_hash, full_name, role, is_active, created_at, updated_at)
       VALUES (?, ?, ?, 'hash', ?, ?, 1, ?, ?)`
    ).run(staffUserId, `staff_${suffix}`, `staff_${suffix}@example.test`, 'Staff User', 'CRM_STAFF', now, now);

    const p1 = `proj-1-${suffix}`;
    const p2 = `proj-2-${suffix}`;
    db.prepare(
      `INSERT INTO projects (id, slug, name, project_type, location, city, highlights, amenities, status, current_version, is_published, last_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, 'PLOT', 'East Coast Road', 'Chennai', '["Highway Access"]', '["Park"]', 'ACTIVE', 1, 1, ?, ?, ?)`
    ).run(p1, `plot-proj-${suffix}`, 'Synthetic Plots', now, now, now);

    db.prepare(
      `INSERT INTO projects (id, slug, name, project_type, location, city, highlights, amenities, status, current_version, is_published, last_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, 'APARTMENT', 'OMR', 'Chennai', '[]', '[]', 'ACTIVE', 1, 1, ?, ?, ?)`
    ).run(p2, `apt-proj-${suffix}`, 'Synthetic Apartments', now, now, now);

    db.prepare(
      `INSERT INTO project_versions (id, project_id, version_number, project_type, change_summary, performed_by, created_at)
       VALUES (?, ?, 1, 'PLOT', 'Initial import', 'system', ?)`
    ).run(`pv-1-${suffix}`, p1, now);

    const l1 = `lay-1-${suffix}`;
    db.prepare(
      `INSERT INTO layouts (id, project_id, name, layout_type, version, reference_stats, status, is_active, created_at, updated_at)
       VALUES (?, ?, 'Master Plan', 'MASTER_PLAN', '1.0', '{"total_plots":2}', 'PUBLISHED', 1, ?, ?)`
    ).run(l1, p1, now, now);

    const b1 = `bld-1-${suffix}`;
    const f1 = `flr-1-${suffix}`;
    db.prepare(
      `INSERT INTO buildings (id, project_id, name, total_floors, created_at) VALUES (?, ?, 'Tower A', 2, ?)`
    ).run(b1, p2, now);
    db.prepare(
      `INSERT INTO floors (id, building_id, floor_number, floor_name, created_at) VALUES (?, ?, 1, '1st Floor', ?)`
    ).run(f1, b1, now);

    const prop1 = `prop-1-${suffix}`;
    const prop2 = `prop-2-${suffix}`;
    db.prepare(
      `INSERT INTO properties (id, project_id, property_type, property_number, status, area_sqft, is_published, is_archived, is_superseded, has_pending_changes, last_verified_at, created_at, updated_at, published_at)
       VALUES (?, ?, 'PLOT', '101', 'AVAILABLE', 1200, 1, 0, 0, 0, ?, ?, ?, ?)`
    ).run(prop1, p1, now, now, now, now);

    // Valid property with NULL area_sqft (matches real NOVA anomaly)
    db.prepare(
      `INSERT INTO properties (id, project_id, property_type, property_number, status, area_sqft, building_id, floor_id, is_published, is_archived, is_superseded, has_pending_changes, last_verified_at, created_at, updated_at, published_at)
       VALUES (?, ?, 'APARTMENT', 'A-101', 'BOOKED', NULL, ?, ?, 1, 0, 0, 0, ?, ?, ?, ?)`
    ).run(prop2, p2, b1, f1, now, now, now, now);

    // Orphan property pointing to missing project (should be quarantined cleanly)
    db.prepare(
      `INSERT INTO properties (id, project_id, property_type, property_number, status, area_sqft, is_published, is_archived, is_superseded, has_pending_changes, last_verified_at, created_at, updated_at, published_at)
       VALUES (?, ?, 'PLOT', '999', 'AVAILABLE', 800, 1, 0, 0, 0, ?, ?, ?, ?)`
    ).run(`prop-orphan-${suffix}`, `proj-missing-${suffix}`, now, now, now, now);

    db.prepare(
      `INSERT INTO property_geometry (id, property_id, layout_id, geometry_type, center_x, center_y, created_at, updated_at)
       VALUES (?, ?, ?, 'POLYGON', 100, 200, ?, ?)`
    ).run(`geo-1-${suffix}`, prop1, l1, now, now);

    const imp1 = `imp-1-${suffix}`;
    db.prepare(
      `INSERT INTO imports (id, filename, uploaded_by, detected_project_id, total_rows, valid_rows, conflict_rows, missing_rows, status, change_summary, created_at)
       VALUES (?, 'daily.xlsx', 'admin', ?, 1, 1, 0, 0, 'APPLIED', '{"new_count":1}', ?)`
    ).run(imp1, p1, now);

    db.prepare(
      `INSERT INTO import_rows (id, import_id, row_index, raw_data, normalized_data, validation_status)
       VALUES (?, ?, 1, '{"plot":"101"}', '{"property_number":"101"}', 'VALID')`
    ).run(`ir-1-${suffix}`, imp1);

    // Orphan import row (should be quarantined)
    db.prepare(
      `INSERT INTO import_rows (id, import_id, row_index, raw_data, normalized_data, validation_status)
       VALUES (?, ?, 2, '{}', '{}', 'INVALID')`
    ).run(`ir-orphan-${suffix}`, `imp-missing-${suffix}`);

    db.prepare(
      `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, performed_by, user_role, created_at)
       VALUES (?, 'PROPERTY', ?, ?, 'UPDATE', 'admin', 'ADMIN', ?)`
    ).run(`aud-1-${suffix}`, prop1, p1, now);

    // Audit log with NULL project_id (matches real NOVA 425/537 audit_logs pattern)
    db.prepare(
      `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, performed_by, user_role, created_at)
       VALUES (?, 'CONFIG', 'system', NULL, 'CONFIG_CHANGE', 'admin', 'ADMIN', ?)`
    ).run(`aud-null-${suffix}`, now);

    db.prepare(
      `INSERT INTO enquiries (id, project_id, property_id, customer_name, customer_phone, status, created_at)
       VALUES (?, ?, ?, 'Lead One', '9999999999', 'NEW', ?)`
    ).run(`enq-1-${suffix}`, p1, prop1, now);

    return { adminUserId, staffUserId };
  } finally {
    db.close();
  }
}

export async function runStage38MigrationTests() {
  const suffix = crypto.randomBytes(4).toString('hex');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-stage38-test-'));
  const sqlitePath = path.join(tmpDir, 'synthetic_nova.db');
  const orgASlug = `stage38-a-${suffix}`;
  const orgBSlug = `stage38-b-${suffix}`;

  const createdOrgIds: string[] = [];
  const createdAuthSubjects: string[] = [];

  try {
    const { adminUserId, staffUserId } = buildSyntheticSqliteDb(sqlitePath, suffix);
    createdAuthSubjects.push(adminUserId, staffUserId, `owner-b-${suffix}`);

    // 1. Dry-run verification: must report exact counts/quarantines/anomalies without mutating PostgreSQL
    const dryRunReport = await runNovaMigration({
      sqlitePath,
      organizationSlug: orgASlug,
      organizationDisplayName: 'Stage 3.8 Synthetic Org A',
      dryRun: true,
    });

    assert.strictEqual(dryRunReport.mode, 'DRY_RUN');
    assert.strictEqual(dryRunReport.organizationId, null);
    assert.strictEqual(dryRunReport.anomalies.auditLogsWithNullProject, 1);
    assert.strictEqual(dryRunReport.anomalies.propertiesMissingArea, 1);
    assert.strictEqual(dryRunReport.quarantined.length, 2);

    const orgCheckAfterDryRun = await withPostgresTransaction({ readOnly: true }, async db => {
      const res = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM organizations WHERE slug = $1`, [orgASlug]);
      return Number(res.rows[0]?.count || '0');
    });
    assert.strictEqual(orgCheckAfterDryRun, 0, 'Dry run must not create target organization in PostgreSQL.');

    // 2. Create isolated Organization B with its own project before migrating Org A
    const orgB = await createOrganization({
      slug: orgBSlug,
      displayName: 'Stage 3.8 Isolation Org B',
      creatorAuthSubject: `owner-b-${suffix}`,
      creatorEmail: `owner-b-${suffix}@example.test`,
      creatorDisplayName: 'Org B Owner',
    });
    createdOrgIds.push(orgB.organization.id);

    await withPostgresTransaction(
      {
        tenantContext: {
          organizationId: orgB.organization.id,
          source: 'system',
          requestId: crypto.randomUUID(),
        },
      },
      async db => {
        await db.query(
          `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city)
           VALUES ($1, $2, $3, 'Org B Private', 'PLOT', 'Chennai', 'Chennai')`,
          [`proj-b-${suffix}`, orgB.organization.id, `priv-${suffix}`]
        );
      }
    );

    // 3. Apply synthetic migration for Org A
    const applyReport = await runNovaMigration({
      sqlitePath,
      organizationSlug: orgASlug,
      organizationDisplayName: 'Stage 3.8 Synthetic Org A',
      dryRun: false,
      batchSize: 1,
    });

    assert.strictEqual(applyReport.mode, 'APPLY');
    assert.ok(applyReport.organizationId, 'Applied migration must return created organizationId.');
    createdOrgIds.push(applyReport.organizationId);
    assert.strictEqual(applyReport.rlsVerification.verified, true, 'Post-migration RLS check must succeed.');
    assert.strictEqual(applyReport.rlsVerification.visibleProjectsViaAppRole, 2);
    assert.strictEqual(applyReport.rlsVerification.crossTenantProjectsVisibleToOtherOrg, 0);

    const byTable = new Map(applyReport.tables.map(t => [t.table, t]));
    assert.strictEqual(byTable.get('users')?.targetOrgCountAfter, 2);
    assert.strictEqual(byTable.get('projects')?.targetOrgCountAfter, 2);
    assert.strictEqual(byTable.get('properties')?.targetOrgCountAfter, 2);
    assert.strictEqual(byTable.get('properties')?.quarantinedCount, 1);
    assert.strictEqual(byTable.get('import_rows')?.targetOrgCountAfter, 1);
    assert.strictEqual(byTable.get('import_rows')?.quarantinedCount, 1);
    assert.strictEqual(byTable.get('audit_logs')?.targetOrgCountAfter, 2);

    // 4. Verify migrated user can resolve TenantContext via legacy authSubject
    const adminCtx = await resolveTenantContextForSubject({
      authSubject: adminUserId,
      organizationId: applyReport.organizationId,
      source: 'staff',
    });
    assert.ok(adminCtx.roleKeys.includes('ADMIN'));
    assert.ok(adminCtx.roleKeys.includes('OWNER'));

    const staffCtx = await resolveTenantContextForSubject({
      authSubject: staffUserId,
      organizationId: applyReport.organizationId,
      source: 'staff',
    });
    assert.ok(staffCtx.roleKeys.includes('INVENTORY_EDITOR'));

    // 5. Verify Org B cannot see Org A's migrated data through tenant-scoped RLS
    const orgBVisibleProjects = await withPostgresTransaction(
      {
        readOnly: true,
        tenantContext: {
          organizationId: orgB.organization.id,
          userId: orgB.ownerUser.id,
          membershipId: orgB.ownerMembership.id,
          source: 'staff',
          requestId: crypto.randomUUID(),
        },
      },
      async db => {
        await db.query(`SET LOCAL ROLE nova_app`);
        const res = await db.query<{ id: string }>(`SELECT id FROM projects`);
        return res.rows.map(r => r.id);
      }
    );
    assert.deepStrictEqual(orgBVisibleProjects, [`proj-b-${suffix}`]);

    // 6. Idempotent re-run must skip existing rows and preserve exact counts
    const rerunReport = await runNovaMigration({
      sqlitePath,
      organizationSlug: orgASlug,
      organizationDisplayName: 'Stage 3.8 Synthetic Org A',
      dryRun: false,
    });
    const rerunByTable = new Map(rerunReport.tables.map(t => [t.table, t]));
    assert.strictEqual(rerunByTable.get('projects')?.insertedCount, 0);
    assert.strictEqual(rerunByTable.get('projects')?.targetOrgCountAfter, 2);
    assert.strictEqual(rerunByTable.get('properties')?.insertedCount, 0);
    assert.strictEqual(rerunByTable.get('properties')?.targetOrgCountAfter, 2);
    assert.strictEqual(rerunByTable.get('audit_logs')?.insertedCount, 0);
    assert.strictEqual(rerunByTable.get('audit_logs')?.targetOrgCountAfter, 2);

    console.log('PASS: Stage 3.8 migration dry-run, apply, orphan quarantine, audit_logs NULL project_id handling, TenantContext resolution, RLS isolation, and idempotent re-run checks succeeded.');
  } finally {
    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        {
          tenantContext: {
            organizationId: orgId,
            source: 'system',
            requestId: crypto.randomUUID(),
          },
        },
        async db => {
          for (const table of [
            'official_content_cache',
            'enquiries',
            'audit_logs',
            'draft_changes',
            'import_rows',
            'imports',
            'data_conflicts',
            'property_geometry',
            'properties',
            'floors',
            'buildings',
            'layouts',
            'project_sources',
            'project_media',
            'project_versions',
            'projects',
            'membership_roles',
            'organization_memberships',
            'role_permissions',
            'organization_roles',
            'organization_settings',
          ]) {
            await db.query(`DELETE FROM "${table}" WHERE organization_id = $1`, [orgId]);
          }
          await db.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
        }
      );
    }
    if (createdAuthSubjects.length > 0) {
      await withPostgresTransaction({}, async db => {
        await db.query(`DELETE FROM platform_users WHERE auth_subject = ANY($1::text[])`, [createdAuthSubjects]);
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
