import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { intelligenceRouter } from '../../server/routes/intelligenceApi.ts';
import { aiBiRouter } from '../../server/routes/aiBiApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage47PgTests(): Promise<void> {
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 4.7 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on all 4 Stage 4.7 tables
    await withPostgresTransaction({}, async db => {
      const rlsTables = [
        'organization_ai_settings',
        'ai_bi_conversations',
        'ai_bi_messages',
        'ai_knowledge_documents',
      ];
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [rlsTables]
      );
      assert.strictEqual(res.rows.length, rlsTables.length, 'All 4 Stage 4.7 tables must exist in PostgreSQL');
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

    const emailA = `pg47.a.${suffix}@alpha.test`;
    const emailB = `pg47.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG47 Alpha ${suffix}`,
          account: { displayName: 'PG47 Owner A', email: emailA, password: 'StrongPassword123!' },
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
          companyName: `PG47 Beta ${suffix}`,
          account: { displayName: 'PG47 Owner B', email: emailB, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    // Upload confidential Org A knowledge document under nova_app + RLS
    const docRes = await fetch(`${base}/api/crm/ai-bi/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Alpha Private Pricing Guideline',
        sourceType: 'POLICY',
        contentText: 'Alpha plots include a 5% early-bird discount for full payment within 15 days.',
      }),
    });
    assert.strictEqual(docRes.status, 201, 'Org A knowledge document creation must succeed under nova_app + RLS');

    // Ask grounded question in Org A
    const askA = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What is our early-bird discount policy?' }),
      })
    ).json()) as any;
    assert.strictEqual(askA.success, true);
    assert.strictEqual(askA.answerType, 'VERIFIED_FACT');
    assert.ok(String(askA.answer).includes('5% early-bird discount'), 'Org A must retrieve its own document under RLS');

    // Org B sees 0 documents, 0 conversations, and cannot retrieve Org A policy
    const orgBDocs = ((await (
      await fetch(`${base}/api/crm/ai-bi/documents`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any).documents;
    assert.strictEqual(orgBDocs.length, 0, 'Org B must see zero Org A knowledge documents under RLS');

    const orgBConvs = ((await (
      await fetch(`${base}/api/crm/ai-bi/conversations`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any).conversations;
    assert.strictEqual(orgBConvs.length, 0, 'Org B must see zero Org A conversations under RLS');

    const askB = (await (
      await fetch(`${base}/api/crm/ai-bi/ask`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'What is our early-bird discount policy?' }),
      })
    ).json()) as any;
    assert.ok(!String(askB.answer).includes('5% early-bird discount'), 'Org B must never see Org A knowledge document content');

    const crossOrgConfig = await fetch(`${base}/api/crm/ai-bi/config`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(crossOrgConfig.status, 403, 'Cross-tenant header manipulation on /ai-bi/config must return 403');

    console.log('PASS: Stage 4.7 PostgreSQL RLS, RAG knowledge documents, conversation persistence, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          await db.query('DELETE FROM ai_bi_messages WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM ai_bi_conversations WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM ai_knowledge_documents WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_ai_settings WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM audit_logs WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM business_opportunities WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM inventory_status_history WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_intelligence_labels WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM properties WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM projects WHERE organization_id = $1', [orgId]);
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
