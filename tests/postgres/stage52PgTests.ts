import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { dataIntelligenceRouter } from '../../server/routes/dataIntelligenceApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage52PgTests(): Promise<void> {
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 5.2 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on all 4 Migration 0013 tables
    await withPostgresTransaction({}, async db => {
      const rlsTables = [
        'data_sources',
        'organization_custom_schemas',
        'data_catalog_assets',
        'schema_drift_events',
      ];
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [rlsTables]
      );
      assert.strictEqual(res.rows.length, rlsTables.length, 'All 4 Migration 0013 tables must exist in PostgreSQL');
      for (const row of res.rows) {
        assert.strictEqual(row.relrowsecurity, true, `${row.relname} must enable RLS`);
        assert.strictEqual(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);
      }
    });

    // 2. Run API tests strictly under restricted non-superuser role nova_app
    const appPassword = process.env.POSTGRES_TEST_APP_PASSWORD || 'Stage37LocalApp_2026';
    await withPostgresTransaction({}, async db => {
      await db.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPassword.replace(/'/g, "''")}'`);
    });
    config.postgres.appDatabaseUrl = buildRoleUrl(adminUrl, 'nova_app', appPassword);
    await resetPostgresPoolForTests();

    const app = express();
    app.use(express.json());
    app.use('/api/saas', saasRouter);
    app.use('/api/crm/data-intelligence', dataIntelligenceRouter);

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg52.a.${suffix}@alpha.test`;
    const emailB = `pg52.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG52 Alpha ${suffix}`,
          account: { displayName: 'PG52 Owner A', email: emailA, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;
    createdOrgIds.push(orgAId);

    const dataB = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG52 Beta ${suffix}`,
          account: { displayName: 'PG52 Owner B', email: emailB, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    // Org A registers source & custom schema under nova_app + RLS
    const srcRes = await fetch(`${base}/api/crm/data-intelligence/sources`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha ERP Export', sourceType: 'SPREADSHEET', dataClassification: 'CONFIDENTIAL' }),
    });
    assert.strictEqual(srcRes.status, 201, 'Org A data source creation must succeed under nova_app + RLS');

    const schRes = await fetch(`${base}/api/crm/data-intelligence/schemas`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entityKey: 'site_visit',
        displayName: 'Site Visit Log',
        fields: [{ key: 'visitor_name', label: 'Visitor Name', dataType: 'text', required: true }],
      }),
    });
    assert.strictEqual(schRes.status, 201, 'Org A custom schema creation must succeed under nova_app + RLS');

    // Org B sees zero Org A sources/schemas and gets 403 on header spoofing
    const orgBSources = ((await (
      await fetch(`${base}/api/crm/data-intelligence/sources`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any).sources;
    assert.strictEqual(orgBSources.length, 0, 'Org B must see zero Org A data sources under RLS');

    const orgBSchemas = ((await (
      await fetch(`${base}/api/crm/data-intelligence/schemas`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any).customSchemas;
    assert.strictEqual(orgBSchemas.length, 0, 'Org B must see zero Org A custom schemas under RLS');

    const spoofRes = await fetch(`${base}/api/crm/data-intelligence/observability`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(spoofRes.status, 403, 'Cross-tenant header spoofing on /data-intelligence/observability must return 403');

    console.log('PASS: Stage 5.2 Migration 0013 PostgreSQL RLS, sources, custom schemas, catalog, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          await db.query('DELETE FROM schema_drift_events WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM data_catalog_assets WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_custom_schemas WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM data_sources WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM audit_logs WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_invitations WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM membership_roles WHERE membership_id IN (SELECT id FROM organization_memberships WHERE organization_id = $1)', [orgId]);
          await db.query('DELETE FROM organization_memberships WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM role_permissions WHERE role_id IN (SELECT id FROM organization_roles WHERE organization_id = $1)', [orgId]);
          await db.query('DELETE FROM organization_roles WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_settings WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organizations WHERE id = $1', [orgId]);
        }
      );
    }
    if (createdEmails.length > 0) {
      await withPostgresTransaction({}, async db => {
        await db.query('DELETE FROM platform_users WHERE email = ANY($1::text[])', [createdEmails]);
      });
    }
  }
}
