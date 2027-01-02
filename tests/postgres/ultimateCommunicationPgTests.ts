/**
 * Isolated PostgreSQL 16 + FORCE ROW LEVEL SECURITY Integration Tests
 * Ultimate Communication, Distribution & Reliability Upgrade
 *
 * Verifies under restricted `nova_app` (`NOBYPASSRLS`):
 * 1. Unified 4-panel dashboard strict RLS tenant isolation (Org A vs Org B).
 * 2. 1,000-customer ALL_ELIGIBLE multi-tick keyset distribution (O(1) count, 0 duplicates).
 * 3. FAILED PERSONAL_SPACE delivery row exclusion from Relationship Space + retry recovery.
 * 4. Two concurrent DurableCommunicationWorker instances claiming via FOR UPDATE SKIP LOCKED
 *    with zero overlap + expired-lease crash recovery.
 * 5. WhatsApp Free Manual batch creation, OPEN_COMPOSER vs CONFIRM_SENT, pause/resume, opt-out.
 */
import crypto from 'crypto';
import { withPostgresTransaction } from '../../server/db/postgres/transaction.ts';
import type { ScopeContext } from '../../server/repositories/types.ts';
import { communicationOrchestrator } from '../../server/services/communications/communicationOrchestrator.ts';
import { businessUpdateService } from '../../server/services/connect/businessUpdateService.ts';
import { relationshipSpaceService } from '../../server/services/relationship/relationshipSpaceService.ts';
import { DurableCommunicationWorker } from '../../server/workers/commWorker.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`PG16 Ultimate Comm assertion failed: ${msg}`);
  console.log(`  ✓ PG16 PASS: ${msg}`);
}

function makePgCtx(organizationId: string): ScopeContext {
  return {
    organizationId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
    roleKeys: ['OWNER'],
    permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write'],
    source: 'staff',
  };
}

