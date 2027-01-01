import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import type { DbExecutor } from '../db/postgres/types.ts';
import {
  normalizeEmailField,
  normalizePhoneField,
} from '../services/ingestion/normalizer.ts';
import {
  buildRelationshipInsights,
  buildUnifiedRelationshipTimeline,
  computeCustomerDataReliability,
} from '../services/customer/customer360Intelligence.ts';
import {
  classifyPurchaseCohort,
  computeRelationshipPriority,
  CustomerIntelligenceConfig,
  DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG,
  parsePurchaseDate,
} from '../services/customer/purchaseAndCohortEngine.ts';
import { evaluateExplainableRetention } from '../services/intelligence/explainableRetentionEngine.ts';
import { invalidateBusinessPulseCache } from '../services/intelligence/universalBusinessInsightsService.ts';
import { isValidUuid, TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

const OPTIONAL_PG_SCHEMA_ERROR_CODES = new Set(['42P01', '42703']);

async function queryOptionalPg<T extends Record<string, any> = any>(
  db: DbExecutor,
  savepointName: string,
  sql: string,
  params: unknown[]
): Promise<{ rows: T[] }> {
  // Always guard optional queries inside an active PG transaction with a SAVEPOINT
  // so a missing/incompatible optional table never puts the outer transaction into 25P02 aborted state.
  // Only swallow schema-missing errors (42P01 undefined_table / 42703 undefined_column);
  // never hide permission errors (42501), syntax errors, or unrelated database failures.
  try {
    await db.query(`SAVEPOINT ${savepointName}`);
    const res = await db.query<T>(sql, params);
    await db.query(`RELEASE SAVEPOINT ${savepointName}`);
    return res;
  } catch (err: any) {
    try {
      await db.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      await db.query(`RELEASE SAVEPOINT ${savepointName}`);
    } catch {}
    if (err?.code && OPTIONAL_PG_SCHEMA_ERROR_CODES.has(String(err.code))) {
      return { rows: [] };
    }
    throw err;
  }
}

function parseIntelConfigRow(row: any): CustomerIntelligenceConfig {
  if (!row) return { ...DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG };
  const cohorts = parseJsonSafe(row.cohorts_json, DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.cohorts);
  const weights = parseJsonSafe(row.priority_weights_json, DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.priorityWeights);
  return {
    cohorts: Array.isArray(cohorts) && cohorts.length > 0 ? cohorts : DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.cohorts,
    dateBasis: row.date_basis === 'FIRST_PURCHASE' ? 'FIRST_PURCHASE' : 'LATEST_PURCHASE',
    timezone: row.timezone || 'Asia/Kolkata',
    priorityWeights: { ...DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.priorityWeights, ...weights },
  };
}

/**
 * Consolidated single-SELECT PostgreSQL query for Customer 360.
 * - Executes inside an RLS-scoped READ ONLY transaction (`runScopedRead`).
 * - Independently aggregates every 1-to-many child dataset inside ordered/limited
 *   derived subqueries to prevent Cartesian multiplication and duplicate rows.
 * - Uses native JSONB containment (`@>`) for `campaign_audience_snapshots.members_snapshot`
 *   supporting both `customerId` and `customer_id` key variants without `::text LIKE`.
 * - Short-circuits immediately (0 rows) when the customer does not exist in the tenant.
 */
export const CUSTOMER_360_CONSOLIDATED_PG_SQL = `
WITH contact_vals AS (
  SELECT LOWER(COALESCE(normalized_value, raw_value)) AS val
  FROM customer_contacts
  WHERE organization_id = $1 AND customer_id = $2
)
SELECT
  to_jsonb(c) AS customer,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM customer_contacts
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY is_primary DESC, created_at ASC
    ) t
  ), '[]'::json) AS contacts,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT cp.*, p.name AS project_name, p.slug AS project_slug,
             pr.property_number, pr.status AS property_current_status
      FROM customer_purchases cp
      LEFT JOIN projects p ON p.organization_id = cp.organization_id AND p.id = cp.project_id
      LEFT JOIN properties pr ON pr.organization_id = cp.organization_id AND pr.id = cp.property_id
      WHERE cp.organization_id = $1 AND cp.customer_id = $2
        AND cp.deleted_at IS NULL AND cp.archived_at IS NULL
      ORDER BY cp.purchase_date DESC NULLS LAST, cp.created_at DESC
    ) t
  ), '[]'::json) AS purchases,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM source_provenance
      WHERE organization_id = $1
        AND (
          (entity_type = 'CUSTOMER' AND entity_id = $2)
          OR (entity_type = 'PURCHASE' AND entity_id IN (
            SELECT id FROM customer_purchases WHERE organization_id = $1 AND customer_id = $2
          ))
        )
      ORDER BY created_at DESC LIMIT 40
    ) t
  ), '[]'::json) AS provenance,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM customer_aliases
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY created_at DESC
    ) t
  ), '[]'::json) AS aliases,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM entity_merge_history
      WHERE organization_id = $1 AND (surviving_customer_id = $2 OR merged_customer_id = $2)
      ORDER BY merged_at DESC LIMIT 20
    ) t
  ), '[]'::json) AS merge_history,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM data_quality_issues
      WHERE organization_id = $1 AND entity_id = $2
      ORDER BY created_at DESC LIMIT 25
    ) t
  ), '[]'::json) AS quality_issues,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM customer_lifecycle_events
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY occurred_at DESC LIMIT 30
    ) t
  ), '[]'::json) AS lifecycle_events,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM customer_activities
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY occurred_at DESC LIMIT 50
    ) t
  ), '[]'::json) AS activities,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM customer_followups
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY due_at ASC LIMIT 30
    ) t
  ), '[]'::json) AS followups,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM retention_recommendations
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY created_at DESC LIMIT 20
    ) t
  ), '[]'::json) AS recommendations,
  (
    SELECT to_jsonb(t) FROM (
      SELECT * FROM customer_preferences
      WHERE organization_id = $1 AND customer_id = $2
      LIMIT 1
    ) t
  ) AS preferences,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM customer_comm_consents
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY channel_type ASC
    ) t
  ), '[]'::json) AS consents,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT * FROM comm_messages
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY created_at DESC LIMIT 30
    ) t
  ), '[]'::json) AS comm_messages,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT id, execution_id AS campaign_id, customer_id, channel_type, masked_recipient AS recipient_address,
             rendered_subject AS subject_text, rendered_body AS personalized_body, dispatch_state AS delivery_status,
             provider_message_id, submitted_at AS sent_at, created_at
      FROM comm_execution_items
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY created_at DESC LIMIT 30
    ) t
  ), '[]'::json) AS exec_items,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT id, NULL AS campaign_id, customer_id, channel_type, masked_sender AS recipient_address,
             CASE WHEN is_opt_out THEN 'Inbound Opt-Out' ELSE 'Inbound Reply' END AS subject_text,
             message_text AS personalized_body, 'DELIVERED' AS delivery_status,
             provider_message_id, message_text AS reply_text, received_at AS replied_at, received_at AS created_at
      FROM comm_inbound_messages
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY received_at DESC LIMIT 30
    ) t
  ), '[]'::json) AS inbound_replies,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT e.*, p.name AS project_name
      FROM enquiries e
      LEFT JOIN projects p ON p.organization_id = e.organization_id AND p.id = e.project_id
      WHERE e.organization_id = $1
        AND (
          LOWER(COALESCE(e.customer_email, '')) IN (SELECT val FROM contact_vals)
          OR LOWER(COALESCE(e.customer_phone, '')) IN (SELECT val FROM contact_vals)
        )
      ORDER BY e.created_at DESC LIMIT 25
    ) t
  ), '[]'::json) AS enquiries,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT id, project_scope_id, algorithm_version, config_version,
             candidate_count, matched_count, excluded_count, results_snapshot, created_at
      FROM property_matching_runs
      WHERE organization_id = $1 AND customer_id = $2
      ORDER BY created_at DESC LIMIT 15
    ) t
  ), '[]'::json) AS matching_runs,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT s.id AS snapshot_id, s.campaign_id, s.channel_type, s.created_at AS snapshot_created_at,
             c.name AS campaign_name, c.campaign_type, c.status AS campaign_status,
             (
               SELECT elem
               FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(s.members_snapshot) = 'array' THEN s.members_snapshot ELSE '[]'::jsonb END
               ) AS elem
               WHERE elem->>'customerId' = $2::text OR elem->>'customer_id' = $2::text
               LIMIT 1
             ) AS matched_member
      FROM campaign_audience_snapshots s
      JOIN campaign_studio_campaigns c
        ON c.organization_id = s.organization_id AND c.id = s.campaign_id
      WHERE s.organization_id = $1
        AND (
          s.members_snapshot @> jsonb_build_array(jsonb_build_object('customerId', $2::text))
          OR s.members_snapshot @> jsonb_build_array(jsonb_build_object('customer_id', $2::text))
        )
      ORDER BY s.created_at DESC LIMIT 15
    ) t
  ), '[]'::json) AS campaign_snapshots,
  COALESCE((
    SELECT json_agg(t) FROM (
      SELECT m.id, m.body_text, m.sender_type, m.sender_id, m.visibility, m.created_at,
             c.channel_type, c.subject
      FROM connect_messages m
      JOIN connect_conversations c ON c.id = m.conversation_id
      WHERE c.organization_id = $1 AND c.customer_id = $2 AND m.visibility <> 'INTERNAL_NOTE'
      ORDER BY m.created_at DESC LIMIT 50
    ) t
  ), '[]'::json) AS connect_interactions,
  (
    SELECT to_jsonb(t) FROM (
      SELECT * FROM org_customer_intelligence_config
      WHERE organization_id = $1
      LIMIT 1
    ) t
  ) AS intel_config
FROM customers c
WHERE c.organization_id = $1 AND c.id = $2
LIMIT 1
`.trim();

function assembleCustomer360PgPayload(
  customerId: string,
  datasets: {
    customer: any;
    contacts: any[];
    purchases: any[];
    provenance: any[];
    aliases: any[];
    mergeHistory: any[];
    qualityIssues: any[];
    lifecycleEvents: any[];
    activities: any[];
    followups: any[];
    recommendations: any[];
    preferences: any | null;
    consents: any[];
    commMessages: any[];
    execItems: any[];
    inboundReplies: any[];
    enquiries: any[];
    matchingRuns: any[];
    campaignSnapshots: any[];
    connectInteractions: any[];
    replyClassifications?: any[];
    automationRuns?: any[];
    intelCfg: CustomerIntelligenceConfig;
  },
  timelinePagination: { offset?: number; limit?: number }
) {
  const matchingHistory = (datasets.matchingRuns || []).map((r: any) => {
    const parsedResults = parseJsonSafe<any[]>(r.results_snapshot, []);
    return {
      id: r.id,
      projectScopeId: r.project_scope_id || null,
      algorithmVersion: r.algorithm_version || 'stage54-v1.0',
      configVersion: Number(r.config_version || 1),
      candidateCount: Number(r.candidate_count || 0),
      matchedCount: Number(r.matched_count || 0),
      excludedCount: Number(r.excluded_count || 0),
      topMatches: parsedResults.slice(0, 3).map((m: any) => ({
        propertyId: m?.property?.propertyId || m?.propertyId || null,
        propertyNumber: m?.property?.propertyNumber || m?.propertyNumber || null,
        projectName: m?.property?.projectName || m?.projectName || null,
        compatibilityScore: m?.compatibilityScore ?? null,
      })),
      createdAt: r.created_at,
    };
  });

  const campaignParticipation: any[] = [];
  for (const snap of datasets.campaignSnapshots || []) {
    let found = snap.matched_member ? parseJsonSafe<any>(snap.matched_member, null) : null;
    if (!found && snap.members_snapshot !== undefined) {
      const members = parseJsonSafe<any[]>(snap.members_snapshot, []);
      found = members.find((m: any) => m?.customerId === customerId || m?.customer_id === customerId) || null;
    }
    if (found) {
      campaignParticipation.push({
        campaignId: snap.campaign_id,
        campaignName: snap.campaign_name,
        campaignType: snap.campaign_type,
        campaignStatus: snap.campaign_status,
        channelType: snap.channel_type,
        snapshotId: snap.snapshot_id,
        eligibilityStatus: found.eligible === false ? 'EXCLUDED' : 'ELIGIBLE',
        exclusionReason: found.exclusionReason || found.exclusion_reason || null,
        snapshotCreatedAt: snap.snapshot_created_at,
      });
    }
  }

  const mergedComms = [
    ...(datasets.commMessages || []),
    ...(datasets.execItems || []),
    ...(datasets.inboundReplies || []),
  ];
  const preferences = datasets.preferences || null;

  const dataReliability = computeCustomerDataReliability({
    customer: datasets.customer,
    contacts: datasets.contacts,
    provenance: datasets.provenance,
    qualityIssues: datasets.qualityIssues,
    preferences,
  });

  const relationshipTimeline = buildUnifiedRelationshipTimeline(
    {
      customer: datasets.customer,
      purchases: datasets.purchases,
      enquiries: datasets.enquiries,
      activities: datasets.activities,
      followups: datasets.followups,
      lifecycleEvents: datasets.lifecycleEvents,
      communications: mergedComms,
      consents: datasets.consents,
      connectInteractions: datasets.connectInteractions,
      campaignInteractions: datasets.execItems,
      replyClassifications: datasets.replyClassifications || [],
      automationRuns: datasets.automationRuns || [],
    },
    timelinePagination
  );

  const { inactivityState, insights: relationshipInsights } = buildRelationshipInsights({
    customer: datasets.customer,
    contacts: datasets.contacts,
    purchases: datasets.purchases,
    enquiries: datasets.enquiries,
    activities: datasets.activities,
    followups: datasets.followups,
    communications: mergedComms,
    consents: datasets.consents,
    reliability: dataReliability,
  });

  const purchaseCohort = classifyPurchaseCohort(
    datasets.purchases.map((p: any) => ({
      id: p.id,
      purchaseDate: p.purchase_date ? String(p.purchase_date) : null,
      purchaseDateRaw: p.purchase_date_raw || null,
      purchaseDatePrecision: p.purchase_date_precision || null,
      purchaseYear: p.purchase_year ?? null,
      purchaseMonth: p.purchase_month ?? null,
      amount: p.amount ?? null,
      projectName: p.project_name || p.project_name_raw || null,
      propertyNumber: p.property_number || p.property_number_raw || null,
      transactionStatus: p.transaction_status || null,
    })),
    datasets.intelCfg
  );

  const recordedVal = datasets.purchases.reduce((s: number, p: any) => s + (Number(p.amount) > 0 ? Number(p.amount) : 0), 0);
  const relationshipPriority = computeRelationshipPriority(
    {
      purchaseCount: datasets.purchases.length,
      totalRecordedPurchaseValue: recordedVal > 0 ? recordedVal : null,
      hasReliablePurchaseValue: recordedVal > 0,
      interactionCount: datasets.activities.length,
      lastInteractionAt: datasets.activities[0]?.occurred_at || null,
      followupCount: datasets.followups.length,
      openFollowupCount: datasets.followups.filter((f: any) => f.status === 'PENDING').length,
      campaignReplyCount: datasets.inboundReplies.length,
      campaignParticipationCount: campaignParticipation.length,
      hasRecordedPreferences: Boolean(preferences),
      verificationStatus: datasets.customer?.verification_status || null,
      hasProjectAssociation: datasets.purchases.some((p: any) => Boolean(p.project_id || p.project_name_raw)),
    },
    datasets.intelCfg.priorityWeights
  );

  const explainableRetention = evaluateExplainableRetention({
    id: String(datasets.customer?.id || customerId),
    customerName: String(datasets.customer?.customer_name || 'Customer'),
    city: datasets.customer?.city ?? null,
    status: String(datasets.customer?.customer_status || 'ACTIVE'),
    createdAt: String(datasets.customer?.created_at || new Date().toISOString()),
    purchases: (datasets.purchases || []).map((p: any) => ({
      id: String(p.id),
      amount: p.amount !== null && p.amount !== undefined ? Number(p.amount) : null,
      projectName: p.project_name || p.project_name_raw || null,
      occurredAt: String(p.purchase_date || p.created_at || new Date().toISOString()),
      status: String(p.transaction_status || 'RECORDED'),
    })),
    activities: (datasets.activities || []).map((a: any) => ({
      id: String(a.id),
      activityType: String(a.activity_type || 'ACTIVITY'),
      title: String(a.title || ''),
      occurredAt: String(a.occurred_at || a.created_at || new Date().toISOString()),
    })),
    followups: (datasets.followups || []).map((f: any) => ({
      id: String(f.id),
      title: String(f.title || 'Follow-up'),
      status: String(f.status || 'PENDING'),
      dueAt: String(f.due_at || ''),
      priority: String(f.category || 'MEDIUM'),
    })),
    replies: (datasets.replyClassifications || []).map((r: any) => ({
      id: String(r.id),
      intent: String(r.reviewed_intent || r.intent || 'UNCERTAIN'),
      channel: String(r.channel || 'PORTAL'),
      createdAt: String(r.created_at || new Date().toISOString()),
      messageText: String(r.message_text || ''),
    })),
    outboundMessages: mergedComms
      .filter((m: any) => !m.reply_text)
      .map((m: any) => ({
        id: String(m.id),
        channel: String(m.channel_type || m.channel || 'EMAIL'),
        status: String(m.delivery_status || m.status || 'PENDING'),
        createdAt: String(m.sent_at || m.created_at || new Date().toISOString()),
      })),
  });

  // Stage 2A keeps its original 24 enumerable top-level keys as a stable
  // compatibility contract. Stage 3C–3E data remains available to internal
  // callers and is explicitly serialized by the HTTP route below, but does
  // not silently change Object.keys()/spread consumers of the legacy shape.
  const payload = {
    customer: datasets.customer,
    contacts: datasets.contacts,
    purchases: datasets.purchases,
    provenance: datasets.provenance,
    aliases: datasets.aliases,
    mergeHistory: datasets.mergeHistory,
    qualityIssues: datasets.qualityIssues,
    lifecycleEvents: datasets.lifecycleEvents,
    activities: datasets.activities,
    followups: datasets.followups,
    recommendations: datasets.recommendations,
    replyClassifications: datasets.replyClassifications || [],
    automationRuns: datasets.automationRuns || [],
    explainableRetention,
    preferences,
    consents: datasets.consents,
    communications: mergedComms,
    inboundReplies: datasets.inboundReplies,
    matchingHistory,
    campaignParticipation,
    enquiries: datasets.enquiries,
    dataReliability,
    relationshipTimeline,
    inactivityState,
    relationshipInsights,
    purchaseCohort,
    relationshipPriority,
  };

  Object.defineProperties(payload, {
    connectInteractions: { value: datasets.connectInteractions, enumerable: false, configurable: true },
    replyClassifications: { value: datasets.replyClassifications || [], enumerable: false, configurable: true },
    automationRuns: { value: datasets.automationRuns || [], enumerable: false, configurable: true },
    explainableRetention: { value: explainableRetention, enumerable: false, configurable: true },
  });

  return payload;
}

export async function executeCustomer360Pg(
  ctx: ScopeContext,
  customerId: string,
  timelinePagination: { offset?: number; limit?: number } = {},
  scopedRead: typeof runScopedRead = runScopedRead
) {
  assertStaffContext(ctx);
  try {
    return await scopedRead(ctx, async db => {
      const res = await db.query<any>(CUSTOMER_360_CONSOLIDATED_PG_SQL, [ctx.organizationId, customerId]);
      const row = res.rows[0];
      if (!row || !row.customer) return null;

      return assembleCustomer360PgPayload(
        customerId,
        {
          customer: parseJsonSafe(row.customer, row.customer),
          contacts: parseJsonSafe<any[]>(row.contacts, []),
          purchases: parseJsonSafe<any[]>(row.purchases, []),
          provenance: parseJsonSafe<any[]>(row.provenance, []),
          aliases: parseJsonSafe<any[]>(row.aliases, []),
          mergeHistory: parseJsonSafe<any[]>(row.merge_history, []),
          qualityIssues: parseJsonSafe<any[]>(row.quality_issues, []),
          lifecycleEvents: parseJsonSafe<any[]>(row.lifecycle_events, []),
          activities: parseJsonSafe<any[]>(row.activities, []),
          followups: parseJsonSafe<any[]>(row.followups, []),
          recommendations: parseJsonSafe<any[]>(row.recommendations, []),
          preferences: row.preferences ? parseJsonSafe(row.preferences, row.preferences) : null,
          consents: parseJsonSafe<any[]>(row.consents, []),
          commMessages: parseJsonSafe<any[]>(row.comm_messages, []),
          execItems: parseJsonSafe<any[]>(row.exec_items, []),
          inboundReplies: parseJsonSafe<any[]>(row.inbound_replies, []),
          enquiries: parseJsonSafe<any[]>(row.enquiries, []),
          matchingRuns: parseJsonSafe<any[]>(row.matching_runs, []),
          campaignSnapshots: parseJsonSafe<any[]>(row.campaign_snapshots, []),
          connectInteractions: parseJsonSafe<any[]>(row.connect_interactions, []),
          intelCfg: parseIntelConfigRow(row.intel_config ? parseJsonSafe(row.intel_config, row.intel_config) : null),
        },
        timelinePagination
      );
    });
  } catch (err: any) {
    // Transaction-safe optional-table fallback:
    // The consolidated transaction above has already been rolled back cleanly by runScopedRead.
    // ONLY recover on 42P01 (undefined_table) or 42703 (undefined_column) — never hide permission
    // errors (42501), syntax errors (42601), or connectivity/runtime failures.
    if (!err?.code || !OPTIONAL_PG_SCHEMA_ERROR_CODES.has(String(err.code))) {
      throw err;
    }

    return scopedRead(ctx, async db => {
      const cRes = await db.query<any>(
        `SELECT * FROM customers WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, customerId]
      );
      if (!cRes.rows[0]) return null;

      const contactsRes = await db.query<any>(
        `SELECT * FROM customer_contacts WHERE organization_id = $1 AND customer_id = $2 ORDER BY is_primary DESC, created_at ASC`,
        [ctx.organizationId, customerId]
      );
      const purchasesRes = await db.query<any>(
        `SELECT cp.*, p.name AS project_name, p.slug AS project_slug, pr.property_number, pr.status AS property_current_status
         FROM customer_purchases cp
         LEFT JOIN projects p ON p.organization_id = cp.organization_id AND p.id = cp.project_id
         LEFT JOIN properties pr ON pr.organization_id = cp.organization_id AND pr.id = cp.property_id
         WHERE cp.organization_id = $1 AND cp.customer_id = $2
           AND cp.deleted_at IS NULL AND cp.archived_at IS NULL
         ORDER BY cp.purchase_date DESC NULLS LAST, cp.created_at DESC`,
        [ctx.organizationId, customerId]
      );
      const provRes = await queryOptionalPg(
        db,
        'sp_c360_prov',
        `SELECT * FROM source_provenance
         WHERE organization_id = $1 AND ((entity_type = 'CUSTOMER' AND entity_id = $2) OR (entity_type = 'PURCHASE' AND entity_id IN (SELECT id FROM customer_purchases WHERE organization_id = $1 AND customer_id = $2)))
         ORDER BY created_at DESC LIMIT 40`,
        [ctx.organizationId, customerId]
      );
      const aliasRes = await queryOptionalPg(
        db,
        'sp_c360_alias',
        `SELECT * FROM customer_aliases WHERE organization_id = $1 AND customer_id = $2 ORDER BY created_at DESC`,
        [ctx.organizationId, customerId]
      );
      const mergeRes = await queryOptionalPg(
        db,
        'sp_c360_merge',
        `SELECT * FROM entity_merge_history WHERE organization_id = $1 AND (surviving_customer_id = $2 OR merged_customer_id = $2) ORDER BY merged_at DESC LIMIT 20`,
        [ctx.organizationId, customerId]
      );
      const issuesRes = await queryOptionalPg(
        db,
        'sp_c360_issues',
        `SELECT * FROM data_quality_issues WHERE organization_id = $1 AND entity_id = $2 ORDER BY created_at DESC LIMIT 25`,
        [ctx.organizationId, customerId]
      );
      const lifecycleRes = await queryOptionalPg(
        db,
        'sp_c360_life',
        `SELECT * FROM customer_lifecycle_events WHERE organization_id = $1 AND customer_id = $2 ORDER BY occurred_at DESC LIMIT 30`,
        [ctx.organizationId, customerId]
      );
      const actRes = await queryOptionalPg(
        db,
        'sp_c360_act',
        `SELECT * FROM customer_activities WHERE organization_id = $1 AND customer_id = $2 ORDER BY occurred_at DESC LIMIT 50`,
        [ctx.organizationId, customerId]
      );
      const fupRes = await queryOptionalPg(
        db,
        'sp_c360_fup',
        `SELECT * FROM customer_followups WHERE organization_id = $1 AND customer_id = $2 ORDER BY due_at ASC LIMIT 30`,
        [ctx.organizationId, customerId]
      );
      const recRes = await queryOptionalPg(
        db,
        'sp_c360_rec',
        `SELECT * FROM retention_recommendations WHERE organization_id = $1 AND customer_id = $2 ORDER BY created_at DESC LIMIT 20`,
        [ctx.organizationId, customerId]
      );
      const prefRes = await queryOptionalPg(
        db,
        'sp_c360_pref',
        `SELECT * FROM customer_preferences WHERE organization_id = $1 AND customer_id = $2 LIMIT 1`,
        [ctx.organizationId, customerId]
      );
      const consentsRes = await queryOptionalPg(
        db,
        'sp_c360_consent',
        `SELECT * FROM customer_comm_consents WHERE organization_id = $1 AND customer_id = $2 ORDER BY channel_type ASC`,
        [ctx.organizationId, customerId]
      );
      const commRes = await queryOptionalPg(
        db,
        'sp_c360_comm',
        `SELECT * FROM comm_messages WHERE organization_id = $1 AND customer_id = $2 ORDER BY created_at DESC LIMIT 30`,
        [ctx.organizationId, customerId]
      );
      const execItemsRes = await queryOptionalPg(
        db,
        'sp_c360_exec',
        `SELECT id, execution_id AS campaign_id, customer_id, channel_type, masked_recipient AS recipient_address,
                rendered_subject AS subject_text, rendered_body AS personalized_body, dispatch_state AS delivery_status,
                provider_message_id, submitted_at AS sent_at, created_at
         FROM comm_execution_items WHERE organization_id = $1 AND customer_id = $2 ORDER BY created_at DESC LIMIT 30`,
        [ctx.organizationId, customerId]
      );
      const inboundRes = await queryOptionalPg(
        db,
        'sp_c360_inb',
        `SELECT id, NULL AS campaign_id, customer_id, channel_type, masked_sender AS recipient_address,
                CASE WHEN is_opt_out THEN 'Inbound Opt-Out' ELSE 'Inbound Reply' END AS subject_text,
                message_text AS personalized_body, 'DELIVERED' AS delivery_status,
                provider_message_id, message_text AS reply_text, received_at AS replied_at, received_at AS created_at
         FROM comm_inbound_messages WHERE organization_id = $1 AND customer_id = $2 ORDER BY received_at DESC LIMIT 30`,
        [ctx.organizationId, customerId]
      );
      const enqRes = await queryOptionalPg(
        db,
        'sp_c360_enq',
        `SELECT e.*, p.name AS project_name
         FROM enquiries e
         LEFT JOIN projects p ON p.organization_id = e.organization_id AND p.id = e.project_id
         WHERE e.organization_id = $1
           AND (
             LOWER(COALESCE(e.customer_email, '')) IN (SELECT LOWER(COALESCE(normalized_value, raw_value)) FROM customer_contacts WHERE organization_id = $1 AND customer_id = $2)
             OR LOWER(COALESCE(e.customer_phone, '')) IN (SELECT LOWER(COALESCE(normalized_value, raw_value)) FROM customer_contacts WHERE organization_id = $1 AND customer_id = $2)
           )
         ORDER BY e.created_at DESC LIMIT 25`,
        [ctx.organizationId, customerId]
      );
      const matchRunsRes = await queryOptionalPg(
        db,
        'sp_c360_match',
        `SELECT id, project_scope_id, algorithm_version, config_version, candidate_count, matched_count, excluded_count, results_snapshot, created_at
         FROM property_matching_runs
         WHERE organization_id = $1 AND customer_id = $2
         ORDER BY created_at DESC LIMIT 15`,
        [ctx.organizationId, customerId]
      );
      const campaignSnapsRes = await queryOptionalPg(
        db,
        'sp_c360_camp',
        `SELECT s.id AS snapshot_id, s.campaign_id, s.channel_type, s.members_snapshot, s.created_at AS snapshot_created_at,
                c.name AS campaign_name, c.campaign_type, c.status AS campaign_status
         FROM campaign_audience_snapshots s
         JOIN campaign_studio_campaigns c ON c.organization_id = s.organization_id AND c.id = s.campaign_id
         WHERE s.organization_id = $1
           AND (
             s.members_snapshot @> jsonb_build_array(jsonb_build_object('customerId', $2::text))
             OR s.members_snapshot @> jsonb_build_array(jsonb_build_object('customer_id', $2::text))
           )
         ORDER BY s.created_at DESC LIMIT 15`,
        [ctx.organizationId, customerId]
      );
      const connRes = await queryOptionalPg(
        db,
        'sp_c360_connect',
        `SELECT m.id, m.body_text, m.sender_type, m.sender_id, m.visibility, m.created_at,
                c.channel_type, c.subject
         FROM connect_messages m
         JOIN connect_conversations c ON c.id = m.conversation_id
         WHERE c.organization_id = $1 AND c.customer_id = $2 AND m.visibility <> 'INTERNAL_NOTE'
         ORDER BY m.created_at DESC LIMIT 50`,
        [ctx.organizationId, customerId]
      );
      const intelRes = await queryOptionalPg(
        db,
        'sp_intel_cfg',
        `SELECT * FROM org_customer_intelligence_config WHERE organization_id = $1 LIMIT 1`,
        [ctx.organizationId]
      );

      return assembleCustomer360PgPayload(
        customerId,
        {
          customer: cRes.rows[0],
          contacts: contactsRes.rows,
          purchases: purchasesRes.rows,
          provenance: provRes.rows,
          aliases: aliasRes.rows,
          mergeHistory: mergeRes.rows,
          qualityIssues: issuesRes.rows,
          lifecycleEvents: lifecycleRes.rows,
          activities: actRes.rows,
          followups: fupRes.rows,
          recommendations: recRes.rows,
          preferences: prefRes.rows[0] || null,
          consents: consentsRes.rows,
          commMessages: commRes.rows,
          execItems: execItemsRes.rows,
          inboundReplies: inboundRes.rows,
          enquiries: enqRes.rows,
          matchingRuns: matchRunsRes.rows,
          campaignSnapshots: campaignSnapsRes.rows,
          connectInteractions: connRes.rows,
          intelCfg: parseIntelConfigRow(intelRes.rows[0] || null),
        },
        timelinePagination
      );
    });
  }
}

function buildCustomerWhereSql(
  ctx: ScopeContext,
  filters: { q?: string; city?: string; status?: string; verificationStatus?: string; segmentId?: string },
  dialect: 'pg' | 'sqlite'
): { whereSql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (dialect === 'pg') {
    params.push(ctx.organizationId);
    clauses.push(`c.organization_id = $${params.length}`);
    if (filters.q?.trim()) {
      params.push(`%${filters.q.trim().toLowerCase()}%`);
      const pIdx = params.length;
      clauses.push(
        `(LOWER(c.customer_name) LIKE $${pIdx} OR LOWER(COALESCE(c.external_customer_code, '')) LIKE $${pIdx} OR LOWER(COALESCE(c.city, '')) LIKE $${pIdx} OR EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND (LOWER(cc.raw_value) LIKE $${pIdx} OR LOWER(COALESCE(cc.normalized_value, '')) LIKE $${pIdx})))`
      );
    }
    if (filters.city?.trim()) {
      params.push(filters.city.trim().toLowerCase());
      clauses.push(`LOWER(COALESCE(c.city, '')) = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`c.customer_status = $${params.length}`);
      if (filters.status !== 'DELETED') {
        clauses.push(`c.deleted_at IS NULL`);
      }
    } else {
      clauses.push(`COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')`);
      clauses.push(`c.deleted_at IS NULL`);
    }
    if (filters.verificationStatus) {
      params.push(filters.verificationStatus);
      clauses.push(`c.verification_status = $${params.length}`);
    }
    if (filters.segmentId?.trim()) {
      params.push(filters.segmentId.trim());
      clauses.push(
        `EXISTS (SELECT 1 FROM customer_segment_members csm WHERE csm.organization_id = c.organization_id AND csm.customer_id = c.id AND csm.segment_id = $${params.length})`
      );
    }
  } else {
    params.push(ctx.organizationId);
    clauses.push('c.organization_id = ?');
    if (filters.q?.trim()) {
      const like = `%${filters.q.trim().toLowerCase()}%`;
      clauses.push(
        `(LOWER(c.customer_name) LIKE ? OR LOWER(COALESCE(c.external_customer_code, '')) LIKE ? OR LOWER(COALESCE(c.city, '')) LIKE ? OR EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND (LOWER(cc.raw_value) LIKE ? OR LOWER(COALESCE(cc.normalized_value, '')) LIKE ?)))`
      );
      params.push(like, like, like, like, like);
    }
    if (filters.city?.trim()) {
      clauses.push(`LOWER(COALESCE(c.city, '')) = ?`);
      params.push(filters.city.trim().toLowerCase());
    }
    if (filters.status) {
      clauses.push(`c.customer_status = ?`);
      params.push(filters.status);
      if (filters.status !== 'DELETED') {
        clauses.push(`c.deleted_at IS NULL`);
      }
    } else {
      clauses.push(`COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')`);
      clauses.push(`c.deleted_at IS NULL`);
    }
    if (filters.verificationStatus) {
      clauses.push(`c.verification_status = ?`);
      params.push(filters.verificationStatus);
    }
    if (filters.segmentId?.trim()) {
      clauses.push(
        `EXISTS (SELECT 1 FROM customer_segment_members csm WHERE csm.organization_id = c.organization_id AND csm.customer_id = c.id AND csm.segment_id = ?)`
      );
      params.push(filters.segmentId.trim());
    }
  }

  return { whereSql: clauses.join(' AND '), params };
}

function recordSqliteCustomerAudit(
  db: any,
  ctx: ScopeContext,
  input: {
    entityId: string;
    action: string;
    oldValues?: unknown;
    newValues?: unknown;
  }
) {
  const now = new Date().toISOString();
  const id = `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const performedBy = ctx.source === 'staff' ? ctx.userId : 'system';
  const userRole = ctx.source === 'staff' ? (ctx.roleKeys[0] || 'STAFF') : 'SYSTEM';
  try {
    db.prepare(
      `INSERT INTO audit_logs (
         id, organization_id, entity_type, entity_id, project_id, action,
         old_values, new_values, performed_by, user_role, ip_address, created_at
       ) VALUES (?, ?, 'CONFIG', ?, NULL, ?, ?, ?, ?, ?, NULL, ?)`
    ).run(
      id,
      ctx.organizationId,
      input.entityId,
      input.action,
      input.oldValues !== undefined ? JSON.stringify(input.oldValues) : null,
      input.newValues !== undefined ? JSON.stringify(input.newValues) : null,
      performedBy,
      userRole,
      now
    );
  } catch {
    try {
      db.prepare(
        `INSERT INTO audit_logs (
           id, entity_type, entity_id, project_id, action,
           old_values, new_values, performed_by, user_role, ip_address, created_at
         ) VALUES (?, 'CONFIG', ?, NULL, ?, ?, ?, ?, ?, NULL, ?)`
      ).run(
        id,
        input.entityId,
        input.action,
        input.oldValues !== undefined ? JSON.stringify(input.oldValues) : null,
        input.newValues !== undefined ? JSON.stringify(input.newValues) : null,
        performedBy,
        userRole,
        now
      );
    } catch {}
  }
}

function logSqliteCustomerActivity(
  db: any,
  input: {
    organizationId: string;
    customerId: string;
    activityType: string;
    title: string;
    details?: Record<string, unknown>;
    performedBy: string;
    occurredAt?: string;
  }
) {
  const ts = input.occurredAt || new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO customer_activities (
         id, organization_id, customer_id, activity_type, title, details, source, performed_by, occurred_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'CRM_360', ?, ?, ?)`
    ).run(
      `act_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      input.organizationId,
      input.customerId,
      input.activityType,
      input.title.slice(0, 200),
      JSON.stringify(input.details || {}),
      input.performedBy,
      ts,
      ts
    );
  } catch {}
}

export const customerRepository = {
  async countCustomers(
    ctx: ScopeContext,
    filters: { q?: string; city?: string; status?: string; verificationStatus?: string; segmentId?: string } = {}
  ): Promise<number> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const { whereSql, params } = buildCustomerWhereSql(ctx, filters, 'pg');
        const res = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM customers c WHERE ${whereSql}`, params);
        return Number(res.rows[0]?.c || 0);
      });
    }
    const db = getDb();
    const { whereSql, params } = buildCustomerWhereSql(ctx, filters, 'sqlite');
    const row = db.prepare(`SELECT COUNT(*) AS c FROM customers c WHERE ${whereSql}`).get(...params) as { c: number } | undefined;
    return Number(row?.c || 0);
  },

  async listCustomerIds(
    ctx: ScopeContext,
    filters: { q?: string; city?: string; status?: string; verificationStatus?: string; segmentId?: string; limit?: number } = {}
  ): Promise<{ ids: string[]; totalCount: number; truncated: boolean }> {
    assertStaffContext(ctx);
    const maxLimit = Math.max(1, Math.min(500, filters.limit || 500));
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const { whereSql, params } = buildCustomerWhereSql(ctx, filters, 'pg');
        const countRes = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM customers c WHERE ${whereSql}`, params);
        const totalCount = Number(countRes.rows[0]?.c || 0);
        const idRes = await db.query<{ id: string }>(
          `SELECT c.id FROM customers c WHERE ${whereSql} ORDER BY c.created_at DESC LIMIT $${params.length + 1}`,
          [...params, maxLimit]
        );
        const ids = idRes.rows.map(r => String(r.id));
        return { ids, totalCount, truncated: totalCount > ids.length };
      });
    }
    const db = getDb();
    const { whereSql, params } = buildCustomerWhereSql(ctx, filters, 'sqlite');
    const countRow = db.prepare(`SELECT COUNT(*) AS c FROM customers c WHERE ${whereSql}`).get(...params) as { c: number } | undefined;
    const totalCount = Number(countRow?.c || 0);
    const idRows = db
      .prepare(`SELECT c.id FROM customers c WHERE ${whereSql} ORDER BY c.created_at DESC LIMIT ?`)
      .all(...params, maxLimit) as Array<{ id: string }>;
    const ids = idRows.map(r => String(r.id));
    return { ids, totalCount, truncated: totalCount > ids.length };
  },

  async listCustomers(
    ctx: ScopeContext,
    filters: { q?: string; city?: string; status?: string; verificationStatus?: string; segmentId?: string; sortBy?: string; limit?: number; offset?: number } = {}
  ) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 50));
    const offset = Math.max(0, filters.offset || 0);
    const sortBy = String(filters.sortBy || 'RECENT').toUpperCase();

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const { whereSql, params } = buildCustomerWhereSql(ctx, filters, 'pg');
        params.push(limit, offset);
        const limitIdx = params.length - 1;
        const offsetIdx = params.length;

        // Avoid 3N correlated subqueries: page first (or sort with grouped purchase counts),
        // then batch-aggregate contacts and purchases strictly for the returned page.
        if (sortBy === 'PURCHASES_DESC') {
          const res = await db.query<any>(
            `WITH ranked AS (
               SELECT c.*,
                      COALESCE(pa.cnt, 0)::int AS purchase_count,
                      COALESCE(pa.total, 0)::float8 AS total_purchase_amount
               FROM customers c
               LEFT JOIN (
                 SELECT customer_id, COUNT(*)::int AS cnt, COALESCE(SUM(amount), 0)::float8 AS total
                 FROM customer_purchases
                 WHERE organization_id = $1 AND deleted_at IS NULL AND archived_at IS NULL
                 GROUP BY customer_id
               ) pa ON pa.customer_id = c.id
               WHERE ${whereSql}
               ORDER BY COALESCE(pa.cnt, 0) DESC, c.created_at DESC
               LIMIT $${limitIdx} OFFSET $${offsetIdx}
             ),
             contacts_agg AS (
               SELECT cc.customer_id,
                      json_agg(json_build_object(
                        'id', cc.id,
                        'contactType', cc.contact_type,
                        'rawValue', cc.raw_value,
                        'normalizedValue', cc.normalized_value,
                        'isPrimary', cc.is_primary,
                        'verificationStatus', cc.verification_status
                      ) ORDER BY cc.is_primary DESC, cc.created_at ASC) AS contacts
               FROM customer_contacts cc
               WHERE cc.organization_id = $1 AND cc.customer_id IN (SELECT id FROM ranked)
               GROUP BY cc.customer_id
             )
             SELECT r.*, COALESCE(ca.contacts, '[]'::json) AS contacts
             FROM ranked r
             LEFT JOIN contacts_agg ca ON ca.customer_id = r.id
             ORDER BY r.purchase_count DESC, r.created_at DESC`,
            params
          );
          return res.rows.map(r => ({ ...r, contacts: Array.isArray(r.contacts) ? r.contacts : [] }));
        }

        const orderSql =
          sortBy === 'NAME_ASC'
            ? `LOWER(c.customer_name) ASC, c.created_at DESC`
            : `c.created_at DESC`;
        const outerOrderSql =
          sortBy === 'NAME_ASC'
            ? `LOWER(p.customer_name) ASC, p.created_at DESC`
            : `p.created_at DESC`;

        const res = await db.query<any>(
          `WITH paged AS (
             SELECT c.*
             FROM customers c
             WHERE ${whereSql}
             ORDER BY ${orderSql}
             LIMIT $${limitIdx} OFFSET $${offsetIdx}
           ),
           contacts_agg AS (
             SELECT cc.customer_id,
                    json_agg(json_build_object(
                      'id', cc.id,
                      'contactType', cc.contact_type,
                      'rawValue', cc.raw_value,
                      'normalizedValue', cc.normalized_value,
                      'isPrimary', cc.is_primary,
                      'verificationStatus', cc.verification_status
                    ) ORDER BY cc.is_primary DESC, cc.created_at ASC) AS contacts
             FROM customer_contacts cc
             WHERE cc.organization_id = $1 AND cc.customer_id IN (SELECT id FROM paged)
             GROUP BY cc.customer_id
           ),
           purch_agg AS (
             SELECT cp.customer_id,
                    COUNT(*)::int AS purchase_count,
                    COALESCE(SUM(cp.amount), 0)::float8 AS total_purchase_amount
             FROM customer_purchases cp
             WHERE cp.organization_id = $1 AND cp.customer_id IN (SELECT id FROM paged)
               AND cp.deleted_at IS NULL AND cp.archived_at IS NULL
             GROUP BY cp.customer_id
           )
           SELECT p.*,
                  COALESCE(ca.contacts, '[]'::json) AS contacts,
                  COALESCE(pa.purchase_count, 0)::int AS purchase_count,
                  COALESCE(pa.total_purchase_amount, 0)::float8 AS total_purchase_amount
           FROM paged p
           LEFT JOIN contacts_agg ca ON ca.customer_id = p.id
           LEFT JOIN purch_agg pa ON pa.customer_id = p.id
           ORDER BY ${outerOrderSql}`,
          params
        );
        return res.rows.map(r => ({
          ...r,
          contacts: Array.isArray(r.contacts) ? r.contacts : [],
        }));
      });
    }

    const db = getDb();
    const { whereSql, params } = buildCustomerWhereSql(ctx, filters, 'sqlite');
    params.push(limit, offset);

    const orderSql =
      sortBy === 'NAME_ASC'
        ? `LOWER(c.customer_name) ASC, c.created_at DESC`
        : sortBy === 'PURCHASES_DESC'
        ? `(SELECT COUNT(*) FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND cp.deleted_at IS NULL AND cp.archived_at IS NULL) DESC, c.created_at DESC`
        : `c.created_at DESC`;

    const rows = db
      .prepare(`SELECT c.* FROM customers c WHERE ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`)
      .all(...params) as any[];

    if (rows.length === 0) return [];

    // Batch fetch contacts and purchase aggregates to avoid N+1 queries
    const custIds = rows.map(r => String(r.id));
    const ph = custIds.map(() => '?').join(',');
    const contactRows = db
      .prepare(
        `SELECT customer_id, id, contact_type AS contactType, raw_value AS rawValue, normalized_value AS normalizedValue, is_primary AS isPrimary, verification_status AS verificationStatus
         FROM customer_contacts
         WHERE organization_id = ? AND customer_id IN (${ph})`
      )
      .all(ctx.organizationId, ...custIds) as any[];
    const purchaseAggRows = db
      .prepare(
        `SELECT customer_id, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total
         FROM customer_purchases
         WHERE organization_id = ? AND customer_id IN (${ph}) AND deleted_at IS NULL AND archived_at IS NULL
         GROUP BY customer_id`
      )
      .all(ctx.organizationId, ...custIds) as any[];

    const contactsByCust = new Map<string, any[]>();
    for (const ct of contactRows) {
      const cid = String(ct.customer_id);
      const list = contactsByCust.get(cid) || [];
      list.push({
        id: ct.id,
        contactType: ct.contactType,
        rawValue: ct.rawValue,
        normalizedValue: ct.normalizedValue,
        isPrimary: Boolean(ct.isPrimary),
        verificationStatus: ct.verificationStatus,
      });
      contactsByCust.set(cid, list);
    }

    const purchByCust = new Map<string, { cnt: number; total: number }>();
    for (const pa of purchaseAggRows) {
      purchByCust.set(String(pa.customer_id), { cnt: Number(pa.cnt || 0), total: Number(pa.total || 0) });
    }

    return rows.map(c => {
      const pStats = purchByCust.get(String(c.id));
      return {
        ...c,
        contacts: contactsByCust.get(String(c.id)) || [],
        purchase_count: pStats?.cnt || 0,
        total_purchase_amount: pStats?.total || 0,
      };
    });
  },

  async getCustomer360(
    ctx: ScopeContext,
    customerId: string,
    timelinePagination: { offset?: number; limit?: number } = {}
  ) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return executeCustomer360Pg(ctx, customerId, timelinePagination);
    }

    const db = getDb();
    const customer = db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId) as any;
    if (!customer) return null;
    const contacts = db.prepare(`SELECT * FROM customer_contacts WHERE organization_id = ? AND customer_id = ? ORDER BY is_primary DESC, created_at ASC`).all(ctx.organizationId, customerId) as any[];
    const purchases = db
      .prepare(
        `SELECT cp.*, p.name AS project_name, p.slug AS project_slug, pr.property_number, pr.status AS property_current_status
         FROM customer_purchases cp
         LEFT JOIN projects p ON p.id = cp.project_id
         LEFT JOIN properties pr ON pr.id = cp.property_id
         WHERE cp.organization_id = ? AND cp.customer_id = ? AND cp.deleted_at IS NULL AND cp.archived_at IS NULL
         ORDER BY cp.purchase_date DESC, cp.created_at DESC`
      )
      .all(ctx.organizationId, customerId) as any[];
    const provRows = db
      .prepare(
        `SELECT * FROM source_provenance
         WHERE organization_id = ? AND ((entity_type = 'CUSTOMER' AND entity_id = ?) OR (entity_type = 'PURCHASE' AND entity_id IN (SELECT id FROM customer_purchases WHERE organization_id = ? AND customer_id = ?)))
         ORDER BY created_at DESC`
      )
      .all(ctx.organizationId, customerId, ctx.organizationId, customerId) as any[];

    const aliases = db.prepare(`SELECT * FROM customer_aliases WHERE organization_id = ? AND customer_id = ? ORDER BY created_at DESC`).all(ctx.organizationId, customerId);
    const mergeHistory = db.prepare(`SELECT * FROM entity_merge_history WHERE organization_id = ? AND (surviving_customer_id = ? OR merged_customer_id = ?) ORDER BY merged_at DESC`).all(ctx.organizationId, customerId, customerId);
    const qualityIssues = db.prepare(`SELECT * FROM data_quality_issues WHERE organization_id = ? AND entity_id = ? ORDER BY created_at DESC`).all(ctx.organizationId, customerId) as any[];
    const lifecycleEvents = db.prepare(`SELECT * FROM customer_lifecycle_events WHERE organization_id = ? AND customer_id = ? ORDER BY occurred_at DESC LIMIT 30`).all(ctx.organizationId, customerId) as any[];
    const activities = db.prepare(`SELECT * FROM customer_activities WHERE organization_id = ? AND customer_id = ? ORDER BY occurred_at DESC LIMIT 50`).all(ctx.organizationId, customerId) as any[];
    const followups = db.prepare(`SELECT * FROM customer_followups WHERE organization_id = ? AND customer_id = ? ORDER BY due_at ASC LIMIT 30`).all(ctx.organizationId, customerId) as any[];
    const recommendations = db.prepare(`SELECT * FROM retention_recommendations WHERE organization_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 20`).all(ctx.organizationId, customerId);

    let preferences: any = null;
    try {
      const prefRow = db.prepare(`SELECT * FROM customer_preferences WHERE organization_id = ? AND customer_id = ? LIMIT 1`).get(ctx.organizationId, customerId) as any;
      if (prefRow) {
        preferences = {
          ...prefRow,
          preferred_cities: parseJsonSafe(prefRow.preferred_cities, []),
          preferred_categories: parseJsonSafe(prefRow.preferred_categories, []),
          custom_preferences: parseJsonSafe(prefRow.custom_preferences, {}),
        };
      }
    } catch {}

    let consents: any[] = [];
    let communications: any[] = [];
    let inboundReplies: any[] = [];
    let matchingHistory: any[] = [];
    let campaignParticipation: any[] = [];
    try {
      consents = db.prepare(`SELECT * FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ? ORDER BY channel_type ASC`).all(ctx.organizationId, customerId) as any[];
      const legacyComms = db.prepare(`SELECT * FROM comm_messages WHERE organization_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 30`).all(ctx.organizationId, customerId) as any[];
      let execComms: any[] = [];
      let inboundComms: any[] = [];
      try {
        execComms = db
          .prepare(
            `SELECT id, execution_id AS campaign_id, customer_id, channel_type, masked_recipient AS recipient_address,
                    rendered_subject AS subject_text, rendered_body AS personalized_body, dispatch_state AS delivery_status,
                    provider_message_id, submitted_at AS sent_at, created_at
             FROM comm_execution_items WHERE organization_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 30`
          )
          .all(ctx.organizationId, customerId) as any[];
        inboundComms = db
          .prepare(
            `SELECT id, NULL AS campaign_id, customer_id, channel_type, masked_sender AS recipient_address,
                    CASE WHEN is_opt_out = 1 THEN 'Inbound Opt-Out' ELSE 'Inbound Reply' END AS subject_text,
                    message_text AS personalized_body, 'DELIVERED' AS delivery_status,
                    provider_message_id, message_text AS reply_text, received_at AS replied_at, received_at AS created_at
             FROM comm_inbound_messages WHERE organization_id = ? AND customer_id = ? ORDER BY received_at DESC LIMIT 30`
          )
          .all(ctx.organizationId, customerId) as any[];
      } catch {}
      let outboxComms: any[] = [];
      try {
        outboxComms = db
          .prepare(
            `SELECT id, customer_id, channel AS channel_type, recipient_address,
                    subject AS subject_text, body_text AS personalized_body, status AS delivery_status,
                    provider_message_id, sent_at, delivered_at, payload_json, created_at
             FROM comm_outbox_messages WHERE organization_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 30`
          )
          .all(ctx.organizationId, customerId) as any[];
      } catch {}
      inboundReplies = inboundComms;
      communications = [...legacyComms, ...execComms, ...outboxComms, ...inboundComms];
    } catch {}

    try {
      const mRows = db
        .prepare(
          `SELECT id, project_scope_id, algorithm_version, config_version, candidate_count, matched_count, excluded_count, results_snapshot, created_at
           FROM property_matching_runs
           WHERE organization_id = ? AND customer_id = ?
           ORDER BY created_at DESC LIMIT 15`
        )
        .all(ctx.organizationId, customerId) as any[];
      matchingHistory = mRows.map((r: any) => {
        const parsedResults = parseJsonSafe<any[]>(r.results_snapshot, []);
        return {
          id: r.id,
          projectScopeId: r.project_scope_id || null,
          algorithmVersion: r.algorithm_version || 'stage54-v1.0',
          configVersion: Number(r.config_version || 1),
          candidateCount: Number(r.candidate_count || 0),
          matchedCount: Number(r.matched_count || 0),
          excludedCount: Number(r.excluded_count || 0),
          topMatches: parsedResults.slice(0, 3).map((m: any) => ({
            propertyId: m?.property?.propertyId || m?.propertyId || null,
            propertyNumber: m?.property?.propertyNumber || m?.propertyNumber || null,
            projectName: m?.property?.projectName || m?.projectName || null,
            compatibilityScore: m?.compatibilityScore ?? null,
          })),
          createdAt: r.created_at,
        };
      });
    } catch {}

    try {
      const snapRows = db
        .prepare(
          `SELECT s.id AS snapshot_id, s.campaign_id, s.channel_type, s.members_snapshot, s.created_at AS snapshot_created_at,
                  c.name AS campaign_name, c.campaign_type, c.status AS campaign_status
           FROM campaign_audience_snapshots s
           JOIN campaign_studio_campaigns c ON c.organization_id = s.organization_id AND c.id = s.campaign_id
           WHERE s.organization_id = ?
           ORDER BY s.created_at DESC LIMIT 40`
        )
        .all(ctx.organizationId) as any[];
      for (const snap of snapRows) {
        const members = parseJsonSafe<any[]>(snap.members_snapshot, []);
        const found = members.find((m: any) => m?.customerId === customerId || m?.customer_id === customerId);
        if (found) {
          campaignParticipation.push({
            campaignId: snap.campaign_id,
            campaignName: snap.campaign_name,
            campaignType: snap.campaign_type,
            campaignStatus: snap.campaign_status,
            channelType: snap.channel_type,
            snapshotId: snap.snapshot_id,
            eligibilityStatus: found.eligible === false ? 'EXCLUDED' : 'ELIGIBLE',
            exclusionReason: found.exclusionReason || found.exclusion_reason || null,
            snapshotCreatedAt: snap.snapshot_created_at,
          });
        }
      }

      // Enrich campaignParticipation with actual delivery outcomes (strictly separating ELIGIBLE vs QUEUED vs SENT vs DELIVERED vs FAILED)
      const outboxByCampaign = new Map<string, { status: string; channel: string; createdAt: string }>();
      for (const msg of communications) {
        const payload = parseJsonSafe<Record<string, any>>(msg.payload_json, {});
        const cid = payload?.campaignId || msg.campaign_id || null;
        if (cid && !outboxByCampaign.has(String(cid))) {
          outboxByCampaign.set(String(cid), {
            status: String(msg.delivery_status || 'QUEUED').toUpperCase(),
            channel: String(msg.channel_type || 'EMAIL'),
            createdAt: String(msg.sent_at || msg.created_at || ''),
          });
        }
      }
      for (const cp of campaignParticipation) {
        const hit = outboxByCampaign.get(String(cp.campaignId));
        cp.deliveryStatus = hit ? hit.status : cp.eligibilityStatus === 'EXCLUDED' ? 'EXCLUDED' : 'NOT_SENT';
      }
      for (const [cid, info] of outboxByCampaign.entries()) {
        if (!campaignParticipation.some(cp => String(cp.campaignId) === cid)) {
          const cRow = db
            .prepare(`SELECT name, campaign_type, status FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
            .get(ctx.organizationId, cid) as any;
          if (cRow) {
            campaignParticipation.push({
              campaignId: cid,
              campaignName: String(cRow.name),
              campaignType: String(cRow.campaign_type || 'GENERAL'),
              campaignStatus: String(cRow.status || 'ACTIVE'),
              channelType: info.channel,
              snapshotId: null,
              eligibilityStatus: 'SELECTED',
              deliveryStatus: info.status,
              exclusionReason: null,
              snapshotCreatedAt: info.createdAt,
            });
          }
        }
      }
    } catch {}

    let relationshipSpace: any = null;
    try {
      const rsRow = db
        .prepare(
          `SELECT id, status, active_token_version, requires_verification, last_accessed_at, last_shared_at, created_at, updated_at
           FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ? LIMIT 1`
        )
        .get(ctx.organizationId, customerId) as any;
      if (rsRow) {
        const evCountRow = db
          .prepare(`SELECT COUNT(*) AS c FROM relationship_space_events WHERE organization_id = ? AND relationship_space_id = ?`)
          .get(ctx.organizationId, rsRow.id) as { c?: number } | undefined;
        let sharingHistory: any[] = [];
        try {
          const rsEvs = db
            .prepare(
              `SELECT id, event_type, actor_type, actor_id, metadata_json, created_at
               FROM relationship_space_events
               WHERE organization_id = ? AND relationship_space_id = ?
               ORDER BY created_at DESC LIMIT 40`
            )
            .all(ctx.organizationId, rsRow.id) as any[];
          sharingHistory = rsEvs
            .map(e => {
              const metadata = parseJsonSafe<Record<string, any>>(e.metadata_json, {});
              return {
                id: String(e.id),
                eventType: String(e.event_type),
                actorType: String(e.actor_type || 'SYSTEM'),
                actorId: e.actor_id ? String(e.actor_id) : null,
                metadata,
                createdAt: String(e.created_at),
              };
            })
            .filter(e => {
              // Exclude repetitive internal token resolution lookups from business history (preserved in DB for security audit)
              if (e.eventType === 'SHORT_LINK_ISSUED' && e.metadata?.reused === true) return false;
              if (e.eventType === 'TOKEN_LOOKUP' || e.eventType === 'API_READ') return false;
              return true;
            })
            .slice(0, 20);
        } catch {}
        relationshipSpace = {
          id: String(rsRow.id),
          status: String(rsRow.status),
          activeTokenVersion: Number(rsRow.active_token_version || 1),
          requiresVerification: Boolean(rsRow.requires_verification),
          lastAccessedAt: rsRow.last_accessed_at ?? null,
          lastSharedAt: rsRow.last_shared_at ?? null,
          eventsCount: Number(evCountRow?.c || 0),
          sharingHistory,
          createdAt: String(rsRow.created_at),
          updatedAt: String(rsRow.updated_at),
        };
      }
    } catch {}

    let assignedEmployee: { userId: string; displayName: string; email: string | null } | null = null;
    if (customer.assigned_to_user_id) {
      try {
        const uRow = db
          .prepare(`SELECT id, display_name, email FROM saas_users WHERE id = ? LIMIT 1`)
          .get(String(customer.assigned_to_user_id)) as any;
        if (uRow) {
          assignedEmployee = {
            userId: String(uRow.id),
            displayName: String(uRow.display_name || uRow.email || uRow.id),
            email: uRow.email ?? null,
          };
        }
      } catch {}
    }

    const enquiries: any[] = [];
    const parsedProv = provRows.map(p => ({
      ...p,
      raw_values: parseJsonSafe(p.raw_values, {}),
      normalized_values: parseJsonSafe(p.normalized_values, {}),
      transformation_notes: parseJsonSafe(p.transformation_notes, []),
    }));

    const dataReliability = computeCustomerDataReliability({
      customer,
      contacts,
      provenance: parsedProv,
      qualityIssues,
      preferences,
    });
    let connectInteractions: any[] = [];
    try {
      connectInteractions = db
        .prepare(
          `SELECT m.id, m.body_text, m.sender_type, m.sender_id, m.visibility, m.created_at,
                  c.channel_type, c.subject
           FROM connect_messages m
           JOIN connect_conversations c ON c.id = m.conversation_id
           WHERE c.organization_id = ? AND c.customer_id = ? AND m.visibility <> 'INTERNAL_NOTE'
           ORDER BY m.created_at DESC LIMIT 50`
        )
        .all(ctx.organizationId, customerId) as any[];
    } catch {
      connectInteractions = [];
    }

    let replyClassifications: any[] = [];
    let automationRuns: any[] = [];
    try {
      replyClassifications = db
        .prepare(
          `SELECT * FROM customer_reply_classifications WHERE organization_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 25`
        )
        .all(ctx.organizationId, customerId) as any[];
    } catch {}
    try {
      automationRuns = db
        .prepare(
          `SELECT * FROM retention_automation_runs WHERE organization_id = ? AND customer_id = ? ORDER BY created_at DESC LIMIT 20`
        )
        .all(ctx.organizationId, customerId) as any[];
    } catch {}

    const relationshipTimeline = buildUnifiedRelationshipTimeline(
      {
        customer,
        purchases,
        enquiries,
        activities,
        followups,
        lifecycleEvents,
        communications,
        consents,
        connectInteractions,
        replyClassifications,
        automationRuns,
      },
      timelinePagination
    );
    const { inactivityState, insights: relationshipInsights } = buildRelationshipInsights({
      customer,
      contacts,
      purchases,
      enquiries,
      activities,
      followups,
      communications,
      consents,
      reliability: dataReliability,
    });

    const intelCfg = await customerRepository.getCustomerIntelligenceConfig(ctx).catch(() => DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG);
    const purchaseCohort = classifyPurchaseCohort(
      purchases.map((p: any) => ({
        id: p.id,
        purchaseDate: p.purchase_date ? String(p.purchase_date) : null,
        purchaseDateRaw: p.purchase_date_raw || null,
        purchaseDatePrecision: p.purchase_date_precision || null,
        purchaseYear: p.purchase_year ?? null,
        purchaseMonth: p.purchase_month ?? null,
        amount: p.amount ?? null,
        projectName: p.project_name || p.project_name_raw || null,
        propertyNumber: p.property_number || p.property_number_raw || null,
        transactionStatus: p.transaction_status || null,
      })),
      intelCfg
    );
    const recordedVal = purchases.reduce((s: number, p: any) => s + (Number(p.amount) > 0 ? Number(p.amount) : 0), 0);
    const relationshipPriority = computeRelationshipPriority(
      {
        purchaseCount: purchases.length,
        totalRecordedPurchaseValue: recordedVal > 0 ? recordedVal : null,
        hasReliablePurchaseValue: recordedVal > 0,
        interactionCount: activities.length,
        lastInteractionAt: activities[0]?.occurred_at || null,
        followupCount: followups.length,
        openFollowupCount: followups.filter((f: any) => f.status === 'PENDING').length,
        campaignReplyCount: inboundReplies.length,
        campaignParticipationCount: campaignParticipation.length,
        hasRecordedPreferences: Boolean(preferences),
        verificationStatus: customer?.verification_status || null,
        hasProjectAssociation: purchases.some((p: any) => Boolean(p.project_id || p.project_name_raw)),
      },
      intelCfg.priorityWeights
    );

    // Resolve human-readable staff names for timeline attribution
    const actorDisplayNames: Record<string, string> = {};
    try {
      const actorIdSet = new Set<string>();
      for (const a of activities || []) {
        if (a.performed_by && typeof a.performed_by === 'string') actorIdSet.add(a.performed_by);
      }
      for (const se of relationshipSpace?.sharingHistory || []) {
        if (se.actorId) actorIdSet.add(String(se.actorId));
      }
      const ids = Array.from(actorIdSet).filter(id => id && id !== 'system' && id !== 'staff' && id !== 'customer');
      if (ids.length > 0) {
        const ph = ids.map(() => '?').join(',');
        const uRows = db
          .prepare(`SELECT id, display_name, email FROM saas_users WHERE id IN (${ph})`)
          .all(...ids) as Array<{ id: string; display_name: string | null; email: string | null }>;
        for (const u of uRows) {
          actorDisplayNames[String(u.id)] = String(u.display_name || u.email || u.id);
        }
      }
    } catch {}

    const explainableRetention = evaluateExplainableRetention({
      id: String(customer.id),
      customerName: String(customer.customer_name || 'Customer'),
      city: customer.city ?? null,
      status: String(customer.customer_status || 'ACTIVE'),
      createdAt: String(customer.created_at || new Date().toISOString()),
      purchases: (purchases || []).map((p: any) => ({
        id: String(p.id),
        amount: p.amount !== null && p.amount !== undefined ? Number(p.amount) : null,
        projectName: p.project_name || p.project_name_raw || null,
        occurredAt: String(p.purchase_date || p.created_at || new Date().toISOString()),
        status: String(p.transaction_status || 'RECORDED'),
      })),
      activities: (activities || []).map((a: any) => ({
        id: String(a.id),
        activityType: String(a.activity_type || 'ACTIVITY'),
        title: String(a.title || ''),
        occurredAt: String(a.occurred_at || a.created_at || new Date().toISOString()),
      })),
      followups: (followups || []).map((f: any) => ({
        id: String(f.id),
        title: String(f.title || 'Follow-up'),
        status: String(f.status || 'PENDING'),
        dueAt: String(f.due_at || ''),
        priority: String(f.category || 'MEDIUM'),
      })),
      replies: replyClassifications.map((r: any) => ({
        id: String(r.id),
        intent: String(r.reviewed_intent || r.intent || 'UNCERTAIN'),
        channel: String(r.channel || 'PORTAL'),
        createdAt: String(r.created_at || new Date().toISOString()),
        messageText: String(r.message_text || ''),
      })),
      outboundMessages: (communications || [])
        .filter((m: any) => !m.reply_text)
        .map((m: any) => ({
          id: String(m.id),
          channel: String(m.channel_type || m.channel || 'EMAIL'),
          status: String(m.delivery_status || m.status || 'PENDING'),
          createdAt: String(m.sent_at || m.created_at || new Date().toISOString()),
        })),
    });

    return {
      customer,
      assignedEmployee,
      actorDisplayNames,
      contacts,
      purchases,
      provenance: parsedProv,
      aliases,
      mergeHistory,
      qualityIssues,
      lifecycleEvents,
      activities,
      followups,
      recommendations,
      replyClassifications,
      automationRuns,
      explainableRetention,
      preferences,
      consents,
      communications,
      inboundReplies,
      matchingHistory,
      campaignParticipation,
      relationshipSpace,
      enquiries,
      dataReliability,
      relationshipTimeline,
      inactivityState,
      relationshipInsights,
      purchaseCohort,
      relationshipPriority,
    };
  },

  async addSourceIdentifier(
    ctx: ScopeContext,
    customerId: string,
    input: {
      aliasType: 'EXTERNAL_CODE' | 'ALTERNATE_NAME';
      rawValue: string;
      sourceSystem?: string | null;
      verificationStatus?: 'UNVERIFIED' | 'SOURCE_BACKED' | 'VERIFIED' | 'CONFLICTING';
    }
  ) {
    assertStaffContext(ctx);
    const id = `als_${crypto.randomBytes(6).toString('hex')}`;
    const rawVal = input.rawValue.trim();
    const normVal = rawVal.toLowerCase().replace(/\s+/g, ' ');
    const verStatus = input.verificationStatus || 'SOURCE_BACKED';
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const exists = await db.query(`SELECT id FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, customerId]);
        if (!exists.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
        const res = await db.query<any>(
          `INSERT INTO customer_aliases (
             id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_system, verification_status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [id, ctx.organizationId, customerId, input.aliasType, rawVal, normVal, input.sourceSystem?.trim() || null, verStatus]
        );
        await auditRepository.recordAuditLog(ctx, {
          entityType: 'CONFIG',
          entityId: customerId,
          action: 'CUSTOMER_SOURCE_IDENTIFIER_ADDED',
          newValues: { aliasId: id, aliasType: input.aliasType, sourceSystem: input.sourceSystem || null },
        }, db);
        return res.rows[0];
      });
    }

    const db = getDb();
    const exists = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId);
    if (!exists) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
    db.prepare(
      `INSERT INTO customer_aliases (
         id, organization_id, customer_id, alias_type, raw_value, normalized_value, source_system, verification_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, ctx.organizationId, customerId, input.aliasType, rawVal, normVal, input.sourceSystem?.trim() || null, verStatus, now);
    return db.prepare(`SELECT * FROM customer_aliases WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, id);
  },

  async upsertCustomerPreferences(
    ctx: ScopeContext,
    customerId: string,
    input: {
      preferredCities?: string[];
      preferredCategories?: string[];
      budgetMin?: number | null;
      budgetMax?: number | null;
      preferredAreaMinSqft?: number | null;
      preferredAreaMaxSqft?: number | null;
      preferredFacing?: string | null;
      preferredChannel?: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'PHONE' | 'IN_PERSON' | null;
      customPreferences?: Record<string, unknown>;
      preferenceSource?: string;
      verificationStatus?: 'UNVERIFIED' | 'SOURCE_BACKED' | 'VERIFIED';
      notes?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const id = `pref_${crypto.randomBytes(6).toString('hex')}`;
    const actor = ctx.source === 'staff' ? ctx.userId : 'system';
    const now = new Date().toISOString();
    const cities = (input.preferredCities || []).map(c => c.trim()).filter(Boolean);
    const categories = (input.preferredCategories || []).map(c => c.trim()).filter(Boolean);
    const source = input.preferenceSource?.trim() || 'STAFF_RECORDED';
    const verStatus = input.verificationStatus || 'VERIFIED';

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const exists = await db.query(`SELECT id FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, customerId]);
        if (!exists.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
        const res = await db.query<any>(
          `INSERT INTO customer_preferences (
             id, organization_id, customer_id, preferred_cities, preferred_categories,
             budget_min, budget_max, preferred_area_min_sqft, preferred_area_max_sqft,
             preferred_facing, preferred_channel, custom_preferences, preference_source,
             verification_status, notes, recorded_by
           ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16)
           ON CONFLICT (organization_id, customer_id) DO UPDATE SET
             preferred_cities = EXCLUDED.preferred_cities,
             preferred_categories = EXCLUDED.preferred_categories,
             budget_min = EXCLUDED.budget_min,
             budget_max = EXCLUDED.budget_max,
             preferred_area_min_sqft = EXCLUDED.preferred_area_min_sqft,
             preferred_area_max_sqft = EXCLUDED.preferred_area_max_sqft,
             preferred_facing = EXCLUDED.preferred_facing,
             preferred_channel = EXCLUDED.preferred_channel,
             custom_preferences = EXCLUDED.custom_preferences,
             preference_source = EXCLUDED.preference_source,
             verification_status = EXCLUDED.verification_status,
             notes = EXCLUDED.notes,
             recorded_by = EXCLUDED.recorded_by,
             updated_at = now()
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            customerId,
            JSON.stringify(cities),
            JSON.stringify(categories),
            input.budgetMin ?? null,
            input.budgetMax ?? null,
            input.preferredAreaMinSqft ?? null,
            input.preferredAreaMaxSqft ?? null,
            input.preferredFacing?.trim() || null,
            input.preferredChannel ?? null,
            JSON.stringify(input.customPreferences || {}),
            source,
            verStatus,
            input.notes?.trim() || null,
            actor,
          ]
        );
        await auditRepository.recordAuditLog(ctx, {
          entityType: 'CONFIG',
          entityId: customerId,
          action: 'CUSTOMER_PREFERENCES_UPDATED',
          newValues: { preferredCities: cities, preferredFacing: input.preferredFacing || null, source },
        }, db);
        return res.rows[0];
      });
    }

    const db = getDb();
    const exists = db.prepare(`SELECT id FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId);
    if (!exists) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

    const existing = db.prepare(`SELECT id FROM customer_preferences WHERE organization_id = ? AND customer_id = ?`).get(ctx.organizationId, customerId) as any;
    if (existing) {
      db.prepare(
        `UPDATE customer_preferences
         SET preferred_cities = ?, preferred_categories = ?, budget_min = ?, budget_max = ?,
             preferred_area_min_sqft = ?, preferred_area_max_sqft = ?, preferred_facing = ?,
             preferred_channel = ?, custom_preferences = ?, preference_source = ?,
             verification_status = ?, notes = ?, recorded_by = ?, updated_at = ?
         WHERE organization_id = ? AND customer_id = ?`
      ).run(
        JSON.stringify(cities),
        JSON.stringify(categories),
        input.budgetMin ?? null,
        input.budgetMax ?? null,
        input.preferredAreaMinSqft ?? null,
        input.preferredAreaMaxSqft ?? null,
        input.preferredFacing?.trim() || null,
        input.preferredChannel ?? null,
        JSON.stringify(input.customPreferences || {}),
        source,
        verStatus,
        input.notes?.trim() || null,
        actor,
        now,
        ctx.organizationId,
        customerId
      );
    } else {
      db.prepare(
        `INSERT INTO customer_preferences (
           id, organization_id, customer_id, preferred_cities, preferred_categories,
           budget_min, budget_max, preferred_area_min_sqft, preferred_area_max_sqft,
           preferred_facing, preferred_channel, custom_preferences, preference_source,
           verification_status, notes, recorded_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        ctx.organizationId,
        customerId,
        JSON.stringify(cities),
        JSON.stringify(categories),
        input.budgetMin ?? null,
        input.budgetMax ?? null,
        input.preferredAreaMinSqft ?? null,
        input.preferredAreaMaxSqft ?? null,
        input.preferredFacing?.trim() || null,
        input.preferredChannel ?? null,
        JSON.stringify(input.customPreferences || {}),
        source,
        verStatus,
        input.notes?.trim() || null,
        actor,
        now,
        now
      );
    }

    const row = db.prepare(`SELECT * FROM customer_preferences WHERE organization_id = ? AND customer_id = ?`).get(ctx.organizationId, customerId) as any;
    return {
      ...row,
      preferred_cities: parseJsonSafe(row.preferred_cities, []),
      preferred_categories: parseJsonSafe(row.preferred_categories, []),
      custom_preferences: parseJsonSafe(row.custom_preferences, {}),
    };
  },

  async createCustomer(
    ctx: ScopeContext,
    input: {
      customerName: string;
      externalCustomerCode?: string | null;
      address?: string | null;
      city?: string | null;
      state?: string | null;
      country?: string | null;
      customerStatus?: 'ACTIVE' | 'PROSPECT' | 'INACTIVE' | 'ARCHIVED';
      verificationStatus?: 'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED';
      notes?: string | null;
      contacts?: Array<{ contactType: 'PHONE' | 'ALTERNATE_PHONE' | 'EMAIL' | 'ALTERNATE_EMAIL'; value: string; isPrimary?: boolean }>;
    }
  ) {
    assertStaffContext(ctx);
    const name = input.customerName.trim();
    const parts = name.split(/\s+/);
    const firstName = parts[0] || null;
    const lastName = parts.length > 1 ? parts.slice(1).join(' ') : null;
    const custId = `cust_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();

    const normalizedContacts = (input.contacts || [])
      .filter(c => c.value && c.value.trim())
      .map((c, idx) => {
        const isEmail = c.contactType === 'EMAIL' || c.contactType === 'ALTERNATE_EMAIL';
        const norm = isEmail ? normalizeEmailField(c.value) : normalizePhoneField(c.value);
        return {
          id: `cnt_${Date.now()}_${idx}_${crypto.randomBytes(2).toString('hex')}`,
          contactType: c.contactType,
          rawValue: c.value.trim(),
          normalizedValue: norm.normalized,
          isPrimary: c.isPrimary ?? idx === 0,
        };
      });

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const cRes = await db.query<any>(
          `INSERT INTO customers (
             id, organization_id, external_customer_code, customer_name, first_name, last_name,
             address, city, state, country, customer_status, verification_status, notes
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           RETURNING *`,
          [
            custId,
            ctx.organizationId,
            input.externalCustomerCode || null,
            name,
            firstName,
            lastName,
            input.address || null,
            input.city || null,
            input.state || null,
            input.country || null,
            input.customerStatus || 'ACTIVE',
            input.verificationStatus || 'UNVERIFIED',
            input.notes || null,
          ]
        );

        for (const ct of normalizedContacts) {
          await db.query(
            `INSERT INTO customer_contacts (
               id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'UNVERIFIED')`,
            [ct.id, ctx.organizationId, custId, ct.contactType, ct.rawValue, ct.normalizedValue, ct.isPrimary]
          );
        }

        await db.query(
          `INSERT INTO source_provenance (
             id, organization_id, entity_type, entity_id, source_filename, raw_values, normalized_values, verification_status
           ) VALUES ($1, $2, 'CUSTOMER', $3, 'MANUAL_CRM_ENTRY', $4::jsonb, $5::jsonb, $6)`,
          [
            `prov_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            ctx.organizationId,
            custId,
            JSON.stringify({ customerName: name, city: input.city || null }),
            JSON.stringify({ customerName: name, contactsCount: normalizedContacts.length }),
            input.verificationStatus || 'UNVERIFIED',
          ]
        );

        await auditRepository.recordAuditLog(ctx, {
          entityType: 'CONFIG',
          entityId: custId,
          action: 'CREATE_CUSTOMER',
          newValues: { customerId: custId, contactsCount: normalizedContacts.length },
        }, db);

        return { customer: cRes.rows[0], contacts: normalizedContacts };
      });
    }

    const db = getDb();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO customers (
           id, organization_id, external_customer_code, customer_name, first_name, last_name,
           address, city, state, country, customer_status, verification_status, notes, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        custId,
        ctx.organizationId,
        input.externalCustomerCode || null,
        name,
        firstName,
        lastName,
        input.address || null,
        input.city || null,
        input.state || null,
        input.country || null,
        input.customerStatus || 'ACTIVE',
        input.verificationStatus || 'UNVERIFIED',
        input.notes || null,
        now,
        now
      );
      for (const ct of normalizedContacts) {
        db.prepare(
          `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', ?)`
        ).run(ct.id, ctx.organizationId, custId, ct.contactType, ct.rawValue, ct.normalizedValue, ct.isPrimary ? 1 : 0, now);
      }
      db.prepare(
        `INSERT INTO source_provenance (id, organization_id, entity_type, entity_id, source_filename, raw_values, normalized_values, verification_status, created_at)
         VALUES (?, ?, 'CUSTOMER', ?, 'MANUAL_CRM_ENTRY', ?, ?, ?, ?)`
      ).run(
        `prov_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        ctx.organizationId,
        custId,
        JSON.stringify({ customerName: name, city: input.city || null }),
        JSON.stringify({ customerName: name, contactsCount: normalizedContacts.length }),
        input.verificationStatus || 'UNVERIFIED',
        now
      );
    })();

    return {
      customer: { id: custId, organization_id: ctx.organizationId, customer_name: name, first_name: firstName, last_name: lastName, city: input.city || null, customer_status: input.customerStatus || 'ACTIVE', verification_status: input.verificationStatus || 'UNVERIFIED', created_at: now },
      contacts: normalizedContacts,
    };
  },

  async addContact(
    ctx: ScopeContext,
    customerId: string,
    input: { contactType: 'PHONE' | 'ALTERNATE_PHONE' | 'EMAIL' | 'ALTERNATE_EMAIL'; value: string; isPrimary?: boolean }
  ) {
    assertStaffContext(ctx);
    const isEmail = input.contactType === 'EMAIL' || input.contactType === 'ALTERNATE_EMAIL';
    const norm = isEmail ? normalizeEmailField(input.value) : normalizePhoneField(input.value);
    const id = `cnt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const exists = await db.query(`SELECT 1 FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, customerId]);
        if (!exists.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
        const res = await db.query<any>(
          `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'UNVERIFIED')
           RETURNING *`,
          [id, ctx.organizationId, customerId, input.contactType, input.value.trim(), norm.normalized, Boolean(input.isPrimary)]
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const exists = db.prepare(`SELECT 1 FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId);
    if (!exists) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
    db.prepare(
      `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', ?)`
    ).run(id, ctx.organizationId, customerId, input.contactType, input.value.trim(), norm.normalized, input.isPrimary ? 1 : 0, now);
    return { id, customer_id: customerId, contact_type: input.contactType, raw_value: input.value.trim(), normalized_value: norm.normalized, is_primary: Boolean(input.isPrimary), verification_status: 'UNVERIFIED', created_at: now };
  },

  async updateContact(
    ctx: ScopeContext,
    customerId: string,
    contactId: string,
    updates: {
      value?: string;
      isPrimary?: boolean;
      verificationStatus?: 'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED';
    }
  ) {
    assertStaffContext(ctx);
    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM customer_contacts WHERE organization_id = ? AND customer_id = ? AND id = ?`)
      .get(ctx.organizationId, customerId, contactId) as any;
    if (!existing) throw new TenantDomainError(404, 'CONTACT_NOT_FOUND', 'Customer contact not found.');
    const isEmail = String(existing.contact_type || '').toUpperCase().includes('EMAIL');
    const nextRaw = updates.value !== undefined ? updates.value.trim() : existing.raw_value;
    const nextNorm = updates.value !== undefined
      ? (isEmail ? normalizeEmailField(nextRaw).normalized : normalizePhoneField(nextRaw).normalized)
      : existing.normalized_value;
    const nextPrimary = updates.isPrimary !== undefined ? (updates.isPrimary ? 1 : 0) : existing.is_primary;
    const nextVer = updates.verificationStatus ?? existing.verification_status;

    db.prepare(
      `UPDATE customer_contacts
       SET raw_value = ?, normalized_value = ?, is_primary = ?, verification_status = ?
       WHERE organization_id = ? AND customer_id = ? AND id = ?`
    ).run(nextRaw, nextNorm, nextPrimary, nextVer, ctx.organizationId, customerId, contactId);

    const actor = ctx.source === 'staff' ? ctx.userId : 'system';
    logSqliteCustomerActivity(db, {
      organizationId: ctx.organizationId,
      customerId,
      activityType: 'CUSTOMER_PROFILE_UPDATED',
      title: `Updated ${String(existing.contact_type).replace(/_/g, ' ').toLowerCase()} channel`,
      details: { contactId, verificationStatus: nextVer },
      performedBy: actor,
    });
    return db
      .prepare(`SELECT * FROM customer_contacts WHERE organization_id = ? AND customer_id = ? AND id = ?`)
      .get(ctx.organizationId, customerId, contactId);
  },

  async getDeletionImpact(ctx: ScopeContext, customerId: string) {
    assertStaffContext(ctx);
    const isAdmin = ctx.source === 'staff' && (ctx.roleKeys.includes('OWNER') || ctx.roleKeys.includes('ADMIN'));

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const custRes = await db.query<any>(
          `SELECT id, customer_name, external_customer_code, customer_status, deleted_at
           FROM customers WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, customerId]
        );
        const customer = custRes.rows[0];
        if (!customer) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

        const qPg = async (sql: string, params: unknown[]) => {
          try {
            await db.query(`SAVEPOINT sp_del_imp`);
            const r = await db.query<any>(sql, params);
            await db.query(`RELEASE SAVEPOINT sp_del_imp`);
            return Number(r.rows[0]?.c || 0);
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_del_imp`); } catch {}
            return 0;
          }
        };

        const purchasesCount = await qPg(`SELECT COUNT(*)::int AS c FROM customer_purchases WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        const communicationsCount =
          (await qPg(`SELECT COUNT(*)::int AS c FROM comm_outbox_messages WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId])) +
          (await qPg(`SELECT COUNT(*)::int AS c FROM comm_distribution_items WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]));
        const followupsCount = await qPg(`SELECT COUNT(*)::int AS c FROM customer_followups WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        const activeRelationshipSpaces = await qPg(`SELECT COUNT(*)::int AS c FROM customer_relationship_spaces WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'`, [ctx.organizationId, customerId]);
        const documentsCount = await qPg(`SELECT COUNT(*)::int AS c FROM customer_documents WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'`, [ctx.organizationId, customerId]);
        const auditLogsCount = await qPg(`SELECT COUNT(*)::int AS c FROM audit_logs WHERE organization_id = $1::uuid AND entity_id = $2`, [ctx.organizationId, customerId]);

        const hasLegalRetentionRecords = purchasesCount > 0;
        return {
          customerId: String(customer.id),
          customerName: String(customer.customer_name),
          externalCustomerCode: customer.external_customer_code ?? null,
          currentStatus: String(customer.customer_status || 'ACTIVE'),
          isAlreadyDeleted: String(customer.customer_status || '').toUpperCase() === 'DELETED' || Boolean(customer.deleted_at),
          dependencies: {
            purchasesCount,
            communicationsCount,
            followupsCount,
            activeRelationshipSpaces,
            documentsCount,
            auditLogsCount,
          },
          softDeleteAllowed: true,
          permanentDeleteAllowed: isAdmin && !hasLegalRetentionRecords,
          permanentDeleteBlockedReason: !isAdmin
            ? 'Permanent deletion is restricted to Organization Owners and Admins.'
            : hasLegalRetentionRecords
            ? `Customer has ${purchasesCount} recorded purchase/financial record(s) protected by retention policy. Use soft delete instead.`
            : null,
        };
      });
    }

    const db = getDb();
    const customer = db
      .prepare(`SELECT id, customer_name, external_customer_code, customer_status, deleted_at FROM customers WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, customerId) as any;
    if (!customer) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

    const q = (sql: string, ...args: unknown[]) => {
      try {
        return Number((db.prepare(sql).get(...args) as any)?.c || 0);
      } catch {
        return 0;
      }
    };
    const purchasesCount = q(`SELECT COUNT(*) AS c FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
    const communicationsCount =
      q(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId) +
      q(`SELECT COUNT(*) AS c FROM comm_distribution_items WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
    const followupsCount = q(`SELECT COUNT(*) AS c FROM customer_followups WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
    const activeRelationshipSpaces = q(
      `SELECT COUNT(*) AS c FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`,
      ctx.organizationId,
      customerId
    );
    const documentsCount = q(
      `SELECT COUNT(*) AS c FROM customer_documents WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`,
      ctx.organizationId,
      customerId
    );
    const auditLogsCount = q(`SELECT COUNT(*) AS c FROM audit_logs WHERE organization_id = ? AND entity_id = ?`, ctx.organizationId, customerId);

    const hasLegalRetentionRecords = purchasesCount > 0;
    return {
      customerId: String(customer.id),
      customerName: String(customer.customer_name),
      externalCustomerCode: customer.external_customer_code ?? null,
      currentStatus: String(customer.customer_status || 'ACTIVE'),
      isAlreadyDeleted: String(customer.customer_status || '').toUpperCase() === 'DELETED' || Boolean(customer.deleted_at),
      dependencies: {
        purchasesCount,
        communicationsCount,
        followupsCount,
        activeRelationshipSpaces,
        documentsCount,
        auditLogsCount,
      },
      softDeleteAllowed: true,
      permanentDeleteAllowed: isAdmin && !hasLegalRetentionRecords,
      permanentDeleteBlockedReason: !isAdmin
        ? 'Permanent deletion is restricted to Organization Owners and Admins.'
        : hasLegalRetentionRecords
        ? `Customer has ${purchasesCount} recorded purchase/financial record(s) protected by retention policy. Use soft delete instead.`
        : null,
    };
  },

  async softDeleteCustomer(
    ctx: ScopeContext,
    customerId: string,
    opts: { confirmName?: string; skipConfirmCheck?: boolean; reason?: string | null }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = ctx.source === 'staff' ? ctx.userId : 'system';
    const actorUuid = isValidUuid(actor) ? actor : null;
    const reason = String(opts.reason || 'Deleted from Customer 360').trim().slice(0, 500);

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const exRes = await db.query<any>(
          `SELECT * FROM customers WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, customerId]
        );
        const existing = exRes.rows[0];
        if (!existing) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

        const expectedName = String(existing.customer_name || '').trim();
        if (!opts.skipConfirmCheck) {
          const providedName = String(opts.confirmName || '').trim();
          if (!providedName || providedName.toLowerCase() !== expectedName.toLowerCase()) {
            throw new TenantDomainError(400, 'CONFIRMATION_NAME_MISMATCH', 'Please type the exact customer name to confirm deletion.');
          }
        }

        const safePg = async (sp: string, sql: string, params: unknown[]) => {
          try {
            await db.query(`SAVEPOINT ${sp}`);
            await db.query(sql, params);
            await db.query(`RELEASE SAVEPOINT ${sp}`);
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
          }
        };

        await db.query(
          `UPDATE customers
           SET customer_status = 'DELETED', deleted_at = $1::timestamptz, deleted_by = $2, delete_reason = $3, updated_at = $1::timestamptz
           WHERE organization_id = $4::uuid AND id = $5`,
          [now, actor, reason, ctx.organizationId, customerId]
        );

        // Revoke active Relationship Spaces, opaque tokens, and active device sessions immediately
        await safePg(
          'sp_sd_space',
          `UPDATE customer_relationship_spaces SET status = 'REVOKED', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND customer_id = $3 AND status <> 'REVOKED'`,
          [now, ctx.organizationId, customerId]
        );
        await safePg(
          'sp_sd_tok',
          `UPDATE relationship_space_tokens SET status = 'REVOKED', revoked_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND relationship_space_id IN (
             SELECT id FROM customer_relationship_spaces WHERE organization_id = $2::uuid AND customer_id = $3
           ) AND status = 'ACTIVE'`,
          [now, ctx.organizationId, customerId]
        );
        await safePg(
          'sp_sd_sess',
          `UPDATE relationship_space_device_sessions SET status = 'REVOKED', revoked_at = $1::timestamptz, revoke_reason = 'Customer soft-deleted', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND customer_id = $3 AND status = 'ACTIVE'`,
          [now, ctx.organizationId, customerId]
        );
        await safePg(
          'sp_sd_push',
          `UPDATE customer_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND customer_id = $3 AND status = 'ACTIVE'`,
          [now, ctx.organizationId, customerId]
        );
        await safePg(
          'sp_sd_fcm',
          `UPDATE customer_fcm_tokens SET status = 'REVOKED', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND customer_id = $3 AND status = 'ACTIVE'`,
          [now, ctx.organizationId, customerId]
        );
        await safePg(
          'sp_sd_outbox',
          `UPDATE comm_outbox_messages SET status = 'CANCELLED', error_message = 'Customer deleted', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND customer_id = $3 AND status IN ('PENDING', 'RETRY_WAIT')`,
          [now, ctx.organizationId, customerId]
        );
        await safePg(
          'sp_sd_dist',
          `UPDATE comm_distribution_items SET status = 'CANCELLED', error_message = 'Customer deleted', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND customer_id = $3 AND status IN ('ELIGIBLE', 'QUEUED', 'MANUAL_COMPOSER_OPENED', 'RETRYING')`,
          [now, ctx.organizationId, customerId]
        );
        await safePg(
          'sp_sd_act',
          `INSERT INTO customer_activities (
             id, organization_id, customer_id, activity_type, title, details, source, performed_by, occurred_at, created_at
           ) VALUES ($1, $2::uuid, $3, 'CUSTOMER_DELETED', $4, $5::jsonb, 'STAFF_CRM', $6::uuid, $7::timestamptz, $7::timestamptz)`,
          [
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            customerId,
            `Customer soft-deleted (${reason})`,
            JSON.stringify({ deletionType: 'SOFT_DELETE', reason, previousStatus: existing.customer_status, relationshipSpaceRevoked: true, pushSubscriptionsDeactivated: true }),
            actorUuid,
            now,
          ]
        );
        await safePg(
          'sp_sd_aud',
          `INSERT INTO audit_logs (
             id, organization_id, project_id, entity_type, entity_id, action, performed_by, old_values, new_values, created_at
           ) VALUES ($1, $2::uuid, NULL, 'customer', $3, 'DELETE_CUSTOMER_SOFT', $4, $5::jsonb, $6::jsonb, $7::timestamptz)`,
          [
            `aud_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            customerId,
            actor,
            JSON.stringify({ customerName: existing.customer_name, customerStatus: existing.customer_status }),
            JSON.stringify({ customerStatus: 'DELETED', deletedAt: now, reason, relationshipSpaceRevoked: true }),
            now,
          ]
        );

        return {
          deleted: true,
          mode: 'SOFT_DELETE' as const,
          customerId,
          customerName: expectedName,
          deletedAt: now,
          relationshipSpaceRevoked: true,
        };
      });
    }

    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, customerId) as any;
    if (!existing) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

    const expectedName = String(existing.customer_name || '').trim();
    if (!opts.skipConfirmCheck) {
      const providedName = String(opts.confirmName || '').trim();
      if (!providedName || providedName.toLowerCase() !== expectedName.toLowerCase()) {
        throw new TenantDomainError(400, 'CONFIRMATION_NAME_MISMATCH', 'Please type the exact customer name to confirm deletion.');
      }
    }

    db.transaction(() => {
      db.prepare(
        `UPDATE customers
         SET customer_status = 'DELETED', deleted_at = ?, deleted_by = ?, delete_reason = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(now, actor, reason, now, ctx.organizationId, customerId);

      // Revoke active Relationship Spaces, opaque tokens, and active device sessions immediately
      try {
        const spaces = db
          .prepare(`SELECT id FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ? AND status <> 'REVOKED'`)
          .all(ctx.organizationId, customerId) as Array<{ id: string }>;
        for (const sp of spaces) {
          db.prepare(
            `UPDATE customer_relationship_spaces SET status = 'REVOKED', updated_at = ?
             WHERE organization_id = ? AND id = ?`
          ).run(now, ctx.organizationId, sp.id);
          try {
            db.prepare(
              `UPDATE relationship_space_tokens SET status = 'REVOKED', revoked_at = ?
               WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE'`
            ).run(now, ctx.organizationId, sp.id);
          } catch {}
          try {
            db.prepare(
              `INSERT INTO relationship_space_events (id, organization_id, relationship_space_id, customer_id, event_type, actor_type, metadata_json, created_at)
               VALUES (?, ?, ?, ?, 'SPACE_REVOKED', 'STAFF', ?, ?)`
            ).run(
              `rse_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
              ctx.organizationId,
              sp.id,
              customerId,
              JSON.stringify({ reason: 'Customer soft-deleted', deletedBy: actor }),
              now
            );
          } catch {}
        }
      } catch {}

      try {
        db.prepare(
          `UPDATE relationship_space_device_sessions SET status = 'REVOKED', revoked_at = ?, revoke_reason = 'Customer soft-deleted', updated_at = ?
           WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`
        ).run(now, now, ctx.organizationId, customerId);
      } catch {}

      // Deactivate push subscriptions & FCM tokens so deleted customers never receive notifications
      try {
        db.prepare(
          `UPDATE customer_web_push_subscriptions SET status = 'OPTED_OUT', updated_at = ?
           WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`
        ).run(now, ctx.organizationId, customerId);
      } catch {}
      try {
        db.prepare(
          `UPDATE customer_fcm_tokens SET status = 'REVOKED', updated_at = ?
           WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`
        ).run(now, ctx.organizationId, customerId);
      } catch {}

      // Cancel any pending outbound messages and pending distribution items so deleted customers never receive campaigns
      try {
        db.prepare(
          `UPDATE comm_outbox_messages SET status = 'CANCELLED', error_message = 'Customer deleted', updated_at = ?
           WHERE organization_id = ? AND customer_id = ? AND status IN ('PENDING', 'RETRY_WAIT', 'RETRY_SCHEDULED')`
        ).run(now, ctx.organizationId, customerId);
      } catch {}
      try {
        db.prepare(
          `UPDATE comm_distribution_items SET status = 'CANCELLED', error_message = 'Customer deleted', updated_at = ?
           WHERE organization_id = ? AND customer_id = ? AND status IN ('ELIGIBLE', 'QUEUED', 'MANUAL_COMPOSER_OPENED', 'RETRYING')`
        ).run(now, ctx.organizationId, customerId);
      } catch {}

      logSqliteCustomerActivity(db, {
        organizationId: ctx.organizationId,
        customerId,
        activityType: 'CUSTOMER_DELETED',
        title: `Customer soft-deleted (${reason})`,
        details: { deletionType: 'SOFT_DELETE', reason, previousStatus: existing.customer_status, relationshipSpaceRevoked: true, pushSubscriptionsDeactivated: true },
        performedBy: actor,
        occurredAt: now,
      });

      recordSqliteCustomerAudit(db, ctx, {
        entityId: customerId,
        action: 'DELETE_CUSTOMER_SOFT',
        oldValues: { customerName: existing.customer_name, customerStatus: existing.customer_status },
        newValues: { customerStatus: 'DELETED', deletedAt: now, reason, relationshipSpaceRevoked: true },
      });
    })();

    return {
      deleted: true,
      mode: 'SOFT_DELETE' as const,
      customerId,
      customerName: expectedName,
      deletedAt: now,
      relationshipSpaceRevoked: true,
    };
  },

  async restoreDeletedCustomer(ctx: ScopeContext, customerId: string) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = ctx.source === 'staff' ? ctx.userId : 'system';
    const actorUuid = isValidUuid(actor) ? actor : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const exRes = await db.query<any>(
          `SELECT * FROM customers WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, customerId]
        );
        const existing = exRes.rows[0];
        if (!existing) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
        if (String(existing.customer_status || '').toUpperCase() !== 'DELETED' && !existing.deleted_at) {
          throw new TenantDomainError(400, 'CUSTOMER_NOT_DELETED', 'Customer is not soft-deleted.');
        }

        const updated = await db.query<any>(
          `UPDATE customers
           SET customer_status = 'ACTIVE', deleted_at = NULL, deleted_by = NULL, delete_reason = NULL, updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND id = $3
           RETURNING *`,
          [now, ctx.organizationId, customerId]
        );

        try {
          await db.query(`SAVEPOINT sp_rc_act`);
          await db.query(
            `INSERT INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, performed_by, occurred_at, created_at
             ) VALUES ($1, $2::uuid, $3, 'CUSTOMER_RESTORED', 'Soft-deleted customer restored to Active status', $4::jsonb, 'STAFF_CRM', $5::uuid, $6::timestamptz, $6::timestamptz)`,
            [
              `act_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              customerId,
              JSON.stringify({ restoredBy: actor, note: 'Relationship Space remains revoked until explicitly re-issued.' }),
              actorUuid,
              now,
            ]
          );
          await db.query(`RELEASE SAVEPOINT sp_rc_act`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_rc_act`); } catch {}
        }

        try {
          await db.query(`SAVEPOINT sp_rc_aud`);
          await db.query(
            `INSERT INTO audit_logs (
               id, organization_id, project_id, entity_type, entity_id, action, performed_by, old_values, new_values, created_at
             ) VALUES ($1, $2::uuid, NULL, 'customer', $3, 'RESTORE_CUSTOMER', $4, $5::jsonb, $6::jsonb, $7::timestamptz)`,
            [
              `aud_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              customerId,
              actor,
              JSON.stringify({ customerStatus: 'DELETED', deletedAt: existing.deleted_at }),
              JSON.stringify({ customerStatus: 'ACTIVE', restoredAt: now }),
              now,
            ]
          );
          await db.query(`RELEASE SAVEPOINT sp_rc_aud`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_rc_aud`); } catch {}
        }

        return updated.rows[0];
      });
    }

    const db = getDb();
    const existing = db
      .prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, customerId) as any;
    if (!existing) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
    if (String(existing.customer_status || '').toUpperCase() !== 'DELETED' && !existing.deleted_at) {
      throw new TenantDomainError(400, 'CUSTOMER_NOT_DELETED', 'Customer is not soft-deleted.');
    }

    db.transaction(() => {
      db.prepare(
        `UPDATE customers
         SET customer_status = 'ACTIVE', deleted_at = NULL, deleted_by = NULL, delete_reason = NULL, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(now, ctx.organizationId, customerId);

      logSqliteCustomerActivity(db, {
        organizationId: ctx.organizationId,
        customerId,
        activityType: 'CUSTOMER_RESTORED',
        title: 'Soft-deleted customer restored to Active status',
        details: { restoredBy: actor, note: 'Relationship Space remains revoked until explicitly re-issued.' },
        performedBy: actor,
        occurredAt: now,
      });

      recordSqliteCustomerAudit(db, ctx, {
        entityId: customerId,
        action: 'RESTORE_CUSTOMER',
        oldValues: { customerStatus: 'DELETED', deletedAt: existing.deleted_at },
        newValues: { customerStatus: 'ACTIVE', restoredAt: now },
      });
    })();

    return db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId);
  },

  async permanentlyDeleteCustomer(
    ctx: ScopeContext,
    customerId: string,
    opts: { confirmName?: string; skipConfirmCheck?: boolean; reason?: string | null }
  ) {
    assertStaffContext(ctx);
    const isAdmin = ctx.source === 'staff' && (ctx.roleKeys.includes('OWNER') || ctx.roleKeys.includes('ADMIN'));
    if (!isAdmin) {
      throw new TenantDomainError(403, 'ADMIN_REQUIRED', 'Permanent customer deletion is restricted to Organization Owners and Admins.');
    }
    const impact = await this.getDeletionImpact(ctx, customerId);
    if (!opts.skipConfirmCheck) {
      const providedName = String(opts.confirmName || '').trim();
      if (!providedName || providedName.toLowerCase() !== impact.customerName.trim().toLowerCase()) {
        throw new TenantDomainError(400, 'CONFIRMATION_NAME_MISMATCH', 'Please type the exact customer name to confirm permanent deletion.');
      }
    }
    if (!impact.permanentDeleteAllowed) {
      throw new TenantDomainError(
        409,
        'LEGAL_RETENTION_BLOCKED',
        impact.permanentDeleteBlockedReason || 'Permanent deletion is blocked by retention policy.'
      );
    }

    const now = new Date().toISOString();
    const actor = ctx.source === 'staff' ? ctx.userId : 'system';
    const reason = String(opts.reason || 'Permanent admin deletion').trim().slice(0, 500);

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const safePgDel = async (sp: string, sql: string, params: unknown[]) => {
          try {
            await db.query(`SAVEPOINT ${sp}`);
            await db.query(sql, params);
            await db.query(`RELEASE SAVEPOINT ${sp}`);
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
          }
        };

        await safePgDel('sp_pd_rsds', `DELETE FROM relationship_space_device_sessions WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_rse', `DELETE FROM relationship_space_events WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_crs', `DELETE FROM customer_relationship_spaces WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_push', `DELETE FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_fcm', `DELETE FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_npref', `DELETE FROM customer_notification_preferences WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_cons', `DELETE FROM customer_comm_consents WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_cpref', `DELETE FROM customer_preferences WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_alias', `DELETE FROM customer_aliases WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_fup', `DELETE FROM customer_followups WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_ct', `DELETE FROM customer_contacts WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_cdi', `DELETE FROM comm_distribution_items WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await safePgDel('sp_pd_notif', `DELETE FROM viyaan_notifications WHERE organization_id = $1::uuid AND customer_id = $2`, [ctx.organizationId, customerId]);
        await db.query(`DELETE FROM customers WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, customerId]);

        await safePgDel(
          'sp_pd_aud',
          `INSERT INTO audit_logs (
             id, organization_id, project_id, entity_type, entity_id, action, performed_by, old_values, new_values, created_at
           ) VALUES ($1, $2::uuid, NULL, 'customer', $3, 'DELETE_CUSTOMER_PERMANENT', $4, $5::jsonb, $6::jsonb, $7::timestamptz)`,
          [
            `aud_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            customerId,
            actor,
            JSON.stringify({ customerId, customerName: impact.customerName, dependencies: impact.dependencies }),
            JSON.stringify({ permanentlyDeletedAt: now, reason }),
            now,
          ]
        );

        return {
          deleted: true,
          mode: 'PERMANENT_DELETE' as const,
          customerId,
          customerName: impact.customerName,
          deletedAt: now,
        };
      });
    }

    const db = getDb();
    db.transaction(() => {
      // Preserve immutable audit_logs; remove non-financial personal profile/access records safely
      const safeDelete = (sql: string, ...args: unknown[]) => {
        try {
          db.prepare(sql).run(...args);
        } catch {}
      };
      safeDelete(`DELETE FROM relationship_space_device_sessions WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM relationship_space_events WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_web_push_subscriptions WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_fcm_tokens WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_notification_preferences WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_preferences WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_aliases WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_segment_members WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_followups WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customer_contacts WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM comm_distribution_items WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM viyaan_notifications WHERE organization_id = ? AND customer_id = ?`, ctx.organizationId, customerId);
      safeDelete(`DELETE FROM customers WHERE organization_id = ? AND id = ?`, ctx.organizationId, customerId);

      recordSqliteCustomerAudit(db, ctx, {
        entityId: customerId,
        action: 'DELETE_CUSTOMER_PERMANENT',
        oldValues: { customerId, customerName: impact.customerName, dependencies: impact.dependencies },
        newValues: { permanentlyDeletedAt: now, reason },
      });
    })();

    return {
      deleted: true,
      mode: 'PERMANENT_DELETE' as const,
      customerId,
      customerName: impact.customerName,
      deletedAt: now,
    };
  },

  async updateCustomer(
    ctx: ScopeContext,
    customerId: string,
    updates: {
      customerName?: string;
      address?: string | null;
      city?: string | null;
      state?: string | null;
      country?: string | null;
      customerStatus?: 'ACTIVE' | 'PROSPECT' | 'INACTIVE' | 'ARCHIVED';
      verificationStatus?: 'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED';
      notes?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const cleanName = updates.customerName !== undefined ? updates.customerName.trim() : undefined;
    const nameParts = cleanName ? cleanName.split(/\s+/) : null;
    const nextFirstName = nameParts ? (nameParts[0] || null) : undefined;
    const nextLastName = nameParts ? (nameParts.length > 1 ? nameParts.slice(1).join(' ') : null) : undefined;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE customers
           SET customer_name = COALESCE($3, customer_name),
               first_name = CASE WHEN $4::boolean THEN $5 ELSE first_name END,
               last_name = CASE WHEN $4::boolean THEN $6 ELSE last_name END,
               address = CASE WHEN $7::boolean THEN $8 ELSE address END,
               city = CASE WHEN $9::boolean THEN $10 ELSE city END,
               state = CASE WHEN $11::boolean THEN $12 ELSE state END,
               country = CASE WHEN $13::boolean THEN $14 ELSE country END,
               customer_status = COALESCE($15, customer_status),
               verification_status = COALESCE($16, verification_status),
               notes = CASE WHEN $17::boolean THEN $18 ELSE notes END,
               updated_at = now()
           WHERE organization_id = $1 AND id = $2
           RETURNING *`,
          [
            ctx.organizationId,
            customerId,
            cleanName ?? null,
            cleanName !== undefined,
            nextFirstName ?? null,
            nextLastName ?? null,
            updates.address !== undefined,
            updates.address ?? null,
            updates.city !== undefined,
            updates.city ?? null,
            updates.state !== undefined,
            updates.state ?? null,
            updates.country !== undefined,
            updates.country ?? null,
            updates.customerStatus ?? null,
            updates.verificationStatus ?? null,
            updates.notes !== undefined,
            updates.notes ?? null,
          ]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
        // A manual edit must remain distinguishable from import-owned data so
        // later import cleanup preserves this customer instead of treating it
        // as an untouched disposable import row.
        await db.query(
          `INSERT INTO source_provenance (
             id, organization_id, entity_type, entity_id, source_filename,
             manual_corrections, verification_status, created_at
           ) VALUES ($1, $2, 'CUSTOMER', $3, 'MANUAL_CRM_EDIT', $4::jsonb, $5, now())`,
          [
            `prov_manual_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            ctx.organizationId,
            customerId,
            JSON.stringify({ fields: Object.keys(updates).sort() }),
            res.rows[0].verification_status || 'UNVERIFIED',
          ]
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const existing = db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId) as any;
    if (!existing) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');

    db.prepare(
      `UPDATE customers
       SET customer_name = ?, first_name = ?, last_name = ?, address = ?, city = ?, state = ?, country = ?,
           customer_status = ?, verification_status = ?, notes = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(
      cleanName ?? existing.customer_name,
      cleanName !== undefined ? (nextFirstName ?? null) : existing.first_name,
      cleanName !== undefined ? (nextLastName ?? null) : existing.last_name,
      updates.address !== undefined ? updates.address : existing.address,
      updates.city !== undefined ? updates.city : existing.city,
      updates.state !== undefined ? updates.state : existing.state,
      updates.country !== undefined ? updates.country : existing.country,
      updates.customerStatus ?? existing.customer_status,
      updates.verificationStatus ?? existing.verification_status,
      updates.notes !== undefined ? updates.notes : existing.notes,
      now,
      ctx.organizationId,
      customerId
    );
    db.prepare(
      `INSERT INTO source_provenance (
         id, organization_id, entity_type, entity_id, source_filename,
         manual_corrections, verification_status, created_at
       ) VALUES (?, ?, 'CUSTOMER', ?, 'MANUAL_CRM_EDIT', ?, ?, ?)`
    ).run(
      `prov_manual_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      ctx.organizationId,
      customerId,
      JSON.stringify({ fields: Object.keys(updates).sort() }),
      existing.verification_status || 'UNVERIFIED',
      now
    );

    const actor = ctx.source === 'staff' ? ctx.userId : 'system';
    if (updates.customerStatus === 'ARCHIVED' && existing.customer_status !== 'ARCHIVED') {
      logSqliteCustomerActivity(db, {
        organizationId: ctx.organizationId,
        customerId,
        activityType: 'CUSTOMER_ARCHIVED',
        title: 'Customer archived (records preserved)',
        details: { previousStatus: existing.customer_status, newStatus: 'ARCHIVED' },
        performedBy: actor,
        occurredAt: now,
      });
      recordSqliteCustomerAudit(db, ctx, {
        entityId: customerId,
        action: 'ARCHIVE_CUSTOMER',
        oldValues: { customerStatus: existing.customer_status },
        newValues: { customerStatus: 'ARCHIVED' },
      });
    } else if (updates.customerStatus === 'ACTIVE' && existing.customer_status === 'ARCHIVED') {
      logSqliteCustomerActivity(db, {
        organizationId: ctx.organizationId,
        customerId,
        activityType: 'CUSTOMER_RESTORED',
        title: 'Customer restored from Archive to Active',
        details: { previousStatus: 'ARCHIVED', newStatus: 'ACTIVE' },
        performedBy: actor,
        occurredAt: now,
      });
    } else {
      logSqliteCustomerActivity(db, {
        organizationId: ctx.organizationId,
        customerId,
        activityType: 'CUSTOMER_PROFILE_UPDATED',
        title: `Customer profile updated (${Object.keys(updates).join(', ')})`,
        details: { fields: Object.keys(updates).sort() },
        performedBy: actor,
        occurredAt: now,
      });
    }
    return db.prepare(`SELECT * FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, customerId) as any;
  },

  async listPurchases(
    ctx: ScopeContext,
    filters: { customerId?: string; projectId?: string; search?: string; includeArchived?: boolean; limit?: number; offset?: number } = {}
  ) {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(200, filters.limit || 50));
    const offset = Math.max(0, filters.offset || 0);
    const cleanSearch = filters.search ? `%${filters.search.trim().toLowerCase()}%` : null;

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['cp.organization_id = $1'];
        if (!filters.includeArchived) {
          clauses.push('cp.deleted_at IS NULL', 'cp.archived_at IS NULL');
        }
        const params: unknown[] = [ctx.organizationId];
        if (filters.customerId) { params.push(filters.customerId); clauses.push(`cp.customer_id = $${params.length}`); }
        if (filters.projectId) { params.push(filters.projectId); clauses.push(`cp.project_id = $${params.length}`); }
        if (cleanSearch) {
          params.push(cleanSearch);
          clauses.push(
            `(LOWER(COALESCE(c.customer_name,'')) LIKE $${params.length} OR LOWER(COALESCE(p.name, cp.project_name_raw, '')) LIKE $${params.length} OR LOWER(COALESCE(cp.purchase_reference,'')) LIKE $${params.length} OR LOWER(COALESCE(pr.property_number, cp.property_number_raw, '')) LIKE $${params.length})`
          );
        }
        params.push(limit, offset);
        const res = await db.query<any>(
          `SELECT cp.*, c.customer_name, p.name AS project_name, pr.property_number
           FROM customer_purchases cp
           JOIN customers c ON c.organization_id = cp.organization_id AND c.id = cp.customer_id
           LEFT JOIN projects p ON p.organization_id = cp.organization_id AND p.id = cp.project_id
           LEFT JOIN properties pr ON pr.organization_id = cp.organization_id AND pr.id = cp.property_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY cp.purchase_date DESC NULLS LAST, cp.created_at DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['cp.organization_id = ?'];
    if (!filters.includeArchived) {
      clauses.push('cp.deleted_at IS NULL', 'cp.archived_at IS NULL');
    }
    const params: unknown[] = [ctx.organizationId];
    if (filters.customerId) { clauses.push('cp.customer_id = ?'); params.push(filters.customerId); }
    if (filters.projectId) { clauses.push('cp.project_id = ?'); params.push(filters.projectId); }
    if (cleanSearch) {
      clauses.push(
        `(LOWER(COALESCE(c.customer_name,'')) LIKE ? OR LOWER(COALESCE(p.name, cp.project_name_raw, '')) LIKE ? OR LOWER(COALESCE(cp.purchase_reference,'')) LIKE ? OR LOWER(COALESCE(pr.property_number, cp.property_number_raw, '')) LIKE ?)`
      );
      params.push(cleanSearch, cleanSearch, cleanSearch, cleanSearch);
    }
    params.push(limit, offset);
    return db
      .prepare(
        `SELECT cp.*, c.customer_name, p.name AS project_name, pr.property_number
         FROM customer_purchases cp
         JOIN customers c ON c.id = cp.customer_id
         LEFT JOIN projects p ON p.id = cp.project_id
         LEFT JOIN properties pr ON pr.id = cp.property_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY cp.purchase_date DESC, cp.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params);
  },

  async getPurchaseLedgerSummary(
    ctx: ScopeContext,
    filters: { customerId?: string; projectId?: string; search?: string } = {}
  ): Promise<{ totalCount: number; totalAmount: number; verifiedCount: number; archivedCount: number }> {
    assertStaffContext(ctx);
    const cleanSearch = filters.search ? `%${filters.search.trim().toLowerCase()}%` : null;
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['cp.organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.customerId) { params.push(filters.customerId); clauses.push(`cp.customer_id = $${params.length}`); }
        if (filters.projectId) { params.push(filters.projectId); clauses.push(`cp.project_id = $${params.length}`); }
        if (cleanSearch) {
          params.push(cleanSearch);
          clauses.push(
            `(LOWER(COALESCE(c.customer_name,'')) LIKE $${params.length} OR LOWER(COALESCE(p.name, cp.project_name_raw, '')) LIKE $${params.length} OR LOWER(COALESCE(cp.purchase_reference,'')) LIKE $${params.length})`
          );
        }
        const r = await db.query<any>(
          `SELECT
             COUNT(*) FILTER (WHERE cp.deleted_at IS NULL AND cp.archived_at IS NULL)::int AS total_count,
             COALESCE(SUM(cp.amount) FILTER (WHERE cp.deleted_at IS NULL AND cp.archived_at IS NULL), 0)::float8 AS total_amount,
             COUNT(*) FILTER (WHERE cp.deleted_at IS NULL AND cp.archived_at IS NULL AND cp.verification_status = 'VERIFIED')::int AS verified_count,
             COUNT(*) FILTER (WHERE cp.deleted_at IS NOT NULL OR cp.archived_at IS NOT NULL)::int AS archived_count
           FROM customer_purchases cp
           JOIN customers c ON c.organization_id = cp.organization_id AND c.id = cp.customer_id
           LEFT JOIN projects p ON p.organization_id = cp.organization_id AND p.id = cp.project_id
           WHERE ${clauses.join(' AND ')}`,
          params
        );
        const row = r.rows[0] || {};
        return {
          totalCount: Number(row.total_count || 0),
          totalAmount: Number(row.total_amount || 0),
          verifiedCount: Number(row.verified_count || 0),
          archivedCount: Number(row.archived_count || 0),
        };
      });
    }
    const db = getDb();
    const clauses = ['cp.organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.customerId) { clauses.push('cp.customer_id = ?'); params.push(filters.customerId); }
    if (filters.projectId) { clauses.push('cp.project_id = ?'); params.push(filters.projectId); }
    if (cleanSearch) {
      clauses.push(
        `(LOWER(COALESCE(c.customer_name,'')) LIKE ? OR LOWER(COALESCE(p.name, cp.project_name_raw, '')) LIKE ? OR LOWER(COALESCE(cp.purchase_reference,'')) LIKE ?)`
      );
      params.push(cleanSearch, cleanSearch, cleanSearch);
    }
    const row = db
      .prepare(
        `SELECT
           SUM(CASE WHEN cp.deleted_at IS NULL AND cp.archived_at IS NULL THEN 1 ELSE 0 END) AS total_count,
           COALESCE(SUM(CASE WHEN cp.deleted_at IS NULL AND cp.archived_at IS NULL THEN COALESCE(cp.amount, 0) ELSE 0 END), 0) AS total_amount,
           SUM(CASE WHEN cp.deleted_at IS NULL AND cp.archived_at IS NULL AND cp.verification_status = 'VERIFIED' THEN 1 ELSE 0 END) AS verified_count,
           SUM(CASE WHEN cp.deleted_at IS NOT NULL OR cp.archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archived_count
         FROM customer_purchases cp
         JOIN customers c ON c.id = cp.customer_id
         LEFT JOIN projects p ON p.id = cp.project_id
         WHERE ${clauses.join(' AND ')}`
      )
      .get(...params) as any;
    return {
      totalCount: Number(row?.total_count || 0),
      totalAmount: Number(row?.total_amount || 0),
      verifiedCount: Number(row?.verified_count || 0),
      archivedCount: Number(row?.archived_count || 0),
    };
  },

  async updatePurchase(
    ctx: ScopeContext,
    purchaseId: string,
    patch: {
      purchaseReference?: string | null;
      projectId?: string | null;
      projectNameRaw?: string | null;
      propertyNumberRaw?: string | null;
      purchaseDate?: string | null;
      amount?: number | null;
      currency?: string;
      transactionStatus?: 'RECORDED' | 'BOOKED' | 'AGREEMENT_SIGNED' | 'COMPLETED' | 'CANCELLED' | 'PENDING' | 'INITIATED' | 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'PROCESSING';
      verificationStatus?: 'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED';
      notes?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const hasDate = patch.purchaseDate !== undefined;
    const parsedDate = hasDate ? parsePurchaseDate(patch.purchaseDate) : null;
    const pgExactDate = parsedDate && parsedDate.precision === 'DAY' ? parsedDate.normalized : null;

    if (isPostgresEnabled()) {
      const updated = await runScopedWrite(ctx, async db => {
        const cur = await db.query<any>(
          `SELECT * FROM customer_purchases WHERE organization_id = $1::uuid AND id = $2 AND deleted_at IS NULL LIMIT 1`,
          [ctx.organizationId, purchaseId]
        );
        if (!cur.rows[0]) {
          throw new TenantDomainError(404, 'PURCHASE_NOT_FOUND', 'Purchase record was not found in this organization.');
        }
        const sets: string[] = ['updated_at = $1::timestamptz'];
        const params: unknown[] = [now];
        const push = (col: string, val: unknown, cast = '') => {
          params.push(val);
          sets.push(`${col} = $${params.length}${cast}`);
        };
        if (patch.purchaseReference !== undefined) push('purchase_reference', patch.purchaseReference);
        if (patch.projectId !== undefined) push('project_id', patch.projectId);
        if (patch.projectNameRaw !== undefined) push('project_name_raw', patch.projectNameRaw);
        if (patch.propertyNumberRaw !== undefined) push('property_number_raw', patch.propertyNumberRaw);
        if (hasDate && parsedDate) {
          push('purchase_date', pgExactDate, '::date');
          push('purchase_date_raw', parsedDate.raw);
          push('purchase_date_precision', parsedDate.precision);
          push('purchase_year', parsedDate.year);
          push('purchase_month', parsedDate.month);
        }
        if (patch.amount !== undefined) push('amount', patch.amount);
        if (patch.currency !== undefined) push('currency', patch.currency);
        if (patch.transactionStatus !== undefined) push('transaction_status', patch.transactionStatus);
        if (patch.verificationStatus !== undefined) push('verification_status', patch.verificationStatus);
        if (patch.notes !== undefined) push('notes', patch.notes);
        params.push(ctx.organizationId, purchaseId);
        const r = await db.query<any>(
          `UPDATE customer_purchases SET ${sets.join(', ')}
           WHERE organization_id = $${params.length - 1}::uuid AND id = $${params.length}
           RETURNING *`,
          params
        );
        return r.rows[0];
      });
      invalidateBusinessPulseCache(ctx.organizationId);
      return updated;
    }

    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM customer_purchases WHERE organization_id = ? AND id = ? AND deleted_at IS NULL LIMIT 1`)
      .get(ctx.organizationId, purchaseId) as any;
    if (!cur) {
      throw new TenantDomainError(404, 'PURCHASE_NOT_FOUND', 'Purchase record was not found in this organization.');
    }
    const sets: string[] = ['updated_at = ?'];
    const params: unknown[] = [now];
    if (patch.purchaseReference !== undefined) { sets.push('purchase_reference = ?'); params.push(patch.purchaseReference); }
    if (patch.projectId !== undefined) { sets.push('project_id = ?'); params.push(patch.projectId); }
    if (patch.projectNameRaw !== undefined) { sets.push('project_name_raw = ?'); params.push(patch.projectNameRaw); }
    if (patch.propertyNumberRaw !== undefined) { sets.push('property_number_raw = ?'); params.push(patch.propertyNumberRaw); }
    if (hasDate && parsedDate) {
      sets.push('purchase_date = ?', 'purchase_date_raw = ?', 'purchase_date_precision = ?', 'purchase_year = ?', 'purchase_month = ?');
      params.push(parsedDate.normalized, parsedDate.raw, parsedDate.precision, parsedDate.year, parsedDate.month);
    }
    if (patch.amount !== undefined) { sets.push('amount = ?'); params.push(patch.amount); }
    if (patch.currency !== undefined) { sets.push('currency = ?'); params.push(patch.currency); }
    if (patch.transactionStatus !== undefined) { sets.push('transaction_status = ?'); params.push(patch.transactionStatus); }
    if (patch.verificationStatus !== undefined) { sets.push('verification_status = ?'); params.push(patch.verificationStatus); }
    if (patch.notes !== undefined) { sets.push('notes = ?'); params.push(patch.notes); }
    params.push(ctx.organizationId, purchaseId);
    db.prepare(`UPDATE customer_purchases SET ${sets.join(', ')} WHERE organization_id = ? AND id = ?`).run(...params);
    invalidateBusinessPulseCache(ctx.organizationId);
    return db.prepare(`SELECT * FROM customer_purchases WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, purchaseId);
  },

  async deletePurchase(
    ctx: ScopeContext,
    purchaseId: string,
    options: { permanent?: boolean; reason?: string | null } = {}
  ): Promise<{
    purchaseId: string;
    customerId: string;
    mode: 'ARCHIVED_SOFT_DELETE' | 'PERMANENT_DELETE';
    restorable: boolean;
    recoveryWindowDays: number;
    auditLogId: string;
  }> {
    assertStaffContext(ctx);
    const actor = ctx.userId || ctx.membershipId || 'staff';
    const isAdminUser =
      ctx.permissions.includes('org:manage') &&
      (ctx.roleKeys.includes('OWNER') || ctx.roleKeys.includes('ADMIN'));
    if (options.permanent && !isAdminUser) {
      throw new TenantDomainError(403, 'ADMIN_REQUIRED', 'Only organization Owners or Admins can permanently delete purchase records.');
    }
    const now = new Date().toISOString();
    const auditLogId = `dmaud_${crypto.randomUUID().slice(0, 12)}`;

    const isProtectedFinancial = (row: any) => {
      const txStatus = String(row.transaction_status || '').toUpperCase();
      const verStatus = String(row.verification_status || '').toUpperCase();
      return txStatus === 'COMPLETED' || txStatus === 'AGREEMENT_SIGNED' || verStatus === 'VERIFIED';
    };

    if (isPostgresEnabled()) {
      const res = await runScopedWrite(ctx, async db => {
        const cur = await db.query<any>(
          `SELECT * FROM customer_purchases WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, purchaseId]
        );
        const row = cur.rows[0];
        if (!row) {
          throw new TenantDomainError(404, 'PURCHASE_NOT_FOUND', 'Purchase record was not found in this organization.');
        }
        let recoveryWindowDays = 30;
        let protectFinancial = true;
        try {
          await db.query(`SAVEPOINT sp_purch_del_pol`);
          const polR = await db.query<any>(
            `SELECT recovery_window_days, protect_financial_records FROM organization_data_retention_policies WHERE organization_id = $1::uuid LIMIT 1`,
            [ctx.organizationId]
          );
          if (polR.rows[0]) {
            recoveryWindowDays = Number(polR.rows[0].recovery_window_days || 30);
            protectFinancial = Boolean(polR.rows[0].protect_financial_records);
          }
          await db.query(`RELEASE SAVEPOINT sp_purch_del_pol`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_purch_del_pol`); } catch {}
        }

        if (options.permanent && protectFinancial && isProtectedFinancial(row)) {
          throw new TenantDomainError(
            409,
            'FINANCIAL_RECORD_PROTECTED',
            'This verified/contractual purchase record is protected by financial retention policy and cannot be permanently deleted. Archive or soft-delete it instead.'
          );
        }

        const mode: 'ARCHIVED_SOFT_DELETE' | 'PERMANENT_DELETE' = options.permanent ? 'PERMANENT_DELETE' : 'ARCHIVED_SOFT_DELETE';
        const recoveryExpiresAt = mode === 'ARCHIVED_SOFT_DELETE' ? new Date(Date.now() + recoveryWindowDays * 86_400_000).toISOString() : null;

        if (mode === 'PERMANENT_DELETE') {
          await db.query(`DELETE FROM customer_purchases WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, purchaseId]);
        } else {
          await db.query(
            `UPDATE customer_purchases
             SET deleted_at = $1::timestamptz, deleted_by = $2, archived_at = COALESCE(archived_at, $1::timestamptz), updated_at = $1::timestamptz
             WHERE organization_id = $3::uuid AND id = $4`,
            [now, actor, ctx.organizationId, purchaseId]
          );
        }

        try {
          await db.query(`SAVEPOINT sp_purch_del_aud`);
          await db.query(
            `INSERT INTO data_deletion_audit_logs (
               id, organization_id, operation_type, category, action_mode,
               affected_count, related_affected_count, files_affected_count,
               restorable, recovery_expires_at, actor_user_id, reason, filter_summary, metadata_json, created_at
             ) VALUES ($1, $2::uuid, $3, 'purchase_history', $4, 1, 0, 0, $5, $6::timestamptz, $7, $8, $9, $10::jsonb, $11::timestamptz)`,
            [
              auditLogId,
              ctx.organizationId,
              mode === 'PERMANENT_DELETE' ? 'PERMANENT_DELETE' : 'DELETE_ONE',
              mode === 'PERMANENT_DELETE' ? 'PERMANENT_DELETE' : 'SOFT_DELETE',
              mode === 'ARCHIVED_SOFT_DELETE',
              recoveryExpiresAt,
              actor,
              options.reason || null,
              `purchaseId=${purchaseId}`,
              JSON.stringify({ purchaseId, customerId: row.customer_id, amount: row.amount, transactionStatus: row.transaction_status }),
              now,
            ]
          );
          await db.query(`RELEASE SAVEPOINT sp_purch_del_aud`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_purch_del_aud`); } catch {}
        }

        return {
          purchaseId,
          customerId: String(row.customer_id),
          mode,
          restorable: mode === 'ARCHIVED_SOFT_DELETE',
          recoveryWindowDays,
          auditLogId,
        };
      });
      invalidateBusinessPulseCache(ctx.organizationId);
      return res;
    }

    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM customer_purchases WHERE organization_id = ? AND id = ? LIMIT 1`)
      .get(ctx.organizationId, purchaseId) as any;
    if (!row) {
      throw new TenantDomainError(404, 'PURCHASE_NOT_FOUND', 'Purchase record was not found in this organization.');
    }
    let recoveryWindowDays = 30;
    let protectFinancial = true;
    try {
      const pol = db
        .prepare(`SELECT recovery_window_days, protect_financial_records FROM organization_data_retention_policies WHERE organization_id = ? LIMIT 1`)
        .get(ctx.organizationId) as any;
      if (pol) {
        recoveryWindowDays = Number(pol.recovery_window_days || 30);
        protectFinancial = Boolean(pol.protect_financial_records);
      }
    } catch {}

    if (options.permanent && protectFinancial && isProtectedFinancial(row)) {
      throw new TenantDomainError(
        409,
        'FINANCIAL_RECORD_PROTECTED',
        'This verified/contractual purchase record is protected by financial retention policy and cannot be permanently deleted. Archive or soft-delete it instead.'
      );
    }

    const mode: 'ARCHIVED_SOFT_DELETE' | 'PERMANENT_DELETE' = options.permanent ? 'PERMANENT_DELETE' : 'ARCHIVED_SOFT_DELETE';
    const recoveryExpiresAt = mode === 'ARCHIVED_SOFT_DELETE' ? new Date(Date.now() + recoveryWindowDays * 86_400_000).toISOString() : null;

    db.transaction(() => {
      if (mode === 'PERMANENT_DELETE') {
        db.prepare(`DELETE FROM customer_purchases WHERE organization_id = ? AND id = ?`).run(ctx.organizationId, purchaseId);
      } else {
        db.prepare(
          `UPDATE customer_purchases
           SET deleted_at = ?, deleted_by = ?, archived_at = COALESCE(archived_at, ?), updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(now, actor, now, now, ctx.organizationId, purchaseId);
      }
      try {
        db.prepare(
          `INSERT INTO data_deletion_audit_logs (
             id, organization_id, operation_type, category, action_mode,
             affected_count, related_affected_count, files_affected_count,
             restorable, recovery_expires_at, actor_user_id, reason, filter_summary, metadata_json, created_at
           ) VALUES (?, ?, ?, 'purchase_history', ?, 1, 0, 0, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          auditLogId,
          ctx.organizationId,
          mode === 'PERMANENT_DELETE' ? 'PERMANENT_DELETE' : 'DELETE_ONE',
          mode === 'PERMANENT_DELETE' ? 'PERMANENT_DELETE' : 'SOFT_DELETE',
          mode === 'ARCHIVED_SOFT_DELETE' ? 1 : 0,
          recoveryExpiresAt,
          actor,
          options.reason || null,
          `purchaseId=${purchaseId}`,
          JSON.stringify({ purchaseId, customerId: row.customer_id, amount: row.amount, transactionStatus: row.transaction_status }),
          now
        );
      } catch {}
    })();

    invalidateBusinessPulseCache(ctx.organizationId);
    return {
      purchaseId,
      customerId: String(row.customer_id),
      mode,
      restorable: mode === 'ARCHIVED_SOFT_DELETE',
      recoveryWindowDays,
      auditLogId,
    };
  },

  async previewClearPurchases(
    ctx: ScopeContext,
    options: { customerId?: string | null; permanent?: boolean } = {}
  ): Promise<{
    scope: 'CUSTOMER' | 'ORGANIZATION';
    customerId: string | null;
    totalMatched: number;
    eligibleCount: number;
    protectedFinancialCount: number;
    totalAmount: number;
    customersAffectedCount: number;
    restorable: boolean;
    recoveryWindowDays: number;
    confirmationPhrase: string | null;
    zeroCustomerImpactNote: string;
    warnings: string[];
  }> {
    assertStaffContext(ctx);
    const scope = options.customerId ? 'CUSTOMER' : 'ORGANIZATION';
    let rows: Array<{ id: string; customer_id: string; amount: number | null; transaction_status: string; verification_status: string }> = [];
    let recoveryWindowDays = 30;
    let protectFinancial = true;

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_pc_pol`);
          const polR = await db.query<any>(
            `SELECT recovery_window_days, protect_financial_records FROM organization_data_retention_policies WHERE organization_id = $1::uuid LIMIT 1`,
            [ctx.organizationId]
          );
          if (polR.rows[0]) {
            recoveryWindowDays = Number(polR.rows[0].recovery_window_days || 30);
            protectFinancial = Boolean(polR.rows[0].protect_financial_records);
          }
          await db.query(`RELEASE SAVEPOINT sp_pc_pol`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_pc_pol`); } catch {}
        }
        const params: unknown[] = [ctx.organizationId];
        const where = ['organization_id = $1::uuid', 'deleted_at IS NULL', 'archived_at IS NULL'];
        if (options.customerId) {
          params.push(options.customerId);
          where.push(`customer_id = $${params.length}`);
        }
        const r = await db.query<any>(
          `SELECT id, customer_id, amount, transaction_status, verification_status FROM customer_purchases WHERE ${where.join(' AND ')}`,
          params
        );
        rows = r.rows;
      });
    } else {
      const db = getDb();
      try {
        const pol = db
          .prepare(`SELECT recovery_window_days, protect_financial_records FROM organization_data_retention_policies WHERE organization_id = ? LIMIT 1`)
          .get(ctx.organizationId) as any;
        if (pol) {
          recoveryWindowDays = Number(pol.recovery_window_days || 30);
          protectFinancial = Boolean(pol.protect_financial_records);
        }
      } catch {}
      const params: unknown[] = [ctx.organizationId];
      const where = ['organization_id = ?', 'deleted_at IS NULL', 'archived_at IS NULL'];
      if (options.customerId) {
        where.push('customer_id = ?');
        params.push(options.customerId);
      }
      rows = db
        .prepare(`SELECT id, customer_id, amount, transaction_status, verification_status FROM customer_purchases WHERE ${where.join(' AND ')}`)
        .all(...params) as any[];
    }

    const isProtected = (r: { transaction_status: string; verification_status: string }) => {
      const tx = String(r.transaction_status || '').toUpperCase();
      const vs = String(r.verification_status || '').toUpperCase();
      return tx === 'COMPLETED' || tx === 'AGREEMENT_SIGNED' || vs === 'VERIFIED';
    };

    const protectedFinancialCount = protectFinancial ? rows.filter(isProtected).length : 0;
    const eligibleCount = options.permanent ? rows.length - protectedFinancialCount : rows.length;
    const totalAmount = rows.reduce((sum, r) => sum + Number(r.amount || 0), 0);
    const customersAffectedCount = new Set(rows.map(r => r.customer_id)).size;
    const warnings: string[] = [];
    if (protectedFinancialCount > 0) {
      warnings.push(
        options.permanent
          ? `${protectedFinancialCount} verified or contractual purchase record(s) are protected by financial retention rules and will be archived/retained rather than permanently erased.`
          : `${protectedFinancialCount} verified or contractual purchase record(s) will be safely archived (recoverable for ${recoveryWindowDays} days) to satisfy financial retention safeguards.`
      );
    }
    const confirmationPhrase = scope === 'ORGANIZATION' ? (options.permanent ? 'PERMANENTLY DELETE' : 'CLEAR PURCHASE HISTORY') : null;

    return {
      scope,
      customerId: options.customerId || null,
      totalMatched: rows.length,
      eligibleCount,
      protectedFinancialCount,
      totalAmount,
      customersAffectedCount,
      restorable: !options.permanent,
      recoveryWindowDays,
      confirmationPhrase,
      zeroCustomerImpactNote: 'Customer profiles, projects, bookings, and communication history will NOT be deleted.',
      warnings,
    };
  },

  async clearPurchases(
    ctx: ScopeContext,
    options: {
      customerId?: string | null;
      permanent?: boolean;
      confirmPermanent?: boolean;
      confirmationPhrase?: string | null;
      reason?: string | null;
      idempotencyKey?: string | null;
    } = {}
  ): Promise<{
    scope: 'CUSTOMER' | 'ORGANIZATION';
    customerId: string | null;
    clearedCount: number;
    archivedForComplianceCount: number;
    restorable: boolean;
    recoveryWindowDays: number;
    jobId: string;
    auditLogId: string;
  }> {
    assertStaffContext(ctx);
    const scope = options.customerId ? 'CUSTOMER' : 'ORGANIZATION';
    const actor = ctx.userId || ctx.membershipId || 'staff';
    const isAdminUser =
      ctx.permissions.includes('org:manage') &&
      (ctx.roleKeys.includes('OWNER') || ctx.roleKeys.includes('ADMIN'));

    if ((scope === 'ORGANIZATION' || options.permanent) && !isAdminUser) {
      throw new TenantDomainError(
        403,
        'ADMIN_REQUIRED',
        'Only organization Owners or Admins can clear organization-wide purchase history or permanently delete purchase records.'
      );
    }

    if (scope === 'ORGANIZATION') {
      const expected = options.permanent ? 'PERMANENTLY DELETE' : 'CLEAR PURCHASE HISTORY';
      const provided = String(options.confirmationPhrase || '').trim().toUpperCase();
      if (provided !== expected && provided !== 'CLEAR PURCHASE HISTORY') {
        throw new TenantDomainError(
          400,
          'CONFIRMATION_PHRASE_MISMATCH',
          `Please type "${expected}" to confirm clearing organization purchase history.`
        );
      }
      if (options.permanent && !options.confirmPermanent) {
        throw new TenantDomainError(400, 'EXPLICIT_CONFIRMATION_REQUIRED', 'Explicit permanent confirmation is required.');
      }
    }

    const preview = await this.previewClearPurchases(ctx, { customerId: options.customerId, permanent: options.permanent });
    const now = new Date().toISOString();
    const jobId = `dmjob_${crypto.randomUUID().slice(0, 12)}`;
    const auditLogId = `dmaud_${crypto.randomUUID().slice(0, 12)}`;
    const recoveryExpiresAt = !options.permanent
      ? new Date(Date.now() + preview.recoveryWindowDays * 86_400_000).toISOString()
      : null;

    let clearedCount = 0;
    let archivedForComplianceCount = 0;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        if (options.customerId) {
          const exists = await db.query(
            `SELECT 1 FROM customers WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, options.customerId]
          );
          if (!exists.rows[0]) {
            throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
          }
        }
        const whereBase = options.customerId
          ? `organization_id = $1::uuid AND customer_id = $2 AND deleted_at IS NULL AND archived_at IS NULL`
          : `organization_id = $1::uuid AND deleted_at IS NULL AND archived_at IS NULL`;
        const baseParams = options.customerId ? [ctx.organizationId, options.customerId] : [ctx.organizationId];

        if (options.permanent) {
          if (preview.protectedFinancialCount > 0) {
            const archRes = await db.query(
              `UPDATE customer_purchases
               SET archived_at = $1::timestamptz, updated_at = $1::timestamptz
               WHERE ${options.customerId ? `organization_id = $2::uuid AND customer_id = $3` : `organization_id = $2::uuid`}
                 AND deleted_at IS NULL AND archived_at IS NULL
                 AND (UPPER(transaction_status) IN ('COMPLETED', 'AGREEMENT_SIGNED') OR UPPER(verification_status) = 'VERIFIED')`,
              options.customerId ? [now, ctx.organizationId, options.customerId] : [now, ctx.organizationId]
            );
            archivedForComplianceCount = archRes.rowCount || 0;
          }
          const delRes = await db.query(
            `DELETE FROM customer_purchases
             WHERE ${whereBase}
               AND NOT (UPPER(transaction_status) IN ('COMPLETED', 'AGREEMENT_SIGNED') OR UPPER(verification_status) = 'VERIFIED')`,
            baseParams
          );
          clearedCount = delRes.rowCount || 0;
        } else {
          const updRes = await db.query(
            `UPDATE customer_purchases
             SET deleted_at = $1::timestamptz, deleted_by = $2, archived_at = COALESCE(archived_at, $1::timestamptz), updated_at = $1::timestamptz
             WHERE ${options.customerId ? `organization_id = $3::uuid AND customer_id = $4` : `organization_id = $3::uuid`}
               AND deleted_at IS NULL AND archived_at IS NULL`,
            options.customerId ? [now, actor, ctx.organizationId, options.customerId] : [now, actor, ctx.organizationId]
          );
          clearedCount = updRes.rowCount || 0;
          archivedForComplianceCount = preview.protectedFinancialCount;
        }

        try {
          await db.query(`SAVEPOINT sp_clr_purch_job`);
          await db.query(
            `INSERT INTO data_management_jobs (
               id, organization_id, operation_type, category, status,
               total_items, processed_items, failed_items, idempotency_key,
               filter_json, summary_json, requested_by, started_at, completed_at, created_at, updated_at
             ) VALUES ($1, $2::uuid, $3, 'purchase_history', 'COMPLETED', $4, $5, 0, $6, $7::jsonb, $8::jsonb, $9, $10::timestamptz, $10::timestamptz, $10::timestamptz, $10::timestamptz)`,
            [
              jobId,
              ctx.organizationId,
              scope === 'ORGANIZATION' ? 'CLEAR_ALL_ELIGIBLE' : 'CLEAR_SECTION',
              preview.totalMatched,
              clearedCount,
              options.idempotencyKey || null,
              JSON.stringify({ customerId: options.customerId || null, permanent: Boolean(options.permanent) }),
              JSON.stringify({ auditLogId, clearedCount, archivedForComplianceCount, restorable: !options.permanent }),
              actor,
              now,
            ]
          );
          await db.query(
            `INSERT INTO data_deletion_audit_logs (
               id, organization_id, job_id, operation_type, category, action_mode,
               affected_count, related_affected_count, files_affected_count,
               restorable, recovery_expires_at, actor_user_id, reason, filter_summary, metadata_json, created_at
             ) VALUES ($1, $2::uuid, $3, $4, 'purchase_history', $5, $6, 0, 0, $7, $8::timestamptz, $9, $10, $11, $12::jsonb, $13::timestamptz)`,
            [
              auditLogId,
              ctx.organizationId,
              jobId,
              scope === 'ORGANIZATION' ? 'CLEAR_ALL_ELIGIBLE' : 'CLEAR_SECTION',
              options.permanent ? 'PERMANENT_DELETE' : 'CLEAR_HISTORY',
              clearedCount,
              !options.permanent,
              recoveryExpiresAt,
              actor,
              options.reason || null,
              options.customerId ? `customerId=${options.customerId}` : 'organization=all_eligible',
              JSON.stringify({ scope, customerId: options.customerId || null, clearedCount, archivedForComplianceCount }),
              now,
            ]
          );
          await db.query(`RELEASE SAVEPOINT sp_clr_purch_job`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_clr_purch_job`); } catch {}
        }
      });
    } else {
      const db = getDb();
      if (options.customerId) {
        const exists = db.prepare(`SELECT 1 FROM customers WHERE organization_id = ? AND id = ? LIMIT 1`).get(ctx.organizationId, options.customerId);
        if (!exists) {
          throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
        }
      }
      db.transaction(() => {
        if (options.permanent) {
          if (preview.protectedFinancialCount > 0) {
            const archInfo = options.customerId
              ? db
                  .prepare(
                    `UPDATE customer_purchases
                     SET archived_at = ?, updated_at = ?
                     WHERE organization_id = ? AND customer_id = ? AND deleted_at IS NULL AND archived_at IS NULL
                       AND (UPPER(transaction_status) IN ('COMPLETED', 'AGREEMENT_SIGNED') OR UPPER(verification_status) = 'VERIFIED')`
                  )
                  .run(now, now, ctx.organizationId, options.customerId)
              : db
                  .prepare(
                    `UPDATE customer_purchases
                     SET archived_at = ?, updated_at = ?
                     WHERE organization_id = ? AND deleted_at IS NULL AND archived_at IS NULL
                       AND (UPPER(transaction_status) IN ('COMPLETED', 'AGREEMENT_SIGNED') OR UPPER(verification_status) = 'VERIFIED')`
                  )
                  .run(now, now, ctx.organizationId);
            archivedForComplianceCount = archInfo.changes;
          }
          const delInfo = options.customerId
            ? db
                .prepare(
                  `DELETE FROM customer_purchases
                   WHERE organization_id = ? AND customer_id = ? AND deleted_at IS NULL AND archived_at IS NULL
                     AND NOT (UPPER(transaction_status) IN ('COMPLETED', 'AGREEMENT_SIGNED') OR UPPER(verification_status) = 'VERIFIED')`
                )
                .run(ctx.organizationId, options.customerId)
            : db
                .prepare(
                  `DELETE FROM customer_purchases
                   WHERE organization_id = ? AND deleted_at IS NULL AND archived_at IS NULL
                     AND NOT (UPPER(transaction_status) IN ('COMPLETED', 'AGREEMENT_SIGNED') OR UPPER(verification_status) = 'VERIFIED')`
                )
                .run(ctx.organizationId);
          clearedCount = delInfo.changes;
        } else {
          const updInfo = options.customerId
            ? db
                .prepare(
                  `UPDATE customer_purchases
                   SET deleted_at = ?, deleted_by = ?, archived_at = COALESCE(archived_at, ?), updated_at = ?
                   WHERE organization_id = ? AND customer_id = ? AND deleted_at IS NULL AND archived_at IS NULL`
                )
                .run(now, actor, now, now, ctx.organizationId, options.customerId)
            : db
                .prepare(
                  `UPDATE customer_purchases
                   SET deleted_at = ?, deleted_by = ?, archived_at = COALESCE(archived_at, ?), updated_at = ?
                   WHERE organization_id = ? AND deleted_at IS NULL AND archived_at IS NULL`
                )
                .run(now, actor, now, now, ctx.organizationId);
          clearedCount = updInfo.changes;
          archivedForComplianceCount = preview.protectedFinancialCount;
        }

        try {
          db.prepare(
            `INSERT INTO data_management_jobs (
               id, organization_id, operation_type, category, status,
               total_items, processed_items, failed_items, idempotency_key,
               filter_json, summary_json, requested_by, started_at, completed_at, created_at, updated_at
             ) VALUES (?, ?, ?, 'purchase_history', 'COMPLETED', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            jobId,
            ctx.organizationId,
            scope === 'ORGANIZATION' ? 'CLEAR_ALL_ELIGIBLE' : 'CLEAR_SECTION',
            preview.totalMatched,
            clearedCount,
            options.idempotencyKey || null,
            JSON.stringify({ customerId: options.customerId || null, permanent: Boolean(options.permanent) }),
            JSON.stringify({ auditLogId, clearedCount, archivedForComplianceCount, restorable: !options.permanent }),
            actor,
            now,
            now,
            now,
            now
          );
          db.prepare(
            `INSERT INTO data_deletion_audit_logs (
               id, organization_id, job_id, operation_type, category, action_mode,
               affected_count, related_affected_count, files_affected_count,
               restorable, recovery_expires_at, actor_user_id, reason, filter_summary, metadata_json, created_at
             ) VALUES (?, ?, ?, ?, 'purchase_history', ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            auditLogId,
            ctx.organizationId,
            jobId,
            scope === 'ORGANIZATION' ? 'CLEAR_ALL_ELIGIBLE' : 'CLEAR_SECTION',
            options.permanent ? 'PERMANENT_DELETE' : 'CLEAR_HISTORY',
            clearedCount,
            !options.permanent ? 1 : 0,
            recoveryExpiresAt,
            actor,
            options.reason || null,
            options.customerId ? `customerId=${options.customerId}` : 'organization=all_eligible',
            JSON.stringify({ scope, customerId: options.customerId || null, clearedCount, archivedForComplianceCount }),
            now
          );
        } catch {}
      })();
    }

    invalidateBusinessPulseCache(ctx.organizationId);
    return {
      scope,
      customerId: options.customerId || null,
      clearedCount,
      archivedForComplianceCount,
      restorable: !options.permanent,
      recoveryWindowDays: preview.recoveryWindowDays,
      jobId,
      auditLogId,
    };
  },

  async createPurchase(
    ctx: ScopeContext,
    input: {
      customerId: string;
      purchaseReference?: string | null;
      projectId?: string | null;
      projectNameRaw?: string | null;
      propertyId?: string | null;
      propertyNumberRaw?: string | null;
      purchaseDate?: string | null;
      amount?: number | null;
      currency?: string;
      transactionStatus?: 'RECORDED' | 'BOOKED' | 'AGREEMENT_SIGNED' | 'COMPLETED' | 'CANCELLED' | 'PENDING';
      notes?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const id = `purch_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const parsedDate = parsePurchaseDate(input.purchaseDate);
    const pgExactDate = parsedDate.precision === 'DAY' ? parsedDate.normalized : null;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const cust = await db.query(`SELECT 1 FROM customers WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, input.customerId]);
        if (!cust.rows[0]) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
        const res = await db.query<any>(
          `INSERT INTO customer_purchases (
             id, organization_id, customer_id, purchase_reference, project_id, project_name_raw,
             property_id, property_number_raw, purchase_date, purchase_date_raw, purchase_date_precision,
             purchase_year, purchase_month, amount, currency,
             transaction_status, verification_status, notes
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $12, $13, $14, $15, $16, 'UNVERIFIED', $17)
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.customerId,
            input.purchaseReference || null,
            input.projectId || null,
            input.projectNameRaw || null,
            input.propertyId || null,
            input.propertyNumberRaw || null,
            pgExactDate,
            parsedDate.raw,
            parsedDate.precision,
            parsedDate.year,
            parsedDate.month,
            input.amount ?? null,
            input.currency || 'INR',
            input.transactionStatus || 'RECORDED',
            input.notes || null,
          ]
        );
        return { ...res.rows[0], dateParse: parsedDate };
      });
    }

    const db = getDb();
    const cust = db.prepare(`SELECT 1 FROM customers WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.customerId);
    if (!cust) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in organization.');
    db.prepare(
      `INSERT INTO customer_purchases (
         id, organization_id, customer_id, purchase_reference, project_id, project_name_raw,
         property_id, property_number_raw, purchase_date, purchase_date_raw, purchase_date_precision,
         purchase_year, purchase_month, amount, currency,
         transaction_status, verification_status, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNVERIFIED', ?, ?, ?)`
    ).run(
      id,
      ctx.organizationId,
      input.customerId,
      input.purchaseReference || null,
      input.projectId || null,
      input.projectNameRaw || null,
      input.propertyId || null,
      input.propertyNumberRaw || null,
      parsedDate.normalized,
      parsedDate.raw,
      parsedDate.precision,
      parsedDate.year,
      parsedDate.month,
      input.amount ?? null,
      input.currency || 'INR',
      input.transactionStatus || 'RECORDED',
      input.notes || null,
      now,
      now
    );
    return {
      id,
      customer_id: input.customerId,
      purchase_date: parsedDate.normalized,
      purchase_date_raw: parsedDate.raw,
      purchase_date_precision: parsedDate.precision,
      purchase_year: parsedDate.year,
      purchase_month: parsedDate.month,
      amount: input.amount ?? null,
      currency: input.currency || 'INR',
      transaction_status: input.transactionStatus || 'RECORDED',
      verification_status: 'UNVERIFIED',
      created_at: now,
      dateParse: parsedDate,
    };
  },

  async getCustomerIntelligenceConfig(ctx: ScopeContext, tx?: DbExecutor): Promise<CustomerIntelligenceConfig> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      const readCfg = async (db: DbExecutor): Promise<CustomerIntelligenceConfig> => {
        const res = tx
          ? await queryOptionalPg(db, 'sp_intel_cfg', `SELECT * FROM org_customer_intelligence_config WHERE organization_id = $1`, [ctx.organizationId])
          : await db
              .query<any>(`SELECT * FROM org_customer_intelligence_config WHERE organization_id = $1`, [ctx.organizationId])
              .catch(() => ({ rows: [] as any[] }));
        const row = res.rows[0];
        if (!row) return { ...DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG };
        const cohorts = parseJsonSafe(row.cohorts_json, DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.cohorts);
        const weights = parseJsonSafe(row.priority_weights_json, DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.priorityWeights);
        return {
          cohorts: Array.isArray(cohorts) && cohorts.length > 0 ? cohorts : DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.cohorts,
          dateBasis: row.date_basis === 'FIRST_PURCHASE' ? 'FIRST_PURCHASE' : 'LATEST_PURCHASE',
          timezone: row.timezone || 'Asia/Kolkata',
          priorityWeights: { ...DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.priorityWeights, ...weights },
        };
      };
      return tx ? readCfg(tx) : runScopedRead(ctx, readCfg);
    }

    const db = getDb();
    try {
      const row = db
        .prepare(`SELECT * FROM org_customer_intelligence_config WHERE organization_id = ?`)
        .get(ctx.organizationId) as any;
      if (!row) return { ...DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG };
      const cohorts = parseJsonSafe(row.cohorts_json, DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.cohorts);
      const weights = parseJsonSafe(row.priority_weights_json, DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.priorityWeights);
      return {
        cohorts: Array.isArray(cohorts) && cohorts.length > 0 ? cohorts : DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.cohorts,
        dateBasis: row.date_basis === 'FIRST_PURCHASE' ? 'FIRST_PURCHASE' : 'LATEST_PURCHASE',
        timezone: row.timezone || 'Asia/Kolkata',
        priorityWeights: { ...DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG.priorityWeights, ...weights },
      };
    } catch {
      return { ...DEFAULT_CUSTOMER_INTELLIGENCE_CONFIG };
    }
  },

  async updateCustomerIntelligenceConfig(
    ctx: ScopeContext,
    patch: Partial<CustomerIntelligenceConfig>
  ): Promise<CustomerIntelligenceConfig> {
    assertStaffContext(ctx);
    const current = await this.getCustomerIntelligenceConfig(ctx);
    const next: CustomerIntelligenceConfig = {
      cohorts: Array.isArray(patch.cohorts) && patch.cohorts.length > 0 ? patch.cohorts : current.cohorts,
      dateBasis: patch.dateBasis === 'FIRST_PURCHASE' ? 'FIRST_PURCHASE' : patch.dateBasis === 'LATEST_PURCHASE' ? 'LATEST_PURCHASE' : current.dateBasis,
      timezone: patch.timezone?.trim() || current.timezone,
      priorityWeights: { ...current.priorityWeights, ...(patch.priorityWeights || {}) },
    };
    const now = new Date().toISOString();
    const actor = ctx.userId || 'system';

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO org_customer_intelligence_config (
             organization_id, cohorts_json, date_basis, timezone, priority_weights_json, updated_by, updated_at
           ) VALUES ($1, $2::jsonb, $3, $4, $5::jsonb, $6, NOW())
           ON CONFLICT (organization_id) DO UPDATE SET
             cohorts_json = EXCLUDED.cohorts_json,
             date_basis = EXCLUDED.date_basis,
             timezone = EXCLUDED.timezone,
             priority_weights_json = EXCLUDED.priority_weights_json,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()`,
          [ctx.organizationId, JSON.stringify(next.cohorts), next.dateBasis, next.timezone, JSON.stringify(next.priorityWeights), actor]
        );
      });
      return next;
    }

    const db = getDb();
    db.prepare(
      `INSERT INTO org_customer_intelligence_config (
         organization_id, cohorts_json, date_basis, timezone, priority_weights_json, updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(organization_id) DO UPDATE SET
         cohorts_json = excluded.cohorts_json,
         date_basis = excluded.date_basis,
         timezone = excluded.timezone,
         priority_weights_json = excluded.priority_weights_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    ).run(ctx.organizationId, JSON.stringify(next.cohorts), next.dateBasis, next.timezone, JSON.stringify(next.priorityWeights), actor, now);
    return next;
  },

  async getCustomerIntelligenceSummary(
    ctx: ScopeContext,
    filters: { cohortKey?: string; priorityLevel?: string; onlyRepeat?: boolean; onlyIncompletePurchases?: boolean; onlyNoInteraction?: boolean } = {}
  ) {
    assertStaffContext(ctx);
    const config = await this.getCustomerIntelligenceConfig(ctx);

    // The summary cards must be calculated across the whole tenant.  The former
    // 500-row read made the cards disagree with the workspace total as soon as
    // a tenant had more than 500 customers.  This processing remains server
    // side; only a bounded detail set is returned to callers below.
    const MAX_RETURNED_INTELLIGENCE_CUSTOMERS = 500;
    let customers: any[] = [];
    let purchases: any[] = [];
    let activities: any[] = [];
    let followups: any[] = [];
    let preferences: any[] = [];
    let inboundReplies: any[] = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const cR = await db.query<any>(`SELECT id, customer_name, external_customer_code, city, customer_status, verification_status, created_at FROM customers WHERE organization_id = $1 AND customer_status NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL ORDER BY created_at DESC`, [ctx.organizationId]);
        const pR = await db.query<any>(`SELECT id, customer_id, project_id, project_name_raw, property_id, property_number_raw, purchase_date, purchase_date_raw, purchase_date_precision, purchase_year, purchase_month, amount, transaction_status FROM customer_purchases WHERE organization_id = $1 AND deleted_at IS NULL AND archived_at IS NULL`, [ctx.organizationId]);
        const aR = await queryOptionalPg(db, 'sp_isum_act', `SELECT customer_id, MAX(occurred_at) AS last_at, COUNT(*)::int AS cnt FROM customer_activities WHERE organization_id = $1 GROUP BY customer_id`, [ctx.organizationId]);
        const fR = await queryOptionalPg(db, 'sp_isum_fup', `SELECT customer_id, COUNT(*)::int AS total_cnt, SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END)::int AS open_cnt FROM customer_followups WHERE organization_id = $1 GROUP BY customer_id`, [ctx.organizationId]);
        const prefR = await queryOptionalPg(db, 'sp_isum_pref', `SELECT customer_id FROM customer_preferences WHERE organization_id = $1`, [ctx.organizationId]);
        const inbR = await queryOptionalPg(db, 'sp_isum_inb', `SELECT customer_id, COUNT(*)::int AS cnt FROM comm_inbound_messages WHERE organization_id = $1 AND customer_id IS NOT NULL GROUP BY customer_id`, [ctx.organizationId]);
        customers = cR.rows;
        purchases = pR.rows;
        activities = aR.rows;
        followups = fR.rows;
        preferences = prefR.rows;
        inboundReplies = inbR.rows;
      });
    } else {
      const db = getDb();
      customers = db.prepare(`SELECT id, customer_name, external_customer_code, city, customer_status, verification_status, created_at FROM customers WHERE organization_id = ? AND customer_status NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL ORDER BY created_at DESC`).all(ctx.organizationId) as any[];
      purchases = db.prepare(`SELECT id, customer_id, project_id, project_name_raw, property_id, property_number_raw, purchase_date, purchase_date_raw, purchase_date_precision, purchase_year, purchase_month, amount, transaction_status FROM customer_purchases WHERE organization_id = ? AND deleted_at IS NULL AND archived_at IS NULL`).all(ctx.organizationId) as any[];
      activities = db.prepare(`SELECT customer_id, MAX(occurred_at) AS last_at, COUNT(*) AS cnt FROM customer_activities WHERE organization_id = ? GROUP BY customer_id`).all(ctx.organizationId) as any[];
      followups = db.prepare(`SELECT customer_id, COUNT(*) AS total_cnt, SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS open_cnt FROM customer_followups WHERE organization_id = ? GROUP BY customer_id`).all(ctx.organizationId) as any[];
      try { preferences = db.prepare(`SELECT customer_id FROM customer_preferences WHERE organization_id = ?`).all(ctx.organizationId) as any[]; } catch {}
      try { inboundReplies = db.prepare(`SELECT customer_id, COUNT(*) AS cnt FROM comm_inbound_messages WHERE organization_id = ? AND customer_id IS NOT NULL GROUP BY customer_id`).all(ctx.organizationId) as any[]; } catch {}
    }

    const purchByCust = new Map<string, any[]>();
    for (const p of purchases) {
      const list = purchByCust.get(p.customer_id) || [];
      list.push(p);
      purchByCust.set(p.customer_id, list);
    }
    const actByCust = new Map<string, { cnt: number; lastAt: string | null }>();
    for (const a of activities) actByCust.set(a.customer_id, { cnt: Number(a.cnt || 0), lastAt: a.last_at || null });
    const fupByCust = new Map<string, { total: number; open: number }>();
    for (const f of followups) fupByCust.set(f.customer_id, { total: Number(f.total_cnt || 0), open: Number(f.open_cnt || 0) });
    const prefSet = new Set(preferences.map((p: any) => p.customer_id));
    const replyByCust = new Map<string, number>();
    for (const r of inboundReplies) replyByCust.set(r.customer_id, Number(r.cnt || 0));

    const cohortCounts: Record<string, number> = {};
    let repeatBuyers = 0;
    let incompletePurchaseRecords = 0;
    let highPriorityRelationships = 0;
    let requiringFollowup = 0;
    let noRecordedInteraction = 0;
    let totalMatching = 0;
    const boundedFiltered: any[] = [];

    for (const c of customers) {
      const cPurchases = purchByCust.get(c.id) || [];
      const cohort = classifyPurchaseCohort(
        cPurchases.map(p => ({
          id: p.id,
          purchaseDate: p.purchase_date ? String(p.purchase_date) : null,
          purchaseDateRaw: p.purchase_date_raw || null,
          purchaseDatePrecision: p.purchase_date_precision || null,
          purchaseYear: p.purchase_year ?? null,
          purchaseMonth: p.purchase_month ?? null,
          amount: p.amount ?? null,
          projectName: p.project_name_raw || null,
          propertyNumber: p.property_number_raw || null,
          transactionStatus: p.transaction_status || null,
        })),
        config
      );
      const act = actByCust.get(c.id) || { cnt: 0, lastAt: null };
      const fup = fupByCust.get(c.id) || { total: 0, open: 0 };
      const replies = replyByCust.get(c.id) || 0;
      const totalVal = cPurchases.reduce((s, p) => s + (Number(p.amount) > 0 ? Number(p.amount) : 0), 0);

      const priority = computeRelationshipPriority(
        {
          purchaseCount: cPurchases.length,
          totalRecordedPurchaseValue: totalVal > 0 ? totalVal : null,
          hasReliablePurchaseValue: totalVal > 0,
          interactionCount: act.cnt,
          lastInteractionAt: act.lastAt,
          followupCount: fup.total,
          openFollowupCount: fup.open,
          campaignReplyCount: replies,
          campaignParticipationCount: 0,
          hasRecordedPreferences: prefSet.has(c.id),
          verificationStatus: c.verification_status || null,
          hasProjectAssociation: cPurchases.some(p => Boolean(p.project_id || p.project_name_raw)),
        },
        config.priorityWeights
      );

      const hasIncompletePurchase = cPurchases.some(
        p => (!p.purchase_date && !p.purchase_year) || (!p.project_id && !p.project_name_raw)
      );

      cohortCounts[cohort.cohortKey] = (cohortCounts[cohort.cohortKey] || 0) + 1;
      if (cPurchases.length >= 2) repeatBuyers++;
      if (hasIncompletePurchase) incompletePurchaseRecords++;
      if (priority.priorityLevel === 'HIGH') highPriorityRelationships++;
      if (fup.open > 0) requiringFollowup++;
      if (act.cnt === 0) noRecordedInteraction++;

      const matchesFilter =
        (!filters.cohortKey || cohort.cohortKey === filters.cohortKey) &&
        (!filters.priorityLevel || priority.priorityLevel === filters.priorityLevel) &&
        (!filters.onlyRepeat || cPurchases.length >= 2) &&
        (!filters.onlyIncompletePurchases || hasIncompletePurchase) &&
        (!filters.onlyNoInteraction || act.cnt === 0);

      if (matchesFilter) {
        totalMatching++;
        if (boundedFiltered.length < MAX_RETURNED_INTELLIGENCE_CUSTOMERS) {
          boundedFiltered.push({
            customerId: c.id,
            customerName: c.customer_name,
            externalCustomerCode: c.external_customer_code || null,
            city: c.city || null,
            customerStatus: c.customer_status,
            verificationStatus: c.verification_status,
            purchaseCount: cPurchases.length,
            totalRecordedPurchaseValue: totalVal > 0 ? totalVal : null,
            hasIncompletePurchase,
            openFollowupCount: fup.open,
            interactionCount: act.cnt,
            purchaseCohort: cohort,
            relationshipPriority: priority,
          });
        }
      }
    }

    return {
      config,
      metrics: {
        totalCustomers: customers.length,
        recentBuyers: cohortCounts['RECENT_BUYER'] || 0,
        existingBuyers: cohortCounts['EXISTING_BUYER'] || 0,
        longTermBuyers: cohortCounts['LONG_TERM_BUYER'] || 0,
        unclassifiedOrNoPurchase:
          (cohortCounts['NO_PURCHASE_RECORDED'] || 0) +
          (cohortCounts['UNCLASSIFIED_DATE_UNKNOWN'] || 0) +
          (cohortCounts['UNCLASSIFIED_OUT_OF_RANGE'] || 0),
        cohortCounts,
        repeatBuyers,
        incompletePurchaseRecords,
        importantRelationships: highPriorityRelationships,
        requiringFollowup,
        noRecordedInteraction,
      },
      // Do not send an unbounded customer dataset to a workspace or campaign
      // caller. Metrics above are exhaustive; detail records are deliberately
      // capped and callers can use the paginated directory API for browsing.
      customers: boundedFiltered,
      detailResult: {
        returned: boundedFiltered.length,
        totalMatching,
        truncated: totalMatching > MAX_RETURNED_INTELLIGENCE_CUSTOMERS,
        limit: MAX_RETURNED_INTELLIGENCE_CUSTOMERS,
      },
    };
  },

  async getWorkspaceAnalytics(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT
             (SELECT COUNT(*)::int FROM customers WHERE organization_id = $1 AND customer_status NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL) AS total_customers,
             (SELECT COUNT(*)::int FROM customers WHERE organization_id = $1 AND customer_status NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL AND verification_status = 'VERIFIED') AS verified_customers,
             (SELECT COUNT(*)::int FROM customer_contacts WHERE organization_id = $1) AS total_contacts,
             (SELECT COUNT(*)::int FROM customer_purchases WHERE organization_id = $1 AND deleted_at IS NULL AND archived_at IS NULL) AS total_purchases,
             (SELECT COALESCE(SUM(amount), 0)::float8 FROM customer_purchases WHERE organization_id = $1 AND deleted_at IS NULL AND archived_at IS NULL) AS total_purchase_value,
             (SELECT COUNT(*)::int FROM projects WHERE organization_id = $1) AS total_projects,
             (SELECT COUNT(*)::int FROM properties WHERE organization_id = $1 AND is_archived = false AND is_superseded = false) AS total_properties,
             (SELECT COUNT(*)::int FROM properties WHERE organization_id = $1 AND status = 'AVAILABLE' AND is_archived = false AND is_superseded = false) AS available_properties,
             (SELECT COUNT(*)::int FROM imports WHERE organization_id = $1) AS total_imports,
             (SELECT COUNT(*)::int FROM imports WHERE organization_id = $1 AND lifecycle_status = 'COMPLETED') AS completed_imports,
             (SELECT COUNT(*)::int FROM dataset_relationships WHERE organization_id = $1 AND status = 'SUGGESTED') AS suggested_relationships`,
          [ctx.organizationId]
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const qCount = (sql: string, ...args: unknown[]) => Number((db.prepare(sql).get(...args) as any)?.c || 0);
    return {
      total_customers: qCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND customer_status NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL`, ctx.organizationId),
      verified_customers: qCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND customer_status NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL AND verification_status = 'VERIFIED'`, ctx.organizationId),
      total_contacts: qCount(`SELECT COUNT(*) AS c FROM customer_contacts WHERE organization_id = ?`, ctx.organizationId),
      total_purchases: qCount(`SELECT COUNT(*) AS c FROM customer_purchases WHERE organization_id = ? AND deleted_at IS NULL AND archived_at IS NULL`, ctx.organizationId),
      total_purchase_value: Number((db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM customer_purchases WHERE organization_id = ? AND deleted_at IS NULL AND archived_at IS NULL`).get(ctx.organizationId) as any)?.s || 0),
      total_projects: qCount(`SELECT COUNT(*) AS c FROM projects WHERE organization_id = ?`, ctx.organizationId),
      total_properties: qCount(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND is_archived = 0 AND is_superseded = 0`, ctx.organizationId),
      available_properties: qCount(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND status = 'AVAILABLE' AND is_archived = 0 AND is_superseded = 0`, ctx.organizationId),
      total_imports: qCount(`SELECT COUNT(*) AS c FROM imports WHERE organization_id = ?`, ctx.organizationId),
      completed_imports: qCount(`SELECT COUNT(*) AS c FROM imports WHERE organization_id = ? AND lifecycle_status = 'COMPLETED'`, ctx.organizationId),
      suggested_relationships: qCount(`SELECT COUNT(*) AS c FROM dataset_relationships WHERE organization_id = ? AND status = 'SUGGESTED'`, ctx.organizationId),
    };
  },
};
