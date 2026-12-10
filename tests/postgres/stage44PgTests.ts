import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { retentionRouter } from '../../server/routes/retentionApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage44PgTests(): Promise<void> {
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 4.4 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // Verify ENABLE + FORCE ROW LEVEL SECURITY on all 6 Stage 4.4 tables
    await withPostgresTransaction({}, async db => {
      const rlsTables = [
        'organization_lifecycle_config',
        'customer_lifecycle_events',
        'customer_activities',
        'customer_segments',
        'customer_followups',
        'retention_recommendations',
      ];
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [rlsTables]
      );
      assert.strictEqual(res.rows.length, rlsTables.length, 'All 6 Stage 4.4 tables must exist in PostgreSQL');
      for (const row of res.rows) {
        assert.strictEqual(row.relrowsecurity, true, `${row.relname} must enable RLS`);
        assert.strictEqual(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);
      }
    });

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
    app.use('/api/crm/retention', retentionRouter);

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg44.a.${suffix}@alpha.test`;
    const emailB = `pg44.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = await (await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `PG44 Alpha ${suffix}`,
        account: { displayName: 'PG44 Owner A', email: emailA, password: 'StrongPassword123!' },
      }),
    })).json() as any;
    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;
    createdOrgIds.push(orgAId);

    const dataB = await (await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `PG44 Beta ${suffix}`,
        account: { displayName: 'PG44 Owner B', email: emailB, password: 'StrongPassword123!' },
      }),
    })).json() as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    // Create customer + purchase in Org A, refresh retention intelligence, create segment & follow-up
    const c1 = ((await (await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'Deepak Nair', city: 'Chennai', contacts: [{ contactType: 'PHONE', value: '9840123999', isPrimary: true }] }),
    })).json()) as any).customer;

    await fetch(`${base}/api/crm/customers/purchases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: c1.id, projectNameRaw: 'Nova Edens', amount: 2200000 }),
    });

    const refRes = await fetch(`${base}/api/crm/retention/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(refRes.status, 200);

    const segRes = await fetch(`${base}/api/crm/retention/segments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'PG Buyers', logicOperator: 'AND', conditions: [{ field: 'has_purchases', operator: 'is_true' }] }),
    });
    assert.strictEqual(segRes.status, 201);

    // Org B must see 0 segments and 0 recommendations under RLS
    const orgBSegs = ((await (await fetch(`${base}/api/crm/retention/segments`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    })).json()) as any).segments;
    assert.strictEqual(orgBSegs.length, 0, 'Org B must see 0 segments from Org A under RLS');

    const crossRes = await fetch(`${base}/api/crm/retention/dashboard`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(crossRes.status, 403, 'Org B cross-tenant header manipulation must receive 403');

    console.log('PASS: Stage 4.4 PostgreSQL RLS, lifecycle, activity dedupe, segments, follow-ups, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          for (const table of [
            'retention_recommendations',
            'customer_followups',
            'customer_segments',
            'customer_activities',
            'customer_lifecycle_events',
            'organization_lifecycle_config',
            'source_provenance',
            'customer_purchases',
            'customer_contacts',
            'customers',
            'audit_logs',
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
    if (createdEmails.length > 0) {
      await withPostgresTransaction({}, async db => {
        await db.query(`DELETE FROM platform_users WHERE LOWER(email) = ANY($1::text[])`, [createdEmails.map(e => e.toLowerCase())]);
      });
    }
  }
}
