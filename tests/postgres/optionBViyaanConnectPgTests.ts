// Option B — Live PostgreSQL 16 + FORCE RLS Verification Suite
// Tests relationshipApi.ts, relationshipSpaceService.ts (Migration 0039 resolve_relationship_token),
// businessUpdateService.ts, and communicationOrchestrator.ts under the restricted `nova_app` role.

import crypto from 'crypto';
import express from 'express';
import http from 'http';
import { config } from '../../server/config.ts';
import {
  acquireMigrationClient,
  assertRestrictedApplicationRole,
  resetPostgresPoolForTests,
  withPostgresTransaction,
} from '../../server/db/postgres/index.ts';
import { customerRepository } from '../../server/repositories/customerRepository.ts';
import { publicRelationshipRouter } from '../../server/routes/relationshipApi.ts';
import { communicationOrchestrator } from '../../server/services/communications/communicationOrchestrator.ts';
import { businessUpdateService } from '../../server/services/connect/businessUpdateService.ts';
import { relationshipSpaceService } from '../../server/services/relationship/relationshipSpaceService.ts';
import { PERMISSION_CATALOG } from '../../server/services/tenant/rbacCatalog.ts';
import { TenantContext } from '../../server/services/tenant/types.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Option B PostgreSQL verification failed: ${msg}`);
}

const ALL_PERMS = Object.freeze(PERMISSION_CATALOG.map(p => p.key));

