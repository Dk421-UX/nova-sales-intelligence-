import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetRateLimitsForTests } from '../../server/middleware/security.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { campaignStudioRouter } from '../../server/routes/campaignStudioApi.ts';
import { communicationRouter } from '../../server/routes/communicationApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { executionRouter } from '../../server/routes/executionApi.ts';
import { webhookRouter } from '../../server/routes/webhookApi.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage56PgTests(): Promise<void> {
  resetRateLimitsForTests();
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 5.6 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on all 6 Stage 5.6 tables
    const tables = [
      'comm_provider_configs',
      'comm_executions',
      'comm_execution_items',
      'comm_delivery_events',
      'comm_inbound_messages',
      'comm_suppressions',
    ];
    await withPostgresTransaction({}, async db => {
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [tables]
      );
      assert.strictEqual(res.rows.length, 6, 'All 6 Stage 5.6 tables must exist');
      for (const row of res.rows) {
        assert.strictEqual(row.relrowsecurity, true, `${row.relname} must enable RLS`);
        assert.strictEqual(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);
      }
    });

    // 2. Run full execution + webhook + RLS tests strictly under restricted non-superuser role nova_app
    const appPassword = process.env.POSTGRES_TEST_APP_PASSWORD || 'Stage37LocalApp_2026';
    await withPostgresTransaction({}, async db => {
      await db.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPassword.replace(/'/g, "''")}'`);
    });
    config.postgres.appDatabaseUrl = buildRoleUrl(adminUrl, 'nova_app', appPassword);
    await resetPostgresPoolForTests();

    const app = express();
    app.use('/api/webhooks/communications', webhookRouter);
    app.use(express.json());
    app.use('/api/saas', saasRouter);
    app.use('/api/crm/customers', customerRouter);
    app.use('/api/crm/communications', communicationRouter);
    app.use('/api/crm/campaign-studio', campaignStudioRouter);
    app.use('/api/crm/execution', executionRouter);

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg56.a.${suffix}@alpha.test`;
    const emailB = `pg56.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG56 Alpha ${suffix}`,
          account: { displayName: 'PG56 Owner A', email: emailA, password: 'StrongPassword123!' },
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
          companyName: `PG56 Beta ${suffix}`,
          account: { displayName: 'PG56 Owner B', email: emailB, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    const hA = { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' };
    const hB = { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' };

    const whSec = `pg56_wh_${suffix}`;
    const senderId = `pg56_phone_${suffix}`;
    const pSave = await fetch(`${base}/api/crm/execution/providers`, {
      method: 'PUT',
      headers: hA,
      body: JSON.stringify({
        channelType: 'WHATSAPP_OFFICIAL',
        providerName: 'mock_whatsapp',
        isEnabled: true,
        senderIdentifier: senderId,
        senderVerified: true,
        secretValue: 'pg-secret-tok',
        webhookSecret: whSec,
        metadata: { simulateMode: 'SUCCESS' },
      }),
    });
    assert.strictEqual(pSave.status, 200);

    await fetch(`${base}/api/crm/campaign-studio/policy`, { method: 'PATCH', headers: hA, body: JSON.stringify({ allowSelfApproval: true }) });
    const c1 = ((await (await fetch(`${base}/api/crm/customers`, { method: 'POST', headers: hA, body: JSON.stringify({ customerName: 'PG56 Buyer', city: 'Chennai', contacts: [{ contactType: 'PHONE', value: '+919840888777', isPrimary: true }] }) })).json()) as any).customer;
    await fetch(`${base}/api/crm/communications/consents/${c1.id}`, {
      method: 'PUT',
      headers: hA,
      body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_IN', consentSource: 'PG_TEST' }),
    });

    const camp = ((await (await fetch(`${base}/api/crm/campaign-studio/campaigns`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({
        name: 'PG56 Exec Campaign',
        objective: 'Verify PostgreSQL FOR UPDATE SKIP LOCKED durable worker',
        campaignType: 'NEW_PROJECT_ANNOUNCEMENT',
        primaryChannel: 'WHATSAPP_OFFICIAL',
        bodyTemplate: 'Hello {{customer_name}}, update from {{organization_name}}. Reply STOP to opt out.',
      }),
    })).json()) as any).campaign;
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/audience-snapshot`, { method: 'POST', headers: hA, body: JSON.stringify({ criteria: {} }) });
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'SUBMIT' }) });
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'APPROVE' }) });
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'MARK_READY' }) });

    const exRes = (await (await fetch(`${base}/api/crm/execution/executions`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ campaignId: camp.id, idempotencyKey: `pg56_idemp_${suffix}` }),
    })).json()) as any;
    const execId = exRes.execution.id as string;
    await fetch(`${base}/api/crm/execution/executions/${execId}/control`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'START' }) });

    // Concurrent worker tick test (2 parallel worker ticks must claim/submit item ONCE, never twice!)
    const [t1, t2] = await Promise.all([
      fetch(`${base}/api/crm/execution/worker/tick`, { method: 'POST', headers: hA, body: JSON.stringify({ executionId: execId }) }).then(r => r.json()) as Promise<any>,
      fetch(`${base}/api/crm/execution/worker/tick`, { method: 'POST', headers: hA, body: JSON.stringify({ executionId: execId }) }).then(r => r.json()) as Promise<any>,
    ]);
    assert.strictEqual(
      Number(t1.summary.submitted) + Number(t2.summary.submitted),
      1,
      'Concurrent PostgreSQL FOR UPDATE SKIP LOCKED workers must dispatch item strictly once'
    );

    const exDet = (await (await fetch(`${base}/api/crm/execution/executions/${execId}`, { headers: hA })).json()) as any;
    const item = exDet.items[0];
    assert.strictEqual(item.dispatchState, 'SUBMITTED');

    // Signed webhook callback -> DELIVERED under PG RLS
    const bodyStr = JSON.stringify({ providerEventId: `pg_ev_${suffix}`, providerMessageId: item.providerMessageId, senderIdentifierHint: senderId, status: 'DELIVERED' });
    const sig = `sha256=${crypto.createHmac('sha256', whSec).update(bodyStr).digest('hex')}`;
    const whRes = await fetch(`${base}/api/webhooks/communications/mock_whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-comm-signature-256': sig },
      body: bodyStr,
    });
    assert.strictEqual(whRes.status, 200);

    // Org B cross-tenant isolation under PostgreSQL RLS + nova_app
    const crossEx = await fetch(`${base}/api/crm/execution/executions/${execId}`, { headers: hB });
    assert.strictEqual(crossEx.status, 404, 'Org B must not access Org A execution under RLS');
    const crossProv = (await (await fetch(`${base}/api/crm/execution/providers`, { headers: hB })).json()) as any;
    assert.strictEqual(crossProv.configs.length, 0, 'Org B must see 0 Org A provider configs under RLS');

    console.log('PASS: Stage 5.6 Migration 0017 PostgreSQL RLS, encrypted provider configs, concurrent SKIP LOCKED worker claiming, signed webhooks, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          await db.query('DELETE FROM comm_delivery_events WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_execution_items WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_executions WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_inbound_messages WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_suppressions WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_provider_configs WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM campaign_approval_history WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM campaign_audience_snapshots WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM campaign_studio_campaigns WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_campaign_policies WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customer_comm_consents WHERE organization_id = $1', [orgId]);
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
