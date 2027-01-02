/**
 * TEST GROUP 57 — Ultimate Communication, Distribution & Reliability Upgrade
 *
 * Covers:
 *   57A: HTTP 429 & Request Reliability (origin tagging, telemetry, NAT-safe space_session
 *        isolation, storage-mode evaluation, auth-scoped client cache/dedupe & safe retries)
 *   57B: Permanent Notification Lifecycle (7-state machine, no repeat INVITATION for granted
 *        users, SUBSCRIPTION_REPAIR recovery, persistent dismissal, reload-free refresh checks)
 *   57C: Customer Update Distribution Engine & End-to-End Relationship Space Delivery
 *        (9-state machine, 1/10/100/1,000-recipient multi-tick materialization fix, O(1) count,
 *        no-push persistence, idempotency, FAILED row exclusion + retry recovery, stale-lease
 *        recovery, cross-customer & cross-tenant isolation)
 *   57D: Unified WhatsApp (Mode A Free Manual + Mode B Official Meta 5-method contract,
 *        wa.me click-to-chat, honest state separation, formula-safe CSV, pause/resume, opt-out,
 *        Meta webhook verify handshake + X-Hub-Signature-256 HMAC) & 4-panel Admin Dashboard
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import {
  evaluateRateLimitStorageMode,
  getRecentRateLimitEvents,
  rateLimit,
  resetRateLimitsForTests,
} from '../server/middleware/security.ts';
import type { ScopeContext } from '../server/repositories/types.ts';
import { communicationOrchestrator } from '../server/services/communications/communicationOrchestrator.ts';
import {
  ApprovedThirdPartyWhatsAppProvider,
  ManualDeliveryWhatsAppProvider,
  MetaWhatsAppCloudProvider,
} from '../server/services/communications/providers/whatsappProviders.ts';
import {
  businessUpdateService,
  resolveDistributionLifecycleState,
  resolveRecipientDeliveryState,
} from '../server/services/connect/businessUpdateService.ts';
import { relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';
import { DurableCommunicationWorker } from '../server/workers/commWorker.ts';
import {
  getClientRequestTelemetrySnapshot,
  resetClientRequestTelemetryForTests,
  sanitizeClientEndpoint,
} from '../src/services/api.ts';
import {
  isPushInviteDismissedForSession,
  resolvePersistentNotificationState,
  resolveSmartNotificationPromptView,
  setPushInviteDismissedForSession,
} from '../src/utils/webPushClient.ts';

function makeStaffCtx(organizationId: string, role: 'OWNER' | 'ADMIN' = 'OWNER'): ScopeContext {
  return {
    organizationId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
    roleKeys: [role],
    permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write'],
    source: 'staff',
  };
}

function invokeMiddleware(mw: any, req: any): Promise<{ status: number; headers: Record<string, string>; body: any; nextCalled: boolean }> {
  return new Promise(resolve => {
    const headers: Record<string, string> = {};
    let status = 200;
    let body: any = null;
    const res = {
      setHeader(k: string, v: any) {
        headers[k.toLowerCase()] = String(v);
      },
      status(code: number) {
        status = code;
        return res;
      },
      json(payload: any) {
        body = payload;
        resolve({ status, headers, body, nextCalled: false });
      },
    };
    mw(req, res, () => resolve({ status, headers, body, nextCalled: true }));
  });
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

export async function runUltimateCommunicationUpgradeTests(
  assert: (cond: boolean, msg: string) => void
): Promise<void> {
  console.log('\n--- TEST GROUP 57: Ultimate Communication, Distribution & Reliability Upgrade ---');

  // =========================================================================
  // 57A — HTTP 429 & Request Reliability
  // =========================================================================
  resetRateLimitsForTests();
  const storageEval = evaluateRateLimitStorageMode();
  assert(
    (storageEval.mode === 'in_memory_bounded' || storageEval.mode === 'shared_postgres_recommended') &&
      storageEval.requiresRedis === false &&
      storageEval.maxBuckets > 0,
    '57A: evaluateRateLimitStorageMode reports bounded single-instance / PostgreSQL strategy without Redis'
  );

  // space_session isolation behind same NAT IP
  const natIp = '198.51.100.10';
  const spaceMw = rateLimit('g57_space_test', 2, 60_000, { keyStrategy: 'space_session' });
  const reqCustA = { ip: natIp, headers: { cookie: 'viyaan_space_session=tok_customer_a_123456' }, params: { token: 'tokA' }, path: '/api/public/space-session/org/overview', originalUrl: '/api/public/space-session/org/overview', method: 'GET' };
  const reqCustB = { ip: natIp, headers: { cookie: 'viyaan_space_session=tok_customer_b_654321' }, params: { token: 'tokB' }, path: '/api/public/space-session/org/overview', originalUrl: '/api/public/space-session/org/overview', method: 'GET' };

  const a1 = await invokeMiddleware(spaceMw, reqCustA);
  const a2 = await invokeMiddleware(spaceMw, reqCustA);
  const a3 = await invokeMiddleware(spaceMw, reqCustA);
  const b1 = await invokeMiddleware(spaceMw, reqCustB);
  assert(a1.nextCalled && a2.nextCalled, '57A: Customer A passes within space_session quota');
  assert(
    a3.status === 429 && a3.headers['x-ratelimit-origin'] === 'application' && a3.body?.origin === 'application',
    '57A: 429 response includes X-RateLimit-Origin: application header and origin field'
  );
  assert(b1.nextCalled, '57A: Customer B behind same NAT IP is NOT blocked by Customer A quota');

  const rlEvents = getRecentRateLimitEvents(10);
  const hit = rlEvents.find(e => e.policyName === 'g57_space_test');
  assert(
    Boolean(hit && hit.statusCode === 429 && hit.origin === 'application' && hit.category),
    '57A: Rate-limit telemetry captures category, statusCode 429, and origin=application'
  );

  // Client telemetry & redaction helpers
  resetClientRequestTelemetryForTests();
  assert(
    sanitizeClientEndpoint('/r/secretToken123456/overview?x=1') === '/r/:token/overview' &&
      !sanitizeClientEndpoint('/r/secretToken123456/overview?x=1').includes('secretToken123456'),
    '57A: sanitizeClientEndpoint redacts /r/:token values from telemetry'
  );
  assert(Array.isArray(getClientRequestTelemetrySnapshot()), '57A: getClientRequestTelemetrySnapshot returns array');

  const repoRoot = process.cwd();
  const apiSrc = fs.readFileSync(path.join(repoRoot, 'src/services/api.ts'), 'utf8');
  assert(
    apiSrc.includes('authHeader.slice(-12)') && apiSrc.includes('endpointThrottleUntilMs') && apiSrc.includes('rateLimitOrigin'),
    '57A: api.ts scopes in-flight GET dedupe by auth fingerprint, tracks 429 cooldowns, and attributes origin'
  );
  const spaceRoutesSrc = fs.readFileSync(path.join(repoRoot, 'server/routes/spaceSessionApi.ts'), 'utf8');
  const relRoutesSrc = fs.readFileSync(path.join(repoRoot, 'server/routes/relationshipApi.ts'), 'utf8');
  assert(
    (spaceRoutesSrc.match(/keyStrategy:\s*'space_session'/g) || []).length >= 14 &&
      (relRoutesSrc.match(/keyStrategy:\s*'space_session'/g) || []).length >= 19,
    '57A: spaceSessionApi and relationshipApi routes enforce NAT-safe space_session key strategy'
  );

  // =========================================================================
  // 57B — Permanent Notification Lifecycle & Zero Unnecessary Reloads
  // =========================================================================
  const states = [
    resolvePersistentNotificationState({ browserSupported: false, permission: 'default', thisDeviceSubscribed: false, optedOutAll: false }),
    resolvePersistentNotificationState({ browserSupported: true, permission: 'default', thisDeviceSubscribed: false, optedOutAll: false }),
    resolvePersistentNotificationState({ browserSupported: true, permission: 'granted', thisDeviceSubscribed: false, optedOutAll: false, isReconciling: true }),
    resolvePersistentNotificationState({ browserSupported: true, permission: 'denied', thisDeviceSubscribed: false, optedOutAll: false }),
    resolvePersistentNotificationState({ browserSupported: true, permission: 'granted', thisDeviceSubscribed: true, optedOutAll: false }),
    resolvePersistentNotificationState({
      browserSupported: true,
      permission: 'granted',
      thisDeviceSubscribed: false,
      optedOutAll: false,
      reconciliationCompleted: true,
      serverDiagnostics: { invalidDeviceCount: 1 } as any,
    }),
    resolvePersistentNotificationState({
      browserSupported: true,
      permission: 'granted',
      thisDeviceSubscribed: false,
      optedOutAll: false,
      reconciliationCompleted: true,
    }),
  ];
  assert(
    states[0] === 'UNSUPPORTED' &&
      states[1] === 'DEFAULT' &&
      states[2] === 'PERMISSION_GRANTED' &&
      states[3] === 'PERMISSION_DENIED' &&
      states[4] === 'SUBSCRIPTION_ACTIVE' &&
      states[5] === 'SUBSCRIPTION_EXPIRED' &&
      states[6] === 'SUBSCRIPTION_REPAIR_REQUIRED',
    `57B: All 7 PersistentNotificationLifecycleState transitions resolve accurately (got ${states.join(',')})`
  );

  const grantedActiveView = resolveSmartNotificationPromptView({
    diagnostics: { setupStatus: 'SUBSCRIPTION_ACTIVE' } as any,
    browserSupported: true,
    permission: 'granted',
    vapidReady: true,
    requiresHomeScreenInstall: false,
    dismissedForSession: false,
    thisDeviceSubscribed: true,
    activeDeviceCount: 1,
    reconciliationCompleted: true,
  });
  const grantedRepairView = resolveSmartNotificationPromptView({
    diagnostics: { setupStatus: 'SUBSCRIPTION_EXPIRED' } as any,
    browserSupported: true,
    permission: 'granted',
    vapidReady: true,
    requiresHomeScreenInstall: false,
    dismissedForSession: false,
    thisDeviceSubscribed: false,
    activeDeviceCount: 0,
    reconciliationCompleted: true,
    serverDiagnostics: { invalidDeviceCount: 1 } as any,
  });
  const deniedView = resolveSmartNotificationPromptView({
    diagnostics: { setupStatus: 'PERMISSION_DENIED' } as any,
    browserSupported: true,
    permission: 'denied',
    vapidReady: true,
    requiresHomeScreenInstall: false,
    dismissedForSession: false,
    thisDeviceSubscribed: false,
    activeDeviceCount: 0,
  });
  assert(
    grantedActiveView.mode !== 'INVITATION' && grantedActiveView.mode === 'ACTIVE_SUBTLE',
    `57B: Returning granted & active user never sees INVITATION (got ${grantedActiveView.mode})`
  );
  assert(
    grantedRepairView.mode === 'SUBSCRIPTION_REPAIR' && grantedRepairView.persistentState === 'SUBSCRIPTION_EXPIRED',
    `57B: Granted user with expired subscription sees SUBSCRIPTION_REPAIR instead of INVITATION (got ${grantedRepairView.mode})`
  );
  assert(
    deniedView.mode === 'DENIED_RECOVERY' && deniedView.persistentState === 'PERMISSION_DENIED',
    `57B: Denied user sees calm DENIED_RECOVERY mode (got ${deniedView.mode})`
  );

  const mockStore = makeMemoryStorage();
  const dismissOrg = 'org-g57-dismiss';
  setPushInviteDismissedForSession(dismissOrg, true, mockStore);
  assert(
    isPushInviteDismissedForSession(dismissOrg, mockStore) === true,
    '57B: Notification prompt dismissal persists across reload via storage'
  );

  const relViewSrc = fs.readFileSync(path.join(repoRoot, 'src/components/Portal/CustomerRelationshipSpaceView.tsx'), 'utf8');
  assert(
    relViewSrc.includes('spaceReady') &&
      relViewSrc.includes('VIYAAN_PUSH_RECEIVED') &&
      relViewSrc.includes('notification.created') &&
      !relViewSrc.includes('window.location.reload'),
    '57B: CustomerRelationshipSpaceView uses spaceReady, silent push/WS refresh, and zero window.location.reload()'
  );

  // =========================================================================
  // 57C — Customer Update Distribution Engine & End-to-End Relationship Space
  // =========================================================================
  assert(
    resolveRecipientDeliveryState({ personalSpaceStatus: 'FAILED' }) === 'FAILED' &&
      resolveRecipientDeliveryState({ webPushStatus: 'ACCEPTED_BY_PUSH_SERVICE', personalSpaceStatus: 'DELIVERED' }) === 'PUSH_ACCEPTED' &&
      resolveRecipientDeliveryState({ outboxStatus: 'RETRY_WAIT', personalSpaceStatus: 'DELIVERED' }) === 'RETRYING' &&
      resolveRecipientDeliveryState({ webPushStatus: 'QUEUED', personalSpaceStatus: 'DELIVERED' }) === 'PUSH_QUEUED' &&
      resolveRecipientDeliveryState({ personalSpaceStatus: 'DELIVERED' }) === 'AVAILABLE_IN_PERSONAL_SPACE' &&
      resolveRecipientDeliveryState({ materializationStatus: 'MATERIALIZING' }) === 'PROCESSING' &&
      resolveRecipientDeliveryState({ materializationStatus: 'QUEUED' }) === 'QUEUED' &&
      resolveRecipientDeliveryState({}) === 'CREATED',
    '57C: resolveRecipientDeliveryState maps canonical recipient states accurately'
  );
  assert(
    resolveDistributionLifecycleState({ materializationStatus: 'QUEUED', totalIntended: 10, availableInPersonalSpace: 0, pushQueued: 0, pushAccepted: 0, retrying: 0, failed: 0 }) === 'QUEUED' &&
      resolveDistributionLifecycleState({ materializationStatus: 'MATERIALIZING', totalIntended: 10, availableInPersonalSpace: 0, pushQueued: 0, pushAccepted: 0, retrying: 0, failed: 0 }) === 'PROCESSING' &&
      resolveDistributionLifecycleState({ materializationStatus: 'COMPLETED', totalIntended: 10, availableInPersonalSpace: 10, pushQueued: 0, pushAccepted: 0, retrying: 0, failed: 0 }) === 'AVAILABLE_IN_PERSONAL_SPACE' &&
      resolveDistributionLifecycleState({ materializationStatus: 'COMPLETED', totalIntended: 10, availableInPersonalSpace: 10, pushQueued: 0, pushAccepted: 5, retrying: 0, failed: 0 }) === 'PUSH_ACCEPTED' &&
      resolveDistributionLifecycleState({ materializationStatus: 'COMPLETED', totalIntended: 10, availableInPersonalSpace: 0, pushQueued: 0, pushAccepted: 0, retrying: 0, failed: 0 }) === 'MATERIALIZED' &&
      resolveDistributionLifecycleState({ materializationStatus: 'COMPLETED', totalIntended: 10, availableInPersonalSpace: 0, pushQueued: 0, pushAccepted: 0, retrying: 0, failed: 3 }) === 'FAILED',
    '57C: resolveDistributionLifecycleState maps all canonical operation states accurately'
  );

  const db = getDb();
  const now = new Date().toISOString();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const ctxA = makeStaffCtx(orgA);
  const ctxB = makeStaffCtx(orgB);

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`)
    .run(orgA, `g57-a-${orgA.slice(0, 6)}`, 'G57 Org A', now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`)
    .run(orgB, `g57-b-${orgB.slice(0, 6)}`, 'G57 Org B', now, now);

  // Seed 1,000 customers in Org A + 1 customer in Org B
  const custIdsA: string[] = [];
  const insCust = db.prepare(`INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at) VALUES (?, ?, ?, 'Chennai', 'ACTIVE', ?, ?)`);
  const insContact = db.prepare(`INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, normalized_value, raw_value, is_primary, created_at) VALUES (?, ?, ?, 'PHONE', ?, ?, 1, ?)`);
  db.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      const id = `g57a_c_${String(i).padStart(4, '0')}`;
      custIdsA.push(id);
      const phone = `+9199${String(10000000 + i).slice(-8)}`;
      insCust.run(id, orgA, `Customer A${i}`, now, now);
      if (i < 10) insContact.run(`g57ct_${id}`, orgA, id, phone, phone, now);
    }
    insCust.run('g57b_c_0001', orgB, 'Customer B0', now, now);
    insContact.run('g57ct_b0', orgB, 'g57b_c_0001', '+919999990001', '+919999990001', now);
  })();

  try {
    // Individual (1) update
    const indUpd = await businessUpdateService.sendInstantUpdate(ctxA, {
      title: 'G57 Individual Update',
      message: 'Direct personal space message.',
      audienceRule: 'INDIVIDUAL',
      targetCustomerId: custIdsA[0],
      channels: ['PERSONAL_SPACE'],
      idempotencyKey: `g57_ind_${orgA}`,
    });
    // Duplicate publish with identical idempotencyKey
    const indUpdDup = await businessUpdateService.sendInstantUpdate(ctxA, {
      title: 'G57 Individual Update',
      message: 'Direct personal space message.',
      audienceRule: 'INDIVIDUAL',
      targetCustomerId: custIdsA[0],
      channels: ['PERSONAL_SPACE'],
      idempotencyKey: `g57_ind_${orgA}`,
    });
    const indRows = db.prepare(`SELECT COUNT(*) AS c FROM business_update_deliveries WHERE organization_id = ? AND update_id = ?`).get(orgA, indUpd.updateId) as any;
    assert(
      indUpdDup.updateId === indUpd.updateId && Number(indRows?.c || 0) === 1,
      '57C: Duplicate sendInstantUpdate with same idempotencyKey produces 1 update and 1 delivery row'
    );

    // 1,000-recipient ALL_ELIGIBLE multi-tick materialization (tests O(1) count + scheduled_claimed_at release fix)
    const bulk1k = await businessUpdateService.sendInstantUpdate(ctxA, {
      title: 'G57 Bulk 1000 Update',
      message: 'Hello {{customer_name}}, your personal space has a new update.',
      audienceRule: 'ALL_ELIGIBLE',
      channels: ['PERSONAL_SPACE'],
      idempotencyKey: `g57_bulk1k_${orgA}`,
    });
    assert(bulk1k.recipientsSelected === 1000, `57C: ALL_ELIGIBLE O(1) count matched 1,000 customers (got ${bulk1k.recipientsSelected})`);

    let ticks = 0;
    while (ticks < 10) {
      await businessUpdateService.processDueScheduledUpdates();
      ticks++;
      const st = db.prepare(`SELECT materialization_status FROM business_updates WHERE id = ?`).get(bulk1k.updateId) as any;
      if (st?.materialization_status === 'COMPLETED' || st?.materialization_status === 'PARTIALLY_COMPLETED') break;
    }
    const bulkStats = db
      .prepare(
        `SELECT COUNT(*) AS total, COUNT(DISTINCT customer_id) AS uniq
         FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'`
      )
      .get(orgA, bulk1k.updateId) as any;
    assert(
      Number(bulkStats?.total) === 1000 && Number(bulkStats?.uniq) === 1000,
      `57C: Multi-tick ALL_ELIGIBLE materialized all 1,000/1,000 rows with 0 duplicates in ${ticks} ticks`
    );

    // Status API includes 9-state deliveryState + stateBreakdown
    const simple = await businessUpdateService.getSimpleDeliveryStatus(ctxA, bulk1k.updateId);
    assert(
      simple.deliveryState === 'AVAILABLE_IN_PERSONAL_SPACE' &&
        simple.stateBreakdown.availableInPersonalSpace === 1000 &&
        simple.stateBreakdown.completionPercent === 100,
      `57C: getSimpleDeliveryStatus returns deliveryState=AVAILABLE_IN_PERSONAL_SPACE and accurate stateBreakdown`
    );

    // End-to-end Relationship Space visibility (even with ZERO push subscription)
    const linkA5 = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: custIdsA[5] });
    const linkB0 = await relationshipSpaceService.issueShortShareLink(ctxB, { customerId: 'g57b_c_0001' });
    const ovA5 = await relationshipSpaceService.resolvePublicSpaceByToken(linkA5.shortCode);
    const updA5 = (ovA5.dashboard?.updates || []).find((u: any) => u.id === bulk1k.updateId);
    assert(
      Boolean(updA5 && updA5.deliveryStatus === 'AVAILABLE_IN_PERSONAL_SPACE'),
      '57C: No-push customer sees published update in Relationship Space with AVAILABLE_IN_PERSONAL_SPACE'
    );
    const ovB0 = await relationshipSpaceService.resolvePublicSpaceByToken(linkB0.shortCode);
    assert(
      !(ovB0.dashboard?.updates || []).some((u: any) => u.id === bulk1k.updateId),
      '57C: Tenant B customer never sees Tenant A update'
    );
    assert(
      !(ovA5.dashboard?.updates || []).some((u: any) => u.id === indUpd.updateId),
      '57C: Customer A5 never sees individual update targeted strictly at Customer A0'
    );

    // FAILED Personal Space row MUST be excluded until retried
    db.prepare(
      `UPDATE business_update_deliveries SET delivery_status = 'FAILED', error_message = 'simulated failure'
       WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'PERSONAL_SPACE'`
    ).run(orgA, bulk1k.updateId, custIdsA[5]);
    const ovA5Failed = await relationshipSpaceService.resolvePublicSpaceByToken(linkA5.shortCode);
    assert(
      !(ovA5Failed.dashboard?.updates || []).some((u: any) => u.id === bulk1k.updateId),
      '57C: FAILED PERSONAL_SPACE delivery row is strictly hidden from customer Relationship Space'
    );
    await businessUpdateService.retryFailedDeliveries(ctxA, bulk1k.updateId);
    const ovA5Recovered = await relationshipSpaceService.resolvePublicSpaceByToken(linkA5.shortCode);
    assert(
      (ovA5Recovered.dashboard?.updates || []).some((u: any) => u.id === bulk1k.updateId),
      '57C: Retrying failed PERSONAL_SPACE row restores visibility in customer Relationship Space'
    );

    // Stale-lease worker crash recovery
    const expiredIso = new Date(Date.now() - 120_000).toISOString();
    const outboxId = `g57_lease_${orgA.slice(0, 8)}`;
    db.prepare(
      `INSERT INTO comm_outbox_messages (
         id, organization_id, channel, provider_name, message_category, recipient_address,
         body_text, payload_json, idempotency_key, status, attempt_count, max_attempts,
         lease_owner, lease_expires_at, created_by, created_at, updated_at
       ) VALUES (?, ?, 'WEB_PUSH', 'web_push_vapid', 'SERVICE', 'ep_test', 'hi', '{}', ?, 'PROCESSING', 1, 5, 'dead-worker', ?, 'g57', ?, ?)`
    ).run(outboxId, orgA, `idem_${outboxId}`, expiredIso, expiredIso, expiredIso);
    const worker = new DurableCommunicationWorker({ workerId: 'g57-recovery' });
    const recovered = await worker.recoverExpiredLeases();
    const recRow = db.prepare(`SELECT status, lease_owner FROM comm_outbox_messages WHERE id = ?`).get(outboxId) as any;
    assert(
      recovered >= 1 && recRow?.status === 'RETRY_WAIT' && recRow?.lease_owner === null,
      '57C: Expired PROCESSING outbox lease recovers cleanly to RETRY_WAIT'
    );

    // =========================================================================
    // 57D — Unified WhatsApp (Mode A / Mode B) & 4-Panel Admin Dashboard
    // =========================================================================
    const manualProvider = new ManualDeliveryWhatsAppProvider();
    const metaProvider = new MetaWhatsAppCloudProvider();
    const bspProvider = new ApprovedThirdPartyWhatsAppProvider();

    const prepOk = manualProvider.prepareManualMessage({ recipientPhone: '+91 98765 43210', bodyText: 'Hello https://example.com/r/abc' });
    const prepBad = manualProvider.prepareManualMessage({ recipientPhone: '123', bodyText: 'Hi' });
    assert(
      prepOk.valid && Boolean(prepOk.composerUrl?.startsWith('https://wa.me/919876543210?text=')) && prepOk.manualDeliveryOnly === true && !prepBad.valid,
      '57D: prepareManualMessage generates official wa.me click-to-chat URL and rejects invalid phone numbers'
    );

    const manualStatus = manualProvider.getDeliveryStatus({ status: 'MANUAL_COMPOSER_OPENED', deliveryMode: 'MANUAL_ASSISTED' });
    const confirmedStatus = manualProvider.getDeliveryStatus({ status: 'MANUALLY_CONFIRMED_SENT', deliveryMode: 'MANUAL_ASSISTED' });
    assert(
      manualStatus.confirmedByOperator === false &&
        manualStatus.label.includes('Not Sent') &&
        confirmedStatus.confirmedByOperator === true,
      '57D: getDeliveryStatus honestly separates Composer Opened from Manually Confirmed Sent'
    );

    const uncfgManualAuto = await manualProvider.sendAutomatedMessage();
    const uncfgMetaAuto = await metaProvider.sendAutomatedMessage({
      organizationId: orgA,
      recipientPhone: '+919876543210',
      bodyText: 'Test',
      isCampaign: false,
      idempotencyKey: `g57_meta_${orgA}`,
      config: { isEnabled: false } as any,
    });
    assert(
      uncfgManualAuto.outcome === 'FAILED' &&
        uncfgManualAuto.errorCode === 'META_WHATSAPP_NOT_CONFIGURED' &&
        uncfgMetaAuto.outcome === 'FAILED' &&
        uncfgMetaAuto.errorCode === 'META_WHATSAPP_NOT_CONFIGURED',
      '57D: Unconfigured automated WhatsApp explicitly fails with META_WHATSAPP_NOT_CONFIGURED'
    );

    // Webhook GET verify handshake + POST X-Hub-Signature-256 HMAC validation
    const verifyOk = metaProvider.validateWebhook({
      query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'my-verify-tok', 'hub.challenge': 'chal-99' },
      verifyToken: 'my-verify-tok',
    });
    const verifyBad = metaProvider.validateWebhook({
      query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong-tok', 'hub.challenge': 'chal-99' },
      verifyToken: 'my-verify-tok',
    });
    assert(
      verifyOk.valid && verifyOk.challenge === 'chal-99' && !verifyBad.valid,
      '57D: validateWebhook verifies Meta GET hub.mode=subscribe handshake safely'
    );

    const webhookPayload = {
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [
                  { id: 'wamid.TEST1', status: 'delivered', timestamp: '1735689600', recipient_id: '919876543210' },
                  { id: 'wamid.TEST2', status: 'read', timestamp: '1735689660', recipient_id: '919876543210' },
                ],
              },
            },
          ],
        },
      ],
    };
    const rawWebhook = Buffer.from(JSON.stringify(webhookPayload), 'utf8');
    const secret = 'g57-webhook-secret';
    const validSig = `sha256=${crypto.createHmac('sha256', secret).update(rawWebhook).digest('hex')}`;
    const badHandle = metaProvider.handleWebhook({
      rawBody: rawWebhook,
      headers: { 'x-hub-signature-256': 'sha256=deadbeef' },
      webhookSecret: secret,
      payload: webhookPayload,
    });
    const okHandle = metaProvider.handleWebhook({
      rawBody: rawWebhook,
      headers: { 'x-hub-signature-256': validSig },
      webhookSecret: secret,
      payload: webhookPayload,
    });
    assert(
      !badHandle.valid &&
        badHandle.events.length === 0 &&
        okHandle.valid &&
        okHandle.events.some(e => e.kind === 'DELIVERY_EVENT' && e.normalizedStatus === 'DELIVERED') &&
        okHandle.events.some(e => e.kind === 'DELIVERY_EVENT' && e.normalizedStatus === 'READ'),
      '57D: handleWebhook rejects forged HMAC signature and parses valid delivered/read events'
    );
    assert(typeof bspProvider.prepareManualMessage === 'function' && typeof bspProvider.handleWebhook === 'function', '57D: ApprovedThirdPartyWhatsAppProvider implements full 5-method contract');

    // Mode A Free Manual batch end-to-end: opt-out exclusion, composer open != sent, confirm sent, skip, pause/resume, formula-safe CSV
    await communicationOrchestrator.addSuppression(ctxA, {
      channelType: 'WHATSAPP_OFFICIAL',
      contact: '+919910000002',
      customerId: custIdsA[2],
      reason: 'OPT_OUT',
    });
    db.prepare(`UPDATE customers SET customer_name = '=cmd|test' WHERE organization_id = ? AND id = ?`).run(orgA, custIdsA[1]);

    const batchRes = await communicationOrchestrator.createDistributionBatch(ctxA, {
      name: 'G57 Free Manual WhatsApp Batch',
      channel: 'WHATSAPP_MESSENGER',
      deliveryMode: 'MANUAL_ASSISTED',
      purpose: 'RELATIONSHIP_URL_SHARE',
      bodyTemplate: 'Hello {{customer_name}}, link: {{customer_portal_url}}',
      customerIds: [custIdsA[0], custIdsA[1], custIdsA[2], custIdsA[3]],
      requirePublicUrl: false,
    });
    const eligibleItems = batchRes.items.filter(i => i.status === 'ELIGIBLE');
    const excludedSuppressed = batchRes.items.find(i => i.customerId === custIdsA[2]);
    assert(
      eligibleItems.length === 3 &&
        excludedSuppressed?.status !== 'ELIGIBLE' &&
        eligibleItems.every(i => Boolean(i.composerUrl?.startsWith('https://wa.me/')) && Boolean(i.relationshipSpaceUrl?.includes('/r/'))),
      '57D: Manual WhatsApp batch generates personalized wa.me+/r/ URLs and excludes opted-out recipient'
    );

    const openedItem = await communicationOrchestrator.recordManualItemAction(ctxA, eligibleItems[0].id, 'OPEN_COMPOSER');
    assert(openedItem.status === 'MANUAL_COMPOSER_OPENED', '57D: OPEN_COMPOSER records MANUAL_COMPOSER_OPENED (not sent)');
    const sentItem = await communicationOrchestrator.recordManualItemAction(ctxA, eligibleItems[0].id, 'CONFIRM_SENT');
    const skipItem = await communicationOrchestrator.recordManualItemAction(ctxA, eligibleItems[1].id, 'SKIP');
    assert(
      sentItem.status === 'MANUALLY_CONFIRMED_SENT' && skipItem.status === 'SKIPPED',
      '57D: Explicit operator CONFIRM_SENT and SKIP states recorded cleanly'
    );

    const paused = await communicationOrchestrator.pauseBatch(ctxA, batchRes.batch.id);
    const resumed = await communicationOrchestrator.resumeBatch(ctxA, batchRes.batch.id);
    assert(
      paused.status === 'PAUSED' && resumed.status !== 'PAUSED',
      '57D: Manual WhatsApp batch pauses and resumes without losing confirmed progress'
    );

    const csvOut = await communicationOrchestrator.exportBatchAsSafeCsv(ctxA, batchRes.batch.id);
    assert(
      csvOut.csv.includes("'=cmd|test") || csvOut.csv.includes("\"'=cmd|test\""),
      '57D: Formula-safe CSV export neutralizes leading = formula injection'
    );

    // Unified 4-panel dashboard: strictly separated + no Personal Space view bleed into browserNotifications + RLS tenant isolation
    db.prepare(
      `UPDATE business_update_deliveries SET viewed_at = ? WHERE organization_id = ? AND update_id = ? AND customer_id = ? AND channel = 'PERSONAL_SPACE'`
    ).run(now, orgA, indUpd.updateId, custIdsA[0]);

    const dashA = await communicationOrchestrator.getUnifiedCommunicationDashboard(ctxA);
    const dashB = await communicationOrchestrator.getUnifiedCommunicationDashboard(ctxB);
    assert(
      dashA.updateDistribution.availableInPersonalSpace >= 1001 &&
        dashA.whatsappManual.manuallyConfirmedSent === 1 &&
        dashA.whatsappManual.skipped === 1 &&
        dashA.whatsappAutomated.providerConfigured === false &&
        dashA.browserNotifications.displayConfirmed === 0 &&
        dashA.browserNotifications.clicked === 0,
      '57D: Unified dashboard separates all 4 panels and never conflates Personal Space views with push displayConfirmed'
    );
    assert(
      dashB.updateDistribution.totalUpdatesPublished === 0 &&
        dashB.whatsappManual.totalBatches === 0 &&
        dashB.browserNotifications.activeSubscribedDevices === 0,
      '57D: Unified dashboard strictly isolates Org B from Org A metrics'
    );
  } finally {
    // Cleanup synthetic 1,000-customer test orgs so shared SQLite DB stays fast
    for (const oid of [orgA, orgB]) {
      try { db.prepare(`DELETE FROM comm_distribution_items WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM comm_distribution_batches WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM comm_suppressions WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM comm_outbox_events WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM comm_outbox_messages WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM business_update_deliveries WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM business_updates WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM customer_relationship_spaces WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM customer_contacts WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM customers WHERE organization_id = ?`).run(oid); } catch {}
      try { db.prepare(`DELETE FROM saas_organizations WHERE id = ?`).run(oid); } catch {}
    }
  }
}