export async function runOptionBViyaanConnectPgTests(): Promise<void> {
  const baseDatabaseUrl = process.env.DATABASE_URL;
  assert(Boolean(baseDatabaseUrl), 'DATABASE_URL must be configured');

  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const appPassword = crypto.randomBytes(20).toString('hex');
  const prevAppUrl = process.env.DATABASE_APP_URL;
  const prevConfigAppUrl = config.postgres.appDatabaseUrl;
  const prevEnforce = process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;

  const ctxA: TenantContext = {
    source: 'staff',
    organizationId: orgA,
    membershipId: crypto.randomUUID(),
    userId: userA,
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };
  const ctxB: TenantContext = {
    source: 'staff',
    organizationId: orgB,
    membershipId: crypto.randomUUID(),
    userId: userB,
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };

  let httpServer: http.Server | null = null;
  try {
    // 1. Setup 2 isolated organizations + restricted `nova_app` role credentials via migrator connection
    const migClient = await acquireMigrationClient();
    try {
      await migClient.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPassword}'`);
      await migClient.query(
        `INSERT INTO organizations (id, slug, display_name, status)
         VALUES ($1::uuid, $2, 'Option B Realty Alpha', 'ACTIVE'),
                ($3::uuid, $4, 'Option B Realty Beta', 'ACTIVE')`,
        [orgA, `optb-alpha-${orgA.slice(0, 8)}`, orgB, `optb-beta-${orgB.slice(0, 8)}`]
      );
      await migClient.query(
        `INSERT INTO platform_users (id, auth_subject, email, display_name, is_active)
         VALUES ($1::uuid, $2, $3, 'Alpha Admin', true),
                ($4::uuid, $5, $6, 'Beta Admin', true)`,
        [
          userA,
          `optb-sub-a-${userA.slice(0, 8)}`,
          `alpha-${userA.slice(0, 8)}@example.com`,
          userB,
          `optb-sub-b-${userB.slice(0, 8)}`,
          `beta-${userB.slice(0, 8)}@example.com`,
        ]
      );

      // Verify FORCE ROW LEVEL SECURITY on all Option B tables (migrations 0031, 0036, 0037)
      const optBTables = [
        'customer_relationship_spaces',
        'relationship_space_tokens',
        'relationship_space_events',
        'business_updates',
        'business_update_deliveries',
        'comm_distribution_batches',
        'comm_distribution_items',
      ];
      const rlsRes = await migClient.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
        [optBTables]
      );
      assert(rlsRes.rows.length === optBTables.length, `Expected ${optBTables.length} Option B tables, found ${rlsRes.rows.length}`);
      for (const row of rlsRes.rows) {
        assert(row.relrowsecurity && row.relforcerowsecurity, `Table ${row.relname} must have ENABLE + FORCE ROW LEVEL SECURITY`);
      }

      // Verify Migration 0039 SECURITY DEFINER token resolver exists and PUBLIC has NO execute privilege
      const fnRes = await migClient.query<{ prosecdef: boolean; public_exec: boolean; app_exec: boolean }>(
        `SELECT p.prosecdef,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('nova_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'resolve_relationship_token'
         LIMIT 1`
      );
      assert(
        Boolean(fnRes.rows[0]?.prosecdef) && fnRes.rows[0]?.public_exec === false && fnRes.rows[0]?.app_exec === true,
        'Migration 0039 resolve_relationship_token must be SECURITY DEFINER, revoked from PUBLIC, and executable by nova_app'
      );
    } finally {
      migClient.release();
    }

    // 2. Switch runtime pool STRICTLY to restricted `nova_app` role (NOBYPASSRLS, non-superuser)
    const appUrl = new URL(baseDatabaseUrl!);
    appUrl.username = 'nova_app';
    appUrl.password = appPassword;
    process.env.DATABASE_APP_URL = appUrl.toString();
    config.postgres.appDatabaseUrl = appUrl.toString();
    process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = 'true';
    await resetPostgresPoolForTests();

    const roleStatus = await assertRestrictedApplicationRole();
    assert(roleStatus.roleName === 'nova_app' && roleStatus.isRestricted, `Expected restricted nova_app, got ${JSON.stringify(roleStatus)}`);

    // 3. Seed customers in Org A and Org B using restricted `nova_app`
    const custA1 = await customerRepository.createCustomer(ctxA, {
      customerName: 'Ananya PG Customer',
      city: 'Chennai',
      contacts: [
        { contactType: 'PHONE', value: '+919840111222', isPrimary: true },
        { contactType: 'EMAIL', value: 'ananya.pg@example.com', isPrimary: true },
      ],
    });
    const custA2 = await customerRepository.createCustomer(ctxA, {
      customerName: 'Karthik PG Customer',
      city: 'Bengaluru',
      contacts: [{ contactType: 'PHONE', value: '+919840333444', isPrimary: true }],
    });
    const custB1 = await customerRepository.createCustomer(ctxB, {
      customerName: 'Beta Isolated Customer',
      city: 'Mumbai',
      contacts: [{ contactType: 'PHONE', value: '+919820555666', isPrimary: true }],
    });

    // 4. Verify Relationship Space + Migration 0039 public bearer resolution under `nova_app` FORCE RLS
    const linkA1 = await relationshipSpaceService.issueShortShareLink(ctxA, {
      customerId: custA1.customer.id,
      rotateIfExists: false,
    });
    const shortTokenA1 = linkA1.shortRelationshipPath.replace(/^\/r\//, '');
    assert(shortTokenA1.length >= 16, 'Short token must be >= 16 chars');

    const publicOverview = await relationshipSpaceService.resolvePublicSpaceByToken(shortTokenA1, {
      userAgent: 'OptionB-PG-Test',
      ip: '127.0.0.1',
    });
    assert(
      publicOverview.organization.displayName === 'Option B Realty Alpha' &&
        publicOverview.dashboard?.profile.displayName === 'Ananya PG Customer',
      'resolvePublicSpaceByToken resolves customer space via Migration 0039 under nova_app FORCE RLS'
    );

    // 5. Verify businessUpdateService.ts full lifecycle in PostgreSQL under `nova_app` FORCE RLS
    const draftUpd = await businessUpdateService.createUpdate(ctxA, {
      title: 'Site Progress Update for {{customer_name}}',
      message: 'Hello {{customer_name}}, check your space at {{relationship_space_url}}.',
      category: 'PROJECT_UPDATE',
      audienceRule: 'ALL_ELIGIBLE',
      channels: ['PERSONAL_SPACE'],
    });
    const editedUpd = await businessUpdateService.editDraftUpdate(ctxA, draftUpd.id, {
      title: 'Phase 2 Handover Update for {{customer_name}}',
    });
    assert(editedUpd.title.includes('Phase 2 Handover'), 'editDraftUpdate persisted in PostgreSQL');

    const previewUpd = await businessUpdateService.previewAudienceAndContent(ctxA, {
      title: editedUpd.title,
      message: editedUpd.message,
      audienceRule: 'ALL_ELIGIBLE',
      channels: ['PERSONAL_SPACE'],
    });
    assert(previewUpd.totalMatched === 2, `Expected 2 Org A recipients in preview, got ${previewUpd.totalMatched}`);

    const pubRes = await businessUpdateService.publishUpdate(ctxA, draftUpd.id);
    assert(
      pubRes.totalRecipients === 2 && pubRes.personalSpaceDelivered === 2 && pubRes.update.status === 'PUBLISHED',
      `publishUpdate failed in PG: ${JSON.stringify(pubRes)}`
    );

    const listA = await businessUpdateService.listUpdates(ctxA);
    const listB = await businessUpdateService.listUpdates(ctxB);
    assert(listA.some(u => u.id === draftUpd.id) && listB.length === 0, 'RLS isolates business_updates between Org A and Org B');
    const crossReadUpd = await businessUpdateService.getUpdateWithDeliveries(ctxB, draftUpd.id);
    assert(crossReadUpd === null, 'Org B cannot read Org A business update deliveries');

    // Verify published update appears inside customer's live PostgreSQL bearer dashboard!
    const overviewWithUpdate = await relationshipSpaceService.resolvePublicSpaceByToken(shortTokenA1);
    assert(
      Boolean(overviewWithUpdate.dashboard?.updates.some(u => u.id === draftUpd.id)),
      'Published PostgreSQL business update renders inside public Relationship Space dashboard'
    );

    // 6. Verify relationshipApi.ts HTTP routes (public bearer identity + mark update viewed + customer request) under PostgreSQL!
    const testApp = express();
    testApp.use(express.json());
    testApp.use('/api/r', publicRelationshipRouter);
    httpServer = await new Promise<http.Server>(resolve => {
      const s = testApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (httpServer.address() as any).port;

    const viewResp = await fetch(`http://127.0.0.1:${port}/api/r/${shortTokenA1}/updates/${draftUpd.id}/viewed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const viewJson: any = await viewResp.json();
    assert(viewResp.status === 200 && viewJson.recorded === true, `Update viewed HTTP route failed in PG: ${JSON.stringify(viewJson)}`);

    const reqResp = await fetch(`http://127.0.0.1:${port}/api/r/${shortTokenA1}/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject: 'Site Visit', message: 'Please schedule a Saturday visit.' }),
    });
    const reqJson: any = await reqResp.json();
    assert(reqResp.status === 201 && reqJson.success === true, `Customer request HTTP route failed in PG: ${JSON.stringify(reqJson)}`);

    // 7. Verify communicationOrchestrator.ts full lifecycle in PostgreSQL under `nova_app` FORCE RLS
    const distPreview = await communicationOrchestrator.validateAndPreviewDistribution(ctxA, {
      channel: 'WHATSAPP_MESSENGER',
      purpose: 'RELATIONSHIP_URL_SHARE',
      bodyTemplate: 'Hi {{customer_name}}, your personal space: {{relationship_space_url}}',
      customerIds: [custA1.customer.id, custA2.customer.id, custB1.customer.id],
      publicBaseUrlOverride: 'https://nova-plot-viewer-project.vercel.app',
    });
    assert(
      distPreview.eligibleCount === 2 && distPreview.excludedCount === 1 && distPreview.urlIsolationVerified,
      `Expected 2 eligible Org A + 1 excluded cross-tenant Org B, got ${JSON.stringify({ eligible: distPreview.eligibleCount, excluded: distPreview.excludedCount })}`
    );

    const createdBatch = await communicationOrchestrator.createDistributionBatch(ctxA, {
      name: 'PG Option B URL Share',
      channel: 'WHATSAPP_MESSENGER',
      purpose: 'RELATIONSHIP_URL_SHARE',
      bodyTemplate: 'Hi {{customer_name}}, open {{relationship_space_url}}',
      customerIds: [custA1.customer.id, custA2.customer.id],
      publicBaseUrlOverride: 'https://nova-plot-viewer-project.vercel.app',
    });
    assert(createdBatch.items.length === 2, 'Distribution batch persisted 2 items in PostgreSQL');
    assert(
      createdBatch.items[0].relationshipSpaceUrl !== createdBatch.items[1].relationshipSpaceUrl &&
        Boolean(createdBatch.items[0].relationshipSpaceUrl?.startsWith('https://nova-plot-viewer-project.vercel.app/r/')),
      'Each customer received a distinct production HTTPS Relationship Space URL'
    );

    const openedItem = await communicationOrchestrator.recordManualItemAction(ctxA, createdBatch.items[0].id, 'OPEN_COMPOSER');
    assert(openedItem.status === 'MANUAL_COMPOSER_OPENED', 'OPEN_COMPOSER persisted in PG');
    const confirmedItem = await communicationOrchestrator.recordManualItemAction(ctxA, createdBatch.items[0].id, 'CONFIRM_SENT');
    assert(confirmedItem.status === 'MANUALLY_CONFIRMED_SENT', 'CONFIRM_SENT persisted in PG');

    const paused = await communicationOrchestrator.pauseBatch(ctxA, createdBatch.batch.id);
    assert(paused.status === 'PAUSED' && Boolean(paused.pausedAt), 'pauseBatch persisted paused_at in PG');
    const resumed = await communicationOrchestrator.resumeBatch(ctxA, createdBatch.batch.id);
    assert(resumed.status === 'IN_PROGRESS', 'resumeBatch restored IN_PROGRESS in PG');

    const skippedItem = await communicationOrchestrator.recordManualItemAction(ctxA, createdBatch.items[1].id, 'SKIP');
    assert(skippedItem.status === 'SKIPPED' && Boolean(skippedItem.skippedAt), 'SKIP persisted skipped_at in PG');

    const finalDetail = await communicationOrchestrator.getBatchDetail(ctxA, createdBatch.batch.id);
    assert(finalDetail?.batch.status === 'COMPLETED', 'Batch auto-completed after all items confirmed/skipped in PG');

    const historyA1 = await communicationOrchestrator.getCustomerCommunicationHistory(ctxA, custA1.customer.id);
    assert(historyA1.length >= 1 && historyA1[0].status === 'MANUALLY_CONFIRMED_SENT', 'Customer 360 comm history resolved in PG');

    // Cross-tenant RLS & missing-context penetration checks on new Option B tables under `nova_app`
    const orgBBatches = await communicationOrchestrator.listBatches(ctxB);
    assert(orgBBatches.length === 0, 'RLS blocks Org B from listing Org A distribution batches');
    const orgBRead = await communicationOrchestrator.getBatchDetail(ctxB, createdBatch.batch.id);
    assert(orgBRead === null, 'RLS blocks Org B from reading Org A distribution batch detail');

    await withPostgresTransaction({}, async db => {
      const noCtxUpdates = await db.query(`SELECT id FROM business_updates`);
      const noCtxBatches = await db.query(`SELECT id FROM comm_distribution_batches`);
      const noCtxSpaces = await db.query(`SELECT id FROM customer_relationship_spaces`);
      assert(
        noCtxUpdates.rows.length === 0 && noCtxBatches.rows.length === 0 && noCtxSpaces.rows.length === 0,
        'Missing tenant context returns 0 rows on Option B tables under FORCE RLS'
      );
    });

    // Verify `nova_app` CANNOT disable RLS or drop policies on Option B tables
    let disableBlocked = false;
    try {
      await withPostgresTransaction({ tenantContext: ctxA }, async db => {
        await db.query(`ALTER TABLE comm_distribution_batches DISABLE ROW LEVEL SECURITY`);
      });
    } catch {
      disableBlocked = true;
    }
    assert(disableBlocked, 'Restricted nova_app role MUST be blocked from disabling RLS on comm_distribution_batches');

    console.log('PASS: Option B PostgreSQL 16 + FORCE RLS tests (relationshipApi, Migration 0039 resolver, businessUpdateService, communicationOrchestrator under restricted nova_app).');
  } finally {
    if (httpServer) {
      await new Promise<void>(resolve => httpServer!.close(() => resolve()));
    }
    if (prevAppUrl === undefined) delete process.env.DATABASE_APP_URL;
    else process.env.DATABASE_APP_URL = prevAppUrl;
    config.postgres.appDatabaseUrl = prevConfigAppUrl;
    if (prevEnforce === undefined) delete process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;
    else process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = prevEnforce;
    await resetPostgresPoolForTests();

    // Clean up ephemeral test organizations via migrator connection
    try {
      const cleanClient = await acquireMigrationClient();
      try {
        await cleanClient.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[orgA, orgB]]);
        await cleanClient.query(`DELETE FROM platform_users WHERE id = ANY($1::uuid[])`, [[userA, userB]]);
      } finally {
        cleanClient.release();
      }
    } catch {}
  }
}
