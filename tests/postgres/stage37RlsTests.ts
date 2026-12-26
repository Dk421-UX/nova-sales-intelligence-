import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { config } from '../../server/config.ts';
import {
  acquireMigrationClient,
  assertRestrictedApplicationRole,
  getPostgresHealth,
  getPostgresPool,
  migrationStatus,
  resetPostgresPoolForTests,
  verifyApplicationDatabaseRole,
  verifyMigrations,
  withPostgresTransaction,
  withTenantTransaction,
} from '../../server/db/postgres/index.ts';
import {
  auditRepository,
  enquiryRepository,
  importRepository,
  projectRepository,
  propertyRepository,
} from '../../server/repositories/index.ts';
import { aiRouter } from '../../server/routes/aiApi.ts';
import { crmRouter } from '../../server/routes/crmApi.ts';
import { organizationRouter } from '../../server/routes/organizationApi.ts';
import { publicRouter } from '../../server/routes/publicApi.ts';
import {
  createOrganization,
  resolveTenantContextForSubject,
} from '../../server/services/tenant/index.ts';
import { tenantDomainService } from '../../server/services/tenantDomainService.ts';

const ALL_DOMAIN_TABLES = [
  'projects',
  'project_versions',
  'project_media',
  'project_sources',
  'layouts',
  'buildings',
  'floors',
  'properties',
  'property_geometry',
  'data_conflicts',
  'imports',
  'import_rows',
  'draft_changes',
  'audit_logs',
  'enquiries',
  'official_content_cache',
] as const;

function buildRoleConnectionUrl(baseUrl: string, roleName: string, password: string): string {
  const url = new URL(baseUrl);
  url.username = roleName;
  url.password = password;
  return url.toString();
}

