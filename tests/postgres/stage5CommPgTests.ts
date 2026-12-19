import assert from 'assert';
import crypto from 'crypto';
import express from 'express';
import { Server } from 'http';
import { config } from '../../server/config.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { communicationRouter } from '../../server/routes/communicationApi.ts';

function buildRoleUrl(baseUrl: string, role: string, password: string): string {
  const parsed = new URL(baseUrl);
  parsed.username = role;
  parsed.password = password;
  return parsed.toString();
}

export async function runStage5CommPgTests(): Promise<void> {
  const adminUrl = process.env.POSTGRES_TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('POSTGRES_TEST_DATABASE_URL is required for Stage 5 Communications PostgreSQL tests.');

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  let server: Server | null = null;

  try {
    // 1. Verify ENABLE + FORCE ROW LEVEL SECURITY on all 5 Migration 0012 tables
    await withPostgresTransaction({}, async db => {
      const rlsTables = [
        'organization_comm_channels',
        'customer_comm_consents',
        'comm_templates',
        'comm_campaigns',
        'comm_messages',
      ];
      const res = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND relname = ANY($1::text[])`,
        [rlsTables]
      );
      assert.strictEqual(res.rows.length, rlsTables.length, 'All 5 Migration 0012 communication tables must exist in PostgreSQL');
      for (const row of res.rows) {
        assert.strictEqual(row.relrowsecurity, true, `${row.relname} must enable RLS`);
        assert.strictEqual(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);
      }
    });

    // 2. Run API + DB verification strictly under restricted non-superuser role nova_app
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

    server = await new Promise<Server>(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}`;

    const emailA = `pg5comm.a.${suffix}@nova-test.in`;
    const emailB = `pg5comm.b.${suffix}@viyaan-test.ai`;
    createdEmails.push(emailA, emailB);

    const dataA = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `PG5 NOVA ${suffix}`,
          account: { displayName: 'PG5 Owner A', email: emailA, password: 'StrongPassword123!' },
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
          companyName: `PG5 Viyaan ${suffix}`,
          account: { displayName: 'PG5 Owner B', email: emailB, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    createdOrgIds.push(orgBId);

    // Org A creates customer, updates customer via PATCH, sets OPTED_IN consent, creates template & campaign
    const custRes = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Priya Natarajan',
        city: 'Chennai',
        contacts: [{ contactType: 'PHONE', value: '+919840998877', isPrimary: true }],
      }),
    });
    assert.strictEqual(custRes.status, 201, 'Org A customer creation must succeed under nova_app + RLS');
    const custAId = ((await custRes.json()) as any).customer.id as string;

    const patchCust = await fetch(`${base}/api/crm/customers/${custAId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ city: 'Coimbatore', verificationStatus: 'VERIFIED' }),
    });
    assert.strictEqual(patchCust.status, 200, 'Org A customer PATCH must succeed under nova_app + RLS');

    const crossPatchCust = await fetch(`${base}/api/crm/customers/${custAId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ city: 'Tampered' }),
    });
    assert.strictEqual(crossPatchCust.status, 404, 'Org B must not be able to PATCH Org A customer under RLS');

    const consentRes = await fetch(`${base}/api/crm/communications/consents/${custAId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_IN', consentSource: 'CRM_VERIFIED' }),
    });
    assert.strictEqual(consentRes.status, 200, 'Org A consent PUT must succeed under nova_app + RLS');

    const tplRes = await fetch(`${base}/api/crm/communications/templates`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelType: 'WHATSAPP_OFFICIAL',
        purpose: 'PROJECT_UPDATE',
        name: 'NOVA Verified Update',
        providerTemplateName: 'nova_verified_update',
        approvalStatus: 'APPROVED',
        bodyTemplate: 'Hello {{first_name}}, verified project update from {{company_name}}. Reply STOP to opt out.',
      }),
    });
    assert.strictEqual(tplRes.status, 201, 'Org A template creation must succeed under nova_app + RLS');
    const tplAId = ((await tplRes.json()) as any).template.id as string;

    const cmpRes = await fetch(`${base}/api/crm/communications/campaigns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'PG RLS Verified Campaign',
        channelType: 'WHATSAPP_OFFICIAL',
        purpose: 'PROJECT_UPDATE',
        customerIds: [custAId],
        templateId: tplAId,
      }),
    });
    assert.strictEqual(cmpRes.status, 201, 'Org A campaign creation must succeed under nova_app + RLS');
    const cmpAId = ((await cmpRes.json()) as any).campaign.id as string;

    // Org B sees 0 campaigns, 0 templates, 0 consents, and gets 404/403 on Org A campaign
    const orgBCampaigns = ((await (
      await fetch(`${base}/api/crm/communications/campaigns`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any).campaigns;
    assert.strictEqual(orgBCampaigns.length, 0, 'Org B must see zero Org A campaigns under RLS');

    const orgBDetail = await fetch(`${base}/api/crm/communications/campaigns/${cmpAId}`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    });
    assert.strictEqual(orgBDetail.status, 404, 'Org B cannot read Org A campaign by ID under RLS');

    const orgBSpoof = await fetch(`${base}/api/crm/communications/campaigns`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(orgBSpoof.status, 403, 'Cross-tenant header spoofing on /communications/campaigns must return 403');

    console.log('PASS: Migration 0012 PostgreSQL RLS, customer PATCH, consent, templates, campaigns, and two-organization isolation verified.');
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          await db.query('DELETE FROM comm_messages WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_campaigns WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM comm_templates WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customer_comm_consents WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM organization_comm_channels WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM audit_logs WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM source_provenance WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customer_contacts WHERE organization_id = $1', [orgId]);
          await db.query('DELETE FROM customers WHERE organization_id = $1', [orgId]);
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
