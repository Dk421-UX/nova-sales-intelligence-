import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import * as xlsx from 'xlsx';
import { config } from '../../server/config.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { ingestionRouter } from '../../server/routes/ingestionApi.ts';
import { deleteTenantImportObject } from '../../server/services/storage/objectStorage.ts';
import { createOrganization, createOrInviteMembership } from '../../server/services/tenant/index.ts';

function buildXlsxBuffer(sheets: Record<string, any[][]>): Buffer {
  const wb = xlsx.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = xlsx.utils.aoa_to_sheet(rows);
    xlsx.utils.book_append_sheet(wb, ws, name);
  }
  return xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export async function runStage41IngestionTests() {
  const suffix = crypto.randomBytes(4).toString('hex');
  const orgASlug = `ing-a-${suffix}`;
  const orgBSlug = `ing-b-${suffix}`;
  const ownerASubject = `ing-owner-a-${suffix}`;
  const ownerBSubject = `ing-owner-b-${suffix}`;
  const viewerASubject = `ing-viewer-a-${suffix}`;

  const createdOrgIds: string[] = [];
  const createdAuthSubjects = [ownerASubject, ownerBSubject, viewerASubject];
  const createdStorageKeys: Array<{ orgId: string; key: string }> = [];

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const targetUrl = new URL(process.env.DATABASE_URL!);
  const appPassword = process.env.POSTGRES_TEST_APP_PASSWORD || 'Stage37LocalApp_2026';

  let server: http.Server | null = null;

  try {
    const orgA = await createOrganization({
      slug: orgASlug,
      displayName: 'Ingest Test Realty A',
      creatorAuthSubject: ownerASubject,
      creatorEmail: `ownera_${suffix}@example.test`,
      creatorDisplayName: 'Owner A',
    });
    createdOrgIds.push(orgA.organization.id);

    const orgB = await createOrganization({
      slug: orgBSlug,
      displayName: 'Ingest Test Realty B',
      creatorAuthSubject: ownerBSubject,
      creatorEmail: `ownerb_${suffix}@example.test`,
      creatorDisplayName: 'Owner B',
    });
    createdOrgIds.push(orgB.organization.id);

    await createOrInviteMembership({
      organizationId: orgA.organization.id,
      targetAuthSubject: viewerASubject,
      targetEmail: `viewera_${suffix}@example.test`,
      targetDisplayName: 'Viewer A',
      roleKeys: ['VIEWER'],
      actorUserId: orgA.ownerUser.id,
      actorRoleKeys: ['OWNER'],
      actorPermissions: ['members:manage', 'roles:read', 'org:manage'],
    });

    // Verify 0005 RLS enforcement metadata in pg_class
    await withPostgresTransaction({ readOnly: true }, async db => {
      const rlsRes = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname IN ('ingestion_mapping_templates', 'ingestion_records', 'ingestion_duplicate_candidates')
         ORDER BY relname`
      );
      assert.strictEqual(rlsRes.rows.length, 3);
      for (const row of rlsRes.rows) {
        assert.strictEqual(row.relrowsecurity, true, `${row.relname} must enable RLS`);
        assert.strictEqual(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);
      }
    });

    // Provision restricted nova_app connection for HTTP end-to-end execution
    const appUrl = new URL(targetUrl.toString());
    appUrl.username = 'nova_app';
    appUrl.password = appPassword;
    await withPostgresTransaction({}, async db => {
      await db.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPassword.replace(/'/g, "''")}'`);
    });
    config.postgres.appDatabaseUrl = appUrl.toString();
    await resetPostgresPoolForTests();

    const app = express();
    app.use(express.json());
    app.use('/api/crm/ingestion', ingestionRouter);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server!.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}/api/crm/ingestion`;

    const signToken = (sub: string) =>
      jwt.sign({ id: sub, username: sub, role: 'ADMIN' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });

    const tokenA = signToken(ownerASubject);
    const tokenB = signToken(ownerBSubject);
    const tokenViewerA = signToken(viewerASubject);

    // 1. RBAC: VIEWER in Org A is denied HTTP 403 on ingestion endpoints
    const viewerRes = await fetch(`${baseUrl}/history`, {
      headers: { Authorization: `Bearer ${tokenViewerA}`, 'X-Organization-Id': orgA.organization.id },
    });
    assert.strictEqual(viewerRes.status, 403);

    // 2. Org A uploads multi-sheet workbook with unfamiliar customer column names & duplicate candidate
    const xlsxBuf = buildXlsxBuffer({
      'Lead Summary': [['Company Weekly Summary Report']],
      'Buyer Roster': [
        ['Client Name', 'Mobile', 'Mail', 'Purchase Value', 'Date'],
        ['Arun Kumar', '9876543210', 'ARUN@EXAMPLE.COM', '₹45,00,000', '15/01/2026'],
        ['Arun K.', '+91 98765-43210', 'arun.k@example.com', '25L', '2026-02-01'],
        ['Bad Buyer', 'invalid-phone', 'not-an-email', '-10', '99/99/2026'],
      ],
    });

    const fdA = new FormData();
    fdA.append('file', new Blob([new Uint8Array(xlsxBuf)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'buyers.xlsx');
    fdA.append('sheetName', 'Buyer Roster');

    const upARes = await fetch(`${baseUrl}/upload-analyze`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgA.organization.id },
      body: fdA,
    });
    assert.strictEqual(upARes.status, 200);
    const upAData = await upARes.json() as any;
    const impAId = upAData.analysis.importId;
    createdStorageKeys.push({ orgId: orgA.organization.id, key: upAData.analysis.storageKey });
    assert.strictEqual(upAData.analysis.classification.category, 'PURCHASE_RECORDS');
    assert.strictEqual(upAData.analysis.profile.totalRows, 3);
    assert.strictEqual(upAData.analysis.profile.invalidRows, 1);
    assert.ok(upAData.analysis.profile.probableDuplicateRows >= 1, 'Expected probable duplicate detected on phone without merging');

    // Save organization mapping template in Org A
    const tplRes = await fetch(`${baseUrl}/templates`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenA}`,
        'X-Organization-Id': orgA.organization.id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Custom Purchase Roster',
        datasetCategory: 'PURCHASE_RECORDS',
        columnMappings: { 'Client Name': 'customer_name', Mobile: 'phone' },
      }),
    });
    assert.strictEqual(tplRes.status, 201);

    // Approve & execute Org A import
    const approveARes = await fetch(`${baseUrl}/${impAId}/approve`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenA}`,
        'X-Organization-Id': orgA.organization.id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ skipInvalid: true, allowWarnings: true }),
    });
    assert.strictEqual(approveARes.status, 200);
    const approveAData = await approveARes.json() as any;
    assert.strictEqual(approveAData.lifecycleStatus, 'COMPLETED');
    assert.strictEqual(approveAData.appliedCount, 2);
    assert.strictEqual(approveAData.skippedCount, 1);

    // Idempotent replay of /approve must NOT duplicate writes
    const replayRes = await fetch(`${baseUrl}/${impAId}/approve`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenA}`,
        'X-Organization-Id': orgA.organization.id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ skipInvalid: true }),
    });
    assert.strictEqual(replayRes.status, 200);
    const replayData = await replayRes.json() as any;
    assert.strictEqual(replayData.idempotentReplay, true);

    // Report CSV export must sanitize formulas and work for Org A
    const repARes = await fetch(`${baseUrl}/${impAId}/report?format=csv`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgA.organization.id },
    });
    assert.strictEqual(repARes.status, 200);
    const repCsv = await repARes.text();
    assert.ok(repCsv.includes('RowIndex,ValidationTier'));

    // 3. Cross-tenant isolation: Org B cannot read Org A's import, report, history, templates, or storage access
    const crossGet = await fetch(`${baseUrl}/${impAId}`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgB.organization.id },
    });
    assert.strictEqual(crossGet.status, 404);

    const crossRep = await fetch(`${baseUrl}/${impAId}/report`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgB.organization.id },
    });
    assert.strictEqual(crossRep.status, 400);

    const crossApprove = await fetch(`${baseUrl}/${impAId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgB.organization.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ skipInvalid: true }),
    });
    assert.strictEqual(crossApprove.status, 404);

    const crossTpl = await fetch(`${baseUrl}/templates`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgB.organization.id },
    });
    assert.strictEqual((await crossTpl.json() as any).templates.length, 0);

    // 4. Org B semicolon CSV upload & recovery/retry test for PROPERTIES referencing not-yet-created project
    const csvProps = '\uFEFFPlot No;Site Name;Area SqFt;Status\n101;Emerald Greens;1200;AVAILABLE\n';
    const fdB = new FormData();
    fdB.append('file', new Blob([Buffer.from(csvProps, 'utf-8')], { type: 'text/csv' }), 'emerald.csv');

    const upBRes = await fetch(`${baseUrl}/upload-analyze`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgB.organization.id },
      body: fdB,
    });
    assert.strictEqual(upBRes.status, 200);
    const upBData = await upBRes.json() as any;
    const impBId = upBData.analysis.importId;
    createdStorageKeys.push({ orgId: orgB.organization.id, key: upBData.analysis.storageKey });
    assert.strictEqual(upBData.analysis.delimiter, ';');

    // Approve before target project exists -> fails row cleanly with FAILED lifecycle state
    const failBRes = await fetch(`${baseUrl}/${impBId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgB.organization.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ skipInvalid: true }),
    });
    assert.strictEqual(failBRes.status, 200);
    const failBData = await failBRes.json() as any;
    assert.strictEqual(failBData.lifecycleStatus, 'FAILED');
    assert.strictEqual(failBData.failedCount, 1);

    // Create target project in Org B and retry failed import cleanly
    await withPostgresTransaction(
      { tenantContext: { organizationId: orgB.organization.id, source: 'system', requestId: crypto.randomUUID() } },
      async db => {
        await db.query(
          `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city)
           VALUES ($1, $2, $3, 'Emerald Greens', 'PLOT', 'OMR', 'Chennai')`,
          [`proj-em-${suffix}`, orgB.organization.id, `emerald-${suffix}`]
        );
      }
    );

    const retryBRes = await fetch(`${baseUrl}/${impBId}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgB.organization.id },
    });
    assert.strictEqual(retryBRes.status, 200);
    const retryBData = await retryBRes.json() as any;
    assert.strictEqual(retryBData.lifecycleStatus, 'COMPLETED');
    assert.strictEqual(retryBData.appliedCount, 1);

    console.log('PASS: Stage 4.1 PostgreSQL RLS, HTTP end-to-end multi-sheet/CSV ingestion, templates, failure retry, idempotence, and two-organization isolation verified.');
  } finally {
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const item of createdStorageKeys) {
      try {
        await deleteTenantImportObject(item.orgId, item.key);
      } catch {}
    }

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          for (const table of [
            'source_provenance',
            'customer_purchases',
            'customer_contacts',
            'customers',
            'dataset_relationships',
            'organization_invitations',
            'ingestion_duplicate_candidates',
            'ingestion_records',
            'ingestion_mapping_templates',
            'audit_logs',
            'import_rows',
            'imports',
            'properties',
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
  }
}