function signTestJwt(user: { id: string; username: string; email: string; role: 'ADMIN' | 'CRM_STAFF'; fullName: string }) {
  return jwt.sign(user, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
}

export async function runStage37RlsTests() {
  const baseDatabaseUrl = process.env.DATABASE_URL;
  assert.ok(baseDatabaseUrl, 'DATABASE_URL must be set for Stage 3.7 RLS tests.');

  const status = await migrationStatus();
  const mig0004 = status.find(m => m.version === '0004');
  assert.ok(mig0004 && mig0004.applied && mig0004.checksumMatches, 'Migration 0004 must be applied with matching checksum');
  await verifyMigrations();

  const appPassword = crypto.randomBytes(24).toString('hex');
  const workerPassword = crypto.randomBytes(24).toString('hex');
  const appUrl = buildRoleConnectionUrl(baseDatabaseUrl, 'nova_app', appPassword);
  const workerUrl = buildRoleConnectionUrl(baseDatabaseUrl, 'nova_worker', workerPassword);

  const createdOrgIds: string[] = [];
  const createdAuthSubjects: string[] = [];
  const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const subjectA = `stage37-owner-a-${runTag}`;
  const subjectB = `stage37-owner-b-${runTag}`;
  createdAuthSubjects.push(subjectA, subjectB);

  let workerPool: Pool | null = null;
  const prevAppUrl = process.env.DATABASE_APP_URL;
  const prevConfigAppUrl = config.postgres.appDatabaseUrl;
  const prevEnforce = process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;

  try {
    // 1. Verify RLS enabled & forced on all 16 domain tables via migration connection, and grant ephemeral login for local test roles
    const migClient = await acquireMigrationClient();
    try {
      const rlsCheck = await migClient.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [ALL_DOMAIN_TABLES]
      );
      assert.equal(rlsCheck.rows.length, ALL_DOMAIN_TABLES.length, 'All 16 domain tables must exist');
      for (const row of rlsCheck.rows) {
        assert.equal(row.relrowsecurity, true, `RLS must be enabled on ${row.relname}`);
        assert.equal(row.relforcerowsecurity, true, `FORCE ROW LEVEL SECURITY must be enabled on ${row.relname}`);
      }

      const roleAttr = await migClient.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('nova_app', 'nova_worker') ORDER BY rolname`
      );
      assert.equal(roleAttr.rows.length, 2);
      for (const r of roleAttr.rows) {
        assert.equal(r.rolsuper, false, `${r.rolname} must not be superuser`);
        assert.equal(r.rolbypassrls, false, `${r.rolname} must have NOBYPASSRLS`);
      }

      await migClient.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPassword}'`);
      await migClient.query(`ALTER ROLE nova_worker WITH LOGIN PASSWORD '${workerPassword}'`);
    } finally {
      migClient.release();
    }

    // 2. Verify privileged role rejection when enforcement is enabled
    delete process.env.DATABASE_APP_URL;
    config.postgres.appDatabaseUrl = '';
    process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = 'true';
    await resetPostgresPoolForTests();
    await assert.rejects(() => assertRestrictedApplicationRole(), /Refusing privileged PostgreSQL application role/);
    const badHealth = await getPostgresHealth({ bypassCache: true });
    assert.equal(badHealth.healthy, false, 'Health check must fail safely when connected as superuser under restricted-role enforcement');

    // 3. Switch application pool to restricted `nova_app` role
    process.env.DATABASE_APP_URL = appUrl;
    await resetPostgresPoolForTests();
    const roleStatus = await assertRestrictedApplicationRole();
    assert.equal(roleStatus.roleName, 'nova_app');
    assert.equal(roleStatus.isRestricted, true);
    const okHealth = await getPostgresHealth({ bypassCache: true });
    assert.equal(okHealth.healthy, true);
    assert.equal(okHealth.role?.roleName, 'nova_app');

    workerPool = new Pool({ connectionString: workerUrl, max: 2 });

    // 4. Seed two synthetic organizations (A & B) and rich cross-table records strictly through `nova_app`
    const slugA = `rls-a-${runTag}`.slice(0, 60).toLowerCase();
    const slugB = `rls-b-${runTag}`.slice(0, 60).toLowerCase();
    const orgA = await createOrganization({
      slug: slugA,
      displayName: 'RLS Alpha Co',
      creatorAuthSubject: subjectA,
      publicCatalogEnabled: true,
    });
    const orgB = await createOrganization({
      slug: slugB,
      displayName: 'RLS Beta Co',
      creatorAuthSubject: subjectB,
      publicCatalogEnabled: true,
    });
    createdOrgIds.push(orgA.organization.id, orgB.organization.id);

    const ctxA = await resolveTenantContextForSubject({ authSubject: subjectA, organizationId: orgA.organization.id });
    const ctxB = await resolveTenantContextForSubject({ authSubject: subjectB, organizationId: orgB.organization.id });

    const projA = await projectRepository.createProject(ctxA, {
      name: 'Alpha Estates',
      project_type: 'PLOT',
      location: 'Chennai',
      is_published: true,
    });
    const projADraft = await projectRepository.createProject(ctxA, {
      name: 'Alpha Private Unpublished',
      project_type: 'PLOT',
      location: 'Chennai',
      is_published: false,
    });
    const projB = await projectRepository.createProject(ctxB, {
      name: 'Beta Towers',
      project_type: 'APARTMENT',
      location: 'Bengaluru',
      is_published: true,
    });

    const layoutA = await projectRepository.uploadLayout(ctxA, projA.id, {
      name: 'Alpha Master Plan',
      layoutType: 'MASTER_PLAN',
      svgContent: '<svg></svg>',
      status: 'PUBLISHED',
    });
    const layoutB = await projectRepository.uploadLayout(ctxB, projB.id, {
      name: 'Beta Master Plan',
      layoutType: 'MASTER_PLAN',
      svgContent: '<svg></svg>',
      status: 'PUBLISHED',
    });

    const propA = await propertyRepository.createProperty(ctxA, {
      project_id: projA.id,
      property_type: 'PLOT',
      property_number: 'A-101',
      status: 'AVAILABLE',
      area_sqft: 1200,
    });
    const propADisposable = await propertyRepository.createProperty(ctxA, {
      project_id: projA.id,
      property_type: 'PLOT',
      property_number: 'A-102',
      status: 'AVAILABLE',
    });
    await propertyRepository.stageStatusUpdate(ctxA, propA.id, 'BOOKED'); // creates draft_changes row
    await propertyRepository.savePropertyGeometry(ctxA, propA.id, layoutA.id, { centerX: 10, centerY: 20 });

    const propB = await propertyRepository.createProperty(ctxB, {
      project_id: projB.id,
      property_type: 'APARTMENT',
      property_number: 'B-201',
      status: 'AVAILABLE',
      area_sqft: 1500,
    });
    await propertyRepository.savePropertyGeometry(ctxB, propB.id, layoutB.id, { centerX: 30, centerY: 40 });

    await importRepository.createImportPreview(ctxA, {
      filename: 'alpha.xlsx',
      detectedProjectId: projA.id,
      detectedSheetName: 'Sheet1',
      totalRows: 1,
      validRows: 1,
      conflictRows: 0,
      missingRows: 0,
      changeSummary: { newCount: 1 },
      rows: [{ rowIndex: 2, rawData: ['A-103'], normalizedData: { propertyNumber: 'A-103' }, validationStatus: 'VALID' }],
    });
    await importRepository.createImportPreview(ctxB, {
      filename: 'beta.xlsx',
      detectedProjectId: projB.id,
      detectedSheetName: 'Sheet1',
      totalRows: 1,
      validRows: 1,
      conflictRows: 0,
      missingRows: 0,
      changeSummary: { newCount: 1 },
      rows: [{ rowIndex: 2, rawData: ['B-202'], normalizedData: { propertyNumber: 'B-202' }, validationStatus: 'VALID' }],
    });

    await enquiryRepository.createEnquiry(ctxA, {
      projectId: projA.id,
      propertyId: propA.id,
      customerName: 'Alice A',
      customerPhone: '9000000001',
    });
    await enquiryRepository.createEnquiry(ctxB, {
      projectId: projB.id,
      propertyId: propB.id,
      customerName: 'Bob B',
      customerPhone: '9000000002',
    });

    // Seed buildings, floors, media, sources, conflicts, official cache under Org A and Org B via `nova_app`
    await withTenantTransaction(ctxA, async tx => {
      await tx.query(`INSERT INTO buildings (id, organization_id, project_id, name) VALUES ($1, $2, $3, 'Alpha Block')`, [`bld_a_${runTag}`, orgA.organization.id, projA.id]);
      await tx.query(`INSERT INTO floors (id, organization_id, building_id, floor_number, floor_name) VALUES ($1, $2, $3, 1, 'Floor 1')`, [`flr_a_${runTag}`, orgA.organization.id, `bld_a_${runTag}`]);
      await tx.query(`INSERT INTO project_media (id, organization_id, project_id, media_type, title, file_path, is_published) VALUES ($1, $2, $3, 'COVER_IMAGE', 'Cover A', '/a.png', true)`, [`med_a_${runTag}`, orgA.organization.id, projA.id]);
      await tx.query(`INSERT INTO project_sources (id, organization_id, project_id, source_url, source_type) VALUES ($1, $2, $3, 'https://a.test', 'OFFICIAL_WEBSITE')`, [`src_a_${runTag}`, orgA.organization.id, projA.id]);
      await tx.query(`INSERT INTO data_conflicts (id, organization_id, project_id, property_id, field_name, source_a, value_a, source_b, value_b) VALUES ($1, $2, $3, $4, 'status', 'excel', 'AVAILABLE', 'crm', 'BOOKED')`, [`cnf_a_${runTag}`, orgA.organization.id, projA.id, propA.id]);
      await tx.query(`INSERT INTO official_content_cache (id, organization_id, project_id, source_url, title) VALUES ($1, $2, $3, 'https://a.test', 'Alpha')`, [`occ_a_${runTag}`, orgA.organization.id, projA.id]);
    });
    await withTenantTransaction(ctxB, async tx => {
      await tx.query(`INSERT INTO buildings (id, organization_id, project_id, name) VALUES ($1, $2, $3, 'Beta Tower')`, [`bld_b_${runTag}`, orgB.organization.id, projB.id]);
      await tx.query(`INSERT INTO floors (id, organization_id, building_id, floor_number, floor_name) VALUES ($1, $2, $3, 1, 'Floor 1')`, [`flr_b_${runTag}`, orgB.organization.id, `bld_b_${runTag}`]);
      await tx.query(`INSERT INTO project_media (id, organization_id, project_id, media_type, title, file_path, is_published) VALUES ($1, $2, $3, 'COVER_IMAGE', 'Cover B', '/b.png', true)`, [`med_b_${runTag}`, orgB.organization.id, projB.id]);
      await tx.query(`INSERT INTO project_sources (id, organization_id, project_id, source_url, source_type) VALUES ($1, $2, $3, 'https://b.test', 'OFFICIAL_WEBSITE')`, [`src_b_${runTag}`, orgB.organization.id, projB.id]);
      await tx.query(`INSERT INTO data_conflicts (id, organization_id, project_id, property_id, field_name, source_a, value_a, source_b, value_b) VALUES ($1, $2, $3, $4, 'status', 'excel', 'BOOKED', 'crm', 'SOLD')`, [`cnf_b_${runTag}`, orgB.organization.id, projB.id, propB.id]);
      await tx.query(`INSERT INTO official_content_cache (id, organization_id, project_id, source_url, title) VALUES ($1, $2, $3, 'https://b.test', 'Beta')`, [`occ_b_${runTag}`, orgB.organization.id, projB.id]);
    });

    // -------------------------------------------------------------
    // TEST A: SELECT ISOLATION (NO WHERE organization_id FILTER!)
    // -------------------------------------------------------------
    await withTenantTransaction(ctxA, async tx => {
      const projects = await tx.query<{ id: string; organization_id: string }>(`SELECT id, organization_id FROM projects`);
      assert.ok(projects.rows.length >= 2);
      assert.ok(projects.rows.every(r => r.organization_id === orgA.organization.id), 'SELECT projects without WHERE must only return Org A');

      const directB = await tx.query(`SELECT id FROM projects WHERE id = $1`, [projB.id]);
      assert.equal(directB.rows.length, 0, 'Org A must not see Org B project by ID');

      const properties = await tx.query<{ id: string; organization_id: string }>(`SELECT id, organization_id FROM properties`);
      assert.ok(properties.rows.every(r => r.organization_id === orgA.organization.id), 'SELECT properties without WHERE must only return Org A');
    });

    await withTenantTransaction(ctxB, async tx => {
      const projects = await tx.query<{ id: string; organization_id: string }>(`SELECT id, organization_id FROM projects`);
      assert.ok(projects.rows.every(r => r.organization_id === orgB.organization.id), 'SELECT projects without WHERE must only return Org B');
      const directA = await tx.query(`SELECT id FROM projects WHERE id = $1`, [projA.id]);
      assert.equal(directA.rows.length, 0, 'Org B must not see Org A project by ID');
    });

    // -------------------------------------------------------------
    // TEST B: INSERT ISOLATION
    // -------------------------------------------------------------
    await withTenantTransaction(ctxA, async tx => {
      await assert.rejects(
        () => tx.query(
          `INSERT INTO projects (id, organization_id, slug, name, project_type, location)
           VALUES ($1, $2, $3, 'Spoofed B', 'PLOT', 'Mars')`,
          [`proj_spoof_${runTag}`, orgB.organization.id, `spoof-${runTag}`]
        ),
        (err: any) => err?.code === '42501',
        'RLS must reject INSERT assigning organization B under organization A context'
      );
    });

    // -------------------------------------------------------------
    // TEST C: UPDATE ISOLATION
    // -------------------------------------------------------------
    await withTenantTransaction(ctxA, async tx => {
      const updateOwn = await tx.query(`UPDATE projects SET city = 'Chennai Metro' WHERE id = $1`, [projA.id]);
      assert.equal(updateOwn.rowCount, 1);

      const updateOther = await tx.query(`UPDATE projects SET name = 'Hijacked Beta' WHERE id = $1`, [projB.id]);
      assert.equal(updateOther.rowCount, 0, 'UPDATE on Org B record under Org A context must affect 0 rows');

      await assert.rejects(
        () => tx.query(`UPDATE projects SET organization_id = $1 WHERE id = $2`, [orgB.organization.id, projA.id]),
        (err: any) => err?.code === '42501',
        'RLS WITH CHECK must reject reassigning organization_id from A to B'
      );
    });

    // -------------------------------------------------------------
    // TEST D: DELETE ISOLATION & APPEND-ONLY AUDIT LOGS
    // -------------------------------------------------------------
    await withTenantTransaction(ctxA, async tx => {
      const delOther = await tx.query(`DELETE FROM properties WHERE id = $1`, [propB.id]);
      assert.equal(delOther.rowCount, 0, 'DELETE on Org B property under Org A context must affect 0 rows');

      const delOwn = await tx.query(`DELETE FROM properties WHERE id = $1`, [propADisposable.id]);
      assert.equal(delOwn.rowCount, 1, 'Authorized DELETE on Org A property must succeed');
    });
    await assert.rejects(
      () => withTenantTransaction(ctxA, tx => tx.query(`DELETE FROM audit_logs WHERE project_id = $1`, [projA.id])),
      (err: any) => err?.code === '42501',
      'nova_app must not be allowed to DELETE audit_logs'
    );
    await assert.rejects(
      () => withTenantTransaction(ctxA, tx => tx.query(`UPDATE audit_logs SET action = 'TAMPERED' WHERE project_id = $1`, [projA.id])),
      (err: any) => err?.code === '42501',
      'nova_app must not be allowed to UPDATE audit_logs'
    );
    // Confirm propB is still untouched
    await withTenantTransaction(ctxB, async tx => {
      const checkB = await tx.query(`SELECT id FROM properties WHERE id = $1`, [propB.id]);
      assert.equal(checkB.rows.length, 1);
    });

    // -------------------------------------------------------------
    // TEST E: MISSING CONTEXT FAILS CLOSED
    // -------------------------------------------------------------
    await withPostgresTransaction({}, async tx => {
      for (const table of ALL_DOMAIN_TABLES) {
        const res = await tx.query(`SELECT count(*)::int AS cnt FROM ${table}`);
        assert.equal(res.rows[0].cnt, 0, `Missing context must return 0 rows for ${table}`);
      }
      const upd = await tx.query(`UPDATE projects SET name = 'NoCtx'`);
      assert.equal(upd.rowCount, 0);
      const del = await tx.query(`DELETE FROM projects`);
      assert.equal(del.rowCount, 0);
    });
    await assert.rejects(
      () => withPostgresTransaction({}, tx => tx.query(
        `INSERT INTO projects (id, organization_id, slug, name, project_type, location) VALUES ($1, $2, $3, 'NoCtx', 'PLOT', 'X')`,
        [`proj_noctx_${runTag}`, orgA.organization.id, `noctx-${runTag}`]
      )),
      (err: any) => err?.code === '42501'
    );

    // -------------------------------------------------------------
    // TEST F: INVALID CONTEXT FAILS SAFELY
    // -------------------------------------------------------------
    await withPostgresTransaction({}, async tx => {
      await tx.query(`SELECT set_config('app.organization_id', 'not-a-uuid', true)`);
      await tx.query(`SELECT set_config('app.tenant_mode', 'staff', true)`);
      const res = await tx.query(`SELECT count(*)::int AS cnt FROM projects`);
      assert.equal(res.rows[0].cnt, 0, 'Malformed app.organization_id must return 0 rows');

      await tx.query(`SELECT set_config('app.organization_id', $1, true)`, [orgA.organization.id]);
      await tx.query(`SELECT set_config('app.tenant_mode', 'superuser_mode', true)`);
      const badModeRes = await tx.query(`SELECT count(*)::int AS cnt FROM projects`);
      assert.equal(badModeRes.rows[0].cnt, 0, 'Invalid app.tenant_mode must return 0 rows');
    });

    // -------------------------------------------------------------
    // TEST G: POOL REUSE (COMMIT & ROLLBACK CLEANUP)
    // -------------------------------------------------------------
    const pool = getPostgresPool();
    await withTenantTransaction(ctxA, async tx => {
      const r = await tx.query(`SELECT count(*)::int AS cnt FROM projects`);
      assert.ok(r.rows[0].cnt >= 1);
    });
    // Reuse pooled connections directly without setting tenant context
    const c1 = await pool.connect();
    try {
      const s = await c1.query<{ org: string | null; cnt: number }>(
        `SELECT NULLIF(current_setting('app.organization_id', true), '') AS org, (SELECT count(*)::int FROM projects) AS cnt`
      );
      assert.equal(s.rows[0].org, null);
      assert.equal(s.rows[0].cnt, 0, 'Pooled connection after commit must not retain Org A visibility');
    } finally {
      c1.release();
    }

    await assert.rejects(
      () => withTenantTransaction(ctxB, async () => {
        throw new Error('force rollback');
      }),
      /force rollback/
    );
    const c2 = await pool.connect();
    try {
      const s = await c2.query<{ org: string | null; cnt: number }>(
        `SELECT NULLIF(current_setting('app.organization_id', true), '') AS org, (SELECT count(*)::int FROM projects) AS cnt`
      );
      assert.equal(s.rows[0].org, null);
      assert.equal(s.rows[0].cnt, 0, 'Pooled connection after rollback must not retain Org B visibility');
    } finally {
      c2.release();
    }

    // -------------------------------------------------------------
    // TEST H: ROLE BYPASS & WORKER ISOLATION ATTEMPTS
    // -------------------------------------------------------------
    const appClient = await pool.connect();
    try {
      await assert.rejects(() => appClient.query(`ALTER TABLE projects DISABLE ROW LEVEL SECURITY`), (e: any) => e?.code === '42501');
      await assert.rejects(() => appClient.query(`DROP POLICY projects_staff_isolation ON projects`), (e: any) => e?.code === '42501');
      await assert.rejects(() => appClient.query(`CREATE TABLE public.rogue_rls_test (id int)`), (e: any) => e?.code === '42501');
      await assert.rejects(() => appClient.query(`SELECT * FROM app_schema_migrations`), (e: any) => e?.code === '42501');
    } finally {
      appClient.release();
    }

    const workerClient = await workerPool.connect();
    try {
      await assert.rejects(() => workerClient.query(`ALTER TABLE properties DISABLE ROW LEVEL SECURITY`), (e: any) => e?.code === '42501');
      const noCtxWorker = await workerClient.query(`SELECT count(*)::int AS cnt FROM properties`);
      assert.equal(noCtxWorker.rows[0].cnt, 0, 'nova_worker without tenant context must see 0 rows');

      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT set_config('app.organization_id', $1, true)`, [orgA.organization.id]);
      await workerClient.query(`SELECT set_config('app.tenant_mode', 'system', true)`);
      const workerA = await workerClient.query<{ organization_id: string }>(`SELECT organization_id FROM imports`);
      assert.ok(workerA.rows.length >= 1 && workerA.rows.every(r => r.organization_id === orgA.organization.id));
      await workerClient.query('COMMIT');
    } finally {
      workerClient.release();
    }

    // -------------------------------------------------------------
    // TEST I: PUBLIC ACCESS ISOLATION UNDER RLS
    // -------------------------------------------------------------
    await withPostgresTransaction({ tenantContext: { organizationId: orgA.organization.id, source: 'public' } }, async tx => {
      const pubProjects = await tx.query<{ id: string }>(`SELECT id FROM projects`);
      assert.deepEqual(pubProjects.rows.map(r => r.id), [projA.id], 'Public mode must see ONLY published Org A projects');

      const pubProps = await tx.query<{ id: string }>(`SELECT id FROM properties`);
      assert.deepEqual(pubProps.rows.map(r => r.id), [propA.id], 'Public mode must see ONLY published Org A properties');

      // Internal tables must return 0 rows in public mode
      for (const internalTable of ['draft_changes', 'imports', 'import_rows', 'data_conflicts', 'audit_logs', 'enquiries', 'project_versions']) {
        const res = await tx.query(`SELECT count(*)::int AS cnt FROM ${internalTable}`);
        assert.equal(res.rows[0].cnt, 0, `Public mode must see 0 rows on internal table ${internalTable}`);
      }

      await tx.query(
        `INSERT INTO enquiries (id, organization_id, project_id, customer_name, customer_phone) VALUES ($1, $2, $3, 'Public Lead', '9999999999')`,
        [`enq_ok_${runTag}`, orgA.organization.id, projA.id]
      );
    });
    // Public mode cannot mutate projects/properties (RLS hides rows from UPDATE/DELETE -> 0 affected rows) or insert enquiries for Org B (42501)
    await withPostgresTransaction(
      { tenantContext: { organizationId: orgA.organization.id, source: 'public' } },
      async tx => {
        const pubUpd = await tx.query(`UPDATE projects SET name = 'PubTamper' WHERE id = $1`, [projA.id]);
        assert.equal(pubUpd.rowCount, 0, 'Public mode UPDATE on projects must affect 0 rows under RLS');
        const pubDel = await tx.query(`DELETE FROM properties WHERE id = $1`, [propA.id]);
        assert.equal(pubDel.rowCount, 0, 'Public mode DELETE on properties must affect 0 rows under RLS');
      }
    );
    await assert.rejects(
      () => withPostgresTransaction(
        { tenantContext: { organizationId: orgA.organization.id, source: 'public' } },
        tx => tx.query(
          `INSERT INTO enquiries (id, organization_id, project_id, customer_name, customer_phone) VALUES ($1, $2, $3, 'Mallory', '123')`,
          [`enq_bad_${runTag}`, orgB.organization.id, projB.id]
        )
      ),
      (e: any) => e?.code === '42501'
    );

    // -------------------------------------------------------------
    // TEST J: CROSS-TABLE JOIN ISOLATION & HTTP STACK UNDER `nova_app`
    // -------------------------------------------------------------
    await withTenantTransaction(ctxA, async tx => {
      const join1 = await tx.query<{ organization_id: string }>(
        `SELECT p.organization_id FROM projects p JOIN properties pr ON pr.project_id = p.id`
      );
      assert.ok(join1.rows.length >= 1 && join1.rows.every(r => r.organization_id === orgA.organization.id));

      const join2 = await tx.query<{ organization_id: string }>(
        `SELECT b.organization_id FROM buildings b JOIN floors f ON f.building_id = b.id`
      );
      assert.ok(join2.rows.length >= 1 && join2.rows.every(r => r.organization_id === orgA.organization.id));

      const join3 = await tx.query<{ organization_id: string }>(
        `SELECT i.organization_id FROM imports i JOIN import_rows ir ON ir.import_id = i.id`
      );
      assert.ok(join3.rows.length >= 1 && join3.rows.every(r => r.organization_id === orgA.organization.id));

      const join4 = await tx.query<{ organization_id: string }>(
        `SELECT pg.organization_id FROM property_geometry pg JOIN layouts l ON l.id = pg.layout_id`
      );
      assert.ok(join4.rows.length >= 1 && join4.rows.every(r => r.organization_id === orgA.organization.id));
    });

    // Full HTTP Express check running over `nova_app` restricted pool
    const app = express();
    app.use(express.json());
    app.use('/api/organizations', organizationRouter);
    app.use('/api/crm', crmRouter);
    app.use('/api/public', publicRouter);
    app.use('/api/ai', aiRouter);
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}/api`;
    try {
      const tokenA = signTestJwt({ id: subjectA, username: 'ownera', email: 'a@rls.test', role: 'ADMIN', fullName: 'Owner A' });
      const crmRes = await fetch(`${baseUrl}/crm/projects`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgA.organization.id },
      });
      assert.equal(crmRes.status, 200);
      const crmPayload = (await crmRes.json()) as any;
      assert.ok(crmPayload.projects.every((p: any) => p.organization_id === orgA.organization.id));

      const pubRes = await fetch(`${baseUrl}/public/projects`, {
        headers: { 'X-Organization-Slug': slugA },
      });
      assert.equal(pubRes.status, 200);
      const pubPayload = (await pubRes.json()) as any;
      assert.deepEqual(pubPayload.projects.map((p: any) => p.id), [projA.id]);

      const aiRes = await fetch(`${baseUrl}/ai/ask`, {
        method: 'POST',
        headers: { 'X-Organization-Slug': slugA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'List projects' }] }),
      });
      assert.equal(aiRes.status, 200);
      const aiPayload = (await aiRes.json()) as any;
      assert.equal(aiPayload.verifiedData.workspace, slugA);
      assert.equal(aiPayload.verifiedData.projects.some((p: any) => p.id === projB.id), false);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    // Verify audit log records from both orgs are isolated
    const logsA = await auditRepository.listAuditLogs(ctxA);
    assert.ok(logsA.every(l => l.organization_id === orgA.organization.id));
    // Cleanup temporary unused var warning check
    assert.ok(projADraft.id);
    assert.ok(tenantDomainService);
  } finally {
    if (workerPool) await workerPool.end().catch(() => {});
    if (prevAppUrl !== undefined) process.env.DATABASE_APP_URL = prevAppUrl;
    else delete process.env.DATABASE_APP_URL;
    config.postgres.appDatabaseUrl = prevConfigAppUrl;
    if (prevEnforce !== undefined) process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = prevEnforce;
    else delete process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;

    await resetPostgresPoolForTests();

    const cleanupClient = await acquireMigrationClient().catch(() => null);
    if (cleanupClient) {
      try {
        await cleanupClient.query('BEGIN');
        if (createdOrgIds.length > 0) {
          for (const tbl of [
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
            'role_permissions',
            'organization_memberships',
            'organization_roles',
            'organization_settings',
          ]) {
            await cleanupClient.query(`DELETE FROM ${tbl} WHERE organization_id = ANY($1::uuid[])`, [createdOrgIds]);
          }
          await cleanupClient.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [createdOrgIds]);
        }
        if (createdAuthSubjects.length > 0) {
          await cleanupClient.query(`DELETE FROM platform_users WHERE auth_subject = ANY($1::text[])`, [createdAuthSubjects]);
        }
        await cleanupClient.query('COMMIT');
        const origAppPass = prevAppUrl ? (() => { try { return decodeURIComponent(new URL(prevAppUrl).password); } catch { return ''; } })() : '';
        const origWorkerUrl = process.env.DATABASE_WORKER_URL || '';
        const origWorkerPass = origWorkerUrl ? (() => { try { return decodeURIComponent(new URL(origWorkerUrl).password); } catch { return ''; } })() : '';
        if (origAppPass) {
          const escapedApp = origAppPass.replace(/'/g, "''");
          await cleanupClient.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${escapedApp}'`);
        } else {
          await cleanupClient.query('ALTER ROLE nova_app WITH NOLOGIN PASSWORD NULL');
        }
        if (origWorkerPass) {
          const escapedWorker = origWorkerPass.replace(/'/g, "''");
          await cleanupClient.query(`ALTER ROLE nova_worker WITH LOGIN PASSWORD '${escapedWorker}'`);
        } else {
          await cleanupClient.query('ALTER ROLE nova_worker WITH NOLOGIN PASSWORD NULL');
        }
      } catch (err) {
        await cleanupClient.query('ROLLBACK').catch(() => {});
        console.error('Stage 3.7 RLS test cleanup failed:', err instanceof Error ? err.message : err);
      } finally {
        cleanupClient.release();
      }
    }
  }
}
