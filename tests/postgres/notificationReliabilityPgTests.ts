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
  space2Migration0046Verified: boolean;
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

  // =========================================================================
  // OBJECTIVE 7: Comprehensive Migration 0044 Customer FCM Verification on PG16
  // =========================================================================
  // 7.1 Verify table RLS (ENABLE + FORCE), indexes, and unique (organization_id, token_hash) constraint
  const fcmRlsMeta = await adminPool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
    `SELECT c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = 'customer_fcm_tokens'`
  );
  assert(
    fcmRlsMeta.rows.length === 1 &&
      fcmRlsMeta.rows[0].relrowsecurity === true &&
      fcmRlsMeta.rows[0].relforcerowsecurity === true,
    'customer_fcm_tokens must have ENABLE + FORCE ROW LEVEL SECURITY on PostgreSQL 16'
  );

  const fcmIdxRows = await adminPool.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'customer_fcm_tokens'`
  );
  const fcmIdxNames = new Set(fcmIdxRows.rows.map(r => r.indexname));
  assert(
    fcmIdxNames.has('idx_cfcm_org_customer_status') && fcmIdxNames.has('idx_cfcm_org_space_status'),
    `Missing required Migration 0044 indexes on customer_fcm_tokens: ${Array.from(fcmIdxNames).join(', ')}`
  );

  // 7.2 Registration, verification, cross-tenant RLS read=0, cross-tenant INSERT 42501, fail-closed no-GUC=0
  const { fcmPushService, hashFcmToken } = await import('../../server/services/communications/fcmPushService.ts');
  const pgFcmTok1 = `pg16_fcm_token_1_${crypto.randomUUID()}_${'f'.repeat(64)}`;
  const pgFcmTok2 = `pg16_fcm_token_2_${crypto.randomUUID()}_${'r'.repeat(64)}`;
  const pgFcmReg1 = await fcmPushService.registerCustomerToken(ctxA, {
    customerId: custA,
    token: pgFcmTok1,
    deviceLabel: 'Chrome on Android (PG16)',
    platform: 'ANDROID_CHROME',
  });
  const pgFcmVerifyA = await fcmPushService.verifyCustomerTokenStatus(ctxA, {
    customerId: custA,
    token: pgFcmTok1,
  });
  const pgFcmVerifyB = await fcmPushService.verifyCustomerTokenStatus(ctxB, {
    customerId: custA,
    token: pgFcmTok1,
  });
  const pgFcmDiagA = await webPushService.getCustomerPushDiagnostics(ctxA, custA);
  const pgFcmDiagDump = JSON.stringify({ pgFcmReg1, pgFcmVerifyA, pgFcmDiagA });
  assert(
    Boolean(pgFcmReg1.device.id) &&
      pgFcmVerifyA.registered === true &&
      pgFcmVerifyB.registered === false &&
      pgFcmDiagA.activeFcmDeviceCount === 1 &&
      !pgFcmDiagDump.includes(pgFcmTok1),
    `PG16 FCM token registration/diagnostics verification failed`
  );

  // Direct UNIQUE (organization_id, token_hash) constraint verification (SQLSTATE 23505)
  let fcmUniqueViolationCode: string | null = null;
  try {
    await withTenantTransaction(ctxA, async db => {
      await db.query(
        `INSERT INTO customer_fcm_tokens (id, organization_id, customer_id, token, token_hash, platform, status)
         VALUES ($1, $2::uuid, $3, $4, $5, 'ANDROID_CHROME', 'ACTIVE')`,
        [`fcm_dup_${crypto.randomUUID().slice(0, 8)}`, orgA, custA, pgFcmTok1, hashFcmToken(pgFcmTok1)]
      );
    });
  } catch (err: any) {
    fcmUniqueViolationCode = String(err?.code || '');
  }
  assert(
    fcmUniqueViolationCode === '23505',
    `Expected SQLSTATE 23505 on duplicate (organization_id, token_hash), got ${fcmUniqueViolationCode}`
  );

  // Direct RLS isolation on customer_fcm_tokens under nova_app: Org B SELECT=0, Org B INSERT targeting Org A -> 42501, no-GUC SELECT=0
  const fcmOrgBLeak = await withTenantTransaction(ctxB, async db => {
    const r = await db.query(`SELECT id FROM customer_fcm_tokens WHERE id = $1`, [pgFcmReg1.device.id]);
    return r.rows.length;
  });
  let fcmCrossInsertCode: string | null = null;
  try {
    await withTenantTransaction(ctxB, async db => {
      await db.query(
        `INSERT INTO customer_fcm_tokens (id, organization_id, customer_id, token, token_hash, platform, status)
         VALUES ($1, $2::uuid, $3, $4, $5, 'ANDROID_CHROME', 'ACTIVE')`,
        [`fcm_spoof_${crypto.randomUUID().slice(0, 8)}`, orgA, custA, 'spoof-tok-' + 'x'.repeat(64), hashFcmToken('spoof-tok-' + 'x'.repeat(64))]
      );
    });
  } catch (err: any) {
    fcmCrossInsertCode = String(err?.code || '');
  }
  const fcmNoGucClient = await appPool.connect();
  let fcmNoGucRows = -1;
  try {
    await fcmNoGucClient.query('BEGIN');
    const r = await fcmNoGucClient.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customer_fcm_tokens`);
    fcmNoGucRows = Number(r.rows[0]?.c || 0);
    await fcmNoGucClient.query('ROLLBACK');
  } finally {
    fcmNoGucClient.release();
  }
  assert(
    fcmOrgBLeak === 0 && fcmCrossInsertCode === '42501' && fcmNoGucRows === 0,
    `PG16 customer_fcm_tokens RLS check failed: orgBLeak=${fcmOrgBLeak}, crossInsert=${fcmCrossInsertCode}, noGuc=${fcmNoGucRows}`
  );

  // 7.3 Token rotation (tok1 -> REPLACED, tok2 -> ACTIVE) + durable outbox integration (zero raw token)
  const pgFcmRot = await fcmPushService.registerCustomerToken(ctxA, {
    customerId: custA,
    token: pgFcmTok2,
    previousToken: pgFcmTok1,
    deviceLabel: 'Chrome on Android (Rotated PG16)',
    platform: 'ANDROID_CHROME',
  });
  const afterRotStatus = await withTenantTransaction(ctxA, async db => {
    const r = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND customer_id = $2 ORDER BY created_at ASC`,
      [orgA, custA]
    );
    return r.rows;
  });
  const oldRow = afterRotStatus.find(r => r.id === pgFcmReg1.device.id);
  const newRow = afterRotStatus.find(r => r.id === pgFcmRot.device.id);
  assert(
    oldRow?.status === 'REPLACED' && newRow?.status === 'ACTIVE',
    `PG16 FCM rotation failed: old=${oldRow?.status}, new=${newRow?.status}`
  );

  const pgFcmNotif = await notificationIntelligenceService.emitNotification(ctxA, {
    audienceType: 'CUSTOMER',
    customerId: custA,
    eventType: 'PROJECT_UPDATE',
    title: '🚀 PG16 FCM தமிழ் Alert',
    body: 'Durable outbox integration check on PostgreSQL 16',
    dedupeKey: `pg16-fcm-outbox-${crypto.randomUUID().slice(0, 8)}`,
  });
  const pgFcmOutboxRows = await withTenantTransaction(ctxA, async db => {
    const r = await db.query<{ provider_name: string; recipient_address: string; payload_json: any }>(
      `SELECT provider_name, recipient_address, payload_json
       FROM comm_outbox_messages
       WHERE organization_id = $1::uuid AND customer_id = $2 AND provider_name = 'firebase_fcm'`,
      [orgA, custA]
    );
    return r.rows;
  });
  assert(
    Boolean(pgFcmNotif.notification.id) &&
      pgFcmOutboxRows.length >= 1 &&
      pgFcmOutboxRows.some(r => r.recipient_address === `fcm:${pgFcmRot.device.id}`) &&
      !JSON.stringify(pgFcmOutboxRows).includes(pgFcmTok2),
    `PG16 FCM durable outbox integration failed or leaked raw token`
  );

  // 7.4 Least-privilege nova_worker grants (SELECT + UPDATE allowed, INSERT/DELETE denied)
  const workerPrivs = await adminPool.query<{
    can_select: boolean;
    can_update: boolean;
    can_insert: boolean;
    can_delete: boolean;
  }>(
    `SELECT
       has_table_privilege('nova_worker', 'public.customer_fcm_tokens', 'SELECT') AS can_select,
       has_table_privilege('nova_worker', 'public.customer_fcm_tokens', 'UPDATE') AS can_update,
       has_table_privilege('nova_worker', 'public.customer_fcm_tokens', 'INSERT') AS can_insert,
       has_table_privilege('nova_worker', 'public.customer_fcm_tokens', 'DELETE') AS can_delete`
  );
  assert(
    workerPrivs.rows[0]?.can_select === true &&
      workerPrivs.rows[0]?.can_update === true &&
      workerPrivs.rows[0]?.can_insert === false &&
      workerPrivs.rows[0]?.can_delete === false,
    `nova_worker privileges on customer_fcm_tokens are not least-privilege: ${JSON.stringify(workerPrivs.rows[0])}`
  );

  // 7.5 Transaction rollback safety on customer_fcm_tokens
  const rollbackFcmId = `fcm_rb_${crypto.randomUUID().slice(0, 8)}`;
  try {
    await withTenantTransaction(ctxA, async db => {
      await db.query(
        `INSERT INTO customer_fcm_tokens (id, organization_id, customer_id, token, token_hash, platform, status)
         VALUES ($1, $2::uuid, $3, $4, $5, 'ANDROID_CHROME', 'ACTIVE')`,
        [rollbackFcmId, orgA, custA, 'rb-tok-' + 'z'.repeat(64), hashFcmToken('rb-tok-' + 'z'.repeat(64))]
      );
      throw new Error('PG16_INTENTIONAL_FCM_ROLLBACK');
    });
  } catch (err: any) {
    if (!/PG16_INTENTIONAL_FCM_ROLLBACK/.test(String(err?.message || ''))) throw err;
  }
  const rbCheck = await withTenantTransaction(ctxA, async db => {
    const r = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customer_fcm_tokens WHERE id = $1`, [rollbackFcmId]);
    return Number(r.rows[0]?.c || 0);
  });
  assert(rbCheck === 0, `Rolled-back customer_fcm_tokens insert persisted ${rbCheck} row(s)`);

  // 7.6 Customer token deactivation + customer hard-delete CASCADE cleanup
  const revokedCount = await fcmPushService.revokeCustomerToken(ctxA, { customerId: custA, token: pgFcmTok2 });
  const afterDeact = await fcmPushService.verifyCustomerTokenStatus(ctxA, { customerId: custA, token: pgFcmTok2 });
  const activeAfterDeact = await fcmPushService.listActiveCustomerTokens(ctxA, custA);
  assert(
    revokedCount === 1 && afterDeact.registered === false && afterDeact.status === 'REVOKED' && activeAfterDeact.length === 0,
    `PG16 FCM deactivation failed: revoked=${revokedCount}, status=${afterDeact.status}, active=${activeAfterDeact.length}`
  );

  const cascadeCustId = `cust_fcm_cascade_${crypto.randomUUID().slice(0, 8)}`;
  await adminPool.query(
    `INSERT INTO customers (id, organization_id, customer_name, customer_status) VALUES ($1, $2::uuid, 'PG16 Cascade Customer', 'ACTIVE')`,
    [cascadeCustId, orgA]
  );
  await fcmPushService.registerCustomerToken(ctxA, {
    customerId: cascadeCustId,
    token: `pg16_fcm_cascade_${crypto.randomUUID()}_${'c'.repeat(64)}`,
    deviceLabel: 'Chrome on Android',
    platform: 'ANDROID_CHROME',
  });
  await adminPool.query(`DELETE FROM customers WHERE organization_id = $1::uuid AND id = $2`, [orgA, cascadeCustId]);
  const afterHardDeleteCnt = await adminPool.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND customer_id = $2`,
    [orgA, cascadeCustId]
  );
  assert(
    Number(afterHardDeleteCnt.rows[0]?.c || -1) === 0,
    `Customer hard-delete did not cascade-delete customer_fcm_tokens (remaining=${afterHardDeleteCnt.rows[0]?.c})`
  );

  // =========================================================================
  // OBJECTIVE 8: Migration 0045 Multi-Tenant Branding, Device Sessions (FORCE RLS) & Smart Recall on PG16
  // =========================================================================
  const m45RlsMeta = await adminPool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname IN ('relationship_space_device_sessions', 'update_recall_jobs')
     ORDER BY c.relname`
  );
  assert(
    m45RlsMeta.rows.length === 2 && m45RlsMeta.rows.every(r => r.relrowsecurity && r.relforcerowsecurity),
    `Migration 0045 tables must have ENABLE + FORCE ROW LEVEL SECURITY on PostgreSQL 16`
  );

  // 8.1 Verify PG resolvePublicSpaceByToken() loads REAL tenant branding (not hardcoded defaults!) and isolates Org A vs Org B
  const { resolvePublicTenantBrandingBySlug } = await import('../../server/services/branding/tenantBrandingService.ts');
  const { relationshipSpaceService } = await import('../../server/services/relationship/relationshipSpaceService.ts');
  const {
    createDeviceSessionFromRawToken,
    resolveActiveDeviceSession,
    revokeDeviceSession,
  } = await import('../../server/services/relationship/spaceSessionService.ts');
  const { updateRecallService } = await import('../../server/services/connect/updateRecallService.ts');

  const orgASlugRes = await adminPool.query<{ slug: string }>(`SELECT slug FROM organizations WHERE id = $1::uuid`, [orgA]);
  const orgBSlugRes = await adminPool.query<{ slug: string }>(`SELECT slug FROM organizations WHERE id = $1::uuid`, [orgB]);
  const pgSlugA = orgASlugRes.rows[0].slug;
  const pgSlugB = orgBSlugRes.rows[0].slug;

  await adminPool.query(
    `INSERT INTO organization_settings (organization_id, branding, business_email, contact_phone, public_catalog_enabled, locale, timezone)
     VALUES ($1::uuid, $2::jsonb, 'care@pg-org-a.example', '+919840099991', true, 'en-IN', 'Asia/Kolkata')
     ON CONFLICT (organization_id) DO UPDATE SET branding = EXCLUDED.branding, business_email = EXCLUDED.business_email, contact_phone = EXCLUDED.contact_phone`,
    [
      orgA,
      JSON.stringify({
        brandName: 'Nova PG16 Brand',
        shortName: 'NovaPG',
        tagline: 'Verified PG16 Tenant A',
        primaryColor: '#e11d48',
        themeColor: '#e11d48',
        backgroundColor: '#090d16',
        logoUrl: 'https://cdn.pg-org-a.example/brand/logo-a.png',
      }),
    ]
  );
  await adminPool.query(
    `INSERT INTO organization_settings (organization_id, branding, business_email, contact_phone, public_catalog_enabled, locale, timezone)
     VALUES ($1::uuid, $2::jsonb, 'care@pg-org-b.example', '+919840099992', true, 'en-IN', 'Asia/Kolkata')
     ON CONFLICT (organization_id) DO UPDATE SET branding = EXCLUDED.branding, business_email = EXCLUDED.business_email, contact_phone = EXCLUDED.contact_phone`,
    [
      orgB,
      JSON.stringify({
        brandName: 'Emerald PG16 Brand',
        shortName: 'EmeraldPG',
        tagline: 'Verified PG16 Tenant B',
        primaryColor: '#10b981',
        themeColor: '#10b981',
      }),
    ]
  );

  const pgBrandA = await resolvePublicTenantBrandingBySlug(pgSlugA);
  const pgBrandB = await resolvePublicTenantBrandingBySlug(pgSlugB);
  const pgSpaceLinkA = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: custA, rotateIfExists: true });
  const pgRawTokA = pgSpaceLinkA.shortRelationshipPath.split('/').pop()!;
  const pgSpaceOverviewA = await relationshipSpaceService.resolvePublicSpaceByToken(pgRawTokA);

  assert(
    pgBrandA?.primaryColor === '#e11d48' &&
      pgBrandB?.primaryColor === '#10b981' &&
      pgSpaceOverviewA.organization.displayName === 'Nova PG16 Brand' &&
      pgSpaceOverviewA.organization.primaryColor === '#e11d48' &&
      pgSpaceOverviewA.organization.logoUrl === 'https://cdn.pg-org-a.example/brand/logo-a.png' &&
      pgSpaceOverviewA.organization.supportEmail === 'care@pg-org-a.example',
    `PG16 resolvePublicSpaceByToken() failed to load real tenant branding: ${JSON.stringify(pgSpaceOverviewA.organization)}`
  );

  // 8.2 PG16 Device Session creation, cross-tenant slug blocking, FORCE RLS isolation, single-device logout, and token rotation invalidation
  const pgSess1 = await createDeviceSessionFromRawToken({ rawToken: pgRawTokA, deviceLabel: 'PG16 Device 1' });
  const pgSess2 = await createDeviceSessionFromRawToken({ rawToken: pgRawTokA, deviceLabel: 'PG16 Device 2' });
  const pgSessOk = await resolveActiveDeviceSession({ rawSessionToken: pgSess1.rawSessionToken, orgSlug: pgSlugA });
  const pgSessWrongOrg = await resolveActiveDeviceSession({ rawSessionToken: pgSess1.rawSessionToken, orgSlug: pgSlugB });

  const sessOrgBLeak = await withTenantTransaction(ctxB, async db => {
    const r = await db.query(`SELECT id FROM relationship_space_device_sessions WHERE id = $1`, [pgSess1.sessionId]);
    return r.rows.length;
  });

  await revokeDeviceSession({ rawSessionToken: pgSess1.rawSessionToken, orgSlug: pgSlugA });
  const pgSess1AfterLogout = await resolveActiveDeviceSession({ rawSessionToken: pgSess1.rawSessionToken, orgSlug: pgSlugA });
  const pgSess2StillActive = await resolveActiveDeviceSession({ rawSessionToken: pgSess2.rawSessionToken, orgSlug: pgSlugA });

  // Rotate token -> pgSess2 MUST immediately fail resolution via active_token_version check & revocation!
  await relationshipSpaceService.rotateToken(ctxA, custA, 'PG16 session invalidation test');
  const pgSess2AfterRotate = await resolveActiveDeviceSession({ rawSessionToken: pgSess2.rawSessionToken, orgSlug: pgSlugA });

  assert(
    Boolean(pgSessOk && pgSessOk.customerId === custA) &&
      pgSessWrongOrg === null &&
      sessOrgBLeak === 0 &&
      pgSess1AfterLogout === null &&
      Boolean(pgSess2StillActive) &&
      pgSess2AfterRotate === null,
    `PG16 Device Session lifecycle/RLS/rotation invalidation check failed`
  );

  // 8.3 PG16 Smart Recall: schedule, FOR UPDATE SKIP LOCKED claim, distinct opened/viewed/acknowledged, FORCE RLS & auto-cancel on acknowledge
  const pgRecallUpd = await businessUpdateService.createUpdate(ctxA, {
    title: 'PG16 Smart Recall Update 🔔',
    message: 'Testing durable PG16 recall scheduling and auto-cancellation.',
    category: 'BOOKING_UPDATE',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: custA,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
    recallPolicy: {
      enabled: true,
      stopOn: 'ACKNOWLEDGED',
      channels: ['WEB_PUSH'],
      steps: [{ delayHours: 1 }, { delayHours: 2 }],
    },
  });
  await businessUpdateService.enqueueAsyncPublish(ctxA, pgRecallUpd.id);

  // Verify FORCE RLS blocks Org B from reading Org A recall jobs
  const recallOrgBLeak = await withTenantTransaction(ctxB, async db => {
    const r = await db.query(`SELECT id FROM update_recall_jobs WHERE update_id = $1`, [pgRecallUpd.id]);
    return r.rows.length;
  });

  const pgOpened = await updateRecallService.recordUpdateEngagement({
    organizationId: orgA,
    customerId: custA,
    updateId: pgRecallUpd.id,
    action: 'OPENED',
  });
  const pgViewed = await updateRecallService.recordUpdateEngagement({
    organizationId: orgA,
    customerId: custA,
    updateId: pgRecallUpd.id,
    action: 'VIEWED',
  });

  // Re-activate an FCM token and trigger step 1 due recall via PG FOR UPDATE SKIP LOCKED
  await fcmPushService.registerCustomerToken(ctxA, {
    customerId: custA,
    token: `pg16_recall_fcm_${crypto.randomUUID()}_${'q'.repeat(64)}`,
    deviceLabel: 'PG16 Recall Android',
    platform: 'ANDROID_CHROME',
  });
  await adminPool.query(
    `UPDATE update_recall_jobs SET scheduled_for = NOW() - INTERVAL '2 minutes' WHERE organization_id = $1::uuid AND update_id = $2 AND step_number = 1`,
    [orgA, pgRecallUpd.id]
  );
  const pgRecallTick = await updateRecallService.processDueUpdateRecalls('pg16-recall-worker', 10);

  // Acknowledge -> cancels step 2 pending recall atomically!
  const pgAck = await updateRecallService.recordUpdateEngagement({
    organizationId: orgA,
    customerId: custA,
    updateId: pgRecallUpd.id,
    action: 'ACKNOWLEDGED',
  });
  const pgFunnel = await updateRecallService.getUpdateEngagementFunnel(ctxA, pgRecallUpd.id);

  assert(
    recallOrgBLeak === 0 &&
      Boolean(pgOpened.openedAt) &&
      pgOpened.viewedAt === null &&
      pgOpened.cancelledRecallJobs === 0 &&
      Boolean(pgViewed.viewedAt) &&
      pgViewed.acknowledgedAt === null &&
      pgRecallTick.queued >= 1 &&
      Boolean(pgAck.acknowledgedAt) &&
      pgAck.cancelledRecallJobs === 1 &&
      pgFunnel.opened === 1 &&
      pgFunnel.viewed === 1 &&
      pgFunnel.acknowledged === 1 &&
      pgFunnel.recalls.cancelledByEngagement === 1,
    `PG16 Smart Recall / engagement funnel verification failed: tick=${JSON.stringify(pgRecallTick)}, ack=${JSON.stringify(pgAck)}, funnel=${JSON.stringify(pgFunnel)}`
  );

  // =========================================================================
  // OBJECTIVE 9: Migration 0046 Customer Relationship Space 2.0 on PG16
  //   - FORCE RLS + cross-tenant SELECT=0 + cross-tenant INSERT 42501 on
  //     customer_documents, customer_document_events, customer_projects
  //   - Full PG16 CRUD/versioning/download/revoke for private customer documents
  //   - PG16 customer_projects + customer_purchases (transaction_status & show_amount_to_customer)
  //   - PG16 Personalized QR metadata, PNG/card rendering, download count & rotation invalidation
  // =========================================================================
  const m46RlsMeta = await adminPool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname IN ('customer_documents', 'customer_document_events', 'customer_projects')
     ORDER BY c.relname`
  );
  assert(
    m46RlsMeta.rows.length === 3 && m46RlsMeta.rows.every(r => r.relrowsecurity && r.relforcerowsecurity),
    `Migration 0046 tables must have ENABLE + FORCE ROW LEVEL SECURITY on PostgreSQL 16 (found: ${JSON.stringify(m46RlsMeta.rows)})`
  );

  const { customerDocumentService } = await import('../../server/services/relationship/customerDocumentService.ts');
  const { customerProjectBookingService } = await import('../../server/services/relationship/customerProjectBookingService.ts');
  const { customerQrService } = await import('../../server/services/relationship/customerQrService.ts');
  const { decodePngToRgba } = await import('../../server/services/branding/iconGenerator.ts');
  const fsPgMod = await import('fs');
  const pathPgMod = await import('path');

  // 9.1 Private customer document upload, replace, customer download, cross-tenant RLS read=0 & INSERT 42501, revoke 403
  const pgPdf1 = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog /PG16 /V1 >> endobj\n%%EOF\n', 'utf8');
  const pgPdf2 = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog /PG16 /V2 >> endobj\n%%EOF\n', 'utf8');
  const pgDocV1 = await customerDocumentService.uploadDocument(ctxA, {
    customerId: custA,
    title: 'PG16 Allotment Deed',
    category: 'AGREEMENTS',
    originalFilename: 'pg16-deed.pdf',
    buffer: pgPdf1,
    declaredMime: 'application/pdf',
    notifyCustomer: false,
  });
  const pgDocV2 = await customerDocumentService.replaceDocument(ctxA, pgDocV1.id, {
    title: 'PG16 Allotment Deed v2',
    originalFilename: 'pg16-deed-v2.pdf',
    buffer: pgPdf2,
    declaredMime: 'application/pdf',
    notifyCustomer: false,
  });
  const pgDlOk = await customerDocumentService.authorizeCustomerDownload({
    organizationId: orgA,
    customerId: custA,
    documentId: pgDocV2.id,
    mode: 'download',
  });
  const docOrgBLeak = await withTenantTransaction(ctxB, async db => {
    const r1 = await db.query(`SELECT id FROM customer_documents WHERE id = $1`, [pgDocV2.id]);
    const r2 = await db.query(`SELECT id FROM customer_document_events WHERE document_id = $1`, [pgDocV2.id]);
    return r1.rows.length + r2.rows.length;
  });
  let docCrossInsertCode: string | null = null;
  try {
    await withTenantTransaction(ctxB, async db => {
      await db.query(
        `INSERT INTO customer_documents (
           id, organization_id, customer_id, title, category, storage_bucket, storage_key,
           original_filename, mime_type, file_size_bytes, sha256, version_number, status, uploaded_by
         ) VALUES ($1, $2::uuid, $3, 'Spoof', 'OTHER', 'tenant-customer-documents', 'spoof/key', 's.pdf', 'application/pdf', 10, 'abc', 1, 'ACTIVE', 'staff')`,
        [`doc_spoof_${crypto.randomUUID().slice(0, 8)}`, orgA, custA]
      );
    });
  } catch (err: any) {
    docCrossInsertCode = String(err?.code || '');
  }
  await customerDocumentService.revokeDocument(ctxA, pgDocV2.id, 'PG16 revoke verification');
  let pgDocRevokedStatus = 0;
  try {
    await customerDocumentService.authorizeCustomerDownload({
      organizationId: orgA,
      customerId: custA,
      documentId: pgDocV2.id,
      mode: 'download',
    });
  } catch (err: any) {
    pgDocRevokedStatus = Number(err?.statusCode || 0);
  }
  assert(
    pgDocV1.versionNumber === 1 &&
      pgDocV2.versionNumber === 2 &&
      Boolean(pgDlOk.buffer?.equals(pgPdf2)) &&
      docOrgBLeak === 0 &&
      docCrossInsertCode === '42501' &&
      pgDocRevokedStatus === 403,
    `PG16 Migration 0046 customer_documents lifecycle/RLS failed (leak=${docOrgBLeak}, insert=${docCrossInsertCode}, revoke=${pgDocRevokedStatus})`
  );

  // 9.2 PG16 customer_projects + extended customer_purchases (transaction_status + show_amount_to_customer privacy)
  const pgProj = await customerProjectBookingService.createCustomerProject(ctxA, {
    customerId: custA,
    title: 'PG16 Assigned Villa Project',
    status: 'IN_PROGRESS',
    progressPercent: 60,
    customerNotes: 'Structure completed on schedule.',
    internalNotes: 'PG16_INTERNAL_ONLY_SECRET',
    milestones: [{ title: 'Roof Slab', status: 'COMPLETED', targetDate: '2026-04-01' }],
    notifyCustomer: false,
  });
  const projOrgBLeak = await withTenantTransaction(ctxB, async db => {
    const r = await db.query(`SELECT id FROM customer_projects WHERE id = $1`, [pgProj.id]);
    return r.rows.length;
  });
  let projCrossInsertCode: string | null = null;
  try {
    await withTenantTransaction(ctxB, async db => {
      await db.query(
        `INSERT INTO customer_projects (id, organization_id, customer_id, title, status, progress_percent, created_by)
         VALUES ($1, $2::uuid, $3, 'Spoof Proj', 'IN_PROGRESS', 0, 'staff')`,
        [`cproj_spoof_${crypto.randomUUID().slice(0, 8)}`, orgA, custA]
      );
    });
  } catch (err: any) {
    projCrossInsertCode = String(err?.code || '');
  }

  const pgBook = await customerProjectBookingService.createCustomerBooking(ctxA, {
    customerId: custA,
    purchaseReference: 'PG16-BK-100',
    projectName: 'PG16 Assigned Villa Project',
    unitLabel: 'Villa 9',
    amount: 7200000,
    currency: 'INR',
    transactionStatus: 'CONFIRMED',
    paymentStatus: 'PARTIALLY_PAID',
    registrationStatus: 'IN_PROGRESS',
    customerNotes: 'Thank you for your booking.',
    internalNotes: 'PG16_INTERNAL_BOOKING_SECRET',
    notifyCustomer: false,
  });

  // Re-issue active space link and check real PG16 resolvePublicSpaceByToken()
  const pgSpaceLink2 = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: custA, rotateIfExists: true });
  const pgRawTok2 = pgSpaceLink2.shortRelationshipPath.split('/').pop()!;
  const pgOverviewBefore = await relationshipSpaceService.resolvePublicSpaceByToken(pgRawTok2);
  const pgOverviewBeforeStr = JSON.stringify(pgOverviewBefore);
  const pgFoundBookBefore = (pgOverviewBefore.dashboard?.purchasesAndBookings || []).find(b => b.id === pgBook.id);

  await customerProjectBookingService.updateCustomerBooking(ctxA, pgBook.id, {
    transactionStatus: 'COMPLETED',
    showAmountToCustomer: true,
    notifyCustomer: false,
  });
  const pgOverviewAfter = await relationshipSpaceService.resolvePublicSpaceByToken(pgRawTok2);
  const pgFoundBookAfter = (pgOverviewAfter.dashboard?.purchasesAndBookings || []).find(b => b.id === pgBook.id);

  assert(
    projOrgBLeak === 0 &&
      projCrossInsertCode === '42501' &&
      pgFoundBookBefore?.status === 'CONFIRMED' &&
      pgFoundBookBefore?.amount === undefined &&
      !pgOverviewBeforeStr.includes('PG16_INTERNAL_ONLY_SECRET') &&
      !pgOverviewBeforeStr.includes('PG16_INTERNAL_BOOKING_SECRET') &&
      pgFoundBookAfter?.status === 'COMPLETED' &&
      pgFoundBookAfter?.amount === 7200000,
    `PG16 Migration 0046 customer_projects / customer_purchases check failed`
  );

  // 9.3 PG16 Personalized QR metadata, 768x768 QR PNG, 900x1120 Branded Card PNG, qr_download_count & rotation invalidation
  const pgQrMeta1 = await customerQrService.getMetadataForStaff(ctxA, custA);
  const pgQrImg = await customerQrService.generateQrArtifactForCustomer({
    organizationId: orgA,
    customerId: custA,
    variant: 'qr',
    recordDownload: true,
  });
  const pgQrCard = await customerQrService.generateQrArtifactForCustomer({
    organizationId: orgA,
    customerId: custA,
    variant: 'card',
    recordDownload: true,
  });
  const pgQrMeta2 = await customerQrService.getMetadataForCustomer(orgA, custA);
  const pgQrDec = decodePngToRgba(pgQrImg.pngBuffer);
  const pgCardDec = decodePngToRgba(pgQrCard.pngBuffer);

  assert(
    pgQrMeta1.canDownload === true &&
      pgQrMeta1.errorCorrectionLevel === 'H' &&
      pgQrDec?.width === 768 &&
      pgQrDec?.height === 768 &&
      pgCardDec?.width === 900 &&
      pgCardDec?.height === 1120 &&
      pgQrMeta2.qrDownloadCount === pgQrMeta1.qrDownloadCount + 2 &&
      Boolean(pgQrMeta2.qrLastDownloadedAt),
    `PG16 Migration 0046 QR service check failed`
  );

  // Clean up local private doc storage folder created for orgA in NODE_ENV=test
  try {
    const pgDocDir = pathPgMod.resolve(process.cwd(), 'private_object_storage', orgA);
    if (fsPgMod.existsSync(pgDocDir)) fsPgMod.rmSync(pgDocDir, { recursive: true, force: true });
  } catch {}

  const space2Migration0046Verified = true;

  // Clean up test organizations (delete child audit/activity/relationship/update rows first; keep DB alive)
  await adminPool.query(`DELETE FROM customer_document_events WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM customer_documents WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM customer_projects WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM customer_purchases WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM update_recall_jobs WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
  await adminPool.query(`DELETE FROM relationship_space_device_sessions WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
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
    space2Migration0046Verified,
  };
}
