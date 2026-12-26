import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { commApiKeyService, hashApiKey } from '../server/services/communications/commApiKeyService.ts';
import { sendUnifiedEmail, testUnifiedEmailConnection } from '../server/services/communications/unifiedEmailAdapter.ts';
import {
  computeExponentialBackoffMs,
  isWithinQuietHours,
  universalCommEngine,
} from '../server/services/communications/universalCommEngine.ts';
import {
  buildVapidAuthHeader,
  generateVapidKeyPair,
  webPushService,
} from '../server/services/communications/webPushService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import { DurableCommunicationWorker, getWorkerHealthMetrics } from '../server/workers/commWorker.ts';
import { setLocalContext } from '../server/db/postgres/transaction.ts';
import { isValidUuid } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

function makeStaffCtx(orgId: string, permissions: string[]): TenantContext {
  return {
    source: 'staff',
    organizationId: orgId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: permissions as any,
    requestId: crypto.randomUUID(),
  };
}

export async function runPhase5CommunicationPlatformTests(assert: AssertFn) {
  console.log('\n--- Test Group 42: Phase 5 Universal Communication & Notification Platform ---');

  // 1. Universal core isolation (zero tenant-specific hardcoding)
  for (const relPath of [
    'server/services/communications/universalCommEngine.ts',
    'server/services/communications/unifiedEmailAdapter.ts',
    'server/services/communications/webPushService.ts',
    'server/services/communications/commApiKeyService.ts',
    'server/workers/commWorker.ts',
  ]) {
    const src = fs.readFileSync(path.resolve(relPath), 'utf8');
    assert(!/\bnova\b/i.test(src), `${path.basename(relPath)} contains zero tenant-specific brand terms`);
  }

  const db = getDb();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Comm Org A', 'ACTIVE', ?, ?)`).run(orgA, `comm-a-${orgA.slice(0, 6)}`, now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Comm Org B', 'ACTIVE', ?, ?)`).run(orgB, `comm-b-${orgB.slice(0, 6)}`, now, now);

  const custA = `cust_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(`INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at) VALUES (?, ?, 'Ananya Rao', 'ananya rao', 'Bengaluru', 'ACTIVE', 'VERIFIED', ?, ?)`).run(custA, orgA, now, now);

  const ctxA = makeStaffCtx(orgA, ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read']);
  const ctxB = makeStaffCtx(orgB, ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read']);

  // Tenant transaction boundary: request IDs are UUIDs, while human-readable
  // message/correlation IDs must not be accepted as PostgreSQL request IDs.
  const capturedContextValues: unknown[] = [];
  await setLocalContext(
    { query: async (_sql: string, values?: readonly unknown[]) => {
      capturedContextValues.push(...(values || []));
      return { rows: [], rowCount: 0 };
    } },
    { organizationId: orgA, source: 'system' }
  );
  const generatedRequestId = capturedContextValues[capturedContextValues.length - 1];
  assert(isValidUuid(generatedRequestId), 'Missing worker request ID is safely generated as a UUID');
  let invalidRequestRejected = false;
  try {
    await setLocalContext(
      { query: async () => ({ rows: [], rowCount: 0 }) },
      { organizationId: orgA, source: 'system', requestId: `dguard_cmsg_${crypto.randomUUID().slice(0, 12)}` }
    );
  } catch (err: any) {
    invalidRequestRejected = /requestId must be a valid UUID/.test(String(err?.message || ''));
  }
  assert(invalidRequestRejected, 'Human-readable correlation IDs remain rejected at the transaction boundary');

  // 2. Unified Email Adapter (header injection block, mock send, HTTP relay validation)
  let headerInjectionBlocked = false;
  try {
    await sendUnifiedEmail(
      { mode: 'mock', fromAddress: 'noreply@example.com' },
      { to: 'victim@example.com\r\nBcc: evil@attacker.com', subject: 'Hi', text: 'Test', idempotencyKey: 'k1' }
    );
  } catch (err: any) {
    headerInjectionBlocked = err?.code === 'EMAIL_HEADER_INJECTION_BLOCKED';
  }
  assert(headerInjectionBlocked, 'Unified email adapter blocks CR/LF email header injection');

  const emailMockRes = await sendUnifiedEmail(
    { mode: 'mock', fromAddress: 'noreply@example.com', fromName: 'Comm Org A' },
    { to: 'ananya@example.com', subject: 'Welcome', text: 'Hello!', idempotencyKey: 'idem_email_1' }
  );
  assert(emailMockRes.accepted === true && emailMockRes.status === 'SENT', 'Unified email adapter distinguishes SENT acceptance from inbox delivery');
  const relayCheck = await testUnifiedEmailConnection({ mode: 'http_relay', fromAddress: 'a@b.com', relayUrl: 'https://relay.example.com/send' });
  assert(relayCheck.ok === true, 'Unified email HTTP relay connection validation passes');

  // 3. Standards Web Push VAPID (key generation, ES256 header, multi-device, invalid 410 cleanup)
  const vapid = generateVapidKeyPair();
  assert(vapid.publicKeyBase64Url.length >= 80 && vapid.privateKeyPem.includes('BEGIN PRIVATE KEY'), 'VAPID generates valid P-256 ECDSA key pair');
  const vapidHdr = buildVapidAuthHeader({
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
    subject: 'mailto:notify@example.com',
    publicKeyBase64Url: vapid.publicKeyBase64Url,
    privateKeyPem: vapid.privateKeyPem,
  });
  assert(vapidHdr.startsWith('vapid t=') && vapidHdr.includes(`, k=${vapid.publicKeyBase64Url}`), 'VAPID Authorization header is RFC 8292 compliant');

  const sub1 = await webPushService.registerSubscription(ctxA, {
    customerId: custA,
    endpoint: `https://fcm.googleapis.com/fcm/send/dev1-${crypto.randomUUID().slice(0, 6)}`,
    p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
    authSecret: 'tBHItJI5svbpez7KI4CCXg',
    deviceLabel: 'Chrome Desktop',
  });
  const sub2 = await webPushService.registerSubscription(ctxA, {
    customerId: custA,
    endpoint: `https://expired.invalid/push/dev2-${crypto.randomUUID().slice(0, 6)}`,
    p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
    authSecret: 'tBHItJI5svbpez7KI4CCXg',
    deviceLabel: 'Old Mobile',
  });
  const activeSubs = await webPushService.listActiveSubscriptions(ctxA, custA);
  assert(activeSubs.length === 2 && Boolean(sub1.id), 'Web Push supports multiple active devices per customer');

  const expiredDispatch = await webPushService.dispatchWebPush({
    organizationId: orgA,
    endpoint: sub2.endpoint,
    subject: 'mailto:notify@example.com',
    title: 'Test',
    body: 'Body',
    isMock: true,
  });
  assert(expiredDispatch.accepted === false && expiredDispatch.invalidSubscription === true, 'Expired Web Push subscription is detected and cleaned up');
  const afterCleanupSubs = await webPushService.listActiveSubscriptions(ctxA, custA);
  assert(afterCleanupSubs.length === 1, 'Invalidated Web Push subscription removed from active device list');

  // 4. Outbox enqueue, idempotency, cancellation, durable worker, retry, dead-letter & webhook replay protection
  const enq1 = await universalCommEngine.enqueueMessage(ctxA, {
    customerId: custA,
    channel: 'WHATSAPP',
    recipientAddress: '+919876543210',
    bodyText: 'Your site visit is confirmed for tomorrow.',
    idempotencyKey: 'visit-confirm-1',
  });
  assert(enq1.deduplicated === false && enq1.message.status === 'PENDING', 'Message enqueued to durable outbox in PENDING state');

  const enq1Dup = await universalCommEngine.enqueueMessage(ctxA, {
    customerId: custA,
    channel: 'WHATSAPP',
    recipientAddress: '+919876543210',
    bodyText: 'Your site visit is confirmed for tomorrow.',
    idempotencyKey: 'visit-confirm-1',
  });
  assert(enq1Dup.deduplicated === true && enq1Dup.message.id === enq1.message.id, 'Duplicate idempotencyKey prevents duplicate customer messages');

  // Cancellation of PENDING message
  const enqCancel = await universalCommEngine.enqueueMessage(ctxA, {
    customerId: custA,
    channel: 'SMS',
    recipientAddress: '+919876543210',
    bodyText: 'Cancel me',
    idempotencyKey: 'cancel-me-1',
  });
  const cancelled = await universalCommEngine.cancelMessage(ctxA, enqCancel.message.id);
  assert(cancelled.status === 'CANCELLED', 'Pending outbox message can be cancelled cleanly');

  // Durable worker processes PENDING -> SENT (NOT DELIVERED yet!)
  const worker = new DurableCommunicationWorker({ workerId: 'test-worker-1', batchSize: 10, concurrency: 2 });
  const cycle1 = await worker.runOnce();
  assert(cycle1.claimed >= 1 && cycle1.sent >= 1, 'Durable background worker claims and dispatches outbox messages');
  const sentDetail = await universalCommEngine.getMessageWithEvents(ctxA, enq1.message.id);
  assert(sentDetail?.message.status === 'SENT' && sentDetail.message.deliveredAt === null, 'Worker transition sets SENT while leaving DELIVERED for webhook confirmation');

  const enqPush = await universalCommEngine.enqueueMessage(ctxA, {
    channel: 'WEB_PUSH',
    messageCategory: 'STAFF_NOTIFICATION',
    recipientAddress: `https://fcm.googleapis.com/fcm/send/worker-${crypto.randomUUID()}`,
    subject: 'Worker UUID regression',
    bodyText: 'Web Push provider dispatch regression test',
    idempotencyKey: `worker-web-push-${crypto.randomUUID()}`,
  });
  const pushCycle = await worker.runOnce();
  const pushDetail = await universalCommEngine.getMessageWithEvents(ctxA, enqPush.message.id);
  assert(pushCycle.claimed >= 1 && pushDetail?.message.status === 'SENT', 'WEB_PUSH reaches provider dispatch and persists provider acceptance');

  // Delivery webhook transitions SENT -> DELIVERED with replay protection
  const wh1 = await universalCommEngine.applyDeliveryWebhook(orgA, {
    providerMessageId: sentDetail!.message.providerMessageId!,
    providerEventId: 'evt_wa_dlv_001',
    status: 'DELIVERED',
  });
  assert(wh1.applied === true && wh1.duplicate === false, 'Delivery webhook transitions message from SENT to DELIVERED');
  const wh1Replay = await universalCommEngine.applyDeliveryWebhook(orgA, {
    providerMessageId: sentDetail!.message.providerMessageId!,
    providerEventId: 'evt_wa_dlv_001',
    status: 'DELIVERED',
  });
  assert(wh1Replay.applied === false && wh1Replay.duplicate === true, 'Duplicate delivery webhook is blocked by replay protection');

  // Retry scheduling & dead-lettering + expired lease crash recovery
  assert(computeExponentialBackoffMs(1, 1000) >= 1000 && computeExponentialBackoffMs(3, 1000) >= 4000, 'Exponential backoff grows across retry attempts');
  const enqFail = await universalCommEngine.enqueueMessage(ctxA, {
    channel: 'TELEGRAM',
    recipientAddress: '123456789',
    bodyText: 'Retry test',
    idempotencyKey: 'retry-deadletter-1',
    maxAttempts: 2,
  });
  await worker.runOnce({ simulateFailure: 'RETRYABLE' });
  const afterRetry1 = await universalCommEngine.getMessageWithEvents(ctxA, enqFail.message.id);
  assert(afterRetry1?.message.status === 'RETRY_WAIT' && afterRetry1.message.attemptCount === 1, 'Retryable failure moves message to RETRY_WAIT with backoff');

  // Simulate worker crash (stuck PROCESSING with expired lease) -> recoverExpiredLeases restores it
  const expiredLease = new Date(Date.now() - 60_000).toISOString();
  db.prepare(`UPDATE comm_outbox_messages SET status = 'PROCESSING', lease_owner = 'crashed-worker', lease_expires_at = ? WHERE id = ?`).run(expiredLease, enqFail.message.id);
  const recoveredCount = await worker.recoverExpiredLeases();
  assert(recoveredCount >= 1, 'Worker recovers expired-lease stuck PROCESSING jobs after crash');
  // Second attempt hits maxAttempts=2 -> dead-lettered FAILED
  db.prepare(`UPDATE comm_outbox_messages SET next_retry_at = ? WHERE id = ?`).run(expiredLease, enqFail.message.id);
  await worker.runOnce({ simulateFailure: 'RETRYABLE' });
  const afterDeadLetter = await universalCommEngine.getMessageWithEvents(ctxA, enqFail.message.id);
  assert(afterDeadLetter?.message.status === 'FAILED' && Boolean(afterDeadLetter.message.deadLetteredAt), 'Exhausted retries move message to dead-letter FAILED state');
  await worker.stopGracefully();
  const health = getWorkerHealthMetrics();
  assert(health.workers.some(w => w.workerId === 'test-worker-1' && w.status === 'STOPPED'), 'Worker records heartbeat metrics and graceful STOPPED state');

  // 5. Customer Notification Preferences, Quiet Hours, Frequency Cap & Opt-Out
  assert(isWithinQuietHours('22:00', '08:00', new Date('2026-12-17T23:30:00')) === true, 'Overnight quiet hours (22:00-08:00) detected at 23:30');
  assert(isWithinQuietHours('22:00', '08:00', new Date('2026-12-17T14:00:00')) === false, 'Overnight quiet hours inactive at 14:00');

  await universalCommEngine.upsertNotificationPreferences(ctxA, custA, {
    smsEnabled: false,
    quietHoursStart: '22:00',
    quietHoursEnd: '08:00',
    maxMessagesPerDay: 5,
  });
  const supSms = await universalCommEngine.enqueueMessage(ctxA, {
    customerId: custA,
    channel: 'SMS',
    recipientAddress: '+919876543210',
    bodyText: 'Blocked SMS',
    idempotencyKey: 'sup-sms-1',
    nowDate: new Date('2026-12-17T14:00:00'),
  });
  assert(supSms.suppressed === true && supSms.message.errorCode === 'CHANNEL_OPTED_OUT', 'Disabled channel preference suppresses outbound message');

  const supQuiet = await universalCommEngine.enqueueMessage(ctxA, {
    customerId: custA,
    channel: 'EMAIL',
    recipientAddress: 'ananya@example.com',
    bodyText: 'Quiet hours email',
    idempotencyKey: 'sup-quiet-1',
    nowDate: new Date('2026-12-17T23:15:00'),
  });
  assert(supQuiet.suppressed === true && supQuiet.message.errorCode === 'QUIET_HOURS_ACTIVE', 'Quiet hours suppress outbound message deterministically');

  // 6. Tenant API Keys (hashed, scoped, rotatable, revocable) & Cross-Tenant Isolation
  const keyCreated = await commApiKeyService.createApiKey(ctxA, { name: 'Read-Only Key', scopes: ['comm:read'] });
  assert(keyCreated.plaintextKey.startsWith('vyk_'), 'Tenant API key uses secure vyk_ prefix');
  const storedKeyRow = db.prepare(`SELECT key_hash FROM comm_api_keys WHERE id = ?`).get(keyCreated.metadata.id) as { key_hash: string };
  assert(storedKeyRow.key_hash === hashApiKey(keyCreated.plaintextKey) && storedKeyRow.key_hash !== keyCreated.plaintextKey, 'API key stored strictly as SHA-256 hash');

  const authRead = await commApiKeyService.authenticateApiKey(keyCreated.plaintextKey, 'comm:read');
  assert(authRead.organizationId === orgA, 'API key authenticates to exact bound tenant');
  let scopeDenied = false;
  try {
    await commApiKeyService.authenticateApiKey(keyCreated.plaintextKey, 'comm:send');
  } catch (err: any) {
    scopeDenied = err?.statusCode === 403 && err?.code === 'API_KEY_SCOPE_DENIED';
  }
  assert(scopeDenied, 'API key scope enforcement blocks comm:send on read-only key');

  const rotatedKey = await commApiKeyService.rotateApiKey(ctxA, keyCreated.metadata.id);
  let oldKeyRejected = false;
  try {
    await commApiKeyService.authenticateApiKey(keyCreated.plaintextKey, 'comm:read');
  } catch (err: any) {
    oldKeyRejected = err?.statusCode === 401;
  }
  assert(oldKeyRejected && Boolean(rotatedKey.plaintextKey), 'Rotated API key invalidates old key immediately');
  await commApiKeyService.revokeApiKey(ctxA, rotatedKey.metadata.id);

  // Cross-tenant isolation: Org B cannot read Org A's messages or revoke Org A's keys
  const orgBMsgs = await universalCommEngine.listMessages(ctxB);
  assert(orgBMsgs.length === 0, 'Cross-tenant isolation: Org B sees 0 messages from Org A');
  const orgBDetail = await universalCommEngine.getMessageWithEvents(ctxB, enq1.message.id);
  assert(orgBDetail === null, 'Cross-tenant isolation: Org B cannot read Org A message by ID');

  // 7. AI Communication Assistant (respects opt-out + deterministic fallback)
  await universalCommEngine.upsertNotificationPreferences(ctxA, custA, { optedOutAll: true });
  const aiRec = await universalCommEngine.aiAssistCommunication(ctxA, { mode: 'RECOMMEND_CHANNEL', customerId: custA });
  assert((aiRec as any).recommendedChannel === null, 'AI channel recommendation respects customer optedOutAll policy');
  const aiExplain = await universalCommEngine.aiAssistCommunication(ctxA, { mode: 'EXPLAIN_FAILURE', messageId: afterDeadLetter!.message.id });
  assert(Boolean((aiExplain as any).explanation), 'AI failure explanation works deterministically');
}
