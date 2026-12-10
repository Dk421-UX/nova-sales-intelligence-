import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetRateLimitsForTests } from '../../server/middleware/security.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { aiBiRouter } from '../../server/routes/aiBiApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { intelligenceRouter } from '../../server/routes/intelligenceApi.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage54PgTests(): Promise<void> {
  resetRateLimitsForTests();
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 5.4 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on Stage 5.4 tables
    await withPostgresTransaction({}, async db => {
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname IN ('organization_matching_configs', 'property_matching_runs')`
      );
      assert.strictEqual(res.rows.length, 2, 'organization_matching_configs and property_matching_runs must exist');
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
    app.use('/api/crm/customers', customerRouter);
    app.use('/api/crm/intelligence', intelligenceRouter);
    app.use('/api/crm/ai-bi', aiBiRouter);

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg54.a.${suffix}@alpha.test`;
    const emailB = `pg54.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG54 Alpha ${suffix}`,
          account: { displayName: 'PG54 Owner A', email: emailA, password: 'StrongPassword123!' },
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
          companyName: `PG54 Beta ${suffix}`,
          account: { displayName: 'PG54 Owner B', email: emailB, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    // Seed Org A project + 2 available properties + 1 sold property under Org A tenant context
    const projAId = `proj_pg54_${suffix}`;
    const propA1 = `prop_pg54_1_${suffix}`;
    const propA2 = `prop_pg54_2_${suffix}`;
    const propA3 = `prop_pg54_3_${suffix}`;

    await withPostgresTransaction(
      { tenantContext: { organizationId: orgAId, source: 'system', requestId: crypto.randomUUID() } },
      async db => {
        await db.query(
          `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status)
           VALUES ($1, $2, $3, 'PG54 Green Park', 'PLOT', 'OMR', 'Chennai', 'ACTIVE')`,
          [projAId, orgAId, `pg54-green-park-${suffix}`]
        );
        await db.query(
          `INSERT INTO properties (id, organization_id, project_id, property_type, property_number, status, facing, area_sqft, price)
           VALUES
             ($1, $2, $3, 'PLOT', 'P-101', 'AVAILABLE', 'East', 1500, 2700000),
             ($4, $2, $3, 'PLOT', 'P-102', 'AVAILABLE', 'West', 1200, 2900000),
             ($5, $2, $3, 'PLOT', 'P-103', 'SOLD', 'East', 1500, 2400000)`,
          [propA1, orgAId, projAId, propA2, propA3]
        );
      }
    );

    // Create Org A customer + preferences under nova_app
    const custRes = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'Deepak Nair', city: 'Chennai' }),
    });
    assert.strictEqual(custRes.status, 201);
    const custAId = ((await custRes.json()) as any).customer.id as string;

    const prefRes = await fetch(`${base}/api/crm/customers/${custAId}/preferences`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preferredCities: ['Chennai'],
        preferredCategories: ['PLOT'],
        budgetMin: 2000000,
        budgetMax: 3000000,
        preferredAreaMinSqft: 1200,
        preferredFacing: 'East',
      }),
    });
    assert.strictEqual(prefRes.status, 200);

    // Run matching under nova_app + RLS
    const matchRes = await fetch(`${base}/api/crm/intelligence/matching/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: custAId, saveHistory: true }),
    });
    assert.strictEqual(matchRes.status, 201, 'Org A matching run must succeed under nova_app + RLS');
    const matchData = (await matchRes.json()) as any;
    assert.strictEqual(matchData.result.matches[0]?.property.propertyId, propA1, 'P-101 must rank #1 in PostgreSQL');
    assert.ok(matchData.result.excluded.some((e: any) => e.propertyId === propA3), 'SOLD P-103 must be excluded');

    // Update Org A matching config -> configVersion increments to 2
    const cfgRes = await fetch(`${base}/api/crm/intelligence/matching/config`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ weights: { budget: 45, area: 25, location: 10, facing: 10, propertyType: 5, otherPreferences: 5 } }),
    });
    assert.strictEqual(cfgRes.status, 200);

    // Historical run preserves config_version=1
    const histRes = (await (
      await fetch(`${base}/api/crm/intelligence/matching/history`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      })
    ).json()) as any;
    assert.strictEqual(histRes.runs.length, 1);
    assert.strictEqual(histRes.runs[0].config_version, 1);

    // Ask Assistant multi-turn match + contextual follow-up under nova_app + RLS
    const ask1 = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Find the best available plots for this customer', context: { customerId: custAId } }),
      })
    ).json()) as any;
    assert.strictEqual(ask1.success, true);
    assert.ok(ask1.answer.includes('P-101'));

    const ask2 = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Why is the first one better?', conversationId: ask1.conversationId }),
      })
    ).json()) as any;
    assert.strictEqual(ask2.success, true);
    assert.ok(ask2.answer.includes('P-101') && ask2.answer.includes('P-102'));

    // Org B cross-tenant isolation strictly enforced under PostgreSQL RLS + nova_app
    const crossRun = await fetch(`${base}/api/crm/intelligence/matching/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: custAId }),
    });
    assert.strictEqual(crossRun.status, 404, 'Org B must not run matching on Org A customer under RLS');

    const crossHist = (await (
      await fetch(`${base}/api/crm/intelligence/matching/history`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any;
    assert.strictEqual(crossHist.runs.length, 0, 'Org B must see 0 Org A matching runs under RLS');

    const crossCompare = await fetch(`${base}/api/crm/intelligence/properties/compare`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ propertyIds: [propA1, propA2] }),
    });
    assert.strictEqual(crossCompare.status, 404, 'Org B must not compare Org A properties under RLS');

    console.log('PASS: Stage 5.4 Migration 0015 PostgreSQL RLS, matching configs, reproducible matching history, Ask Assistant follow-ups, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          await db.query('DELETE FROM property_matching_runs WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_matching_configs WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM ai_bi_messages WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM ai_bi_conversations WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_ai_settings WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customer_preferences WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM source_provenance WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customer_contacts WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customers WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM properties WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM projects WHERE organization_id = $1', [orgId]);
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
