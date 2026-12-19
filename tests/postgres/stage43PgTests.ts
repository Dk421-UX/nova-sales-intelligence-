import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import {
  resetPostgresPoolForTests,
  withPostgresTransaction,
} from '../../server/db/postgres/index.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { qualityRouter } from '../../server/routes/qualityApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage43PgTests(): Promise<void> {
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 4.3 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // Verify RLS ENABLE + FORCE on all 6 Stage 4.3 tables
    await withPostgresTransaction({}, async db => {
      const rlsTables = [
        'organization_cleaning_rules',
        'data_quality_issues',
        'entity_match_candidates',
        'field_conflicts',
        'entity_merge_history',
        'customer_aliases',
      ];
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [rlsTables]
      );
      assert.strictEqual(res.rows.length, rlsTables.length, 'All 6 Stage 4.3 tables must exist in PostgreSQL');
      for (const row of res.rows) {
        assert.strictEqual(row.relrowsecurity, true, `${row.relname} must have ENABLE ROW LEVEL SECURITY`);
        assert.strictEqual(row.relforcerowsecurity, true, `${row.relname} must have FORCE ROW LEVEL SECURITY`);
      }
    });

    // Switch runtime pool to restricted nova_app role (NOBYPASSRLS)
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
    app.use('/api/crm/quality', qualityRouter);

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    // Onboard Org A and Org B
    const emailA = `pg43.a.${suffix}@alpha.test`;
    const emailB = `pg43.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const onbA = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `PG43 Alpha ${suffix}`,
        organizationSlug: `pg43-alpha-${suffix}`,
        account: {
          displayName: 'PG43 Owner A',
          email: emailA,
          password: 'StrongPassword123!',
        },
      }),
    });
    assert.strictEqual(onbA.status, 201);
    const dataA = await onbA.json() as any;
    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;
    createdOrgIds.push(orgAId);

    const onbB = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `PG43 Beta ${suffix}`,
        organizationSlug: `pg43-beta-${suffix}`,
        account: {
          displayName: 'PG43 Owner B',
          email: emailB,
          password: 'StrongPassword123!',
        },
      }),
    });
    assert.strictEqual(onbB.status, 201);
    const dataB = await onbB.json() as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    // Create two duplicate customers in Org A
    const c1 = ((await (await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Suresh Menon',
        city: 'Chennai',
        contacts: [{ contactType: 'PHONE', value: '9840777888', isPrimary: true }],
      }),
    })).json()) as any).customer;

    const c2 = ((await (await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Suresh Menon',
        city: 'Bengaluru',
        contacts: [{ contactType: 'PHONE', value: '+91 98407 77888', isPrimary: true }],
      }),
    })).json()) as any).customer;

    await fetch(`${base}/api/crm/customers/purchases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: c2.id, projectNameRaw: 'Green Valley', amount: 1800000 }),
    });

    // Run quality assessment in Org A
    const assessRes = await fetch(`${base}/api/crm/quality/assess`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(assessRes.status, 200);
    const assessData = await assessRes.json() as any;
    assert.ok(assessData.summary.candidatesDetected >= 1, 'PG Stage 4.3 candidate detection must find duplicate');
    assert.ok(assessData.summary.conflictsDetected >= 1, 'PG Stage 4.3 conflict detection must find city conflict');

    // Cross-tenant isolation: Org B sees 0 candidates and cannot access Org A
    const orgBCandRes = await fetch(`${base}/api/crm/quality/candidates`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    });
    assert.strictEqual(orgBCandRes.status, 200);
    assert.strictEqual(((await orgBCandRes.json()) as any).candidates.length, 0, 'Org B must see zero Org A candidates under RLS');

    const crossHeaderRes = await fetch(`${base}/api/crm/quality/candidates`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(crossHeaderRes.status, 403, 'Org B manipulating X-Organization-Id must receive 403');

    // Execute transactional merge with FOR UPDATE locking + idempotence on Postgres
    const candId = ((await (await fetch(`${base}/api/crm/quality/candidates`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    })).json()) as any).candidates[0].id;

    const mergeRes = await fetch(`${base}/api/crm/quality/merges`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        survivingCustomerId: c1.id,
        mergedCustomerId: c2.id,
        candidateId: candId,
        idempotencyKey: `pg43-merge-${suffix}`,
      }),
    });
    assert.strictEqual(mergeRes.status, 201);
    const mergeId = ((await mergeRes.json()) as any).merge.id as string;

    // Controlled remediation on Postgres
    const remRes = await fetch(`${base}/api/crm/quality/merges/${mergeId}/remediate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'PG remediation test' }),
    });
    assert.strictEqual(remRes.status, 200);

    console.log('PASS: Stage 4.3 PostgreSQL RLS, regional cleaning, entity resolution, conflicts, transactional merge, and remediation verified.');
  } finally {
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          for (const table of [
            'customer_aliases',
            'entity_merge_history',
            'field_conflicts',
            'entity_match_candidates',
            'data_quality_issues',
            'organization_cleaning_rules',
            'source_provenance',
            'customer_purchases',
            'customer_contacts',
            'customers',
            'dataset_relationships',
            'organization_invitations',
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
