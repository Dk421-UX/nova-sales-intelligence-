import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetRateLimitsForTests } from '../../server/middleware/security.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage53PgTests(): Promise<void> {
  resetRateLimitsForTests();
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 5.3 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on customer_preferences & extended customer_aliases columns
    await withPostgresTransaction({}, async db => {
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname IN ('customer_preferences', 'customer_aliases')`
      );
      assert.strictEqual(res.rows.length, 2, 'customer_preferences and customer_aliases must exist');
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

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg53.a.${suffix}@alpha.test`;
    const emailB = `pg53.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG53 Alpha ${suffix}`,
          account: { displayName: 'PG53 Owner A', email: emailA, password: 'StrongPassword123!' },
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
          companyName: `PG53 Beta ${suffix}`,
          account: { displayName: 'PG53 Owner B', email: emailB, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    const custRes = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'Karthikeyan S', city: 'Chennai' }),
    });
    assert.strictEqual(custRes.status, 201);
    const custAId = ((await custRes.json()) as any).customer.id as string;

    const idRes = await fetch(`${base}/api/crm/customers/${custAId}/identifiers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ aliasType: 'EXTERNAL_CODE', rawValue: 'CRM-7788', sourceSystem: 'Legacy CRM' }),
    });
    assert.strictEqual(idRes.status, 201, 'Org A source identifier creation must succeed under nova_app + RLS');

    const prefRes = await fetch(`${base}/api/crm/customers/${custAId}/preferences`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferredCities: ['Chennai'], budgetMax: 4000000, preferredFacing: 'North' }),
    });
    assert.strictEqual(prefRes.status, 200, 'Org A preferences PUT must succeed under nova_app + RLS');

    const c360Res = (await (
      await fetch(`${base}/api/crm/customers/${custAId}`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      })
    ).json()) as any;
    assert.strictEqual(c360Res.success, true);
    assert.strictEqual(c360Res.preferences.preferred_facing, 'North');
    assert.ok(c360Res.dataReliability && c360Res.relationshipTimeline && Array.isArray(c360Res.relationshipInsights));

    // Org B cannot read Org A Customer 360 or overwrite preferences under RLS
    const crossGet = await fetch(`${base}/api/crm/customers/${custAId}`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    });
    assert.strictEqual(crossGet.status, 404, 'Org B must not read Org A Customer 360 under RLS');

    const crossPref = await fetch(`${base}/api/crm/customers/${custAId}/preferences`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferredFacing: 'South' }),
    });
    assert.strictEqual(crossPref.status, 404, 'Org B must not modify Org A preferences under RLS');

    console.log('PASS: Stage 5.3 Migration 0014 PostgreSQL RLS, source identifiers, preferences, Customer 360, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          await db.query('DELETE FROM customer_preferences WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customer_aliases WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM source_provenance WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customer_contacts WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customers WHERE organization_id = $1', [orgId]);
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
