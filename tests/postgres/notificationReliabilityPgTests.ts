/**
 * Isolated PostgreSQL 16 Notification Reliability Integration Suite.
 *
 * Strictly runs ONLY against a verified isolated PostgreSQL test/staging database
 * under the restricted non-superuser `nova_app` (`NOBYPASSRLS`) role.
 *
 * Validates all 6 production reliability objectives:
 *  1. Concurrent `emitNotification()` deduplication across 8 concurrent PG connections.
 *  2. Exactly 1 `viyaan_notifications` row and 1 `WEB_PUSH` `comm_outbox_messages` row
 *     (with zero raw `p256dh`/`authSecret` in `payload_json`).
 *  3. Shared PostgreSQL transaction identity & full atomic rollback when outbox insertion fails.
 *  4. Tenant isolation & `FORCE ROW LEVEL SECURITY` enforcement under `nova_app` (`NOBYPASSRLS`).
 *  5. Real PostgreSQL `LISTEN/NOTIFY` delivery, forced backend termination (`pg_terminate_backend`),
 *     automatic reconnection to a new backend PID, and post-recovery delivery.
 *  6. Listener `pg.PoolClient` destruction (`release(true)`) on shutdown verified via
 *     `pg_stat_activity` and `pg_listening_channels()`.
 */
