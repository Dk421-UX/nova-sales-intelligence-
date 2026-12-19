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
import { saasRouter } from '../../server/routes/saasApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage55PgTests(): Promise<void> {
  resetRateLimitsForTests();
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 5.5 PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on all 5 Stage 5.5 tables
    const tables = [
      'organization_campaign_policies',
      'campaign_studio_campaigns',
      'campaign_audience_snapshots',
      'campaign_template_versions',
      'campaign_approval_history',
    ];
    await withPostgresTransaction({}, async db => {
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [tables]
      );
      assert.strictEqual(res.rows.length, 5, 'All 5 Stage 5.5 tables must exist');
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
    app.use('/api/crm/communications', communicationRouter);
    app.use('/api/crm/campaign-studio', campaignStudioRouter);

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg55.a.${suffix}@alpha.test`;
    const emailB = `pg55.b.${suffix}@beta.test`;
    createdEmails.push(emailA, emailB);

    const dataA = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG55 Alpha ${suffix}`,
          account: { displayName: 'PG55 Owner A', email: emailA, password: 'StrongPassword123!' },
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
          companyName: `PG55 Beta ${suffix}`,
          account: { displayName: 'PG55 Owner B', email: emailB, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    const hA = { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' };
    const hB = { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' };

    // Create Org A customer + OPTED_IN WhatsApp consent under nova_app
    const cRes = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({
        customerName: 'Nithya Ramesh',
        city: 'Chennai',
        contacts: [{ contactType: 'PHONE', value: '+919840999000', isPrimary: true }],
      }),
    });
    assert.strictEqual(cRes.status, 201);
    const custAId = ((await cRes.json()) as any).customer.id as string;

    const conRes = await fetch(`${base}/api/crm/communications/consents/${custAId}`, {
      method: 'PUT',
      headers: hA,
      body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_IN', consentSource: 'CRM_VERIFIED' }),
    });
    assert.strictEqual(conRes.status, 200);

    // Create versioned template -> update to v2 under nova_app + RLS
    const tplRes = await fetch(`${base}/api/crm/campaign-studio/templates`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({
        channelType: 'WHATSAPP_OFFICIAL',
        name: 'PG55 Launch Template',
        bodyTemplate: 'Hello {{customer_name}}, verified news from {{organization_name}}. Reply STOP to opt out.',
      }),
    });
    assert.strictEqual(tplRes.status, 201);
    const tplId = ((await tplRes.json()) as any).template.id as string;

    const tplV2Res = await fetch(`${base}/api/crm/campaign-studio/templates/${tplId}`, {
      method: 'PATCH',
      headers: hA,
      body: JSON.stringify({
        bodyTemplate: 'Hello {{customer_name}}, verified project update from {{organization_name}}. Reply STOP to opt out.',
        changeNote: 'PG v2 wording',
      }),
    });
    assert.strictEqual(tplV2Res.status, 200);
    assert.strictEqual(((await tplV2Res.json()) as any).template.currentVersion, 2);

    // Allow self-approval in Org A policy so single test user can exercise full approval lifecycle on PG
    const polRes = await fetch(`${base}/api/crm/campaign-studio/policy`, {
      method: 'PATCH',
      headers: hA,
      body: JSON.stringify({ allowSelfApproval: true }),
    });
    assert.strictEqual(polRes.status, 200);

    // Create campaign -> snapshot -> validate -> submit -> approve -> mark ready
    const campRes = await fetch(`${base}/api/crm/campaign-studio/campaigns`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({
        name: 'PG55 Verified Campaign',
        objective: 'Deliver verified project update to consented contacts',
        campaignType: 'NEW_PROJECT_ANNOUNCEMENT',
        primaryChannel: 'WHATSAPP_OFFICIAL',
        templateId: tplId,
        templateVersion: 2,
        bodyTemplate: 'Hello {{customer_name}}, verified project update from {{organization_name}}. Reply STOP to opt out.',
      }),
    });
    assert.strictEqual(campRes.status, 201);
    const campId = ((await campRes.json()) as any).campaign.id as string;

    const snapRes = await fetch(`${base}/api/crm/campaign-studio/campaigns/${campId}/audience-snapshot`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ criteria: {} }),
    });
    assert.strictEqual(snapRes.status, 201);
    assert.strictEqual(((await snapRes.json()) as any).snapshot.eligible_count, 1);

    const subRes = await fetch(`${base}/api/crm/campaign-studio/campaigns/${campId}/approval`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ action: 'SUBMIT', reason: 'PG validation complete' }),
    });
    assert.strictEqual(subRes.status, 200);

    const appRes = await fetch(`${base}/api/crm/campaign-studio/campaigns/${campId}/approval`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ action: 'APPROVE', reason: 'Approved under PG RLS' }),
    });
    assert.strictEqual(appRes.status, 200);

    const readyRes = await fetch(`${base}/api/crm/campaign-studio/campaigns/${campId}/approval`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ action: 'MARK_READY', reason: 'Stage 5.6 handoff ready' }),
    });
    assert.strictEqual(readyRes.status, 200);
    const readyData = (await readyRes.json()) as any;
    assert.strictEqual(readyData.campaign.status, 'READY_FOR_EXECUTION');
    assert.ok(readyData.approvalHistory.length >= 3);

    // Org B cross-tenant isolation under PostgreSQL RLS + nova_app
    const crossCamp = await fetch(`${base}/api/crm/campaign-studio/campaigns/${campId}`, { headers: hB });
    assert.strictEqual(crossCamp.status, 404, 'Org B must not read Org A studio campaign under RLS');

    const crossList = (await (await fetch(`${base}/api/crm/campaign-studio/campaigns`, { headers: hB })).json()) as any;
    assert.strictEqual(crossList.campaigns.length, 0, 'Org B must see 0 Org A studio campaigns under RLS');

    const crossTpls = (await (await fetch(`${base}/api/crm/campaign-studio/templates`, { headers: hB })).json()) as any;
    assert.strictEqual(crossTpls.templates.length, 0, 'Org B must see 0 Org A templates under RLS');

    console.log('PASS: Stage 5.5 Migration 0016 PostgreSQL RLS, campaign lifecycle, audience snapshots, template versions, approval history, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          await db.query('DELETE FROM campaign_approval_history WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM campaign_audience_snapshots WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM campaign_studio_campaigns WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM campaign_template_versions WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_campaign_policies WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_templates WHERE organization_id = $1', [orgId]);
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
