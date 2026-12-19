// PostgreSQL 16 + FORCE ROW LEVEL SECURITY Integration Suite for Migration 0040 & Newly Ported PG Services
// Exercises restricted role (nova_app / NOBYPASSRLS), cross-tenant Org A vs Org B isolation,
// public-mode RLS denial, SECURITY DEFINER API key & worker leasing resolvers, and dual-mode services.
import crypto from 'crypto';
import { config } from '../../server/config.ts';
import {
  acquireMigrationClient,
  assertRestrictedApplicationRole,
  resetPostgresPoolForTests,
  withPostgresTransaction,
} from '../../server/db/postgres/index.ts';
import { commApiKeyService } from '../../server/services/communications/commApiKeyService.ts';
import { universalCommEngine } from '../../server/services/communications/universalCommEngine.ts';
import { DurableCommunicationWorker, getWorkerHealthMetricsAsync } from '../../server/workers/commWorker.ts';
import { outboundWebhookService } from '../../server/services/webhooks/outboundWebhookService.ts';
import { companyOnboardingService } from '../../server/services/onboarding/companyOnboardingService.ts';
import { notificationIntelligenceService } from '../../server/services/notifications/notificationIntelligenceService.ts';
import { campaignLifecycleService } from '../../server/services/campaigns/campaignLifecycleService.ts';
import { universalBusinessInsightsService } from '../../server/services/intelligence/universalBusinessInsightsService.ts';
import { operationalMonitoringService } from '../../server/services/monitoring/operationalMonitoringService.ts';
import { customerRepository } from '../../server/repositories/customerRepository.ts';
import { campaignStudioRepository } from '../../server/repositories/campaignStudioRepository.ts';
import { tenantDomainService } from '../../server/services/tenantDomainService.ts';
import { conversationalMemoryService } from '../../server/services/ai/conversationalMemoryService.ts';
import { businessContextEngine } from '../../server/services/ai/businessContextEngine.ts';
import {
  deleteTransformRecipeAsync,
  listTransformRecipesAsync,
  saveTransformRecipeAsync,
} from '../../server/services/ingestion/powerQueryEngine.ts';
import { ScopeContext } from '../../server/repositories/types.ts';

function assertPg(cond: boolean, msg: string) {
  if (!cond) {
    throw new Error(`[Phase40 PG/RLS Test FAILED] ${msg}`);
  }
}

