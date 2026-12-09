import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { config } from '../../server/config.ts';
import { resetPostgresPoolForTests, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { ingestionRouter } from '../../server/routes/ingestionApi.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { deleteTenantImportObject } from '../../server/services/storage/objectStorage.ts';

export async function runStage42PgTests() {
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrgIds: string[] = [];
  const createdEmails: string[] = [];
  const createdStorageKeys: Array<{ orgId: string; key: string }> = [];

  const prevAppDbUrl = config.postgres.appDatabaseUrl;
  const targetUrl = new URL(process.env.DATABASE_URL!);
  const appPassword = process.env.POSTGRES_TEST_APP_PASSWORD || 'Stage37LocalApp_2026';

  let server: http.Server | null = null;

  try {
    // 1. Verify 0006 RLS ENABLE + FORCE on all 6 new tables
    await withPostgresTransaction({ readOnly: true }, async db => {
      const rlsRes = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND relname IN ('organization_invitations', 'dataset_relationships', 'customers', 'customer_contacts', 'customer_purchases', 'source_provenance')
         ORDER BY relname`
      );
      assert.strictEqual(rlsRes.rows.length, 6);
      for (const row of rlsRes.rows) {
        assert.strictEqual(row.relrowsecurity, true, `${row.relname} must enable RLS`);
        assert.strictEqual(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS`);
      }
    });

    // Switch application pool to restricted nova_app role
    const appUrl = new URL(targetUrl.toString());
    appUrl.username = 'nova_app';
    appUrl.password = appPassword;
    await withPostgresTransaction({}, async db => {
      await db.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPassword.replace(/'/g, "''")}'`);
    });
    config.postgres.appDatabaseUrl = appUrl.toString();
    await resetPostgresPoolForTests();

    const app = express();
    app.use(express.json());
    app.use('/api/saas', saasRouter);
    app.use('/api/crm/ingestion', ingestionRouter);
    app.use('/api/crm/customers', customerRouter);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server!.address() as any).port;
    const base = `http://127.0.0.1:${port}`;

    // 2. Public Get Started Onboarding for Org A & Org B
    const emailA = `pg42-a-${suffix}@example.test`;
    const emailB = `pg42-b-${suffix}@example.test`;
    const emailInv = `pg42-inv-${suffix}@example.test`;
    createdEmails.push(emailA, emailB, emailInv);
    const pwd = 'Stage42-Pg-StrongPassword!';

    const onbARes = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: 'Apex Properties A',
        organizationSlug: `apex-a-${suffix}`,
        businessCategory: 'real_estate',
        country: 'India',
        account: { email: emailA, password: pwd, displayName: 'Owner A' },
      }),
    });
    assert.strictEqual(onbARes.status, 201);
    const onbA = await onbARes.json() as any;
    const orgAId = onbA.organization.id;
    const tokenA = onbA.token;
    createdOrgIds.push(orgAId);

    const onbBRes = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: 'Beacon Realty B',
        organizationSlug: `beacon-b-${suffix}`,
        businessCategory: 'real_estate',
        country: 'India',
        account: { email: emailB, password: pwd, displayName: 'Owner B' },
      }),
    });
    assert.strictEqual(onbBRes.status, 201);
    const onbB = await onbBRes.json() as any;
    const orgBId = onbB.organization.id;
    const tokenB = onbB.token;
    createdOrgIds.push(orgBId);

    // 3. Employee Invitation: Create -> Inspect -> Reject wrong email -> Accept -> Verify access -> Revoke Membership -> Verify 403
    const invCreateRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/invitations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailInv, roleKeys: ['ANALYST'] }),
    });
    assert.strictEqual(invCreateRes.status, 201);
    const invCreate = await invCreateRes.json() as any;

    const inspectRes = await fetch(`${base}/api/saas/invitations/inspect?token=${encodeURIComponent(invCreate.inviteToken)}`);
    assert.strictEqual(inspectRes.status, 200);
    const inspected = await inspectRes.json() as any;
    assert.strictEqual(inspected.invitation.email, emailInv);

    // Wrong email (Owner B) cannot accept Org A's invite for emailInv
    const wrongAccept = await fetch(`${base}/api/saas/invitations/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: invCreate.inviteToken }),
    });
    assert.strictEqual(wrongAccept.status, 403);

    // Intended employee registers and accepts invitation
    const empRegRes = await fetch(`${base}/api/saas/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: emailInv, password: pwd, displayName: 'Invited Analyst' }),
    });
    assert.strictEqual(empRegRes.status, 201);
    const empReg = await empRegRes.json() as any;
    const tokenEmp = empReg.token;

    const empAccept = await fetch(`${base}/api/saas/invitations/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenEmp}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: invCreate.inviteToken }),
    });
    assert.strictEqual(empAccept.status, 200);

    // Invited analyst can read Org A analytics, cannot access Org B
    const empAnalyticsA = await fetch(`${base}/api/crm/customers/analytics/summary`, {
      headers: { Authorization: `Bearer ${tokenEmp}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(empAnalyticsA.status, 200);

    const empAnalyticsB = await fetch(`${base}/api/crm/customers/analytics/summary`, {
      headers: { Authorization: `Bearer ${tokenEmp}`, 'X-Organization-Id': orgBId },
    });
    assert.strictEqual(empAnalyticsB.status, 403);

    // Revoke invited analyst membership -> immediate 403 on Org A
    const membersRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/members`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    const members = (await membersRes.json() as any).members;
    const empMember = members.find((m: any) => m.email === emailInv);
    assert.ok(empMember?.membershipId);

    const revokeMemRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/members/${empMember.membershipId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVOKED' }),
    });
    assert.strictEqual(revokeMemRes.status, 200);

    const revokedCheck = await fetch(`${base}/api/crm/customers/analytics/summary`, {
      headers: { Authorization: `Bearer ${tokenEmp}`, 'X-Organization-Id': orgAId },
    });
    assert.strictEqual(revokedCheck.status, 403);

    // 4. Org A uploads Customers & Purchases CSV -> promotes into Customer Master -> Org B sees 0 records
    const fdCust = new FormData();
    fdCust.append('file', new Blob([Buffer.from('Client Name,Mobile,Email,City\nKiran Rao,9840099887,kiran@example.test,Chennai\n')], { type: 'text/csv' }), 'cust.csv');
    const upCust = await fetch(`${base}/api/crm/ingestion/upload-analyze`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      body: fdCust,
    });
    assert.strictEqual(upCust.status, 200);
    const custAn = (await upCust.json() as any).analysis;
    createdStorageKeys.push({ orgId: orgAId, key: custAn.storageKey });

    const appCust = await fetch(`${base}/api/crm/ingestion/${custAn.importId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ skipInvalid: true }),
    });
    assert.strictEqual(appCust.status, 200);

    const fdPurch = new FormData();
    fdPurch.append('file', new Blob([Buffer.from('Buyer Name,Phone,Purchase Value,Purchase Date\nKiran Rao,+91 9840099887,4200000,2026-01-20\n')], { type: 'text/csv' }), 'purch.csv');
    const upPurch = await fetch(`${base}/api/crm/ingestion/upload-analyze`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      body: fdPurch,
    });
    assert.strictEqual(upPurch.status, 200);
    const purchAn = (await upPurch.json() as any).analysis;
    createdStorageKeys.push({ orgId: orgAId, key: purchAn.storageKey });
    await fetch(`${base}/api/crm/ingestion/${purchAn.importId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ skipInvalid: true }),
    });

    const custsA = (await (await fetch(`${base}/api/crm/customers`, { headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId } })).json() as any).customers;
    const custsB = (await (await fetch(`${base}/api/crm/customers`, { headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId } })).json() as any).customers;
    assert.ok(custsA.length >= 1, 'Org A must see promoted customers');
    assert.strictEqual(custsB.length, 0, 'Org B must see 0 of Org A customers under PostgreSQL RLS');

    // Cross-tenant Customer 360 direct ID probe must return 404
    const crossCust360 = await fetch(`${base}/api/crm/customers/${custsA[0].id}`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    });
    assert.strictEqual(crossCust360.status, 404);

    // Cross-dataset discovery in Org A must link Customers <-> Purchases; Org B sees 0 relationships
    const relA = await (await fetch(`${base}/api/crm/ingestion/relationships/discover`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json() as any;
    assert.ok((relA.relationships || []).some((r: any) => r.relationshipType === 'CUSTOMER_TO_PURCHASE'));

    const relB = await (await fetch(`${base}/api/crm/ingestion/relationships`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
    })).json() as any;
    assert.strictEqual((relB.relationships || []).length, 0);

    console.log('PASS: Stage 4.2 PostgreSQL RLS, onboarding, invitations, revocation, Customer 360, purchases, provenance, and cross-dataset isolation verified.');
  } finally {
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    config.postgres.appDatabaseUrl = prevAppDbUrl;
    await resetPostgresPoolForTests();

    for (const item of createdStorageKeys) {
      try { await deleteTenantImportObject(item.orgId, item.key); } catch {}
    }

    for (const orgId of createdOrgIds) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: orgId, source: 'system', requestId: crypto.randomUUID() } },
        async db => {
          for (const table of [
            'source_provenance',
            'customer_purchases',
            'customer_contacts',
            'customers',
            'dataset_relationships',
            'organization_invitations',
            'ingestion_duplicate_candidates',
            'ingestion_records',
            'ingestion_mapping_templates',
            'audit_logs',
            'import_rows',
            'imports',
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