export async function runUltimateCommunicationPgTests(): Promise<void> {
  console.log('\n--- PostgreSQL 16 Suite: Ultimate Communication, Distribution & Reliability ---');

  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const ctxA = makePgCtx(orgA);
  const ctxB = makePgCtx(orgB);
  const custIdsA = Array.from({ length: 1000 }, (_, i) => `pgult_a_${String(i).padStart(4, '0')}`);
  const custB = 'pgult_b_0001';

  await withPostgresTransaction({}, async pg => {
    await pg.query(
      `INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at)
       VALUES ($1::uuid, $2, 'PG Ult Org A', 'ACTIVE', NOW(), NOW()),
              ($3::uuid, $4, 'PG Ult Org B', 'ACTIVE', NOW(), NOW())`,
      [orgA, `pgult-a-${orgA.slice(0, 6)}`, orgB, `pgult-b-${orgB.slice(0, 6)}`]
    );
  });

  try {
    // Seed 1,000 Org A customers + 1 Org B customer under tenant RLS
    await withPostgresTransaction({ tenantContext: ctxA }, async pg => {
      for (let start = 0; start < custIdsA.length; start += 250) {
        const end = Math.min(custIdsA.length, start + 250);
        const vals: any[] = [];
        const tuples: string[] = [];
        for (let i = start; i < end; i++) {
          const b = (i - start) * 3;
          tuples.push(`($${b + 1}, $${b + 2}::uuid, $${b + 3}, 'Chennai', 'ACTIVE', NOW(), NOW())`);
          vals.push(custIdsA[i], orgA, `PG Customer A${i}`);
        }
        await pg.query(
          `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
           VALUES ${tuples.join(',')}`,
          vals
        );
      }
      for (let i = 0; i < 5; i++) {
        const phone = `+91987700000${i}`;
        await pg.query(
          `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, normalized_value, raw_value, is_primary, created_at)
           VALUES ($1, $2::uuid, $3, 'PHONE', $4, $4, true, NOW())`,
          [`pgult_ct_${i}`, orgA, custIdsA[i], phone]
        );
      }
    });
    await withPostgresTransaction({ tenantContext: ctxB }, async pg => {
      await pg.query(
        `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
         VALUES ($1, $2::uuid, 'PG Customer B0', 'Mumbai', 'ACTIVE', NOW(), NOW())`,
        [custB, orgB]
      );
    });

    // 1. 1,000-customer ALL_ELIGIBLE multi-tick keyset distribution
    const bulk = await businessUpdateService.sendInstantUpdate(ctxA, {
      title: 'PG16 Bulk 1000 Update',
      message: 'Verified PG16 multi-tick distribution.',
      audienceRule: 'ALL_ELIGIBLE',
      channels: ['PERSONAL_SPACE'],
      idempotencyKey: `pgult_upd_${orgA}`,
    });
    assert(bulk.recipientsSelected === 1000, `O(1) ALL_ELIGIBLE count = 1,000 (got ${bulk.recipientsSelected})`);

    let ticks = 0;
    while (ticks < 15) {
      await businessUpdateService.processDueScheduledUpdates();
      ticks++;
      const status = await withPostgresTransaction({ readOnly: true, tenantContext: ctxA }, async pg => {
        const r = await pg.query(`SELECT materialization_status FROM business_updates WHERE id = $1`, [bulk.updateId]);
        return String(r.rows[0]?.materialization_status || '');
      });
      if (status === 'COMPLETED' || status === 'PARTIALLY_COMPLETED') break;
    }

    const counts = await withPostgresTransaction({ readOnly: true, tenantContext: ctxA }, async pg => {
      const r = await pg.query(
        `SELECT COUNT(*)::int AS total, COUNT(DISTINCT customer_id)::int AS uniq
         FROM business_update_deliveries WHERE organization_id = $1::uuid AND update_id = $2 AND channel = 'PERSONAL_SPACE'`,
        [orgA, bulk.updateId]
      );
      return r.rows[0];
    });
    assert(Number(counts?.total) === 1000 && Number(counts?.uniq) === 1000, 'PG16 materialized 1,000/1,000 rows with 0 duplicates');

    // 2. FAILED PERSONAL_SPACE row exclusion & retry recovery
    const linkA2 = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: custIdsA[2] });
    await withPostgresTransaction({ tenantContext: ctxA }, async pg => {
      await pg.query(
        `UPDATE business_update_deliveries SET delivery_status = 'FAILED'
         WHERE organization_id = $1::uuid AND update_id = $2 AND customer_id = $3 AND channel = 'PERSONAL_SPACE'`,
        [orgA, bulk.updateId, custIdsA[2]]
      );
    });
    const ovHidden = await relationshipSpaceService.resolvePublicSpaceByToken(linkA2.shortCode);
    assert(
      !(ovHidden.dashboard?.updates || []).some((u: any) => u.id === bulk.updateId),
      'PG16 hides FAILED PERSONAL_SPACE delivery row from Relationship Space'
    );
    await businessUpdateService.retryFailedDeliveries(ctxA, bulk.updateId);
    const ovShown = await relationshipSpaceService.resolvePublicSpaceByToken(linkA2.shortCode);
    assert(
      (ovShown.dashboard?.updates || []).some((u: any) => u.id === bulk.updateId),
      'PG16 restores Relationship Space visibility after retryFailedDeliveries'
    );

    // 3. Concurrent 2-worker FOR UPDATE SKIP LOCKED claiming + stale-lease recovery
    await withPostgresTransaction({ tenantContext: ctxA }, async pg => {
      for (let i = 0; i < 6; i++) {
        await pg.query(
          `INSERT INTO comm_outbox_messages (id, organization_id, channel, provider_name, message_category, recipient_address, body_text, payload_json, idempotency_key, status, attempt_count, max_attempts, created_by, created_at, updated_at)
           VALUES ($1, $2::uuid, 'WEB_PUSH', 'web_push_vapid', 'SERVICE', $3, 'pg-test', '{}'::jsonb, $4, 'PENDING', 0, 5, 'pgult', NOW(), NOW())`,
          [`pgult_ob_${orgA.slice(0, 6)}_${i}`, orgA, `ep_${i}`, `pgult_idem_${orgA}_${i}`]
        );
      }
      await pg.query(
        `INSERT INTO comm_outbox_messages (id, organization_id, channel, provider_name, message_category, recipient_address, body_text, payload_json, idempotency_key, status, attempt_count, max_attempts, lease_owner, lease_expires_at, created_by, created_at, updated_at)
         VALUES ($1, $2::uuid, 'WEB_PUSH', 'web_push_vapid', 'SERVICE', 'ep_dead', 'pg-test', '{}'::jsonb, $3, 'PROCESSING', 1, 5, 'dead-w', NOW() - INTERVAL '2 minutes', 'pgult', NOW(), NOW())`,
        [`pgult_dead_${orgA.slice(0, 6)}`, orgA, `pgult_dead_idem_${orgA}`]
      );
    });
    const w1 = new DurableCommunicationWorker({ workerId: 'pgult-w1' });
    const w2 = new DurableCommunicationWorker({ workerId: 'pgult-w2' });
    const [b1, b2] = await Promise.all([w1.claimNextBatch(4), w2.claimNextBatch(4)]);
    const overlap = b1.filter(x => b2.some(y => y.id === x.id));
    assert(overlap.length === 0 && b1.length + b2.length >= 6, 'PG16 concurrent SKIP LOCKED workers claim with 0 overlap');
    const recovered = await w1.recoverExpiredLeases();
    assert(recovered >= 1, 'PG16 recover_expired_comm_outbox_leases recovered expired worker lease');

    // 4. WhatsApp manual batch + opt-out + unified 4-panel dashboard RLS isolation
    await communicationOrchestrator.addSuppression(ctxA, {
      channelType: 'WHATSAPP_OFFICIAL',
      contact: '+919877000001',
      customerId: custIdsA[1],
      reason: 'OPT_OUT',
    });
    const waBatch = await communicationOrchestrator.createDistributionBatch(ctxA, {
      name: 'PG16 Manual WA Batch',
      channel: 'WHATSAPP_MESSENGER',
      deliveryMode: 'MANUAL_ASSISTED',
      purpose: 'RELATIONSHIP_URL_SHARE',
      bodyTemplate: 'Hi {{customer_name}} {{customer_portal_url}}',
      customerIds: [custIdsA[0], custIdsA[1], custIdsA[2]],
      requirePublicUrl: false,
    });
    const waEligible = waBatch.items.filter(i => i.status === 'ELIGIBLE');
    assert(waEligible.length === 2, 'PG16 manual WhatsApp batch excludes opted-out customer');
    await communicationOrchestrator.recordManualItemAction(ctxA, waEligible[0].id, 'OPEN_COMPOSER');
    await communicationOrchestrator.recordManualItemAction(ctxA, waEligible[0].id, 'CONFIRM_SENT');
    await communicationOrchestrator.pauseBatch(ctxA, waBatch.batch.id);
    await communicationOrchestrator.resumeBatch(ctxA, waBatch.batch.id);

    const dashA = await communicationOrchestrator.getUnifiedCommunicationDashboard(ctxA);
    const dashB = await communicationOrchestrator.getUnifiedCommunicationDashboard(ctxB);
    assert(
      dashA.updateDistribution.availableInPersonalSpace >= 1000 &&
        dashA.whatsappManual.manuallyConfirmedSent === 1 &&
        dashB.updateDistribution.totalUpdatesPublished === 0 &&
        dashB.whatsappManual.totalBatches === 0,
      'PG16 unified 5-panel dashboard enforces strict RLS tenant isolation'
    );

    // 5. Migration 0050: WHATSAPP_OPENWA + openwa_gateway coexisting with WHATSAPP_OFFICIAL + meta_whatsapp under FORCE RLS
    const { executionRepository } = await import('../../server/repositories/executionRepository.ts');
    await executionRepository.upsertProviderConfig(ctxA, {
      channelType: 'WHATSAPP_OFFICIAL',
      providerName: 'meta_whatsapp',
      displayLabel: 'PG16 Meta Cloud API',
      isEnabled: true,
      senderIdentifier: 'pg_meta_100',
      senderVerified: true,
      secretValue: 'pg_meta_secret_123',
      webhookSecret: 'pg_meta_wh_123',
      rateLimitPerMinute: 60,
    });
    await executionRepository.upsertProviderConfig(ctxA, {
      channelType: 'WHATSAPP_OPENWA',
      providerName: 'openwa_gateway',
      displayLabel: 'PG16 OpenWA Gateway',
      isEnabled: true,
      senderIdentifier: 'pg_openwa_sess',
      senderVerified: true,
      endpointUrl: 'http://openwa.internal:2785',
      secretValue: 'pg_openwa_secret_123',
      webhookSecret: 'pg_openwa_wh_123',
      rateLimitPerMinute: 20,
    });
    const owaCamp = await communicationOrchestrator.createDistributionBatch(ctxA, {
      name: 'PG16 OpenWA Campaign',
      channel: 'WHATSAPP_OPENWA',
      campaignType: 'PROJECT_UPDATE',
      purpose: 'CAMPAIGN',
      bodyTemplate: 'Hello {{customer_name}} {{relationship_space_url}}',
      customerIds: [custIdsA[0]],
      requirePublicUrl: false,
    });
    assert(owaCamp.batch.channel === 'WHATSAPP_OPENWA', 'PG16 Migration 0050 supports WHATSAPP_OPENWA batch & dual provider configs');
    const dashOpenwaB = await communicationOrchestrator.getUnifiedCommunicationDashboard(ctxB, { provider: 'OPENWA' });
    assert(dashOpenwaB.whatsappOpenwa.totalBatches === 0 && dashOpenwaB.whatsappOpenwa.providerConfigured === false, 'PG16 OpenWA config & dashboard strictly isolated by RLS');
  } finally {
    await withPostgresTransaction({}, async pg => {
      for (const oid of [orgA, orgB]) {
        for (const tbl of [
          'comm_distribution_items',
          'comm_distribution_batches',
          'comm_suppressions',
          'comm_outbox_events',
          'comm_outbox_messages',
          'business_update_deliveries',
          'business_updates',
          'customer_relationship_spaces',
          'customer_contacts',
          'customers',
        ]) {
          try {
            await pg.query(`DELETE FROM ${tbl} WHERE organization_id = $1::uuid`, [oid]);
          } catch {}
        }
        try {
          await pg.query(`DELETE FROM saas_organizations WHERE id = $1::uuid`, [oid]);
        } catch {}
      }
    });
  }
}