export async function runPhase40HardeningPgTests(): Promise<void> {
  const baseDatabaseUrl = process.env.DATABASE_URL;
  assertPg(Boolean(baseDatabaseUrl), 'DATABASE_URL must be configured');

  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const slugSuffix = crypto.randomBytes(4).toString('hex');
  const appPassword = crypto.randomBytes(20).toString('hex');

  const prevAppUrl = process.env.DATABASE_APP_URL;
  const prevConfigAppUrl = config.postgres.appDatabaseUrl;
  const prevEnforce = process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;

  const ctxA: ScopeContext = Object.freeze({
    source: 'staff',
    organizationId: orgA,
    userId: userA,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: Object.freeze(['OWNER']),
    permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read', 'projects:write', 'properties:write'] as any),
    requestId: crypto.randomUUID(),
  });

  const ctxB: ScopeContext = Object.freeze({
    source: 'staff',
    organizationId: orgB,
    userId: userB,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: Object.freeze(['OWNER']),
    permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read', 'projects:write', 'properties:write'] as any),
    requestId: crypto.randomUUID(),
  });

  try {
    // 1. Seed 2 isolated organizations + users and configure restricted `nova_app` role via migrator connection
    const migClient = await acquireMigrationClient();
    try {
      await migClient.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPassword}'`);
      await migClient.query(
        `INSERT INTO organizations (id, slug, display_name, status)
         VALUES ($1::uuid, $2, 'Phase40 Org A', 'ACTIVE'),
                ($3::uuid, $4, 'Phase40 Org B', 'ACTIVE')`,
        [orgA, `p40-org-a-${slugSuffix}`, orgB, `p40-org-b-${slugSuffix}`]
      );
      await migClient.query(
        `INSERT INTO organization_settings (organization_id, public_catalog_enabled, business_category)
         VALUES ($1::uuid, true, 'real_estate'),
                ($2::uuid, true, 'retail')`,
        [orgA, orgB]
      );
      await migClient.query(
        `INSERT INTO platform_users (id, auth_subject, email, display_name, is_active)
         VALUES ($1::uuid, $2, $3, 'Phase40 Admin A', true),
                ($4::uuid, $5, $6, 'Phase40 Admin B', true)`,
        [
          userA,
          `p40-sub-a-${slugSuffix}`,
          `p40-a-${slugSuffix}@test.local`,
          userB,
          `p40-sub-b-${slugSuffix}`,
          `p40-b-${slugSuffix}@test.local`,
        ]
      );

      // Verify nova_worker has ZERO privileges on staff_refresh_sessions / revoked_access_tokens (Migration 0040)
      const workerPriv = await migClient.query<{ can_read_refresh: boolean; can_read_revoked: boolean }>(
        `SELECT
           has_table_privilege('nova_worker', 'public.staff_refresh_sessions', 'SELECT') AS can_read_refresh,
           has_table_privilege('nova_worker', 'public.revoked_access_tokens', 'SELECT') AS can_read_revoked`
      );
      assertPg(
        workerPriv.rows[0]?.can_read_refresh === false && workerPriv.rows[0]?.can_read_revoked === false,
        'Migration 0040 revoked staff_refresh_sessions and revoked_access_tokens access from nova_worker'
      );
    } finally {
      migClient.release();
    }

    // 2. Switch runtime pool strictly to restricted `nova_app` (NOBYPASSRLS) role
    const appUrl = new URL(baseDatabaseUrl!);
    appUrl.username = 'nova_app';
    appUrl.password = appPassword;
    process.env.DATABASE_APP_URL = appUrl.toString();
    config.postgres.appDatabaseUrl = appUrl.toString();
    process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = 'true';
    await resetPostgresPoolForTests();
    await assertRestrictedApplicationRole();

    // 3. API Key creation + SECURITY DEFINER authentication under FORCE RLS + cross-tenant isolation
    const createdKeyA = await commApiKeyService.createApiKey(ctxA, {
      name: 'Org A Integration Key',
      scopes: ['comm:send', 'comm:read', 'customers:read'],
    });
    const authedA = await commApiKeyService.authenticateApiKey(createdKeyA.plaintextKey, 'comm:send');
    assertPg(
      authedA.organizationId === orgA && authedA.apiKeyId === createdKeyA.metadata.id,
      'SECURITY DEFINER resolve_comm_api_key authenticates Org A API key under nova_app FORCE RLS'
    );
    const keysVisibleToB = await commApiKeyService.listApiKeys(ctxB);
    assertPg(keysVisibleToB.length === 0, 'Org B cannot see Org A API keys under FORCE RLS');

    // 4. Public-mode RLS denial check (Migration 0040 blocks 'public' tenant_mode on internal tables)
    const publicModeLeak = await withPostgresTransaction(
      { tenantContext: { organizationId: orgA, source: 'public' }, readOnly: true },
      async db => {
        const r1 = await db.query(`SELECT id FROM comm_api_keys WHERE organization_id = $1::uuid`, [orgA]);
        const r2 = await db.query(`SELECT id FROM webhook_endpoints WHERE organization_id = $1::uuid`, [orgA]);
        return r1.rows.length + r2.rows.length;
      }
    );
    assertPg(
      publicModeLeak === 0,
      'Migration 0040 blocks public-mode transactions from reading internal comm_api_keys / webhook_endpoints'
    );

    // 5. UniversalCommEngine PG send-policy compliance (opt-out & notification preferences) + Durable Worker claiming under FORCE RLS
    const custCreatedA = await customerRepository.createCustomer(ctxA, {
      customerName: 'PG Policy Customer',
      city: 'Chennai',
      contacts: [
        { contactType: 'PHONE', value: '+919840099111', isPrimary: true },
        { contactType: 'EMAIL', value: 'pgpolicy@example.com', isPrimary: true },
      ],
    });
    const custAId = String(custCreatedA.customer.id);
    const prefsA = await universalCommEngine.upsertNotificationPreferences(ctxA, custAId, {
      whatsappEnabled: false,
      emailEnabled: true,
      maxMessagesPerDay: 10,
    });
    assertPg(prefsA.whatsappEnabled === false && prefsA.emailEnabled === true, 'Notification preferences persist in PostgreSQL');

    const blockedWa = await universalCommEngine.enqueueMessage(ctxA, {
      customerId: custAId,
      channel: 'WHATSAPP',
      messageCategory: 'TRANSACTIONAL',
      recipientAddress: '+919840099111',
      bodyText: 'Should be blocked by PG send policy',
      idempotencyKey: `p40-wa-optout-${slugSuffix}`,
    });
    assertPg(
      blockedWa.suppressed === true && blockedWa.message.errorCode === 'CHANNEL_OPTED_OUT',
      'UniversalCommEngine enforces deterministic send policy (CHANNEL_OPTED_OUT) in PostgreSQL mode'
    );

    const allowedEmail = await universalCommEngine.enqueueMessage(ctxA, {
      customerId: custAId,
      channel: 'EMAIL',
      messageCategory: 'TRANSACTIONAL',
      recipientAddress: 'pgpolicy@example.com',
      subject: 'PG Outbox Test',
      bodyText: 'Valid email message for PG worker',
      idempotencyKey: `p40-email-ok-${slugSuffix}`,
    });
    assertPg(!allowedEmail.suppressed && allowedEmail.message.status === 'PENDING', 'Allowed email enqueued as PENDING in PG');

    const detailA = await universalCommEngine.getMessageWithEvents(ctxA, allowedEmail.message.id);
    const detailB = await universalCommEngine.getMessageWithEvents(ctxB, allowedEmail.message.id);
    assertPg(Boolean(detailA?.message) && detailB === null, 'getMessageWithEvents enforces strict tenant isolation in PG');

    // Worker claim & lease recovery via Migration 0040 SECURITY DEFINER functions under nova_app
    const worker = new DurableCommunicationWorker({ workerId: `pg-test-worker-${slugSuffix}`, batchSize: 10 });
    const claimed = await worker.claimNextBatch(10);
    assertPg(
      claimed.some(m => m.id === allowedEmail.message.id && m.organizationId === orgA),
      'DurableCommunicationWorker claims PG outbox jobs under nova_app FORCE RLS via claim_comm_outbox_batch'
    );

    await withPostgresTransaction({ tenantContext: { organizationId: orgA, source: 'system' } }, async db => {
      await db.query(
        `UPDATE comm_outbox_messages SET lease_expires_at = NOW() - interval '2 minutes' WHERE id = $1`,
        [allowedEmail.message.id]
      );
    });
    const recovered = await worker.recoverExpiredLeases();
    assertPg(recovered >= 1, 'recoverExpiredLeases recovers stuck PG jobs under nova_app FORCE RLS');

    const cancelledMsg = await universalCommEngine.cancelMessage(ctxA, allowedEmail.message.id);
    assertPg(cancelledMsg.status === 'CANCELLED', 'cancelMessage cancels RETRY_WAIT message in PG');

    const analyticsA = await universalCommEngine.getAnalytics(ctxA);
    const analyticsB = await universalCommEngine.getAnalytics(ctxB);
    assertPg(analyticsA.totalMessages >= 2 && analyticsB.totalMessages === 0, 'getAnalytics returns accurate tenant-isolated PG counts');

    const workerHealthA = await getWorkerHealthMetricsAsync(ctxA);
    assertPg(workerHealthA.queueDepth.pending >= 0, 'getWorkerHealthMetricsAsync works in PostgreSQL mode');

    // 6. Outbound Webhooks PG CRUD, dispatch & cross-tenant isolation
    await outboundWebhookService.createEndpoint(ctxA, {
      name: 'PG Webhook A',
      targetUrl: 'https://hooks.example.com/viyaan',
      eventTypes: ['customer.created'],
    });
    const whListB = await outboundWebhookService.listEndpoints(ctxB);
    assertPg(whListB.length === 0, 'Org B cannot see Org A webhook endpoints in PG');

    const dispatchRes = await outboundWebhookService.dispatchEvent(ctxA, {
      eventType: 'customer.created',
      eventId: `evt_p40_${slugSuffix}`,
      payload: { customerId: custAId, token: 'must-be-stripped' },
      fetchImpl: (async () => new Response('ok', { status: 200 })) as any,
    });
    assertPg(
      dispatchRes.deliveries.length === 1 && dispatchRes.deliveries[0].status === 'DELIVERED',
      'outboundWebhookService dispatches & records DELIVERED status in PostgreSQL'
    );

    // 7. Onboarding progress PG persistence & isolation
    const onboardA = await companyOnboardingService.updateStepStatus(ctxA, 'business_identity', 'COMPLETED');
    const onboardB = await companyOnboardingService.getOnboardingStatus(ctxB);
    assertPg(
      onboardA.steps.find(s => s.key === 'business_identity')?.status === 'COMPLETED' &&
        onboardB.organizationId === orgB,
      'companyOnboardingService persists & isolates onboarding progress in PostgreSQL'
    );

    // 8. Notification Intelligence PG persistence & isolation
    const notifEmit = await notificationIntelligenceService.emitNotification(ctxA, {
      audienceType: 'STAFF',
      eventType: 'NEW_INQUIRY',
      title: 'PG Staff Alert',
      body: 'New inquiry persisted in PostgreSQL',
      dedupeKey: `p40-ntf-${slugSuffix}`,
    });
    assertPg(!notifEmit.deduplicated, 'notificationIntelligenceService inserts notification in PostgreSQL');
    const staffNotifsA = await notificationIntelligenceService.listStaffNotifications(ctxA, { unreadOnly: true });
    const staffNotifsB = await notificationIntelligenceService.listStaffNotifications(ctxB, { unreadOnly: true });
    assertPg(
      staffNotifsA.unreadCount >= 1 && staffNotifsB.unreadCount === 0,
      'Staff notifications are strictly tenant-isolated in PostgreSQL'
    );
    await notificationIntelligenceService.markAllRead(orgA, 'STAFF');

    // 9. Campaign Lifecycle PG CRUD (duplicate, pause, resume, safeDelete, restore)
    const campA = await campaignStudioRepository.createCampaign(ctxA, {
      name: `PG Campaign ${slugSuffix}`,
      objective: 'Launch outreach',
      campaignType: 'GENERAL',
      primaryChannel: 'EMAIL_SMTP',
      selectedChannels: ['EMAIL_SMTP'],
    });
    const managedListB = await campaignLifecycleService.listManagedCampaigns(ctxB);
    assertPg(managedListB.length === 0, 'campaignLifecycleService isolates campaigns across tenants in PG');
    const dupCamp = await campaignLifecycleService.duplicateCampaign(ctxA, campA.id);
    const paused = await campaignLifecycleService.pauseCampaign(ctxA, dupCamp.id);
    assertPg(paused.campaign.status === 'PAUSED', 'pauseCampaign persists PAUSED in PG');
    const resumed = await campaignLifecycleService.resumeCampaign(ctxA, dupCamp.id);
    assertPg(resumed.status !== 'PAUSED', 'resumeCampaign persists resumed status in PG');
    const softDel = await campaignLifecycleService.safeDeleteCampaign(ctxA, dupCamp.id, 'PG test cleanup');
    assertPg(softDel.deleted === true, 'safeDeleteCampaign soft-deletes campaign in PG');
    const restored = await campaignLifecycleService.restoreCampaign(ctxA, dupCamp.id);
    assertPg(restored.status === 'DRAFT', 'restoreCampaign restores campaign to DRAFT in PG');

    // 10. Universal Business Pulse & Operational Monitoring in PostgreSQL
    const pulseA = await universalBusinessInsightsService.getBusinessPulse(ctxA);
    const pulseB = await universalBusinessInsightsService.getBusinessPulse(ctxB);
    assertPg(
      pulseA.measurements.customers.total >= 1 && pulseB.measurements.customers.total === 0,
      'universalBusinessInsightsService computes tenant-isolated Business Pulse in PostgreSQL'
    );

    const opsA = await operationalMonitoringService.getOperationalStatus(ctxA);
    assertPg(
      opsA.database.engine === 'POSTGRESQL' && opsA.database.connected === true && opsA.webhooks.activeEndpoints >= 1,
      'operationalMonitoringService reports real PostgreSQL metrics under nova_app FORCE RLS'
    );

    // 11. Layout Calibration & Version Rollback under restricted nova_app + FORCE RLS
    const projA = await tenantDomainService.createProject(ctxA, {
      name: `Phase40 Layout Proj ${slugSuffix}`,
      project_type: 'PLOT',
      location: 'OMR',
      city: 'Chennai',
    });
    const lay1A = await tenantDomainService.uploadProjectLayout(ctxA, projA.id, {
      name: 'Master Plan v1',
      layoutType: 'MASTER_PLAN',
      imageUrl: '/layouts/test_v1.png',
      status: 'PUBLISHED',
    });
    const lay2A = await tenantDomainService.uploadProjectLayout(ctxA, projA.id, {
      name: 'Master Plan v2',
      layoutType: 'MASTER_PLAN',
      imageUrl: '/layouts/test_v2.png',
      status: 'PUBLISHED',
    });

    const calA = await tenantDomainService.saveLayoutCalibration(ctxA, lay2A.id, {
      calibrationStatus: 'CALIBRATED',
      referenceDistanceValue: 60,
      referenceDistanceUnit: 'FEET',
      referencePointA: [100, 100],
      referencePointB: [400, 100],
      orientationDegrees: 5,
      notes: 'PG RLS survey calibration',
    });
    assertPg(
      calA.layoutId === lay2A.id &&
        calA.calibration.calibrationStatus === 'CALIBRATED' &&
        calA.calibration.unitsPerPixel === 0.2,
      'tenantDomainService.saveLayoutCalibration persists calibration in PostgreSQL under nova_app FORCE RLS'
    );

    let crossTenantCalBlocked = false;
    try {
      await tenantDomainService.saveLayoutCalibration(ctxB, lay2A.id, { calibrationStatus: 'APPROVED' });
    } catch (err: any) {
      crossTenantCalBlocked = err?.statusCode === 404 && err?.code === 'LAYOUT_NOT_FOUND';
    }
    assertPg(crossTenantCalBlocked, 'Cross-tenant layout calibration is blocked under FORCE RLS');

    const rbA = await tenantDomainService.rollbackLayoutVersion(ctxA, projA.id, lay1A.id, 'Restore v1 baseline');
    assertPg(
      rbA.restoredLayoutId === lay1A.id && rbA.status === 'PUBLISHED',
      'tenantDomainService.rollbackLayoutVersion restores prior layout transactionally in PostgreSQL'
    );
    const activeAfterRb = await tenantDomainService.getActiveLayout(ctxA, projA.id);
    assertPg(activeAfterRb?.id === lay1A.id, 'Rolled-back layout v1 is active after rollbackLayoutVersion');

    let crossTenantRbBlocked = false;
    try {
      await tenantDomainService.rollbackLayoutVersion(ctxB, projA.id, lay2A.id, 'Cross-tenant rollback');
    } catch (err: any) {
      crossTenantRbBlocked = err?.statusCode === 404 && err?.code === 'LAYOUT_NOT_FOUND';
    }
    assertPg(crossTenantRbBlocked, 'Cross-tenant layout rollback is blocked under FORCE RLS');

    // 12. Property Restore & Safe Delete Guard + Conversational Memory + Business Context + Power Query Recipes in PG
    const propA = await tenantDomainService.createProperty(ctxA, {
      project_id: projA.id,
      property_number: `P40-${slugSuffix.slice(0, 4)}`,
      property_type: 'PLOT',
      area_sqft: 1200,
      status: 'AVAILABLE',
    });
    await tenantDomainService.archiveProperty(ctxA, propA.id, 'Archive before restore check');
    const restoredPropA = await tenantDomainService.restoreProperty(ctxA, propA.id, 'Restore check in PG');
    assertPg(restoredPropA.is_archived === 0, 'tenantDomainService.restoreProperty restores archived property in PG');
    const deletedPropA = await tenantDomainService.safeDeleteProperty(ctxA, propA.id, {
      confirmation: `DELETE ${propA.property_number}`,
      reason: 'Cleanup disposable test plot',
    });
    assertPg(deletedPropA.deleted === true, 'tenantDomainService.safeDeleteProperty removes unreferenced property in PG');

    const memA = await conversationalMemoryService.createMemory(ctxA, {
      scopeType: 'ORGANIZATION',
      memoryKind: 'VERIFIED_FACT',
      content: 'Org A verified showroom hours 9am-6pm',
      provenanceSource: 'staff_entry',
    });
    const memListA = await conversationalMemoryService.listActiveMemories(orgA, { scopeType: 'ORGANIZATION' });
    const memListB = await conversationalMemoryService.listActiveMemories(orgB, { scopeType: 'ORGANIZATION' });
    assertPg(
      memListA.some(m => m.id === memA.id) && memListB.length === 0,
      'conversationalMemoryService persists & isolates memories in PostgreSQL under FORCE RLS'
    );
    await conversationalMemoryService.deleteMemory(ctxA, memA.id);

    const ctxSnapshotA = await businessContextEngine.buildStaffBusinessContext(ctxA, { question: 'Summary of our customers' });
    assertPg(
      ctxSnapshotA.organizationId === orgA && ctxSnapshotA.verifiedFacts.some(f => f.label === 'Total Customers'),
      'businessContextEngine builds tenant-scoped PostgreSQL business context under FORCE RLS'
    );

    const recA = await saveTransformRecipeAsync(ctxA, {
      name: `PG Recipe ${slugSuffix}`,
      targetEntity: 'CUSTOMERS',
      steps: [{ id: 'step_1', op: 'TRIM_WHITESPACE', params: { columns: ['customer_name'] } }],
    });
    const recsA = await listTransformRecipesAsync(ctxA);
    const recsB = await listTransformRecipesAsync(ctxB);
    assertPg(
      recsA.some(r => r.id === recA.id) && recsB.length === 0,
      'Power Query transform recipes persist & isolate across tenants in PostgreSQL'
    );
    const recDeleted = await deleteTransformRecipeAsync(ctxA, recA.id);
    assertPg(recDeleted === true, 'deleteTransformRecipeAsync deletes tenant recipe cleanly in PostgreSQL');

    // Verify worker dispatchClaimedMessage updates PostgreSQL outbox state under tenant RLS
    const enqWorkerTest = await universalCommEngine.enqueueMessage(ctxA, {
      channel: 'EMAIL',
      messageCategory: 'TRANSACTIONAL',
      recipientAddress: 'dispatch-test@example.com',
      subject: 'PG Worker Dispatch Check',
      bodyText: 'Testing PG dispatchClaimedMessage',
      idempotencyKey: `p40-dispatch-${slugSuffix}`,
    });
    const claimedForDispatch = await worker.claimNextBatch(5);
    const targetClaimed = claimedForDispatch.find(m => m.id === enqWorkerTest.message.id);
    assertPg(Boolean(targetClaimed), 'Worker claimed queued PG outbox message for dispatch test');
    const workerDispatchRes = await universalCommEngine.dispatchClaimedMessage(targetClaimed!);
    assertPg(workerDispatchRes.finalStatus === 'SENT', 'dispatchClaimedMessage updates PG comm_outbox_messages to SENT under tenant RLS');

    console.log('PASS: Phase 40 PostgreSQL 16 + FORCE RLS hardening, SECURITY DEFINER resolvers, and full dual-mode service parity tests.');
  } finally {
    if (prevAppUrl === undefined) delete process.env.DATABASE_APP_URL;
    else process.env.DATABASE_APP_URL = prevAppUrl;
    config.postgres.appDatabaseUrl = prevConfigAppUrl;
    if (prevEnforce === undefined) delete process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;
    else process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = prevEnforce;
    await resetPostgresPoolForTests();
  }
}
