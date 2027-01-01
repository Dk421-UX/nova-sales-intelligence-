/**
 * Phase 6 — Isolated PostgreSQL 16 Verification Suite (Migration 0047 + RLS + Scale)
 *
 * Runs against the local isolated Docker PostgreSQL 16 instance under restricted `nova_app`
 * (`NOBYPASSRLS`) with `FORCE ROW LEVEL SECURITY` active on all tenant tables.
 * NEVER connects to production Supabase.
 */
import crypto from 'crypto';
import { getMigrationPool, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { communicationRepository } from '../../server/repositories/communicationRepository.ts';
import { ScopeContext } from '../../server/repositories/types.ts';
import { businessUpdateService } from '../../server/services/connect/businessUpdateService.ts';
import { communicationOrchestrator } from '../../server/services/communications/communicationOrchestrator.ts';
import { universalCommEngine } from '../../server/services/communications/universalCommEngine.ts';
import { buildCanonicalShareCode, hashRelationshipToken } from '../../server/services/relationship/relationshipSpaceService.ts';

function assertPg(cond: boolean, msg: string) {
  if (!cond) {
    throw new Error(`[Phase 6 PG16 Test FAILED] ${msg}`);
  }
  console.log(`  ✓ PG16 PASS: ${msg}`);
}

export async function runPhase6CommunicationScalePgTests() {
  console.log('\n--- PostgreSQL 16 Suite: Phase 6 Migration 0047, Template/Batch RLS & Scale ---');
  const migPool = getMigrationPool();

  // 1. Verify Migration 0047 schema objects, constraints, indexes, and worker claimer function
  const colCheck = await migPool.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (
          (table_name = 'comm_templates' AND column_name IN ('template_scope', 'is_archived', 'archived_at'))
          OR (table_name = 'comm_distribution_batches' AND column_name IN ('batch_size', 'concurrency', 'provider_mode', 'materialization_status', 'config_json', 'worker_claimed_at'))
          OR (table_name = 'comm_distribution_items' AND column_name IN ('retry_count', 'last_error_code'))
        )`
  );
  assertPg(colCheck.rows.length === 11, `Migration 0047 created all 11 additive columns (found ${colCheck.rows.length})`);

  const fnCheck = await migPool.query<{ proname: string; prosecdef: boolean }>(
    `SELECT proname, prosecdef FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'claim_pending_distribution_batches'`
  );
  assertPg(fnCheck.rows[0]?.prosecdef === true, 'Migration 0047 SECURITY DEFINER function claim_pending_distribution_batches exists');

  // 2. Provision two isolated test tenants (using migration pool for setup/teardown, app pool for all runtime calls)
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const slugSuffix = crypto.randomBytes(4).toString('hex');

  await migPool.query(
    `INSERT INTO public.organizations (id, slug, display_name, status) VALUES ($1::uuid, $2, 'PG Phase 6 Tenant A', 'ACTIVE'), ($3::uuid, $4, 'PG Phase 6 Tenant B', 'ACTIVE')`,
    [orgA, `pg-p6-a-${slugSuffix}`, orgB, `pg-p6-b-${slugSuffix}`]
  );

  const ctxA: ScopeContext = {
    source: 'staff',
    organizationId: orgA,
    userId: userA,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write'],
    requestId: crypto.randomUUID(),
  };
  const ctxB: ScopeContext = {
    ...ctxA,
    organizationId: orgB,
    userId: userB,
    membershipId: crypto.randomUUID(),
  };

  try {
    // Verify restricted role active on app pool
    const roleCheck = await withPostgresTransaction({ readOnly: true, tenantContext: ctxA }, async db => {
      const r = await db.query<{ current_user: string; rolbypassrls: boolean }>(
        `SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      );
      return r.rows[0];
    });
    assertPg(roleCheck?.rolbypassrls === false, `App connection runs under restricted NOBYPASSRLS role (${roleCheck?.current_user})`);

    // 3. Template CRUD & FORCE RLS isolation under nova_app
    const tplA = await communicationRepository.createTemplate(ctxA, {
      channelType: 'BULK_UPDATE',
      templateScope: 'INTERNAL_CRM',
      purpose: 'PROJECT_UPDATE',
      name: 'PG Phase 6 Update Template',
      subjectTemplate: 'Update for {{customer_name}}',
      bodyTemplate: 'Hello {{customer_name}}, visit {{customer_portal_url}} from {{company_name}}.',
    });
    const listB = await communicationRepository.listTemplates(ctxB);
    assertPg(!listB.some((t: any) => t.id === tplA.id), 'FORCE RLS isolates comm_templates across tenants under nova_app');

    await communicationRepository.setTemplateArchived(ctxA, tplA.id, true);
    const activeA = await communicationRepository.listTemplates(ctxA, { includeArchived: false });
    assertPg(!activeA.some((t: any) => t.id === tplA.id), 'PostgreSQL template archival hides archived templates by default');

    // 4. Seed 250 customers in Org A (unique run prefix for full idempotency) and verify O(B) keyset bulk update + exclusions on PG 16
    const idPrefix = `pg_p6_${slugSuffix}`;
    await withPostgresTransaction({ tenantContext: ctxA }, async db => {
      for (let i = 1; i <= 250; i++) {
        const cid = `${idPrefix}_c_${String(i).padStart(3, '0')}`;
        const sid = `sp_${cid}`;
        const phone = `+919811${String(100000 + i)}`;
        const code = buildCanonicalShareCode(orgA, sid, 1);
        await db.query(
          `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
           VALUES ($1, $2::uuid, $3, 'Chennai', 'ACTIVE', now(), now())`,
          [cid, orgA, `PG Customer ${i}`]
        );
        await db.query(
          `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at)
           VALUES ($1, $2::uuid, $3, 'PHONE', $4, $4, true, now())`,
          [`ct_${cid}`, orgA, cid, phone]
        );
        await db.query(
          `INSERT INTO customer_relationship_spaces (id, organization_id, customer_id, status, active_token_version, requires_verification, created_by, created_at, updated_at)
           VALUES ($1, $2::uuid, $3, 'ACTIVE', 1, false, $4, now(), now())`,
          [sid, orgA, cid, userA]
        );
        await db.query(
          `INSERT INTO relationship_space_tokens (id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at)
           VALUES ($1, $2::uuid, $3, $4, $5, 1, 'ACTIVE', $6, now())`,
          [`rst_${cid}`, orgA, sid, hashRelationshipToken(code), code.slice(0, 6), userA]
        );
      }
    });

    const pgUpd = await businessUpdateService.createUpdate(ctxA, {
      title: 'PG16 Bulk Update',
      message: 'Hello {{customer_name}}, news from {{company_name}}.',
      category: 'ANNOUNCEMENT',
      audienceRule: 'ALL_ELIGIBLE',
      excludeCustomerIds: [`${idPrefix}_c_005`, `${idPrefix}_c_010`],
      channels: ['PERSONAL_SPACE'],
      batchSize: 100,
      concurrency: 4,
    });
    const enqPg = await businessUpdateService.enqueueAsyncPublish(ctxA, pgUpd.id);
    assertPg(enqPg.accepted && enqPg.materializationStatus === 'QUEUED', 'PG16 async bulk update enqueued cleanly');

    let pgProcessed = 0;
    let pgChunks = 0;
    while (pgChunks < 10) {
      const m = await businessUpdateService.materializeUpdateBatch(ctxA, pgUpd.id, 100);
      pgProcessed += m.processedInBatch;
      pgChunks++;
      if (m.completed || m.processedInBatch === 0) break;
    }
    assertPg(pgProcessed === 248 && pgChunks === 3, `PG16 keyset materialization processed 248/250 recipients (2 excluded) across 3 bounded chunks (got ${pgProcessed})`);

    // 5. Real PG16 250-recipient chunked WhatsApp distribution batch + CSV export + RLS isolation + READ webhook separation
    const prevPub = process.env.PUBLIC_APP_URL;
    process.env.PUBLIC_APP_URL = 'https://viyaan-ai-data-intelligence-platform.vercel.app';
    try {
      const supPg = await communicationOrchestrator.addSuppression(ctxA, {
        channelType: 'WHATSAPP_OFFICIAL',
        contact: '+919811100001',
        customerId: `${idPrefix}_c_001`,
        reason: 'PG_OPT_OUT',
      });
      const supListB = await communicationOrchestrator.listSuppressions(ctxB);
      assertPg(!supListB.some((s: any) => s.id === supPg.id), 'FORCE RLS isolates comm_suppressions across tenants');

      const waBatchPg = await communicationOrchestrator.createDistributionBatch(ctxA, {
        name: 'PG16 250-Customer WhatsApp Rollout',
        channel: 'WHATSAPP_MESSENGER',
        deliveryMode: 'MANUAL_ASSISTED',
        purpose: 'RELATIONSHIP_URL_SHARE',
        bodyTemplate: 'Hello {{customer_name}}, your portal: {{customer_portal_url}}',
        audienceRule: 'ALL_ELIGIBLE',
        publicBaseUrlOverride: 'https://viyaan-ai-data-intelligence-platform.vercel.app',
        batchSize: 100,
        concurrency: 4,
      });
      assertPg(
        waBatchPg.batch.eligibleCount === 249 && waBatchPg.batch.excludedCount === 1,
        `PG16 chunked WhatsApp batch validated 249 eligible + 1 suppressed recipient (got ${waBatchPg.batch.eligibleCount}/${waBatchPg.batch.excludedCount})`
      );

      const batchDetailB = await communicationOrchestrator.getBatchDetail(ctxB, waBatchPg.batch.id);
      assertPg(batchDetailB === null, 'FORCE RLS blocks cross-tenant access to comm_distribution_batches & items');

      const csvPg = await communicationOrchestrator.exportBatchAsSafeCsv(ctxA, waBatchPg.batch.id);
      assertPg(csvPg.rowCount === 250 && csvPg.csv.includes('MANUAL_DELIVERY_NOT_SENT'), 'PG16 formula-safe CSV export returns all 250 rows labeled MANUAL_DELIVERY_NOT_SENT');

      // Verify DELIVERED -> READ webhook state separation on PG16
      const obId = `ob_pgp6_${crypto.randomBytes(4).toString('hex')}`;
      const provMsgId = `wamid.pgp6.${Date.now()}`;
      const targetItem = waBatchPg.items.find(i => i.status === 'ELIGIBLE')!;
      await withPostgresTransaction({ tenantContext: ctxA }, async db => {
        await db.query(
          `INSERT INTO comm_outbox_messages (id, organization_id, customer_id, channel, provider_name, message_category, recipient_address, body_text, payload_json, idempotency_key, status, attempt_count, max_attempts, provider_message_id, created_by, created_at, updated_at)
           VALUES ($1, $2::uuid, $3, 'WHATSAPP', 'meta_whatsapp', 'CAMPAIGN', $4, 'msg', '{}'::jsonb, $5, 'SENT', 1, 3, $6, $7, now(), now())`,
          [obId, orgA, targetItem.customerId, targetItem.recipientAddress, `idem_${obId}`, provMsgId, userA]
        );
        await db.query(
          `UPDATE comm_distribution_items SET status = 'PROVIDER_ACCEPTED', outbox_message_id = $1, provider_message_id = $2 WHERE organization_id = $3::uuid AND id = $4`,
          [obId, provMsgId, orgA, targetItem.id]
        );
      });
      await universalCommEngine.applyDeliveryWebhook(orgA, {
        providerMessageId: provMsgId,
        providerEventId: `pg_ev_del_${provMsgId}`,
        status: 'DELIVERED',
      });
      await universalCommEngine.applyDeliveryWebhook(orgA, {
        providerMessageId: provMsgId,
        providerEventId: `pg_ev_read_${provMsgId}`,
        status: 'READ',
      });
      const finalDetail = await communicationOrchestrator.getBatchDetail(ctxA, waBatchPg.batch.id);
      assertPg(finalDetail!.batch.metrics.read === 1, 'PG16 DELIVERED -> READ webhook transitions keep Read separate on comm_distribution_items');
    } finally {
      if (prevPub === undefined) delete process.env.PUBLIC_APP_URL;
      else process.env.PUBLIC_APP_URL = prevPub;
    }
  } finally {
    // Clean up only the isolated synthetic Phase 6 test tenants (ordered child-first for FK safety)
    try {
      await migPool.query(`DELETE FROM public.comm_outbox_events WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.comm_outbox_messages WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.comm_distribution_items WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.comm_distribution_batches WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.comm_suppressions WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.business_update_deliveries WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.business_updates WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.viyaan_notifications WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.customer_activities WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.relationship_space_tokens WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.customer_relationship_spaces WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.customer_contacts WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.customers WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.comm_templates WHERE organization_id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
      await migPool.query(`DELETE FROM public.organizations WHERE id IN ($1::uuid, $2::uuid)`, [orgA, orgB]);
    } catch (cleanupErr) {
      console.warn('[Phase 6 PG16 Cleanup Warning]', cleanupErr instanceof Error ? cleanupErr.message : cleanupErr);
    }
  }
}
