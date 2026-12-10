import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { intelligenceRouter } from '../../server/routes/intelligenceApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage4546PgTests(): Promise<void> {
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 4.5+4.6 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    await withPostgresTransaction({}, async db => {
      const rlsTables = [
        'organization_intelligence_labels',
        'inventory_status_history',
        'business_opportunities',
      ];
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [rlsTables]
      );
      assert.strictEqual(res.rows.length, rlsTables.length, 'All 3 Stage 4.5+4.6 tables must exist in PostgreSQL');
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
    app.use('/api/crm/intelligence', intelligenceRouter);

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg45.a.${suffix}@alpha.test`;
    const emailB = `pg45.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = await (await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ companyName: `PG45 Alpha ${suffix}`, account: { displayName: 'PG45 A', email: emailA, password: 'StrongPassword123!' } }),
    })).json() as any;
    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;
    createdOrgIds.push(orgAId);

    const dataB = await (await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ companyName: `PG45 Beta ${suffix}`, account: { displayName: 'PG45 B', email: emailB, password: 'StrongPassword123!' } }),
    })).json() as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    const projId = `pg45_proj_${suffix}`;
    const propId = `pg45_prop_${suffix}`;
    await withPostgresTransaction(
      { tenantContext: { organizationId: orgAId, source: 'system', requestId: crypto.randomUUID() } },
      async db => {
        await db.query(`INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status) VALUES ($1, $2, $3, 'PG45 Heights', 'PLOT', 'OMR', 'Chennai', 'ACTIVE')`, [projId, orgAId, `pg45-${suffix}`]);
        await db.query(`INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status) VALUES ($1, $2, $3, 'P-1', 'PLOT', 'AVAILABLE')`, [propId, orgAId, projId]);
      }
    );

    const discRes = await fetch(`${base}/api/crm/intelligence/opportunities/discover`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(discRes.status, 200);

    const stRes = await fetch(`${base}/api/crm/intelligence/inventory/${propId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ newStatus: 'BOOKED', newPrice: 2500000, reason: 'PG status test' }),
    });
    assert.strictEqual(stRes.status, 201);

    // Org B sees 0 opportunities under RLS and gets 403 on cross-org header
    const orgBOpps = ((await (await fetch(`${base}/api/crm/intelligence/opportunities`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    })).json()) as any).opportunities;
    assert.strictEqual(orgBOpps.length, 0, 'Org B must see zero Org A opportunities under RLS');

    const crossRes = await fetch(`${base}/api/crm/intelligence/overview`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(crossRes.status, 403, 'Org B cross-tenant header manipulation must receive 403');

    console.log('PASS: Stages 4.5 + 4.6 PostgreSQL RLS, inventory history, opportunity discovery, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          for (const table of [
            'business_opportunities',
            'inventory_status_history',
            'organization_intelligence_labels',
            'audit_logs',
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
    if (createdEmails.length > 0) {
      await withPostgresTransaction({}, async db => {
        await db.query(`DELETE FROM platform_users WHERE LOWER(email) = ANY($1::text[])`, [createdEmails.map(e => e.toLowerCase())]);
      });
    }
  }
}