import crypto from 'crypto';
import {
  getMigrationPool,
  getPostgresPool,
  verifyApplicationDatabaseRole,
  withPostgresTransaction,
  withTenantTransaction,
} from '../../server/db/postgres/index.ts';
import { universalCommEngine } from '../../server/services/communications/universalCommEngine.ts';
import { webPushService } from '../../server/services/communications/webPushService.ts';
import { businessUpdateService } from '../../server/services/connect/businessUpdateService.ts';
import {
  createPostgresListenBridge,
  type ConnectRealtimeEvent,
} from '../../server/services/connect/realtimeGateway.ts';
import { notificationIntelligenceService } from '../../server/services/notifications/notificationIntelligenceService.ts';
import type { TenantContext } from '../../server/services/tenant/types.ts';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Notification Reliability PG Test Failed: ${msg}`);
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

export interface NotificationPgValidationEvidence {
  databaseName: string;
  postgresVersion: string;
  appRole: string;
  appRoleSuperuser: boolean;
  appRoleBypassRls: boolean;
  concurrentConnections: number;
  concurrentWinners: number;
  concurrentDeduplicated: number;
  persistedNotificationRows: number;
  persistedOutboxRows: number;
  rollbackVerifiedSameTx: boolean;
  rollbackOrphanNotifications: number;
  rollbackOrphanOutbox: number;
  rlsForcedTables: string[];
  rlsCrossTenantReadRows: number;
  rlsCrossTenantInsertSqlState: string | null;
  rlsNoGucRows: number;
  listenPidBeforeKill: number;
  listenPidAfterReconnect: number;
  listenEventsReceived: number;
  shutdownPidStillActive: boolean;
  pooledListeningChannelsAfterStop: number;
  individualUpdatePublished: boolean;
  individualUpdateIdempotentRows: number;
  individualUpdateCrossTenantBlocked: boolean;
  individualUpdateFailureRollbackVerified: boolean;
  pgPushDiagnosticsVerified: boolean;
}

export async function runNotificationReliabilityPgTests(): Promise<NotificationPgValidationEvidence> {
  const adminPool = getMigrationPool();
  const appPool = getPostgresPool();

  // Safety guard: verify restricted role & real PostgreSQL engine metadata
  const roleStatus = await verifyApplicationDatabaseRole();
  const metaRes = await appPool.query<{ db: string; ver: string; usr: string }>(
    `SELECT current_database() AS db, version() AS ver, current_user AS usr`
  );
  const dbMeta = metaRes.rows[0];
  assert(
    roleStatus.roleName === 'nova_app' && !roleStatus.isSuperuser && !roleStatus.bypassRls,
    `Application pool must run as restricted non-superuser NOBYPASSRLS role nova_app (got role=${roleStatus.roleName}, super=${roleStatus.isSuperuser}, bypassRls=${roleStatus.bypassRls})`
  );

  // Verify FORCE ROW LEVEL SECURITY on all notification & outbox tables + unique dedupe index
  const requiredRlsTables = [
    'viyaan_notifications',
    'comm_outbox_messages',
    'comm_outbox_events',
    'customer_web_push_subscriptions',
    'customer_notification_preferences',
  ];
  const rlsCheck = await adminPool.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
     ORDER BY c.relname`,
    [requiredRlsTables]
  );
  assert(
    rlsCheck.rows.length === requiredRlsTables.length &&
      rlsCheck.rows.every(r => r.relrowsecurity === true && r.relforcerowsecurity === true),
    `All 5 notification/push/outbox tables must have ENABLE + FORCE ROW LEVEL SECURITY: ${JSON.stringify(rlsCheck.rows)}`
  );

  const idxCheck = await adminPool.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'viyaan_notifications' AND indexname = 'idx_vnotif_org_dedupe'`
  );
  assert(
    idxCheck.rows.length === 1 &&
      /UNIQUE INDEX/i.test(idxCheck.rows[0].indexdef) &&
      /organization_id,\s*dedupe_key/i.test(idxCheck.rows[0].indexdef) &&
      /WHERE\s*\(?dedupe_key IS NOT NULL\)?/i.test(idxCheck.rows[0].indexdef),
    `Expected partial unique index idx_vnotif_org_dedupe on (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL; got ${idxCheck.rows[0]?.indexdef}`
  );

  // Seed 2 isolated test organizations and customers
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const memA = crypto.randomUUID();
  const memB = crypto.randomUUID();
  const custA = `pg_notif_cust_a_${crypto.randomUUID().slice(0, 8)}`;
  const custB = `pg_notif_cust_b_${crypto.randomUUID().slice(0, 8)}`;

  await adminPool.query(
    `INSERT INTO organizations (id, display_name, slug, status)
     VALUES ($1::uuid, 'PG Notif Org A', $2, 'ACTIVE'),
            ($3::uuid, 'PG Notif Org B', $4, 'ACTIVE')
     ON CONFLICT DO NOTHING`,
    [orgA, `pg-notif-a-${orgA.slice(0, 8)}`, orgB, `pg-notif-b-${orgB.slice(0, 8)}`]
  );

  const ctxA: TenantContext = Object.freeze({
    organizationId: orgA,
    userId: userA,
    membershipId: memA,
    membershipVersion: 1,
    roleKeys: Object.freeze(['ORG_OWNER']),
    permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read', 'properties:write']),
    source: 'staff' as const,
    requestId: crypto.randomUUID(),
  });
  const ctxB: TenantContext = Object.freeze({
    organizationId: orgB,
    userId: userB,
    membershipId: memB,
    membershipVersion: 1,
    roleKeys: Object.freeze(['ORG_OWNER']),
    permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read', 'properties:write']),
    source: 'staff' as const,
    requestId: crypto.randomUUID(),
  });

  await withTenantTransaction(ctxA, async db => {
    await db.query(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status)
       VALUES ($1, $2::uuid, 'PG Alpha Buyer', 'Chennai', 'ACTIVE')`,
      [custA, orgA]
    );
  });
  await withTenantTransaction(ctxB, async db => {
    await db.query(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status)
       VALUES ($1, $2::uuid, 'PG Beta Buyer', 'Pune', 'ACTIVE')`,
      [custB, orgB]
    );
  });

  // Enable Web Push + register an active subscription for custA
  const clientEcdh = crypto.createECDH('prime256v1');
  clientEcdh.generateKeys();
  const clientP256dh = clientEcdh.getPublicKey().toString('base64url');
  const clientAuthSecret = crypto.randomBytes(16).toString('base64url');
  const pushEndpoint = `https://fcm.googleapis.com/fcm/send/pg16-${crypto.randomUUID().slice(0, 10)}`;

  await universalCommEngine.upsertNotificationPreferences(ctxA, custA, {
    webPushEnabled: true,
    optedOutAll: false,
  });
  const regSub = await webPushService.registerSubscription(ctxA, {
    customerId: custA,
    endpoint: pushEndpoint,
    p256dh: clientP256dh,
    authSecret: clientAuthSecret,
    deviceLabel: 'PG16 Verification Device',
  });

  // =========================================================================
  // OBJECTIVES 1 & 2: 8 Concurrent emitNotification() calls across PG connections
  // =========================================================================
  const CONCURRENCY = 8;
  const sharedDedupeKey = `pg16-concurrent-${crypto.randomUUID().slice(0, 10)}`;
  const concurrentResults = await Promise.all(
    Array.from({ length: CONCURRENCY }, () =>
      notificationIntelligenceService.emitNotification(ctxA, {
        audienceType: 'CUSTOMER',
        customerId: custA,
        eventType: 'BOOKING_CONFIRMED',
        title: 'PG16 Concurrent Booking Confirmation',
        body: 'Exactly one notification and one WEB_PUSH outbox row must persist.',
        deepLink: '/r/token#bookings',
        dedupeKey: sharedDedupeKey,
      })
    )
  );

  const winners = concurrentResults.filter(r => !r.deduplicated);
  const losers = concurrentResults.filter(r => r.deduplicated);
  assert(
    winners.length === 1 && winners[0].webPushQueued === true,
    `Expected exactly 1 concurrent winner with webPushQueued=true, got winners=${winners.length}`
  );
  assert(
    losers.length === CONCURRENCY - 1 &&
      losers.every(l => l.notification.id === winners[0].notification.id && !l.webPushQueued),
    `Expected ${CONCURRENCY - 1} deduplicated losers returning winner ID ${winners[0].notification.id}`
  );

  // Subsequent retry after commit must also deduplicate
  const retryResult = await notificationIntelligenceService.emitNotification(ctxA, {
    audienceType: 'CUSTOMER',
    customerId: custA,
    eventType: 'BOOKING_CONFIRMED',
    title: 'PG16 Concurrent Booking Confirmation',
    body: 'Post-commit retry must deduplicate.',
    dedupeKey: sharedDedupeKey,
  });
  assert(
    retryResult.deduplicated && !retryResult.webPushQueued && retryResult.notification.id === winners[0].notification.id,
    'Post-commit retry with identical dedupeKey must deduplicate cleanly'
  );

  // Verify exact persisted counts & secret-free outbox payload in PostgreSQL
  const countsA = await withTenantTransaction(ctxA, async db => {
    const nRes = await db.query<any>(
      `SELECT id, delivery_channel, outbox_message_id FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2`,
      [orgA, sharedDedupeKey]
    );
    const oRes = await db.query<any>(
      `SELECT id, channel, status, payload_json::text AS payload_text FROM comm_outbox_messages WHERE organization_id = $1::uuid AND idempotency_key = $2`,
      [orgA, `push:${sharedDedupeKey}:${regSub.id}`]
    );
    return { notifRows: nRes.rows, outboxRows: oRes.rows };
  });

  assert(countsA.notifRows.length === 1, `Expected 1 viyaan_notifications row, got ${countsA.notifRows.length}`);
  assert(countsA.outboxRows.length === 1, `Expected 1 comm_outbox_messages row, got ${countsA.outboxRows.length}`);
  assert(
    countsA.notifRows[0].delivery_channel === 'WEB_PUSH' &&
      countsA.notifRows[0].outbox_message_id === countsA.outboxRows[0].id,
    'Notification row must reference the exact created WEB_PUSH outbox message ID'
  );
  const outboxPayloadText = String(countsA.outboxRows[0].payload_text || '');
  assert(
    !outboxPayloadText.includes('p256dh') &&
      !outboxPayloadText.includes('authSecret') &&
      !outboxPayloadText.includes(clientP256dh) &&
      !outboxPayloadText.includes(clientAuthSecret) &&
      outboxPayloadText.includes(regSub.id),
    'PostgreSQL comm_outbox_messages.payload_json must never contain raw p256dh/authSecret and must reference subscriptionId'
  );

  // Distinct key in Org A and identical dedupeKey in Org B must both succeed without collision
  const distinctA = await notificationIntelligenceService.emitNotification(ctxA, {
    audienceType: 'CUSTOMER',
    customerId: custA,
    eventType: 'PROJECT_UPDATE',
    title: 'PG16 Distinct Key',
    body: 'Distinct dedupeKey must insert cleanly.',
    dedupeKey: `${sharedDedupeKey}-distinct`,
  });
  const sameKeyOrgB = await notificationIntelligenceService.emitNotification(ctxB, {
    audienceType: 'CUSTOMER',
    customerId: custB,
    eventType: 'BOOKING_CONFIRMED',
    title: 'PG16 Org B Independent Dedupe',
    body: 'Same dedupeKey in Org B must not collide with Org A.',
    dedupeKey: sharedDedupeKey,
  });
  assert(
    !distinctA.deduplicated &&
      distinctA.notification.id !== winners[0].notification.id &&
      !sameKeyOrgB.deduplicated &&
      sameKeyOrgB.notification.organizationId === orgB,
    'Distinct keys in Org A and same dedupeKey in Org B must remain completely isolated'
  );

  // =========================================================================
  // OBJECTIVE 3: Shared Transaction Proof & Atomic Rollback on Outbox Failure
  // =========================================================================
  const rollbackDedupeKey = `pg16-rollback-${crypto.randomUUID().slice(0, 10)}`;
  const origEnqueue = universalCommEngine.enqueueMessage;
  let sawUncommittedNotifInSameTx = false;
  let rollbackErrorPropagated = false;

  (universalCommEngine as any).enqueueMessage = async (_ctx: any, input: any) => {
    // Prove enqueueMessage received the active PG transaction executor (`tx`) that can see
    // the uncommitted `viyaan_notifications` row from the outer `runScopedWrite`!
    assert(Boolean(input.tx), 'enqueueMessage must receive shared PostgreSQL transaction executor `tx`');
    const visCheck = await input.tx.query(
      `SELECT id FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2`,
      [orgA, rollbackDedupeKey]
    );
    sawUncommittedNotifInSameTx = visCheck.rows.length === 1;
    throw new Error('PG16_SIMULATED_OUTBOX_INSERT_FAILURE');
  };

  try {
    await notificationIntelligenceService.emitNotification(ctxA, {
      audienceType: 'CUSTOMER',
      customerId: custA,
      eventType: 'BOOKING_CONFIRMED',
      title: 'PG16 Must Rollback Atomically',
      body: 'Failure in enqueueMessage must roll back viyaan_notifications insert.',
      dedupeKey: rollbackDedupeKey,
    });
  } catch (err: any) {
    rollbackErrorPropagated = /PG16_SIMULATED_OUTBOX_INSERT_FAILURE/.test(String(err?.message || ''));
  } finally {
    (universalCommEngine as any).enqueueMessage = origEnqueue;
  }

  const afterRollback = await withTenantTransaction(ctxA, async db => {
    const nRes = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2`,
      [orgA, rollbackDedupeKey]
    );
    const oRes = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM comm_outbox_messages WHERE organization_id = $1::uuid AND idempotency_key LIKE $2`,
      [orgA, `push:${rollbackDedupeKey}:%`]
    );
    return { notifs: Number(nRes.rows[0]?.c || 0), outbox: Number(oRes.rows[0]?.c || 0) };
  });

  assert(
    sawUncommittedNotifInSameTx &&
      rollbackErrorPropagated &&
      afterRollback.notifs === 0 &&
      afterRollback.outbox === 0,
    `Atomic PG rollback failed: sameTx=${sawUncommittedNotifInSameTx}, propagated=${rollbackErrorPropagated}, orphanNotifs=${afterRollback.notifs}, orphanOutbox=${afterRollback.outbox}`
  );

  // =========================================================================
  // OBJECTIVE 4: Tenant Isolation & FORCE ROW LEVEL SECURITY under nova_app
  // =========================================================================
  const rlsOrgBRead = await withTenantTransaction(ctxB, async db => {
    // Deliberately omit WHERE organization_id to prove database-level RLS enforces isolation!
    const nLeak = await db.query<any>(
      `SELECT id, organization_id FROM viyaan_notifications WHERE id = $1`,
      [winners[0].notification.id]
    );
    const oLeak = await db.query<any>(
      `SELECT id, organization_id FROM comm_outbox_messages WHERE id = $1`,
      [countsA.outboxRows[0].id]
    );
    return nLeak.rows.length + oLeak.rows.length;
  });
  assert(rlsOrgBRead === 0, `FORCE RLS failed: Org B saw ${rlsOrgBRead} Org A notification/outbox rows`);

  // Cross-tenant INSERT under Org B GUC targeting Org A MUST fail with SQLSTATE 42501
  let crossTenantInsertSqlState: string | null = null;
  try {
    await withTenantTransaction(ctxB, async db => {
      await db.query(
        `INSERT INTO viyaan_notifications (id, organization_id, audience_type, customer_id, event_type, priority, title, body)
         VALUES ($1, $2::uuid, 'CUSTOMER', $3, 'SYSTEM_ALERT', 'RELEVANT', 'Spoof', 'Must be rejected by RLS')`,
        [`vntf_rls_spoof_${crypto.randomUUID().slice(0, 8)}`, orgA, custA]
      );
    });
  } catch (err: any) {
    crossTenantInsertSqlState = String(err?.code || '');
  }
  assert(
    crossTenantInsertSqlState === '42501',
    `Expected PostgreSQL RLS WITH CHECK violation SQLSTATE 42501 on cross-tenant INSERT, got ${crossTenantInsertSqlState}`
  );

  // Cross-tenant markRead via service must fail with 404 and leave Org A unread
  let crossMarkReadBlocked = false;
  try {
    await notificationIntelligenceService.markRead(orgB, 'CUSTOMER', winners[0].notification.id, {
      customerId: custA,
    });
  } catch (err: any) {
    crossMarkReadBlocked = err?.statusCode === 404;
  }
  assert(crossMarkReadBlocked, 'Cross-tenant markRead must fail with 404');

  // Fail-closed RLS with NO tenant GUC set on nova_app
  const noGucClient = await appPool.connect();
  let rlsNoGucRows = -1;
  try {
    await noGucClient.query('BEGIN');
    const r = await noGucClient.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM viyaan_notifications`);
    rlsNoGucRows = Number(r.rows[0]?.c || 0);
    await noGucClient.query('ROLLBACK');
  } finally {
    noGucClient.release();
  }
  assert(rlsNoGucRows === 0, `Fail-closed RLS with no GUC set must return 0 rows, got ${rlsNoGucRows}`);

  // =========================================================================
  // OBJECTIVES 5 & 6: Real PostgreSQL LISTEN/NOTIFY, Termination, Recovery & Clean Shutdown
  // =========================================================================
  const pgChannel = 'viyaan_connect_events';
  const capturedPids: number[] = [];
  const receivedEvents: ConnectRealtimeEvent[] = [];

  const bridge = createPostgresListenBridge({
    channel: pgChannel,
    initialDelayMs: 100,
    maxDelayMs: 500,
    logger: { log: () => {}, warn: () => {} },
    onEvent: ev => receivedEvents.push(ev),
    connectClient: async () => {
      const client = await appPool.connect();
      const pidRes = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
      capturedPids.push(Number(pidRes.rows[0].pid));
      return client;
    },
  });

  await bridge.start();
  await waitFor(() => bridge.isConnected(), 5000, 'initial PG LISTEN connect');
  const pid1 = capturedPids[0];
  assert(Number.isInteger(pid1) && pid1 > 0, `Expected valid initial pg_backend_pid, got ${pid1}`);

  // Publish event #1 via real pg_notify from an independent connection
  const ev1Id = `pg_rt_ev1_${crypto.randomUUID().slice(0, 8)}`;
  await appPool.query(`SELECT pg_notify($1, $2)`, [
    pgChannel,
    JSON.stringify({
      type: 'notification.created',
      organizationId: orgA,
      audience: 'STAFF_AND_CUSTOMER',
      customerId: custA,
      payload: { notification: { id: ev1Id } },
      emittedAt: new Date().toISOString(),
    }),
  ]);
  await waitFor(
    () => receivedEvents.some(e => (e.payload?.notification as any)?.id === ev1Id),
    5000,
    'delivery of PG pg_notify event #1'
  );

  // Force-terminate the real PostgreSQL listener backend session from admin pool!
  const termRes = await adminPool.query<{ pg_terminate_backend: boolean }>(
    `SELECT pg_terminate_backend($1)`,
    [pid1]
  );
  assert(termRes.rows[0]?.pg_terminate_backend === true, `pg_terminate_backend(${pid1}) must succeed`);

  // Wait for automatic recovery onto a NEW backend PID with LISTEN re-established
  await waitFor(
    () => bridge.isConnected() && capturedPids.length >= 2 && capturedPids[capturedPids.length - 1] !== pid1,
    8000,
    'automatic PG LISTEN reconnection to a new backend PID'
  );
  const pid2 = capturedPids[capturedPids.length - 1];
  assert(pid2 !== pid1 && bridge.getStatus().reconnectAttempt === 0, `Expected new PID (${pid2} !== ${pid1}) and reset reconnectAttempt`);

  // Publish event #2 after recovery and verify delivery
  const ev2Id = `pg_rt_ev2_${crypto.randomUUID().slice(0, 8)}`;
  await appPool.query(`SELECT pg_notify($1, $2)`, [
    pgChannel,
    JSON.stringify({
      type: 'notification.updated',
      organizationId: orgA,
      audience: 'STAFF_AND_CUSTOMER',
      customerId: custA,
      payload: { action: 'READ', notificationId: ev2Id },
      emittedAt: new Date().toISOString(),
    }),
  ]);
  await waitFor(
    () => receivedEvents.some(e => e.type === 'notification.updated' && e.payload?.notificationId === ev2Id),
    5000,
    'delivery of PG pg_notify event #2 after reconnect'
  );

  // Objective 6: Shutdown destroys listener PoolClient (`release(true)`) without leaving LISTEN in pool
  await bridge.stop();
  assert(bridge.getStatus().state === 'STOPPED' && !bridge.isConnected(), 'Bridge must enter STOPPED state');

  // Verify backend pid2 actually terminated in pg_stat_activity (not returned idle to pool!)
  await waitFor(async () => {
    const act = await adminPool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity WHERE pid = $1`,
      [pid2]
    );
    return act.rows.length === 0;
  }, 4000, `termination of destroyed listener backend pid ${pid2}`);

  const actAfterStop = await adminPool.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity WHERE pid = $1`,
    [pid2]
  );
  const shutdownPidStillActive = actAfterStop.rows.length > 0;
  assert(!shutdownPidStillActive, `Destroyed listener backend pid ${pid2} must not remain active/idle in pg_stat_activity`);

  // Verify checked-out pooled connections have ZERO lingering LISTEN channels
  const checkClients = await Promise.all([appPool.connect(), appPool.connect(), appPool.connect()]);
  let pooledListeningChannelsAfterStop = 0;
  try {
    for (const c of checkClients) {
      const chRes = await c.query<{ ch: string }>(`SELECT pg_listening_channels() AS ch`);
      pooledListeningChannelsAfterStop += chRes.rows.length;
    }
  } finally {
    for (const c of checkClients) c.release();
  }
  assert(
    pooledListeningChannelsAfterStop === 0,
    `No pooled client may retain LISTEN channels after bridge.stop() (found ${pooledListeningChannelsAfterStop})`
  );

  // =========================================================================
  // OBJECTIVE 7: Individual Customer Update Publishing (Bug A) on Real PG 16
  //   - Cross-tenant rejection (404) under restricted nova_app RLS
  //   - End-to-end atomic publish (business_updates + deliveries + notification + WEB_PUSH outbox)
  //   - Idempotent double-submit & retry (zero duplicate rows)
  //   - Notification failure rollback to DRAFT + clean retry recovery
  // =========================================================================
  let individualUpdateCrossTenantBlocked = false;
  try {
    await businessUpdateService.createUpdate(ctxA, {
      title: 'PG16 Cross Tenant Spoof',
      message: 'Must be blocked under nova_app RLS.',
      audienceRule: 'INDIVIDUAL',
      targetCustomerId: custB,
      channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    });
  } catch (err: any) {
    individualUpdateCrossTenantBlocked = err?.statusCode === 404;
  }
  assert(
    individualUpdateCrossTenantBlocked,
    'PG16 Bug A: createUpdate(INDIVIDUAL) targeting cross-tenant customer must fail with 404'
  );

  const pgUpdateIdemKey = `pg16-upd-${crypto.randomUUID().slice(0, 10)}`;
  const pgCreated1 = await businessUpdateService.createUpdate(ctxA, {
    title: 'PG16 Individual Site Progress Update',
    message: 'Foundation inspection completed. Photos uploaded in your Relationship Space.',
    category: 'PROJECT_UPDATE',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: custA,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    idempotencyKey: pgUpdateIdemKey,
  });
  const pgCreatedDup = await businessUpdateService.createUpdate(ctxA, {
    title: 'PG16 Individual Site Progress Update',
    message: 'Foundation inspection completed. Photos uploaded in your Relationship Space.',
    category: 'PROJECT_UPDATE',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: custA,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    idempotencyKey: pgUpdateIdemKey,
  });
  assert(
    pgCreated1.id === pgCreatedDup.id,
    `PG16 Bug A: Duplicate createUpdate with same idempotencyKey must return same ID (${pgCreated1.id} vs ${pgCreatedDup.id})`
  );

  const pgPub1 = await businessUpdateService.enqueueAsyncPublish(ctxA, pgCreated1.id);
  const pgPubDup = await businessUpdateService.enqueueAsyncPublish(ctxA, pgCreated1.id);
  assert(
    pgPub1.accepted &&
      pgPub1.deliveryState === 'QUEUED' &&
      pgPub1.personalSpaceDelivered === 1 &&
      pgPub1.webPushQueued === 1 &&
      Boolean(pgPub1.notificationId) &&
      Boolean(pgPub1.outboxMessageId) &&
      pgPubDup.accepted &&
      pgPubDup.notificationId === pgPub1.notificationId,
    `PG16 Bug A: Individual enqueueAsyncPublish failed or was not idempotent (deliveryState=${pgPub1.deliveryState})`
  );

  const pgUpdateCounts = await withTenantTransaction(ctxA, async db => {
    const u = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM business_updates WHERE organization_id = $1::uuid AND id = $2 AND status = 'PUBLISHED'`,
      [orgA, pgCreated1.id]
    );
    const d = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM business_update_deliveries WHERE organization_id = $1::uuid AND update_id = $2 AND channel = 'PERSONAL_SPACE'`,
      [orgA, pgCreated1.id]
    );
    const n = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2`,
      [orgA, `bupd_inapp:${pgCreated1.id}:${custA}`]
    );
    const o = await db.query<{ payload_text: string }>(
      `SELECT payload_json::text AS payload_text FROM comm_outbox_messages WHERE organization_id = $1::uuid AND idempotency_key = $2`,
      [orgA, `push:bupd_inapp:${pgCreated1.id}:${custA}:${regSub.id}`]
    );
    return {
      updates: Number(u.rows[0]?.c || 0),
      deliveries: Number(d.rows[0]?.c || 0),
      notifications: Number(n.rows[0]?.c || 0),
      outboxRows: o.rows,
    };
  });
  assert(
    pgUpdateCounts.updates === 1 &&
      pgUpdateCounts.deliveries === 1 &&
      pgUpdateCounts.notifications === 1 &&
      pgUpdateCounts.outboxRows.length === 1 &&
      !pgUpdateCounts.outboxRows[0].payload_text.includes(clientP256dh) &&
      !pgUpdateCounts.outboxRows[0].payload_text.includes(clientAuthSecret),
    `PG16 Bug A: Expected exact 1/1/1/1 secret-free rows, got updates=${pgUpdateCounts.updates}, deliveries=${pgUpdateCounts.deliveries}, notifications=${pgUpdateCounts.notifications}, outbox=${pgUpdateCounts.outboxRows.length}`
  );

  // Failure rollback & clean retry recovery on real PG 16
  const pgFailIdemKey = `pg16-fail-${crypto.randomUUID().slice(0, 10)}`;
  const pgFailDraft = await businessUpdateService.createUpdate(ctxA, {
    title: 'PG16 Rollback Check Update',
    message: 'Must revert to DRAFT if notification fails.',
    category: 'CUSTOMER_UPDATE',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: custA,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    idempotencyKey: pgFailIdemKey,
  });
  const origPgEmit = notificationIntelligenceService.emitNotification;
  let pgPublishErrPropagated = false;
  (notificationIntelligenceService as any).emitNotification = async () => {
    throw new Error('PG16_SIMULATED_PUBLISH_NOTIF_FAILURE');
  };
  try {
    await businessUpdateService.enqueueAsyncPublish(ctxA, pgFailDraft.id);
  } catch (err: any) {
    pgPublishErrPropagated = /PG16_SIMULATED_PUBLISH_NOTIF_FAILURE/.test(String(err?.message || ''));
  } finally {
    (notificationIntelligenceService as any).emitNotification = origPgEmit;
  }

  const afterPgPubFail = await withTenantTransaction(ctxA, async db => {
    const u = await db.query<{ status: string; published_at: string | null }>(
      `SELECT status, published_at FROM business_updates WHERE organization_id = $1::uuid AND id = $2`,
      [orgA, pgFailDraft.id]
    );
    const d = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM business_update_deliveries WHERE organization_id = $1::uuid AND update_id = $2`,
      [orgA, pgFailDraft.id]
    );
    const n = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM viyaan_notifications WHERE organization_id = $1::uuid AND dedupe_key = $2`,
      [orgA, `bupd_inapp:${pgFailDraft.id}:${custA}`]
    );
    return {
      status: u.rows[0]?.status || '',
      publishedAt: u.rows[0]?.published_at ?? null,
      deliveries: Number(d.rows[0]?.c || 0),
      notifications: Number(n.rows[0]?.c || 0),
    };
  });
  const pgRetryPub = await businessUpdateService.enqueueAsyncPublish(ctxA, pgFailDraft.id);
  const individualUpdateFailureRollbackVerified =
    pgPublishErrPropagated &&
    afterPgPubFail.status === 'DRAFT' &&
    afterPgPubFail.publishedAt === null &&
    afterPgPubFail.deliveries === 0 &&
    afterPgPubFail.notifications === 0 &&
    pgRetryPub.accepted &&
    pgRetryPub.deliveryState === 'QUEUED';
  assert(
    individualUpdateFailureRollbackVerified,
    `PG16 Bug A: Failed publish rollback + retry check failed (status=${afterPgPubFail.status}, del=${afterPgPubFail.deliveries}, notif=${afterPgPubFail.notifications})`
  );

  // Verify Phase C + Stage 3 secret-free customer & per-notification push diagnostics & FORCE RLS tenant isolation on real PostgreSQL 16
  const pgPushDiagA = await webPushService.getCustomerPushDiagnostics(ctxA, custA);
  const pgPushDiagB = await webPushService.getCustomerPushDiagnostics(ctxB, custA);
  const pgNotifDiagA = await webPushService.getNotificationDeliveryDiagnostics(ctxA, winners[0].notification.id);
  let pgNotifDiagBBlocked = false;
  try {
    await webPushService.getNotificationDeliveryDiagnostics(ctxB, winners[0].notification.id);
  } catch (err: any) {
    pgNotifDiagBBlocked = err?.statusCode === 404;
  }
  const pgPushDiagJson = JSON.stringify({ pgPushDiagA, pgNotifDiagA });
  const pgPushDiagnosticsVerified =
    pgPushDiagA.activeDeviceCount === 1 &&
    pgPushDiagA.totalEligibleDevices === 1 &&
    pgPushDiagA.devices.length === 1 &&
    pgPushDiagA.deliveryStatus === 'DELIVERY_PENDING' &&
    pgPushDiagA.deliveryCounts.pending >= 1 &&
    pgPushDiagA.displayVerifiedByOs === false &&
    pgNotifDiagA.lifecycle.notificationCreated === true &&
    pgNotifDiagA.lifecycle.outboxQueued === true &&
    pgNotifDiagA.lifecycle.displayVerifiedByOs === false &&
    pgPushDiagB.activeDeviceCount === 0 &&
    pgPushDiagB.deliveryStatus === 'NONE' &&
    pgNotifDiagBBlocked &&
    !pgPushDiagJson.includes(pushEndpoint) &&
    !pgPushDiagJson.includes(clientP256dh) &&
    !pgPushDiagJson.includes(clientAuthSecret);
  assert(
    pgPushDiagnosticsVerified,
    `PG16 Phase C Diagnostics check failed: A=${JSON.stringify(pgPushDiagA)}, B=${JSON.stringify(pgPushDiagB)}`
  );

  // Clean up test organizations (delete child audit/activity/relationship/update rows first; keep DB alive)
  await adminPool.query(`DELETE FROM business_update_deliveries WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM business_updates WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM customer_activities WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM customer_relationship_spaces WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM audit_logs WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM customers WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM organizations WHERE id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);

  return {
    databaseName: dbMeta.db,
    postgresVersion: dbMeta.ver,
    appRole: roleStatus.roleName,
    appRoleSuperuser: roleStatus.isSuperuser,
    appRoleBypassRls: roleStatus.bypassRls,
    concurrentConnections: CONCURRENCY,
    concurrentWinners: winners.length,
    concurrentDeduplicated: losers.length,
    persistedNotificationRows: countsA.notifRows.length,
    persistedOutboxRows: countsA.outboxRows.length,
    rollbackVerifiedSameTx: sawUncommittedNotifInSameTx,
    rollbackOrphanNotifications: afterRollback.notifs,
    rollbackOrphanOutbox: afterRollback.outbox,
    rlsForcedTables: rlsCheck.rows.map(r => r.relname),
    rlsCrossTenantReadRows: rlsOrgBRead,
    rlsCrossTenantInsertSqlState: crossTenantInsertSqlState,
    rlsNoGucRows,
    listenPidBeforeKill: pid1,
    listenPidAfterReconnect: pid2,
    listenEventsReceived: receivedEvents.length,
    shutdownPidStillActive,
    pooledListeningChannelsAfterStop,
    individualUpdatePublished: pgPub1.accepted && pgUpdateCounts.updates === 1,
    individualUpdateIdempotentRows: pgUpdateCounts.updates,
    individualUpdateCrossTenantBlocked,
    individualUpdateFailureRollbackVerified,
    pgPushDiagnosticsVerified,
  };
}
