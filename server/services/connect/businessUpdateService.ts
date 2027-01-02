/**
 * VIYAAN CONNECT — Universal Business Update Publishing & Personalized Bulk Delivery Engine.
 *
 * Connects:
 * - Authoritative operational customer & project records (tenant-scoped)
 * - Permanent Personal Customer Spaces (`/r/<canonical-code>`)
 * - Durable Outbox & Worker (`comm_outbox_messages` + `DurableCommunicationWorker`)
 * - Standards-based Browser Push (VAPID) + Official WhatsApp Business Cloud API
 * - Customer 360 Timeline (`customer_activities`) + Employee Notification Center (`viyaan_notifications`)
 *
 * Strictly universal — zero tenant-specific hardcoding.
 */
import crypto from 'crypto';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import {
  DEFAULT_CATEGORY_PREFS,
  isWithinQuietHours,
  NotificationCategoryPreferences,
  universalCommEngine,
} from '../communications/universalCommEngine.ts';
import {
  assertValidTemplateContent,
  SUPPORTED_TEMPLATE_VARIABLES,
} from '../communications/templateRegistry.ts';
import { sanitizePublicNotificationIconUrl, sanitizePublicNotificationImageUrl, webPushService } from '../communications/webPushService.ts';
import { fcmPushService, getFcmRuntimeStatus } from '../communications/fcmPushService.ts';
import { notificationIntelligenceService } from '../notifications/notificationIntelligenceService.ts';
import { buildCustomerRelationshipUrl, resolvePublicAppUrl } from '../relationship/publicUrlPolicy.ts';
import {
  buildCanonicalShareCode,
  hashRelationshipToken,
  relationshipSpaceService,
} from '../relationship/relationshipSpaceService.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';
import { publishConnectEvent } from './realtimeGateway.ts';
import {
  CHANNEL_COST_GUIDANCE,
  ChannelRoutingMode,
  evaluateSingleChannelEligibility,
  getUnifiedCampaignAnalytics,
  loadCustomerChunkContext,
  OmnichannelDeliveryChannel,
  renderRetentionCampaignMessage,
  renderSafeCampaignEmailHtml,
  resolveRetentionAudiencePg,
  resolveRetentionAudienceSqlite,
  RetentionAudienceType,
  sanitizeCampaignDestinationUrl,
  selectChannelsForRecipient,
  sendBoundedTestCampaign,
} from '../campaigns/retentionCampaignEngine.ts';

export type BusinessUpdateCategory =
  | 'PROJECT_UPDATE'
  | 'BOOKING_UPDATE'
  | 'ANNOUNCEMENT'
  | 'APPOINTMENT_REMINDER'
  | 'CUSTOMER_UPDATE'
  | 'DOCUMENT_SHARED'
  | 'COMPANY_NEWS'
  | 'PROMOTIONAL_APPROVED';

export type BusinessUpdateStatus =
  | 'DRAFT'
  | 'REVIEW'
  | 'SCHEDULED'
  | 'PUBLISHED'
  | 'PAUSED'
  | 'CANCELLED'
  | 'ARCHIVED';

export type BusinessUpdateAudienceRule = RetentionAudienceType;

export type UpdateDeliveryChannel = OmnichannelDeliveryChannel;

/**
 * Canonical 9-state customer update distribution lifecycle (Part 4).
 * Additive to `simpleStatus` so existing callers remain 100% compatible.
 */
export type DistributionDeliveryState =
  | 'CREATED'
  | 'QUEUED'
  | 'PROCESSING'
  | 'MATERIALIZED'
  | 'AVAILABLE_IN_PERSONAL_SPACE'
  | 'PUSH_QUEUED'
  | 'PUSH_ACCEPTED'
  | 'FAILED'
  | 'RETRYING';

export function resolveRecipientDeliveryState(input: {
  personalSpaceStatus?: string | null;
  webPushStatus?: string | null;
  outboxStatus?: string | null;
  materializationStatus?: string | null;
}): DistributionDeliveryState {
  const ps = String(input.personalSpaceStatus || '').toUpperCase();
  const wp = String(input.webPushStatus || '').toUpperCase();
  const ob = String(input.outboxStatus || '').toUpperCase();
  const mat = String(input.materializationStatus || '').toUpperCase();

  if (ps === 'FAILED') return 'FAILED';
  if (wp === 'ACCEPTED_BY_PUSH_SERVICE' || wp === 'SENT' || wp === 'DELIVERED') {
    return 'PUSH_ACCEPTED';
  }
  if (ob === 'RETRY_WAIT' || wp === 'RETRYING') return 'RETRYING';
  if (wp === 'QUEUED' || wp === 'PROCESSING' || ob === 'PENDING' || ob === 'PROCESSING') {
    return 'PUSH_QUEUED';
  }
  if (ps === 'DELIVERED' || ps === 'SENT' || ps === 'AVAILABLE_IN_PERSONAL_SPACE') {
    return 'AVAILABLE_IN_PERSONAL_SPACE';
  }
  if (wp === 'FAILED' || wp === 'EXPIRED') return 'FAILED';
  if (mat === 'MATERIALIZING') return 'PROCESSING';
  if (mat === 'QUEUED') return 'QUEUED';
  return 'CREATED';
}

export function resolveDistributionLifecycleState(input: {
  materializationStatus: string;
  totalIntended: number;
  availableInPersonalSpace: number;
  pushQueued: number;
  pushAccepted: number;
  retrying: number;
  failed: number;
}): DistributionDeliveryState {
  const mat = String(input.materializationStatus || '').toUpperCase();
  if (mat === 'QUEUED') return 'QUEUED';
  if (mat === 'MATERIALIZING') return 'PROCESSING';
  if (input.retrying > 0) return 'RETRYING';
  if (input.pushQueued > 0) return 'PUSH_QUEUED';
  if (input.failed > 0 && input.availableInPersonalSpace === 0 && input.pushAccepted === 0) {
    return 'FAILED';
  }
  if (input.pushAccepted > 0) return 'PUSH_ACCEPTED';
  if (input.availableInPersonalSpace > 0) return 'AVAILABLE_IN_PERSONAL_SPACE';
  if (mat === 'COMPLETED' && input.totalIntended > 0) return 'MATERIALIZED';
  return 'CREATED';
}

export interface BusinessUpdateRecord {
  id: string;
  organizationId: string;
  campaignName: string | null;
  title: string;
  message: string;
  category: BusinessUpdateCategory;
  priority: 'NORMAL' | 'HIGH' | 'URGENT';
  updateSource: 'CAMPAIGN' | 'INSTANT_UPDATE';
  actionLabel: string | null;
  iconUrl: string | null;
  imageUrl: string | null;
  attachmentUrl: string | null;
  attachmentName: string | null;
  audienceRule: BusinessUpdateAudienceRule;
  targetCustomerId: string | null;
  targetCustomerIds: string[];
  targetSegmentId: string | null;
  targetProjectId: string | null;
  targetLocation: string | null;
  routingMode: ChannelRoutingMode;
  destinationUrl: string | null;
  channels: UpdateDeliveryChannel[];
  templateId: string | null;
  status: BusinessUpdateStatus;
  scheduledAt: string | null;
  publishedAt: string | null;
  expiresAt: string | null;
  archivedAt: string | null;
  materializationCursor?: number;
  materializationTotal?: number;
  materializationStatus?: string;
  recallPolicy?: Record<string, unknown> | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BusinessUpdateDeliveryRecord {
  id: string;
  organizationId: string;
  updateId: string;
  customerId: string;
  renderedTitle: string;
  renderedBody: string;
  relationshipSpaceUrl: string | null;
  channel: UpdateDeliveryChannel;
  deliveryStatus: string;
  outboxMessageId: string | null;
  providerMessageId: string | null;
  errorMessage: string | null;
  openedAt?: string | null;
  viewedAt: string | null;
  acknowledgedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function mapUpdateRow(r: any): BusinessUpdateRecord {
  const recallPolicy = parseJsonSafe<Record<string, unknown>>(r.recall_policy_json, {});
  const bulkCfg = (recallPolicy && typeof recallPolicy.bulkConfig === 'object' && recallPolicy.bulkConfig ? recallPolicy.bulkConfig : {}) as Record<string, any>;
  const colPriority = String(r.priority || '').toUpperCase();
  const cfgPriority = String(bulkCfg.priority || '').toUpperCase();
  const rawPriority =
    colPriority === 'URGENT' || colPriority === 'HIGH'
      ? colPriority
      : cfgPriority === 'URGENT' || cfgPriority === 'HIGH'
        ? cfgPriority
        : 'NORMAL';
  const priority: 'NORMAL' | 'HIGH' | 'URGENT' =
    rawPriority === 'URGENT' || rawPriority === 'HIGH' ? (rawPriority as 'HIGH' | 'URGENT') : 'NORMAL';
  const rawSource = String(r.update_source || bulkCfg.updateSource || 'CAMPAIGN').toUpperCase();
  const updateSource: 'CAMPAIGN' | 'INSTANT_UPDATE' = rawSource === 'INSTANT_UPDATE' ? 'INSTANT_UPDATE' : 'CAMPAIGN';
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    campaignName: r.campaign_name ? String(r.campaign_name) : typeof bulkCfg.campaignName === 'string' ? bulkCfg.campaignName : null,
    title: String(r.title),
    message: String(r.message),
    category: (r.category || 'ANNOUNCEMENT') as BusinessUpdateCategory,
    priority,
    updateSource,
    actionLabel: r.action_label ? String(r.action_label) : typeof bulkCfg.actionLabel === 'string' ? bulkCfg.actionLabel : null,
    iconUrl: r.icon_url ? String(r.icon_url) : typeof bulkCfg.iconUrl === 'string' ? bulkCfg.iconUrl : null,
    imageUrl: r.image_url ?? null,
    attachmentUrl: r.attachment_url ?? null,
    attachmentName: r.attachment_name ?? null,
    audienceRule: (r.audience_rule || 'INDIVIDUAL') as BusinessUpdateAudienceRule,
    targetCustomerId: r.target_customer_id ?? null,
    targetCustomerIds: parseJsonSafe<string[]>(r.target_customer_ids_json, []),
    targetSegmentId: r.target_segment_id ?? null,
    targetProjectId: r.target_project_id ?? null,
    targetLocation: r.target_location ?? null,
    routingMode: (r.routing_mode === 'AUTO_LOWEST_COST' ? 'AUTO_LOWEST_COST' : 'EXPLICIT') as ChannelRoutingMode,
    destinationUrl: r.destination_url ?? null,
    channels: parseJsonSafe<UpdateDeliveryChannel[]>(r.channels_json, ['PERSONAL_SPACE', 'WEB_PUSH']),
    templateId: r.template_id ?? null,
    status: (r.status || 'DRAFT') as BusinessUpdateStatus,
    scheduledAt: r.scheduled_at ?? null,
    publishedAt: r.published_at ?? null,
    expiresAt: r.expires_at ?? null,
    archivedAt: r.archived_at ?? null,
    materializationCursor: Number(r.materialization_cursor || 0),
    materializationTotal: Number(r.materialization_total || 0),
    materializationStatus: String(r.materialization_status || 'IDLE'),
    recallPolicy: parseJsonSafe<Record<string, unknown>>(r.recall_policy_json, {}),
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapDeliveryRow(r: any): BusinessUpdateDeliveryRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    updateId: String(r.update_id),
    customerId: String(r.customer_id),
    renderedTitle: String(r.rendered_title),
    renderedBody: String(r.rendered_body),
    relationshipSpaceUrl: r.relationship_space_url ?? null,
    channel: (r.channel || 'PERSONAL_SPACE') as UpdateDeliveryChannel,
    deliveryStatus: String(r.delivery_status || 'CREATED'),
    outboxMessageId: r.outbox_message_id ?? null,
    providerMessageId: r.provider_message_id ?? null,
    errorMessage: r.error_message ?? null,
    openedAt: r.opened_at ? String(r.opened_at) : null,
    viewedAt: r.viewed_at ? String(r.viewed_at) : null,
    acknowledgedAt: r.acknowledged_at ? String(r.acknowledged_at) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function categoryPreferenceKey(category: BusinessUpdateCategory): keyof NotificationCategoryPreferences {
  switch (category) {
    case 'PROJECT_UPDATE':
      return 'projectUpdates';
    case 'BOOKING_UPDATE':
    case 'DOCUMENT_SHARED':
      return 'bookingUpdates';
    case 'APPOINTMENT_REMINDER':
      return 'appointmentReminders';
    case 'ANNOUNCEMENT':
    case 'PROMOTIONAL_APPROVED':
      return 'announcements';
    default:
      return 'companyUpdates';
  }
}

export function renderPersonalizedUpdateText(
  template: string,
  vars: {
    customerName: string;
    companyName: string;
    projectName?: string | null;
    relationshipSpaceUrl?: string | null;
    bookingReference?: string | null;
  }
): { rendered: string; missingVariables: string[] } {
  const missing: string[] = [];
  const map: Record<string, string | null | undefined> = {
    customer_name: vars.customerName,
    company_name: vars.companyName,
    project_name: vars.projectName,
    relationship_space_url: vars.relationshipSpaceUrl,
    booking_reference: vars.bookingReference,
  };

  const rendered = String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, keyRaw) => {
    const key = String(keyRaw).toLowerCase();
    const val = map[key];
    if (val && String(val).trim()) {
      return String(val).trim();
    }
    if (!missing.includes(key)) missing.push(key);
    if (key === 'customer_name') return 'Valued Customer';
    if (key === 'company_name') return vars.companyName || 'Our Team';
    if (key === 'project_name') return 'your project';
    if (key === 'booking_reference') return 'your booking';
    return '';
  });

  return { rendered, missingVariables: missing };
}

async function resolveAudienceCustomersPg(
  db: DbExecutor,
  organizationId: string,
  input: {
    audienceRule: BusinessUpdateAudienceRule;
    targetCustomerId?: string | null;
    targetProjectId?: string | null;
    targetLocation?: string | null;
  }
): Promise<Array<{ id: string; customer_name: string; city: string | null }>> {
  const nowIso = new Date().toISOString();

  if (input.audienceRule === 'INDIVIDUAL') {
    if (!input.targetCustomerId) return [];
    const res = await db.query(
      `SELECT id, customer_name, city FROM customers
       WHERE organization_id = $1::uuid AND id = $2 AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL`,
      [organizationId, input.targetCustomerId]
    );
    return res.rows;
  }

  if (input.audienceRule === 'PUSH_SUBSCRIBED') {
    try {
      await db.query(`SAVEPOINT sp_bupd_push_sub_fcm`);
      const res = await db.query(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND (
             EXISTS (
               SELECT 1 FROM customer_web_push_subscriptions s
               WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
             )
             OR EXISTS (
               SELECT 1 FROM customer_fcm_tokens f
               WHERE f.organization_id = c.organization_id AND f.customer_id = c.id AND f.status = 'ACTIVE'
             )
           )
         ORDER BY c.customer_name ASC`,
        [organizationId]
      );
      await db.query(`RELEASE SAVEPOINT sp_bupd_push_sub_fcm`);
      return res.rows;
    } catch {
      try { await db.query(`ROLLBACK TO SAVEPOINT sp_bupd_push_sub_fcm`); } catch {}
      const res = await db.query(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_web_push_subscriptions s ON s.organization_id = c.organization_id AND s.customer_id = c.id
         WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL AND s.status = 'ACTIVE'
         ORDER BY c.customer_name ASC`,
        [organizationId]
      );
      return res.rows;
    }
  }

  if (input.audienceRule === 'PUSH_NOT_SUBSCRIBED') {
    try {
      await db.query(`SAVEPOINT sp_bupd_push_unsub_fcm`);
      const res = await db.query(
        `SELECT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM customer_web_push_subscriptions s
             WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
           )
           AND NOT EXISTS (
             SELECT 1 FROM customer_fcm_tokens f
             WHERE f.organization_id = c.organization_id AND f.customer_id = c.id AND f.status = 'ACTIVE'
           )
         ORDER BY c.customer_name ASC`,
        [organizationId]
      );
      await db.query(`RELEASE SAVEPOINT sp_bupd_push_unsub_fcm`);
      return res.rows;
    } catch {
      try { await db.query(`ROLLBACK TO SAVEPOINT sp_bupd_push_unsub_fcm`); } catch {}
      const res = await db.query(
        `SELECT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM customer_web_push_subscriptions s
             WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
           )
         ORDER BY c.customer_name ASC`,
        [organizationId]
      );
      return res.rows;
    }
  }

  if (input.audienceRule === 'PROJECT_INTEREST') {
    const pid = String(input.targetProjectId || '').trim();
    const projRes = pid
      ? await db.query<{ name?: string }>(`SELECT name FROM projects WHERE organization_id = $1::uuid AND id = $2`, [organizationId, pid])
      : { rows: [] };
    const pname = projRes.rows[0]?.name || pid;
    const like = `%${pname}%`;
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         AND (
           EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND ($2 = '' OR cp.project_id = $2 OR LOWER(COALESCE(cp.project_name_raw,'')) LIKE LOWER($3)))
           OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
           OR EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND ($2 = '' OR LOWER(COALESCE(ca.title,'') || ' ' || COALESCE(ca.details::text,'')) LIKE LOWER($3)))
           OR EXISTS (SELECT 1 FROM customer_preferences pf WHERE pf.organization_id = c.organization_id AND pf.customer_id = c.id AND ($2 = '' OR LOWER(COALESCE(pf.notes,'')) LIKE LOWER($3)))
         )
       ORDER BY c.customer_name ASC`,
      [organizationId, pid, like]
    );
    return res.rows;
  }

  if (input.audienceRule === 'ACTIVE_BOOKINGS') {
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         AND (
           EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND UPPER(COALESCE(cp.transaction_status, 'RECORDED')) IN ('BOOKED', 'RESERVED', 'ACTIVE', 'CONFIRMED'))
           OR EXISTS (SELECT 1 FROM inventory_status_history h WHERE h.organization_id = c.organization_id AND h.new_owner_customer_id = c.id AND UPPER(h.new_status) = 'BOOKED')
         )
       ORDER BY c.customer_name ASC`,
      [organizationId]
    );
    return res.rows;
  }

  if (input.audienceRule === 'EXISTING_BUYERS') {
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
       ORDER BY c.customer_name ASC`,
      [organizationId]
    );
    return res.rows;
  }

  if (input.audienceRule === 'REPEAT_BUYERS') {
    const res = await db.query(
      `SELECT c.id, c.customer_name, c.city
       FROM customers c
       JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
       GROUP BY c.id, c.customer_name, c.city HAVING COUNT(p.id) >= 2
       ORDER BY c.customer_name ASC`,
      [organizationId]
    );
    return res.rows;
  }

  if (input.audienceRule === 'LOCATION') {
    const loc = String(input.targetLocation || '').trim();
    if (!loc) return [];
    const res = await db.query(
      `SELECT id, customer_name, city FROM customers
       WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
         AND LOWER(COALESCE(city, '')) LIKE LOWER($2)
       ORDER BY customer_name ASC`,
      [organizationId, `%${loc}%`]
    );
    return res.rows;
  }

  if (input.audienceRule === 'OVERDUE_FOLLOWUPS') {
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < $2::timestamptz
       ORDER BY c.customer_name ASC`,
      [organizationId, nowIso]
    );
    return res.rows;
  }

  if (input.audienceRule === 'UPCOMING_APPOINTMENTS') {
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at >= $2::timestamptz
       ORDER BY c.customer_name ASC`,
      [organizationId, nowIso]
    );
    return res.rows;
  }

  const res = await db.query(
    `SELECT id, customer_name, city FROM customers
     WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
     ORDER BY customer_name ASC`,
    [organizationId]
  );
  return res.rows;
}

async function loadCustomerPersonalizationContextPg(
  db: DbExecutor,
  organizationId: string,
  customerId: string,
  targetProjectId?: string | null
): Promise<{ projectName: string | null; bookingReference: string | null; phone: string | null; email: string | null }> {
  let projectName: string | null = null;
  let bookingReference: string | null = null;

  if (targetProjectId) {
    const pr = await db.query(`SELECT name FROM projects WHERE organization_id = $1::uuid AND id = $2`, [organizationId, targetProjectId]);
    if (pr.rows[0]?.name) projectName = String(pr.rows[0].name);
  }

  const purch = await db.query(
    `SELECT project_name_raw, property_number_raw, purchase_reference
     FROM customer_purchases
     WHERE organization_id = $1::uuid AND customer_id = $2
     ORDER BY COALESCE(purchase_date::timestamptz, created_at) DESC LIMIT 1`,
    [organizationId, customerId]
  );
  const pRow = purch.rows[0];
  if (pRow) {
    if (!projectName && pRow.project_name_raw) projectName = String(pRow.project_name_raw);
    bookingReference = pRow.purchase_reference || (pRow.property_number_raw ? `Unit ${pRow.property_number_raw}` : null);
  }

  const phoneRow = await db.query<{ v?: string }>(
    `SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts
     WHERE organization_id = $1::uuid AND customer_id = $2 AND contact_type IN ('PHONE', 'ALTERNATE_PHONE')
     ORDER BY is_primary DESC, created_at ASC LIMIT 1`,
    [organizationId, customerId]
  );
  const emailRow = await db.query<{ v?: string }>(
    `SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts
     WHERE organization_id = $1::uuid AND customer_id = $2 AND contact_type IN ('EMAIL', 'ALTERNATE_EMAIL')
     ORDER BY is_primary DESC, created_at ASC LIMIT 1`,
    [organizationId, customerId]
  );

  return {
    projectName,
    bookingReference,
    phone: phoneRow.rows[0]?.v ? String(phoneRow.rows[0].v).trim() : null,
    email: emailRow.rows[0]?.v ? String(emailRow.rows[0].v).trim() : null,
  };
}

function resolveAudienceCustomersSqlite(
  organizationId: string,
  input: {
    audienceRule: BusinessUpdateAudienceRule;
    targetCustomerId?: string | null;
    targetProjectId?: string | null;
    targetLocation?: string | null;
  }
): Array<{ id: string; customer_name: string; city: string | null }> {
  const db = getDb();
  const nowIso = new Date().toISOString();

  if (input.audienceRule === 'INDIVIDUAL') {
    if (!input.targetCustomerId) return [];
    const row = db
      .prepare(
        `SELECT id, customer_name, city FROM customers
         WHERE organization_id = ? AND id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL`
      )
      .get(organizationId, input.targetCustomerId) as any;
    return row ? [row] : [];
  }

  if (input.audienceRule === 'PUSH_SUBSCRIBED') {
    try {
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
             AND (
               EXISTS (
                 SELECT 1 FROM customer_web_push_subscriptions s
                 WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
               )
               OR EXISTS (
                 SELECT 1 FROM customer_fcm_tokens f
                 WHERE f.organization_id = c.organization_id AND f.customer_id = c.id AND f.status = 'ACTIVE'
               )
             )
           ORDER BY c.customer_name ASC`
        )
        .all(organizationId) as any[];
    } catch {
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_web_push_subscriptions s ON s.organization_id = c.organization_id AND s.customer_id = c.id
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL AND s.status = 'ACTIVE'
           ORDER BY c.customer_name ASC`
        )
        .all(organizationId) as any[];
    }
  }

  if (input.audienceRule === 'PUSH_NOT_SUBSCRIBED') {
    try {
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM customer_web_push_subscriptions s
               WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
             )
             AND NOT EXISTS (
               SELECT 1 FROM customer_fcm_tokens f
               WHERE f.organization_id = c.organization_id AND f.customer_id = c.id AND f.status = 'ACTIVE'
             )
           ORDER BY c.customer_name ASC`
        )
        .all(organizationId) as any[];
    } catch {
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM customer_web_push_subscriptions s
               WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
             )
           ORDER BY c.customer_name ASC`
        )
        .all(organizationId) as any[];
    }
  }

  if (input.audienceRule === 'PROJECT_INTEREST') {
    const pid = String(input.targetProjectId || '').trim();
    const proj = pid
      ? (db.prepare(`SELECT name FROM projects WHERE organization_id = ? AND id = ?`).get(organizationId, pid) as { name?: string } | undefined)
      : undefined;
    const pname = proj?.name || pid;
    return db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND (
             EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND (? = '' OR cp.project_id = ? OR LOWER(COALESCE(cp.project_name_raw,'')) LIKE LOWER(?)))
             OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
             OR EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND (? = '' OR LOWER(COALESCE(ca.title,'') || ' ' || COALESCE(ca.details,'')) LIKE LOWER(?)))
             OR EXISTS (SELECT 1 FROM customer_preferences pf WHERE pf.organization_id = c.organization_id AND pf.customer_id = c.id AND (? = '' OR LOWER(COALESCE(pf.notes,'')) LIKE LOWER(?)))
           )
         ORDER BY c.customer_name ASC`
      )
      .all(organizationId, pid, pid, `%${pname}%`, pid, `%${pname}%`, pid, `%${pname}%`) as any[];
  }

  if (input.audienceRule === 'ACTIVE_BOOKINGS') {
    return db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND (
             EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND UPPER(COALESCE(cp.transaction_status, 'RECORDED')) IN ('BOOKED', 'RESERVED', 'ACTIVE', 'CONFIRMED'))
             OR EXISTS (SELECT 1 FROM inventory_status_history h WHERE h.organization_id = c.organization_id AND h.new_owner_customer_id = c.id AND UPPER(h.new_status) = 'BOOKED')
           )
         ORDER BY c.customer_name ASC`
      )
      .all(organizationId) as any[];
  }

  if (input.audienceRule === 'EXISTING_BUYERS') {
    return db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         ORDER BY c.customer_name ASC`
      )
      .all(organizationId) as any[];
  }

  if (input.audienceRule === 'REPEAT_BUYERS') {
    return db
      .prepare(
        `SELECT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         GROUP BY c.id, c.customer_name, c.city HAVING COUNT(p.id) >= 2
         ORDER BY c.customer_name ASC`
      )
      .all(organizationId) as any[];
  }

  if (input.audienceRule === 'LOCATION') {
    const loc = String(input.targetLocation || '').trim();
    if (!loc) return [];
    return db
      .prepare(
        `SELECT id, customer_name, city FROM customers
         WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
           AND LOWER(COALESCE(city, '')) LIKE LOWER(?)
         ORDER BY customer_name ASC`
      )
      .all(organizationId, `%${loc}%`) as any[];
  }

  if (input.audienceRule === 'OVERDUE_FOLLOWUPS') {
    return db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < ?
         ORDER BY c.customer_name ASC`
      )
      .all(organizationId, nowIso) as any[];
  }

  if (input.audienceRule === 'UPCOMING_APPOINTMENTS') {
    return db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at >= ?
         ORDER BY c.customer_name ASC`
      )
      .all(organizationId, nowIso) as any[];
  }

  // ALL_ELIGIBLE
  return db
    .prepare(
      `SELECT id, customer_name, city FROM customers
       WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
       ORDER BY customer_name ASC`
    )
    .all(organizationId) as any[];
}

function loadCustomerPersonalizationContext(
  organizationId: string,
  customerId: string,
  targetProjectId?: string | null
): { projectName: string | null; bookingReference: string | null; phone: string | null; email: string | null } {
  const db = getDb();
  let projectName: string | null = null;
  let bookingReference: string | null = null;

  if (targetProjectId) {
    const pr = db.prepare(`SELECT name FROM projects WHERE organization_id = ? AND id = ?`).get(organizationId, targetProjectId) as any;
    if (pr?.name) projectName = String(pr.name);
  }

  const purch = db
    .prepare(
      `SELECT project_name_raw, property_number_raw, purchase_reference
       FROM customer_purchases
       WHERE organization_id = ? AND customer_id = ?
       ORDER BY COALESCE(purchase_date, created_at) DESC LIMIT 1`
    )
    .get(organizationId, customerId) as any;
  if (purch) {
    if (!projectName && purch.project_name_raw) projectName = String(purch.project_name_raw);
    bookingReference = purch.purchase_reference || (purch.property_number_raw ? `Unit ${purch.property_number_raw}` : null);
  }

  const phoneRow = db
    .prepare(
      `SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts
       WHERE organization_id = ? AND customer_id = ? AND contact_type IN ('PHONE', 'ALTERNATE_PHONE')
       ORDER BY is_primary DESC, created_at ASC LIMIT 1`
    )
    .get(organizationId, customerId) as { v?: string } | undefined;
  const emailRow = db
    .prepare(
      `SELECT COALESCE(normalized_value, raw_value) AS v FROM customer_contacts
       WHERE organization_id = ? AND customer_id = ? AND contact_type IN ('EMAIL', 'ALTERNATE_EMAIL')
       ORDER BY is_primary DESC, created_at ASC LIMIT 1`
    )
    .get(organizationId, customerId) as { v?: string } | undefined;

  return {
    projectName,
    bookingReference,
    phone: phoneRow?.v ? String(phoneRow.v).trim() : null,
    email: emailRow?.v ? String(emailRow.v).trim() : null,
  };
}

export const businessUpdateService = {
  async createUpdate(
    ctx: ScopeContext,
    input: {
      campaignName?: string | null;
      title: string;
      message: string;
      category?: BusinessUpdateCategory;
      priority?: 'NORMAL' | 'HIGH' | 'URGENT';
      actionLabel?: string | null;
      iconUrl?: string | null;
      imageUrl?: string | null;
      attachmentUrl?: string | null;
      attachmentName?: string | null;
      audienceRule?: BusinessUpdateAudienceRule;
      targetCustomerId?: string | null;
      targetCustomerIds?: string[] | null;
      excludeCustomerIds?: string[] | null;
      targetSegmentId?: string | null;
      targetProjectId?: string | null;
      targetBookingId?: string | null;
      targetLocation?: string | null;
      routingMode?: ChannelRoutingMode;
      destinationUrl?: string | null;
      channels?: UpdateDeliveryChannel[];
      templateId?: string | null;
      status?: 'DRAFT' | 'REVIEW' | 'SCHEDULED';
      scheduledAt?: string | null;
      expiresAt?: string | null;
      idempotencyKey?: string | null;
      recallPolicy?: Record<string, unknown> | null;
      batchSize?: number;
      concurrency?: number;
    }
  ): Promise<BusinessUpdateRecord> {
    assertStaffContext(ctx);
    assertValidTemplateContent({ title: input.title, body: input.message });
    const cleanIdempotencyKey =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
        ? input.idempotencyKey.trim().slice(0, 160)
        : null;
    const id = cleanIdempotencyKey
      ? `bupd_${crypto.createHash('sha256').update(`${ctx.organizationId}:${cleanIdempotencyKey}`).digest('hex').slice(0, 12)}`
      : `bupd_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const channels: UpdateDeliveryChannel[] = Array.isArray(input.channels) && input.channels.length > 0
      ? Array.from(new Set(['PERSONAL_SPACE', ...input.channels])) as UpdateDeliveryChannel[]
      : ['PERSONAL_SPACE', 'WEB_PUSH'];
    const initialStatus: BusinessUpdateStatus =
      input.status === 'REVIEW' || input.status === 'SCHEDULED' ? input.status : 'DRAFT';
    const targetCustomerIds = Array.from(new Set((input.targetCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean)));
    const excludeCustomerIds = Array.from(new Set((input.excludeCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean))).slice(0, 2000);
    const configuredBatchSize = Math.max(25, Math.min(250, Number(input.batchSize || 100) || 100));
    const configuredConcurrency = Math.max(1, Math.min(10, Number(input.concurrency || 4) || 4));
    const normalizedTargetBookingId = input.targetBookingId ? String(input.targetBookingId).trim().slice(0, 160) : null;
    const cleanCampaignName = input.campaignName ? String(input.campaignName).trim().slice(0, 160) : null;
    const cleanPriority: 'NORMAL' | 'HIGH' | 'URGENT' =
      input.priority === 'URGENT' || input.priority === 'HIGH' ? input.priority : 'NORMAL';
    const cleanUpdateSource: 'CAMPAIGN' | 'INSTANT_UPDATE' =
      (input as any).updateSource === 'INSTANT_UPDATE' ? 'INSTANT_UPDATE' : 'CAMPAIGN';
    const cleanActionLabel = input.actionLabel ? String(input.actionLabel).trim().slice(0, 48) : null;
    const safeIconUrl = input.iconUrl && String(input.iconUrl).trim() ? sanitizePublicNotificationIconUrl(input.iconUrl) : null;
    // Persist non-breaking Phase 6/7 bulk-execution config inside recall_policy_json metadata (schema-compatible pre/post 0048)
    const mergedPolicyPayload: Record<string, unknown> = {
      ...(input.recallPolicy || {}),
      ...(excludeCustomerIds.length > 0 ||
      normalizedTargetBookingId ||
      input.batchSize ||
      input.concurrency ||
      cleanCampaignName ||
      cleanPriority !== 'NORMAL' ||
      cleanUpdateSource === 'INSTANT_UPDATE' ||
      cleanActionLabel ||
      safeIconUrl
        ? {
            bulkConfig: {
              excludeCustomerIds,
              targetBookingId: normalizedTargetBookingId,
              batchSize: configuredBatchSize,
              concurrency: configuredConcurrency,
              ...(cleanCampaignName ? { campaignName: cleanCampaignName } : {}),
              priority: cleanPriority,
              updateSource: cleanUpdateSource,
              ...(cleanActionLabel ? { actionLabel: cleanActionLabel } : {}),
              ...(safeIconUrl ? { iconUrl: safeIconUrl } : {}),
            },
          }
        : {}),
    };
    const routingMode: ChannelRoutingMode = input.routingMode === 'AUTO_LOWEST_COST' ? 'AUTO_LOWEST_COST' : 'EXPLICIT';
    const safeDestUrl = sanitizeCampaignDestinationUrl(input.destinationUrl);
    const safeImageUrl = sanitizePublicNotificationImageUrl(input.imageUrl);
    if (input.imageUrl && String(input.imageUrl).trim() && !safeImageUrl) {
      throw new TenantDomainError(
        400,
        'INVALID_NOTIFICATION_IMAGE_URL',
        'Notification image must be a valid public HTTPS image URL or uploaded notification banner (private /uploads paths and local network URLs are not permitted).'
      );
    }
    const effectiveAudienceRule: BusinessUpdateAudienceRule =
      input.audienceRule || (input.targetCustomerId ? 'INDIVIDUAL' : targetCustomerIds.length > 0 ? 'SELECTED_CUSTOMERS' : 'ALL_ELIGIBLE');

    // Validate INDIVIDUAL target customer belongs to this organization before persisting
    if (effectiveAudienceRule === 'INDIVIDUAL') {
      const targetId = String(input.targetCustomerId || '').trim();
      if (!targetId) {
        throw new TenantDomainError(400, 'TARGET_CUSTOMER_REQUIRED', 'A target customer is required for an individual update.');
      }
      if (isPostgresEnabled()) {
        const custExists = await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const r = await pg.query<{ id: string }>(
            `SELECT id FROM customers WHERE organization_id = $1::uuid AND id = $2 AND COALESCE(UPPER(customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED') LIMIT 1`,
            [ctx.organizationId, targetId]
          );
          return Boolean(r.rows[0]);
        });
        if (!custExists) {
          throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Selected customer was not found in this organization.');
        }
      } else {
        const custRow = getDb()
          .prepare(
            `SELECT id FROM customers WHERE organization_id = ? AND id = ? AND deleted_at IS NULL AND COALESCE(UPPER(customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED') LIMIT 1`
          )
          .get(ctx.organizationId, targetId);
        if (!custRow) {
          throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Selected customer was not found in this organization.');
        }
      }
    }

    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async db => {
        if (cleanIdempotencyKey) {
          const existing = await db.query(
            `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, id]
          );
          if (existing.rows[0]) {
            return mapUpdateRow(existing.rows[0]);
          }
        }
        const recallPolicyJson = JSON.stringify(mergedPolicyPayload);
        let res: any;
        try {
          await db.query(`SAVEPOINT sp_bupd_create_s48`);
          res = await db.query(
            `INSERT INTO business_updates (
               id, organization_id, campaign_name, title, message, category, priority, update_source, action_label, icon_url,
               image_url, attachment_url, attachment_name,
               audience_rule, target_customer_id, target_customer_ids_json, target_segment_id,
               target_project_id, target_location, routing_mode, destination_url, channels_json,
               template_id, status, scheduled_at, expires_at, recall_policy_json, created_by, created_at, updated_at
             ) VALUES (
               $1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10,
               $11, $12, $13,
               $14, $15, $16::jsonb, $17,
               $18, $19, $20, $21, $22::jsonb,
               $23, $24, $25::timestamptz, $26::timestamptz, $27::jsonb, $28, $29::timestamptz, $29::timestamptz
             )
             ON CONFLICT (id) DO NOTHING
             RETURNING *`,
            [
              id,
              ctx.organizationId,
              cleanCampaignName,
              input.title.trim().slice(0, 200),
              input.message.trim().slice(0, 4000),
              input.category || 'ANNOUNCEMENT',
              cleanPriority,
              cleanUpdateSource,
              cleanActionLabel,
              safeIconUrl,
              safeImageUrl,
              input.attachmentUrl ?? null,
              input.attachmentName ?? null,
              effectiveAudienceRule,
              input.targetCustomerId ?? null,
              JSON.stringify(targetCustomerIds),
              input.targetSegmentId ?? null,
              input.targetProjectId ?? null,
              input.targetLocation ?? null,
              routingMode,
              safeDestUrl,
              JSON.stringify(channels),
              input.templateId ?? null,
              initialStatus,
              input.scheduledAt ?? null,
              input.expiresAt ?? null,
              recallPolicyJson,
              actor,
              now,
            ]
          );
          await db.query(`RELEASE SAVEPOINT sp_bupd_create_s48`);
        } catch (err48: any) {
          if (err48?.code !== '42703') throw err48;
          await db.query(`ROLLBACK TO SAVEPOINT sp_bupd_create_s48`);
          try {
            await db.query(`SAVEPOINT sp_bupd_create_s45`);
            res = await db.query(
              `INSERT INTO business_updates (
                 id, organization_id, title, message, category, image_url, attachment_url, attachment_name,
                 audience_rule, target_customer_id, target_customer_ids_json, target_segment_id,
                 target_project_id, target_location, routing_mode, destination_url, channels_json,
                 template_id, status, scheduled_at, expires_at, recall_policy_json, created_by, created_at, updated_at
               ) VALUES (
                 $1, $2::uuid, $3, $4, $5, $6, $7, $8,
                 $9, $10, $11::jsonb, $12,
                 $13, $14, $15, $16, $17::jsonb,
                 $18, $19, $20::timestamptz, $21::timestamptz, $22::jsonb, $23, $24::timestamptz, $24::timestamptz
               )
               ON CONFLICT (id) DO NOTHING
               RETURNING *`,
              [
                id,
                ctx.organizationId,
                input.title.trim().slice(0, 200),
                input.message.trim().slice(0, 4000),
                input.category || 'ANNOUNCEMENT',
                safeImageUrl,
                input.attachmentUrl ?? null,
                input.attachmentName ?? null,
                effectiveAudienceRule,
                input.targetCustomerId ?? null,
                JSON.stringify(targetCustomerIds),
                input.targetSegmentId ?? null,
                input.targetProjectId ?? null,
                input.targetLocation ?? null,
                routingMode,
                safeDestUrl,
                JSON.stringify(channels),
                input.templateId ?? null,
                initialStatus,
                input.scheduledAt ?? null,
                input.expiresAt ?? null,
                recallPolicyJson,
                actor,
                now,
              ]
            );
            await db.query(`RELEASE SAVEPOINT sp_bupd_create_s45`);
          } catch (err45: any) {
            if (err45?.code !== '42703') throw err45;
            await db.query(`ROLLBACK TO SAVEPOINT sp_bupd_create_s45`);
            try {
              await db.query(`SAVEPOINT sp_bupd_create_s3b`);
              res = await db.query(
                `INSERT INTO business_updates (
                   id, organization_id, title, message, category, image_url, attachment_url, attachment_name,
                   audience_rule, target_customer_id, target_customer_ids_json, target_segment_id,
                   target_project_id, target_location, routing_mode, destination_url, channels_json,
                   template_id, status, scheduled_at, expires_at, created_by, created_at, updated_at
                 ) VALUES (
                   $1, $2::uuid, $3, $4, $5, $6, $7, $8,
                   $9, $10, $11::jsonb, $12,
                   $13, $14, $15, $16, $17::jsonb,
                   $18, $19, $20::timestamptz, $21::timestamptz, $22, $23::timestamptz, $23::timestamptz
                 )
                 ON CONFLICT (id) DO NOTHING
                 RETURNING *`,
                [
                  id,
                  ctx.organizationId,
                  input.title.trim().slice(0, 200),
                  input.message.trim().slice(0, 4000),
                  input.category || 'ANNOUNCEMENT',
                  safeImageUrl,
                  input.attachmentUrl ?? null,
                  input.attachmentName ?? null,
                  effectiveAudienceRule,
                  input.targetCustomerId ?? null,
                  JSON.stringify(targetCustomerIds),
                  input.targetSegmentId ?? null,
                  input.targetProjectId ?? null,
                  input.targetLocation ?? null,
                  routingMode,
                  safeDestUrl,
                  JSON.stringify(channels),
                  input.templateId ?? null,
                  initialStatus,
                  input.scheduledAt ?? null,
                  input.expiresAt ?? null,
                  actor,
                  now,
                ]
              );
              await db.query(`RELEASE SAVEPOINT sp_bupd_create_s3b`);
            } catch (err: any) {
              if (err?.code !== '42703') throw err;
              await db.query(`ROLLBACK TO SAVEPOINT sp_bupd_create_s3b`);
              res = await db.query(
                `INSERT INTO business_updates (
                   id, organization_id, title, message, category, image_url, attachment_url, attachment_name,
                   audience_rule, target_customer_id, target_project_id, target_location, channels_json,
                   template_id, status, scheduled_at, expires_at, created_by, created_at, updated_at
                 ) VALUES (
                   $1, $2::uuid, $3, $4, $5, $6, $7, $8,
                   $9, $10, $11, $12, $13::jsonb,
                   $14, $15, $16::timestamptz, $17::timestamptz, $18, $19::timestamptz, $19::timestamptz
                 )
                 ON CONFLICT (id) DO NOTHING
                 RETURNING *`,
                [
                  id,
                  ctx.organizationId,
                  input.title.trim().slice(0, 200),
                  input.message.trim().slice(0, 4000),
                  input.category || 'ANNOUNCEMENT',
                  safeImageUrl,
                  input.attachmentUrl ?? null,
                  input.attachmentName ?? null,
                  effectiveAudienceRule,
                  input.targetCustomerId ?? null,
                  input.targetProjectId ?? null,
                  input.targetLocation ?? null,
                  JSON.stringify(channels),
                  input.templateId ?? null,
                  initialStatus,
                  input.scheduledAt ?? null,
                  input.expiresAt ?? null,
                  actor,
                  now,
                ]
              );
            }
          }
        }
        if (!res.rows[0]) {
          const existing = await db.query(
            `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, id]
          );
          if (existing.rows[0]) return mapUpdateRow(existing.rows[0]);
        }
        return mapUpdateRow(res.rows[0]);
      });
    }

    const db = getDb();
    if (cleanIdempotencyKey) {
      const existing = db
        .prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, id);
      if (existing) {
        return mapUpdateRow(existing);
      }
    }

    db.prepare(
      `INSERT INTO business_updates (
         id, organization_id, campaign_name, title, message, category, priority, update_source, action_label, icon_url,
         image_url, attachment_url, attachment_name,
         audience_rule, target_customer_id, target_customer_ids_json, target_segment_id,
         target_project_id, target_location, routing_mode, destination_url, channels_json,
         template_id, status, scheduled_at, expires_at, recall_policy_json, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`
    ).run(
      id,
      ctx.organizationId,
      cleanCampaignName,
      input.title.trim().slice(0, 200),
      input.message.trim().slice(0, 4000),
      input.category || 'ANNOUNCEMENT',
      cleanPriority,
      cleanUpdateSource,
      cleanActionLabel,
      safeIconUrl,
      safeImageUrl,
      input.attachmentUrl ?? null,
      input.attachmentName ?? null,
      effectiveAudienceRule,
      input.targetCustomerId ?? null,
      JSON.stringify(targetCustomerIds),
      input.targetSegmentId ?? null,
      input.targetProjectId ?? null,
      input.targetLocation ?? null,
      routingMode,
      safeDestUrl,
      JSON.stringify(channels),
      input.templateId ?? null,
      initialStatus,
      input.scheduledAt ?? null,
      input.expiresAt ?? null,
      JSON.stringify(mergedPolicyPayload),
      actor,
      now,
      now
    );

    const row = db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, id);
    return mapUpdateRow(row);
  },

  async editDraftUpdate(
    ctx: ScopeContext,
    updateId: string,
    patch: Partial<{
      title: string;
      message: string;
      category: BusinessUpdateCategory;
      imageUrl: string | null;
      attachmentUrl: string | null;
      attachmentName: string | null;
      audienceRule: BusinessUpdateAudienceRule;
      targetCustomerId: string | null;
      targetProjectId: string | null;
      targetLocation: string | null;
      channels: UpdateDeliveryChannel[];
      templateId: string | null;
      status: 'DRAFT' | 'REVIEW' | 'SCHEDULED';
      scheduledAt: string | null;
      expiresAt: string | null;
    }>
  ): Promise<BusinessUpdateRecord> {
    assertStaffContext(ctx);
    if (patch.title !== undefined || patch.message !== undefined) {
      assertValidTemplateContent({ title: patch.title ?? '', body: patch.message ?? '' });
    }
    let sanitizedPatchImage: string | null | undefined = undefined;
    if (patch.imageUrl !== undefined) {
      if (patch.imageUrl === null || !String(patch.imageUrl).trim()) {
        sanitizedPatchImage = null;
      } else {
        sanitizedPatchImage = sanitizePublicNotificationImageUrl(patch.imageUrl);
        if (!sanitizedPatchImage) {
          throw new TenantDomainError(
            400,
            'INVALID_NOTIFICATION_IMAGE_URL',
            'Notification image must be a valid public HTTPS image URL or uploaded notification banner.'
          );
        }
      }
    }
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async db => {
        const curRes = await db.query(
          `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2`,
          [ctx.organizationId, updateId]
        );
        const cur = curRes.rows[0];
        if (!cur) {
          throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
        }
        if (['PUBLISHED', 'ARCHIVED', 'CANCELLED'].includes(String(cur.status).toUpperCase())) {
          throw new TenantDomainError(
            409,
            'UPDATE_IMMUTABLE',
            'Historical published updates cannot be silently edited after delivery.'
          );
        }
        const existing = mapUpdateRow(cur);
        const now = new Date().toISOString();
        const nextChannels = patch.channels
          ? Array.from(new Set(['PERSONAL_SPACE', ...patch.channels]))
          : existing.channels;

        const updRes = await db.query(
          `UPDATE business_updates
           SET title = $1, message = $2, category = $3, image_url = $4, attachment_url = $5, attachment_name = $6,
               audience_rule = $7, target_customer_id = $8, target_project_id = $9, target_location = $10,
               channels_json = $11::jsonb, template_id = $12, status = $13, scheduled_at = $14::timestamptz,
               expires_at = $15::timestamptz, updated_at = $16::timestamptz
           WHERE organization_id = $17::uuid AND id = $18
           RETURNING *`,
          [
            (patch.title ?? existing.title).trim().slice(0, 200),
            (patch.message ?? existing.message).trim().slice(0, 4000),
            patch.category ?? existing.category,
            sanitizedPatchImage !== undefined ? sanitizedPatchImage : existing.imageUrl,
            patch.attachmentUrl !== undefined ? patch.attachmentUrl : existing.attachmentUrl,
            patch.attachmentName !== undefined ? patch.attachmentName : existing.attachmentName,
            patch.audienceRule ?? existing.audienceRule,
            patch.targetCustomerId !== undefined ? patch.targetCustomerId : existing.targetCustomerId,
            patch.targetProjectId !== undefined ? patch.targetProjectId : existing.targetProjectId,
            patch.targetLocation !== undefined ? patch.targetLocation : existing.targetLocation,
            JSON.stringify(nextChannels),
            patch.templateId !== undefined ? patch.templateId : existing.templateId,
            patch.status ?? existing.status,
            patch.scheduledAt !== undefined ? patch.scheduledAt : existing.scheduledAt,
            patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
            now,
            ctx.organizationId,
            updateId,
          ]
        );
        return mapUpdateRow(updRes.rows[0]);
      });
    }
    const db = getDb();
    const cur = db
      .prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, updateId) as any;
    if (!cur) {
      throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
    }
    if (['PUBLISHED', 'ARCHIVED', 'CANCELLED'].includes(String(cur.status).toUpperCase())) {
      throw new TenantDomainError(
        409,
        'UPDATE_IMMUTABLE',
        'Historical published updates cannot be silently edited after delivery.'
      );
    }
    const existing = mapUpdateRow(cur);
    const now = new Date().toISOString();
    const nextChannels = patch.channels
      ? Array.from(new Set(['PERSONAL_SPACE', ...patch.channels]))
      : existing.channels;

    db.prepare(
      `UPDATE business_updates
       SET title = ?, message = ?, category = ?, image_url = ?, attachment_url = ?, attachment_name = ?,
           audience_rule = ?, target_customer_id = ?, target_project_id = ?, target_location = ?,
           channels_json = ?, template_id = ?, status = ?, scheduled_at = ?, expires_at = ?, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(
      (patch.title ?? existing.title).trim().slice(0, 200),
      (patch.message ?? existing.message).trim().slice(0, 4000),
      patch.category ?? existing.category,
      sanitizedPatchImage !== undefined ? sanitizedPatchImage : existing.imageUrl,
      patch.attachmentUrl !== undefined ? patch.attachmentUrl : existing.attachmentUrl,
      patch.attachmentName !== undefined ? patch.attachmentName : existing.attachmentName,
      patch.audienceRule ?? existing.audienceRule,
      patch.targetCustomerId !== undefined ? patch.targetCustomerId : existing.targetCustomerId,
      patch.targetProjectId !== undefined ? patch.targetProjectId : existing.targetProjectId,
      patch.targetLocation !== undefined ? patch.targetLocation : existing.targetLocation,
      JSON.stringify(nextChannels),
      patch.templateId !== undefined ? patch.templateId : existing.templateId,
      patch.status ?? existing.status,
      patch.scheduledAt !== undefined ? patch.scheduledAt : existing.scheduledAt,
      patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
      now,
      ctx.organizationId,
      updateId
    );

    return mapUpdateRow(db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId));
  },

  async previewAudienceAndContent(
    ctx: ScopeContext,
    input: {
      title: string;
      message: string;
      category?: BusinessUpdateCategory;
      audienceRule: BusinessUpdateAudienceRule;
      targetCustomerId?: string | null;
      targetCustomerIds?: string[] | null;
      excludeCustomerIds?: string[] | null;
      targetSegmentId?: string | null;
      targetProjectId?: string | null;
      targetBookingId?: string | null;
      targetLocation?: string | null;
      routingMode?: ChannelRoutingMode;
      destinationUrl?: string | null;
      channels?: UpdateDeliveryChannel[];
    }
  ) {
    assertStaffContext(ctx);
    assertValidTemplateContent({ title: input.title, body: input.message });
    const usePg = isPostgresEnabled();
    const db = usePg ? null : getDb();
    let companyName = 'Your Company';
    let matched: Array<{ id: string; customer_name: string; city: string | null }> = [];
    if (usePg) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const orgRes = await pg.query(`SELECT display_name FROM organizations WHERE id = $1::uuid`, [ctx.organizationId]);
        companyName = String(orgRes.rows[0]?.display_name || 'Your Company');
        matched = await resolveRetentionAudiencePg(pg, ctx.organizationId, input);
      });
    } else {
      const orgRow = db!.prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
      companyName = String(orgRow?.display_name || 'Your Company');
      matched = resolveRetentionAudienceSqlite(ctx.organizationId, input);
    }
    const channels: UpdateDeliveryChannel[] =
      Array.isArray(input.channels) && input.channels.length > 0
        ? Array.from(new Set(input.channels))
        : ['PERSONAL_SPACE', 'WEB_PUSH'];
    const catKey = categoryPreferenceKey(input.category || 'ANNOUNCEMENT');

    let pushEligibleCount = 0;
    let whatsappEligibleCount = 0;
    let emailEligibleCount = 0;
    let smsEligibleCount = 0;
    let telegramEligibleCount = 0;
    const exclusionSummary: Record<string, number> = {};
    const excluded: Array<{ customerId: string; customerName: string; channel: string; reasonCode?: string; reason: string }> = [];
    const samplePreviews: Array<{
      customerId: string;
      customerName: string;
      renderedTitle: string;
      renderedBody: string;
      relationshipSpaceUrl: string;
      missingVariables: string[];
      smsSegments?: number;
    }> = [];

    const chunkMap = await loadCustomerChunkContext(ctx, matched.slice(0, 500), input.targetProjectId);
    const safeDest = sanitizeCampaignDestinationUrl(input.destinationUrl);

    for (const c of matched.slice(0, 500)) {
      const pCtx = chunkMap.get(c.id) || {
        customerId: c.id,
        customerName: c.customer_name,
        city: c.city,
        phone: null,
        email: null,
        telegramChatId: null,
        projectName: null,
        bookingReference: null,
        purchaseAmount: null,
        lastPurchaseDate: null,
      };
      const prefs = await universalCommEngine.getNotificationPreferences(ctx, c.id);
      const [activeSubs, activeFcmTokens] = channels.includes('WEB_PUSH')
        ? await Promise.all([
            webPushService.listActiveSubscriptions(ctx, c.id),
            fcmPushService.listActiveCustomerTokens(ctx, c.id),
          ])
        : [[], []];

      const consentMap = new Map<string, string>();
      if (usePg) {
        const cRows = await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const r = await pg.query<{ channel_type: string; consent_status: string }>(
            `SELECT channel_type, consent_status FROM customer_comm_consents
             WHERE organization_id = $1::uuid AND customer_id = $2`,
            [ctx.organizationId, c.id]
          );
          return r.rows;
        });
        for (const r of cRows) consentMap.set(String(r.channel_type).toUpperCase(), String(r.consent_status).toUpperCase());
      } else {
        const cRows = db!
          .prepare(`SELECT channel_type, consent_status FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ?`)
          .all(ctx.organizationId, c.id) as Array<{ channel_type: string; consent_status: string }>;
        for (const r of cRows) consentMap.set(String(r.channel_type).toUpperCase(), String(r.consent_status).toUpperCase());
      }

      for (const ch of channels) {
        if (ch === 'PERSONAL_SPACE') continue;
        const evalRes = evaluateSingleChannelEligibility({
          channel: ch,
          customer: pCtx,
          consentMap,
          optedOutAll: prefs.optedOutAll,
          webPushEnabled: prefs.webPushEnabled,
          categoryAllowed: Boolean(prefs.categoryPreferences[catKey]),
          activePushSubCount: activeSubs.length + activeFcmTokens.length,
          emailEnabled: prefs.emailEnabled,
          smsEnabled: prefs.smsEnabled,
          whatsappEnabled: prefs.whatsappEnabled,
          telegramEnabled: prefs.telegramEnabled,
        });
        if (!evalRes.eligible) {
          const code = evalRes.reasonCode || 'INELIGIBLE';
          exclusionSummary[code] = (exclusionSummary[code] || 0) + 1;
          excluded.push({
            customerId: c.id,
            customerName: c.customer_name,
            channel: ch,
            reasonCode: code,
            reason: evalRes.reason || 'Excluded by channel eligibility policy',
          });
        } else {
          if (ch === 'WEB_PUSH') pushEligibleCount++;
          else if (ch === 'WHATSAPP') whatsappEligibleCount++;
          else if (ch === 'EMAIL') emailEligibleCount++;
          else if (ch === 'SMS') smsEligibleCount++;
          else if (ch === 'TELEGRAM') telegramEligibleCount++;
        }
      }

      if (samplePreviews.length < 5) {
        const linkInfo = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: c.id, rotateIfExists: false }).catch(() => null);
        const builtLink = linkInfo ? buildCustomerRelationshipUrl(linkInfo.shortRelationshipPath) : null;
        const spaceUrl = builtLink
          ? builtLink.shareUrl || builtLink.effectiveUrl || linkInfo!.shortRelationshipPath
          : '/r/personal-space';
        const tRes = renderRetentionCampaignMessage(input.title, {
          customerName: c.customer_name,
          companyName,
          campaignName: input.title,
          projectName: pCtx.projectName,
          bookingReference: pCtx.bookingReference,
          purchaseAmount: pCtx.purchaseAmount,
          lastPurchaseDate: pCtx.lastPurchaseDate,
          customerCity: pCtx.city,
          relationshipSpaceUrl: spaceUrl,
          businessUpdateUrl: safeDest || spaceUrl,
        });
        const bRes = renderRetentionCampaignMessage(input.message, {
          customerName: c.customer_name,
          companyName,
          campaignName: input.title,
          projectName: pCtx.projectName,
          bookingReference: pCtx.bookingReference,
          purchaseAmount: pCtx.purchaseAmount,
          lastPurchaseDate: pCtx.lastPurchaseDate,
          customerCity: pCtx.city,
          relationshipSpaceUrl: spaceUrl,
          businessUpdateUrl: safeDest || spaceUrl,
        });
        samplePreviews.push({
          customerId: c.id,
          customerName: c.customer_name,
          renderedTitle: tRes.rendered,
          renderedBody: bRes.rendered,
          relationshipSpaceUrl: spaceUrl,
          missingVariables: Array.from(new Set([...tRes.missingVariables, ...bRes.missingVariables])),
          smsSegments: bRes.smsMetrics.segments,
        });
      }
    }

    return {
      totalMatched: matched.length,
      personalSpaceEligibleCount: matched.length,
      pushEligibleCount,
      whatsappEligibleCount,
      emailEligibleCount,
      smsEligibleCount,
      telegramEligibleCount,
      excludedCount: excluded.length,
      exclusionSummary,
      excluded: excluded.slice(0, 50),
      samplePreviews,
      channelCostGuidance: channels.map(ch => ({ channel: ch, ...CHANNEL_COST_GUIDANCE[ch] })),
      routingMode: input.routingMode || 'EXPLICIT',
      publicDomainConfigured: resolvePublicAppUrl().externalShareSafe,
    };
  },

  /**
   * Publishes an individual or bulk business update:
   * - Places personalized update inside every recipient's own Personal Customer Space (`My Updates`)
   * - Enqueues durable per-device Web Push (VAPID) notifications into `comm_outbox_messages`
   * - Enqueues durable Official WhatsApp Cloud API messages (strictly opt-in + approved template) into `comm_outbox_messages`
   * - Synchronizes deduplicated Customer 360 timeline events + Staff Notification Center alert
   */
  async publishUpdate(
    ctx: ScopeContext,
    updateId: string
  ): Promise<{
    update: BusinessUpdateRecord;
    totalRecipients: number;
    personalSpaceDelivered: number;
    webPushQueued: number;
    whatsappQueued: number;
    emailQueued: number;
    smsQueued: number;
    telegramQueued: number;
    suppressedCount: number;
  }> {
    assertStaffContext(ctx);
    const usePg = isPostgresEnabled();
    const db = usePg ? null : getDb();
    let cur: any;
    let companyName = 'Your Company';
    let orgLogoUrl: string | null = null;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const actorUuid = isValidUuid(actor) ? actor : null;
    let recipients: Array<{ id: string; customer_name: string; city: string | null }> = [];

    if (usePg) {
      const init = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const curRes = await pg.query(`SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
        const row = curRes.rows[0];
        if (!row) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
        const mapped = mapUpdateRow(row);
        if (mapped.status === 'ARCHIVED' || mapped.status === 'CANCELLED') {
          throw new TenantDomainError(409, 'UPDATE_NOT_PUBLISHABLE', `Cannot publish update in '${mapped.status}' status.`);
        }
        const orgRes = await pg.query(`SELECT display_name FROM organizations WHERE id = $1::uuid`, [ctx.organizationId]);
        const settingsRes = await pg.query(`SELECT branding->>'logoUrl' AS logo_url FROM organization_settings WHERE organization_id = $1::uuid`, [ctx.organizationId]);
        await pg.query(
          `UPDATE business_updates SET status = 'PUBLISHED', published_at = COALESCE(published_at, $1::timestamptz), updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
          [now, ctx.organizationId, updateId]
        );
        const recips = await resolveRetentionAudiencePg(pg, ctx.organizationId, {
          audienceRule: mapped.audienceRule,
          targetCustomerId: mapped.targetCustomerId,
          targetCustomerIds: mapped.targetCustomerIds,
          targetSegmentId: mapped.targetSegmentId,
          targetProjectId: mapped.targetProjectId,
          targetLocation: mapped.targetLocation,
        });
        return {
          row,
          mapped,
          cName: String(orgRes.rows[0]?.display_name || 'Your Company'),
          lUrl: settingsRes.rows[0]?.logo_url ? String(settingsRes.rows[0].logo_url) : null,
          recips,
        };
      });
      cur = init.row;
      companyName = init.cName;
      orgLogoUrl = init.lUrl;
      recipients = init.recips;
    } else {
      cur = db!
        .prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, updateId) as any;
      if (!cur) {
        throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
      }
      const checkUpd = mapUpdateRow(cur);
      if (checkUpd.status === 'ARCHIVED' || checkUpd.status === 'CANCELLED') {
        throw new TenantDomainError(409, 'UPDATE_NOT_PUBLISHABLE', `Cannot publish update in '${checkUpd.status}' status.`);
      }
      const orgRow = db!.prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
      const settingsRow = db!.prepare(`SELECT logo_url FROM saas_organization_settings WHERE organization_id = ?`).get(ctx.organizationId) as any;
      companyName = String(orgRow?.display_name || 'Your Company');
      orgLogoUrl = settingsRow?.logo_url ? String(settingsRow.logo_url) : null;
      db!.prepare(
        `UPDATE business_updates SET status = 'PUBLISHED', published_at = COALESCE(published_at, ?), updated_at = ? WHERE organization_id = ? AND id = ?`
      ).run(now, now, ctx.organizationId, updateId);
      recipients = resolveRetentionAudienceSqlite(ctx.organizationId, {
        audienceRule: checkUpd.audienceRule,
        targetCustomerId: checkUpd.targetCustomerId,
        targetCustomerIds: checkUpd.targetCustomerIds,
        targetSegmentId: checkUpd.targetSegmentId,
        targetProjectId: checkUpd.targetProjectId,
        targetLocation: checkUpd.targetLocation,
      });
    }
    const upd = mapUpdateRow(cur);
    const catKey = categoryPreferenceKey(upd.category);

    let personalSpaceDelivered = 0;
    let webPushQueued = 0;
    let whatsappQueued = 0;
    let emailQueued = 0;
    let smsQueued = 0;
    let telegramQueued = 0;
    let suppressedCount = 0;

    const insDeliverySqlite = usePg
      ? null
      : db!.prepare(
          `INSERT OR IGNORE INTO business_update_deliveries (
             id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
             channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
    const insActivitySqlite = usePg
      ? null
      : db!.prepare(
          `INSERT OR IGNORE INTO customer_activities (
             id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'BUSINESS_UPDATES', ?, ?, ?, ?)`
        );

    const writeDelivery = async (args: {
      id: string;
      customerId: string;
      renderedTitle: string;
      renderedBody: string;
      spaceUrl: string | null;
      channel: UpdateDeliveryChannel;
      status: string;
      outboxMessageId: string | null;
      errorMessage: string | null;
    }): Promise<boolean> => {
      if (usePg) {
        return withPostgresTransaction({ tenantContext: ctx }, async pg => {
          const r = await pg.query(
            `INSERT INTO business_update_deliveries (
               id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
               channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $12::timestamptz)
             ON CONFLICT (organization_id, update_id, customer_id, channel) DO NOTHING`,
            [args.id, ctx.organizationId, updateId, args.customerId, args.renderedTitle, args.renderedBody, args.spaceUrl, args.channel, args.status, args.outboxMessageId, args.errorMessage, now]
          );
          return (r.rowCount || 0) > 0;
        });
      }
      const info = insDeliverySqlite!.run(args.id, ctx.organizationId, updateId, args.customerId, args.renderedTitle, args.renderedBody, args.spaceUrl, args.channel, args.status, args.outboxMessageId, args.errorMessage, now, now);
      return info.changes > 0;
    };

    const writeActivity = async (args: {
      customerId: string;
      activityType: string;
      title: string;
      details: Record<string, unknown>;
      dedupeKey: string;
    }) => {
      try {
        if (usePg) {
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            await pg.query(
              `INSERT INTO customer_activities (
                 id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
               ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, 'BUSINESS_UPDATES', $7, $8::uuid, $9::timestamptz, $9::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [`act_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, args.customerId, args.activityType, args.title, JSON.stringify(args.details), args.dedupeKey, actorUuid, now]
            );
          });
        } else {
          insActivitySqlite!.run(`act_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, args.customerId, args.activityType, args.title, JSON.stringify(args.details), args.dedupeKey, actor, now, now);
        }
      } catch {}
    };

    // Process recipients in bounded chunks with O(1) batch context loading per chunk (no N+1 queries)
    const CHUNK_SIZE = 100;
    const safeDestUrl = sanitizeCampaignDestinationUrl(upd.destinationUrl);
    for (let i = 0; i < recipients.length; i += CHUNK_SIZE) {
      const chunk = recipients.slice(i, i + CHUNK_SIZE);
      const chunkCtxMap = await loadCustomerChunkContext(ctx, chunk, upd.targetProjectId);
      for (const c of chunk) {
        const pCtx = chunkCtxMap.get(c.id) || {
          customerId: c.id,
          customerName: c.customer_name,
          city: c.city,
          phone: null,
          email: null,
          telegramChatId: null,
          projectName: null,
          bookingReference: null,
          purchaseAmount: null,
          lastPurchaseDate: null,
        };
        let shortPath = '/r/personal-space';
        try {
          const linkRes = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: c.id, rotateIfExists: false });
          shortPath = linkRes.shortRelationshipPath;
        } catch {
          shortPath = '';
        }
        const canonicalSpaceUrl = shortPath
          ? (() => {
              const built = buildCustomerRelationshipUrl(shortPath);
              return built.shareUrl || built.effectiveUrl || shortPath;
            })()
          : '';

        const titleRendered = renderRetentionCampaignMessage(upd.title, {
          customerName: c.customer_name,
          companyName,
          campaignName: upd.title,
          projectName: pCtx.projectName,
          bookingReference: pCtx.bookingReference,
          purchaseAmount: pCtx.purchaseAmount,
          lastPurchaseDate: pCtx.lastPurchaseDate,
          customerCity: pCtx.city,
          relationshipSpaceUrl: canonicalSpaceUrl,
          businessUpdateUrl: safeDestUrl || canonicalSpaceUrl,
        }).rendered;
        const bodyRendered = renderRetentionCampaignMessage(upd.message, {
          customerName: c.customer_name,
          companyName,
          campaignName: upd.title,
          projectName: pCtx.projectName,
          bookingReference: pCtx.bookingReference,
          purchaseAmount: pCtx.purchaseAmount,
          lastPurchaseDate: pCtx.lastPurchaseDate,
          customerCity: pCtx.city,
          relationshipSpaceUrl: canonicalSpaceUrl,
          businessUpdateUrl: safeDestUrl || canonicalSpaceUrl,
        }).rendered;

        // 1. Personal Customer Space permanent feed delivery (always enabled when published)
        const psInserted = await writeDelivery({
          id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
          customerId: c.id,
          renderedTitle: titleRendered,
          renderedBody: bodyRendered,
          spaceUrl: canonicalSpaceUrl || null,
          channel: 'PERSONAL_SPACE',
          status: 'DELIVERED',
          outboxMessageId: null,
          errorMessage: null,
        });
        if (psInserted) {
          personalSpaceDelivered++;
          if (upd.recallPolicy && (upd.recallPolicy as any).enabled) {
            try {
              const { updateRecallService } = await import('./updateRecallService.ts');
              await updateRecallService.scheduleRecallsForUpdate({
                organizationId: ctx.organizationId,
                updateId: upd.id,
                customerIds: [c.id],
                policyRaw: upd.recallPolicy,
              });
            } catch {}
          }
        }

        // In-app Customer Notification record + live WebSocket notification.created broadcast
        try {
          const notifId = `vntf_${crypto.randomUUID().slice(0, 12)}`;
          let insertedNotifRow: any = null;
          if (usePg) {
            insertedNotifRow = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
              const r = await pg.query(
                `INSERT INTO viyaan_notifications (
                   id, organization_id, audience_type, customer_id, user_id, event_type, priority,
                   title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, metadata_json, created_at
                 ) VALUES ($1, $2::uuid, 'CUSTOMER', $3, NULL, $4, 'RELEVANT', $5, $6, $7, $8, $9, false, 'IN_APP', $10::jsonb, $11::timestamptz)
                 ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
                 RETURNING *`,
                [
                  notifId,
                  ctx.organizationId,
                  c.id,
                  upd.category,
                  titleRendered.slice(0, 180),
                  bodyRendered.slice(0, 1000),
                  shortPath || null,
                  `bupd:${updateId}`,
                  `bupd_inapp:${updateId}:${c.id}`,
                  JSON.stringify({ updateId, category: upd.category }),
                  now,
                ]
              );
              return r.rows[0] || null;
            });
          } else {
            const info = db!.prepare(
              `INSERT INTO viyaan_notifications (
                 id, organization_id, audience_type, customer_id, user_id, event_type, priority,
                 title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, metadata_json, created_at
               ) VALUES (?, ?, 'CUSTOMER', ?, NULL, ?, 'RELEVANT', ?, ?, ?, ?, ?, 0, 'IN_APP', ?, ?)
               ON CONFLICT(organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`
            ).run(
              notifId,
              ctx.organizationId,
              c.id,
              upd.category,
              titleRendered.slice(0, 180),
              bodyRendered.slice(0, 1000),
              shortPath || null,
              `bupd:${updateId}`,
              `bupd_inapp:${updateId}:${c.id}`,
              JSON.stringify({ updateId, category: upd.category }),
              now
            );
            if (info.changes > 0) {
              insertedNotifRow = db!.prepare(`SELECT * FROM viyaan_notifications WHERE id = ?`).get(notifId);
            }
          }
          if (insertedNotifRow) {
            publishConnectEvent({
              type: 'notification.created',
              organizationId: ctx.organizationId,
              audience: 'STAFF_AND_CUSTOMER',
              customerId: c.id,
              payload: {
                notification: {
                  id: String(insertedNotifRow.id),
                  organizationId: ctx.organizationId,
                  audienceType: 'CUSTOMER',
                  customerId: c.id,
                  userId: null,
                  eventType: String(insertedNotifRow.event_type || upd.category),
                  priority: String(insertedNotifRow.priority || 'RELEVANT'),
                  title: String(insertedNotifRow.title),
                  body: String(insertedNotifRow.body),
                  deepLink: insertedNotifRow.deep_link ?? null,
                  isRead: false,
                  readAt: null,
                  deliveryChannel: String(insertedNotifRow.delivery_channel || 'IN_APP'),
                  metadata: { updateId, category: upd.category },
                  createdAt: String(insertedNotifRow.created_at || now),
                },
              },
            });
          }
        } catch {}

        // Customer 360 timeline sync (idempotent)
        await writeActivity({
          customerId: c.id,
          activityType: 'UPDATE_PUBLISHED',
          title: `Published update: ${titleRendered}`,
          details: { updateId, category: upd.category, channels: upd.channels },
          dedupeKey: `bupd_pub:${updateId}:${c.id}`,
        });

        const prefs = await universalCommEngine.getNotificationPreferences(ctx, c.id);
        const [activeSubs, activeFcmTokens] = upd.channels.includes('WEB_PUSH')
          ? await Promise.all([
              webPushService.listActiveSubscriptions(ctx, c.id),
              fcmPushService.listActiveCustomerTokens(ctx, c.id),
            ])
          : [[], []];

        // Load all channel consents for this customer once
        const consentMap = new Map<string, string>();
        if (usePg) {
          const cRows = await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
            const r = await pg.query<{ channel_type: string; consent_status: string }>(
              `SELECT channel_type, consent_status FROM customer_comm_consents
               WHERE organization_id = $1::uuid AND customer_id = $2`,
              [ctx.organizationId, c.id]
            );
            return r.rows;
          });
          for (const r of cRows) consentMap.set(String(r.channel_type).toUpperCase(), String(r.consent_status).toUpperCase());
        } else {
          const cRows = db!
            .prepare(`SELECT channel_type, consent_status FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ?`)
            .all(ctx.organizationId, c.id) as Array<{ channel_type: string; consent_status: string }>;
          for (const r of cRows) consentMap.set(String(r.channel_type).toUpperCase(), String(r.consent_status).toUpperCase());
        }

        const evalByChannel = new Map<UpdateDeliveryChannel, { eligible: boolean; recipientAddress: string | null; reason?: string }>();
        for (const ch of upd.channels) {
          evalByChannel.set(
            ch,
            evaluateSingleChannelEligibility({
              channel: ch,
              customer: pCtx,
              consentMap,
              optedOutAll: prefs.optedOutAll,
              webPushEnabled: prefs.webPushEnabled,
              categoryAllowed: Boolean(prefs.categoryPreferences[catKey]),
              activePushSubCount: activeSubs.length + activeFcmTokens.length,
              emailEnabled: prefs.emailEnabled,
              smsEnabled: prefs.smsEnabled,
              whatsappEnabled: prefs.whatsappEnabled,
              telegramEnabled: prefs.telegramEnabled,
            })
          );
        }
        const selectedChannels = selectChannelsForRecipient(upd.channels, evalByChannel, upd.routingMode);

        // 2. Durable Browser Push (VAPID) delivery
        if (upd.channels.includes('WEB_PUSH')) {
          const pushEval = evalByChannel.get('WEB_PUSH');
          if (!selectedChannels.includes('WEB_PUSH') || !pushEval?.eligible) {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: 'WEB_PUSH',
              status: 'SUPPRESSED',
              outboxMessageId: null,
              errorMessage: pushEval?.reason || 'Skipped by lowest-cost channel routing',
            });
            suppressedCount++;
          } else {
            let firstOutboxId: string | null = null;
            let queuedAny = false;
            for (const tok of activeFcmTokens.slice(0, 10)) {
              const enq = await universalCommEngine.enqueueMessage(ctx, {
                customerId: c.id,
                campaignId: updateId,
                channel: 'WEB_PUSH',
                providerName: 'firebase_fcm',
                messageCategory: 'RELATIONSHIP_UPDATE',
                recipientAddress: `fcm:${tok.id}`,
                subject: titleRendered,
                bodyText: bodyRendered,
                payload: {
                  pushProvider: 'FCM',
                  fcmTokenId: tok.id,
                  updateId,
                  campaignId: updateId,
                  category: upd.category,
                  deepLink: safeDestUrl || null,
                  section: 'updates',
                  icon: orgLogoUrl,
                  ...(upd.imageUrl ? { image: sanitizePublicNotificationImageUrl(upd.imageUrl) } : {}),
                  audienceType: 'CUSTOMER',
                },
                idempotencyKey: `bupd_fcm:${updateId}:${c.id}:${tok.id}`,
              });
              if (!enq.suppressed) {
                queuedAny = true;
                if (!firstOutboxId) firstOutboxId = enq.message.id;
              }
            }
            for (const sub of activeSubs.slice(0, 5)) {
              const enq = await universalCommEngine.enqueueMessage(ctx, {
                customerId: c.id,
                campaignId: updateId,
                channel: 'WEB_PUSH',
                messageCategory: 'RELATIONSHIP_UPDATE',
                recipientAddress: sub.endpoint,
                subject: titleRendered,
                bodyText: bodyRendered,
                payload: {
                  pushProvider: 'VAPID',
                  updateId,
                  campaignId: updateId,
                  category: upd.category,
                  deepLink: safeDestUrl || null,
                  section: 'updates',
                  icon: orgLogoUrl,
                  ...(upd.imageUrl ? { image: sanitizePublicNotificationImageUrl(upd.imageUrl) } : {}),
                  subscriptionId: sub.id,
                  audienceType: 'CUSTOMER',
                },
                idempotencyKey: `bupd_push:${updateId}:${c.id}:${sub.id}`,
              });
              if (!enq.suppressed) {
                queuedAny = true;
                if (!firstOutboxId) firstOutboxId = enq.message.id;
              }
            }
            if (queuedAny) {
              await writeDelivery({
                id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
                customerId: c.id,
                renderedTitle: titleRendered,
                renderedBody: bodyRendered,
                spaceUrl: canonicalSpaceUrl || null,
                channel: 'WEB_PUSH',
                status: 'QUEUED',
                outboxMessageId: firstOutboxId,
                errorMessage: null,
              });
              webPushQueued++;
              await writeActivity({
                customerId: c.id,
                activityType: 'NOTIFICATION_QUEUED',
                title: `Browser notification queued: ${titleRendered}`,
                details: { updateId, outboxMessageId: firstOutboxId, channel: 'WEB_PUSH' },
                dedupeKey: `bupd_pushq:${updateId}:${c.id}`,
              });
            } else {
              suppressedCount++;
            }
          }
        }

        // 3. Official Bulk WhatsApp, Email, SMS, and Telegram via unified durable outbox
        const outboundChannels: Array<Exclude<UpdateDeliveryChannel, 'PERSONAL_SPACE' | 'WEB_PUSH'>> = [
          'WHATSAPP',
          'EMAIL',
          'SMS',
          'TELEGRAM',
        ];
        for (const ch of outboundChannels) {
          if (!upd.channels.includes(ch)) continue;
          const ev = evalByChannel.get(ch);
          if (!selectedChannels.includes(ch) || !ev?.eligible || !ev.recipientAddress) {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: ch,
              status: 'SUPPRESSED',
              outboxMessageId: null,
              errorMessage: ev?.reason || 'Skipped by lowest-cost channel routing',
            });
            suppressedCount++;
            continue;
          }

          const enq = await universalCommEngine.enqueueMessage(ctx, {
            customerId: c.id,
            campaignId: updateId,
            channel: ch,
            messageCategory: 'CAMPAIGN',
            recipientAddress: ev.recipientAddress,
            templateId: upd.templateId || null,
            subject: titleRendered,
            bodyText: bodyRendered,
            payload: {
              updateId,
              campaignId: updateId,
              relationshipSpaceUrl: canonicalSpaceUrl || null,
              destinationUrl: safeDestUrl || canonicalSpaceUrl || null,
              customerName: c.customer_name,
              ...(ch === 'EMAIL'
                ? {
                    htmlBody: renderSafeCampaignEmailHtml({
                      title: titleRendered,
                      bodyText: bodyRendered,
                      companyName,
                      ctaUrl: safeDestUrl || canonicalSpaceUrl || null,
                    }),
                  }
                : {}),
            },
            idempotencyKey: `bupd_${ch === 'WHATSAPP' ? 'wa' : ch.toLowerCase()}:${updateId}:${c.id}`,
          });

          if (enq.suppressed) {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: ch,
              status: 'SUPPRESSED',
              outboxMessageId: enq.message.id,
              errorMessage: enq.message.errorMessage || 'Suppressed by communication policy',
            });
            suppressedCount++;
          } else {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: ch,
              status: 'QUEUED',
              outboxMessageId: enq.message.id,
              errorMessage: null,
            });
            if (ch === 'WHATSAPP') whatsappQueued++;
            else if (ch === 'EMAIL') emailQueued++;
            else if (ch === 'SMS') smsQueued++;
            else if (ch === 'TELEGRAM') telegramQueued++;
          }
        }
      }
    }

    // Persist frozen audience snapshot summary on business_updates (best-effort if pre-0042 PG)
    const snapshotJson = JSON.stringify({
      totalMatched: recipients.length,
      eligibleCustomers: recipients.length,
      excludedCustomers: suppressedCount,
      publishedAt: now,
    });
    try {
      if (usePg) {
        await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          await pg.query(
            `UPDATE business_updates SET audience_snapshot_json = $1::jsonb WHERE organization_id = $2::uuid AND id = $3`,
            [snapshotJson, ctx.organizationId, updateId]
          );
        });
      } else {
        db!.prepare(`UPDATE business_updates SET audience_snapshot_json = ? WHERE organization_id = ? AND id = ?`).run(
          snapshotJson,
          ctx.organizationId,
          updateId
        );
      }
    } catch {}

    // Emit Employee Notification Center summary alert
    try {
      await notificationIntelligenceService.emitNotification(ctx, {
        audienceType: 'STAFF',
        eventType: 'UPDATE_PUBLISHED',
        priority: 'RELEVANT',
        title: `Campaign Published — ${upd.title}`,
        body: `Added to ${personalSpaceDelivered} space(s); queued Push=${webPushQueued}, Email=${emailQueued}, WhatsApp=${whatsappQueued}, SMS=${smsQueued}, Telegram=${telegramQueued}.`,
        deepLink: `/workspaces/${ctx.organizationId}/campaigns`,
        groupKey: `bupd:${updateId}`,
        dedupeKey: `staff_bupd_pub:${updateId}`,
      });
    } catch {}

    const refreshed = usePg
      ? await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          const r = await pg.query(`SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
          return mapUpdateRow(r.rows[0]);
        })
      : mapUpdateRow(
          db!.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId)
        );
    return {
      update: refreshed,
      totalRecipients: recipients.length,
      personalSpaceDelivered,
      webPushQueued,
      whatsappQueued,
      emailQueued,
      smsQueued,
      telegramQueued,
      suppressedCount,
    };
  },

  /**
   * H1 + M1 + Bug A Production Hardening:
   * - For INDIVIDUAL customer updates (Customer 360 single-recipient updates): publishes immediately
   *   and reliably — persisting the update, Personal Space delivery, atomic customer notification +
   *   WEB_PUSH outbox via `notificationIntelligenceService.emitNotification()` (with instant live WS
   *   `notification.created`), and failing honestly if notification creation fails. Works identically
   *   on both Migration 0001–0040 and 0001–0043 schemas.
   * - For multi-recipient / bulk campaigns: enqueues O(1) keyset async materialization on Migration 0042+
   *   via SAVEPOINT, and gracefully falls back to bounded `publishUpdate()` on pre-0042 PostgreSQL schemas
   *   instead of failing with HTTP 500 (`42703: column "audience_snapshot_json" does not exist`).
   */
  async enqueueAsyncPublish(
    ctx: ScopeContext,
    updateId: string,
    opts?: { precomputedTotal?: number | null }
  ): Promise<{
    accepted: true;
    correlationId: string;
    update: BusinessUpdateRecord;
    updateId: string;
    notificationId?: string | null;
    outboxMessageId?: string | null;
    deliveryState: 'QUEUED' | 'DELIVERED' | 'SENT' | 'FAILED';
    retryable: boolean;
    totalRecipients: number;
    personalSpaceDelivered?: number;
    webPushQueued?: number;
    recallScheduledCount?: number;
    fallbackReason?: string | null;
    materializationStatus: 'QUEUED' | 'COMPLETED';
    materializationCursor: number;
    materializationTotal: number;
  }> {
    assertStaffContext(ctx);
    const usePg = isPostgresEnabled();
    const now = new Date().toISOString();
    const correlationId =
      'requestId' in ctx && ctx.requestId ? String(ctx.requestId) : `pub_${crypto.randomUUID().slice(0, 10)}`;

    // Load current update and verify state first
    const existingRow = usePg
      ? await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const r = await pg.query(
            `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, updateId]
          );
          return r.rows[0] || null;
        })
      : getDb()
          .prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`)
          .get(ctx.organizationId, updateId);

    if (!existingRow) {
      throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
    }
    const existingUpdate = mapUpdateRow(existingRow);
    if (existingUpdate.status === 'ARCHIVED' || existingUpdate.status === 'CANCELLED') {
      throw new TenantDomainError(
        409,
        'UPDATE_NOT_PUBLISHABLE',
        `Cannot publish update in '${existingUpdate.status}' status.`
      );
    }

    // ── PATH 1: INDIVIDUAL Single-Customer Update (Customer 360 direct publish) ──
    if (existingUpdate.audienceRule === 'INDIVIDUAL') {
      const targetCustomerId = String(existingUpdate.targetCustomerId || '').trim();
      if (!targetCustomerId) {
        throw new TenantDomainError(400, 'TARGET_CUSTOMER_REQUIRED', 'Individual update requires a valid target customer.');
      }

      let customerRecord: { id: string; customer_name: string; city: string | null } | null = null;
      let companyName = 'Your Company';
      if (usePg) {
        const lookup = await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const cRes = await pg.query<{ id: string; customer_name: string; city: string | null }>(
            `SELECT id, customer_name, city FROM customers
             WHERE organization_id = $1::uuid AND id = $2
               AND COALESCE(UPPER(customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED')
             LIMIT 1`,
            [ctx.organizationId, targetCustomerId]
          );
          const oRes = await pg.query<{ display_name: string }>(
            `SELECT display_name FROM organizations WHERE id = $1::uuid LIMIT 1`,
            [ctx.organizationId]
          );
          return {
            cust: cRes.rows[0] || null,
            orgName: String(oRes.rows[0]?.display_name || 'Your Company'),
          };
        });
        customerRecord = lookup.cust;
        companyName = lookup.orgName;
      } else {
        const db = getDb();
        customerRecord =
          (db
            .prepare(
              `SELECT id, customer_name, city FROM customers
               WHERE organization_id = ? AND id = ? AND deleted_at IS NULL
                 AND COALESCE(UPPER(customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED')
               LIMIT 1`
            )
            .get(ctx.organizationId, targetCustomerId) as any) || null;
        const oRow = db.prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
        companyName = String(oRow?.display_name || 'Your Company');
      }

      if (!customerRecord) {
        throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Target customer was not found in this organization.');
      }

      const chunkCtxMap = await loadCustomerChunkContext(ctx, [customerRecord], existingUpdate.targetProjectId);
      const pCtx = chunkCtxMap.get(customerRecord.id) || {
        customerId: customerRecord.id,
        customerName: customerRecord.customer_name,
        city: customerRecord.city,
        phone: null,
        email: null,
        telegramChatId: null,
        projectName: null,
        bookingReference: null,
        purchaseAmount: null,
        lastPurchaseDate: null,
      };
      let shortPath = '';
      try {
        const linkRes = await relationshipSpaceService.issueShortShareLink(ctx, {
          customerId: customerRecord.id,
          rotateIfExists: false,
        });
        shortPath = linkRes.shortRelationshipPath;
      } catch {}

      const builtSpaceUrl = shortPath ? buildCustomerRelationshipUrl(shortPath) : null;
      const canonicalSpaceUrl = builtSpaceUrl
        ? builtSpaceUrl.shareUrl || builtSpaceUrl.effectiveUrl || shortPath
        : '';
      const safeDestUrl = sanitizeCampaignDestinationUrl(existingUpdate.destinationUrl);

      const titleRendered = renderRetentionCampaignMessage(existingUpdate.title, {
        customerName: customerRecord.customer_name,
        companyName,
        campaignName: existingUpdate.title,
        projectName: pCtx.projectName,
        bookingReference: pCtx.bookingReference,
        purchaseAmount: pCtx.purchaseAmount,
        lastPurchaseDate: pCtx.lastPurchaseDate,
        customerCity: pCtx.city,
        relationshipSpaceUrl: canonicalSpaceUrl,
        businessUpdateUrl: safeDestUrl || canonicalSpaceUrl,
      }).rendered;
      const bodyRendered = renderRetentionCampaignMessage(existingUpdate.message, {
        customerName: customerRecord.customer_name,
        companyName,
        campaignName: existingUpdate.title,
        projectName: pCtx.projectName,
        bookingReference: pCtx.bookingReference,
        purchaseAmount: pCtx.purchaseAmount,
        lastPurchaseDate: pCtx.lastPurchaseDate,
        customerCity: pCtx.city,
        relationshipSpaceUrl: canonicalSpaceUrl,
        businessUpdateUrl: safeDestUrl || canonicalSpaceUrl,
      }).rendered;

      const priorStatus = existingUpdate.status;

      // Step 1: Persist PUBLISHED status & Personal Space delivery record (schema-compatible with 0036–0043)
      const individualSnapJson = JSON.stringify({
        totalMatched: 1,
        eligibleCustomers: 1,
        excludedCustomers: 0,
        frozenAt: now,
      });
      const persistedUpdate = usePg
        ? await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            let updRow: any;
            try {
              await pg.query(`SAVEPOINT sp_bupd_ind_pub`);
              const r = await pg.query(
                `UPDATE business_updates
                 SET status = 'PUBLISHED',
                     published_at = COALESCE(published_at, $1::timestamptz),
                     audience_snapshot_json = $2::jsonb,
                     materialization_cursor = 1,
                     materialization_total = 1,
                     materialization_status = 'COMPLETED',
                     scheduled_claimed_at = NULL,
                     updated_at = $1::timestamptz
                 WHERE organization_id = $3::uuid AND id = $4
                 RETURNING *`,
                [now, individualSnapJson, ctx.organizationId, updateId]
              );
              updRow = r.rows[0];
              await pg.query(`RELEASE SAVEPOINT sp_bupd_ind_pub`);
            } catch (colErr: any) {
              if (colErr?.code !== '42703') throw colErr;
              await pg.query(`ROLLBACK TO SAVEPOINT sp_bupd_ind_pub`);
              const r = await pg.query(
                `UPDATE business_updates
                 SET status = 'PUBLISHED',
                     published_at = COALESCE(published_at, $1::timestamptz),
                     updated_at = $1::timestamptz
                 WHERE organization_id = $2::uuid AND id = $3
                 RETURNING *`,
                [now, ctx.organizationId, updateId]
              );
              updRow = r.rows[0];
            }
            await pg.query(
              `INSERT INTO business_update_deliveries (
                 id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
                 channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
               ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, 'PERSONAL_SPACE', 'DELIVERED', NULL, NULL, $8::timestamptz, $8::timestamptz)
               ON CONFLICT (organization_id, update_id, customer_id, channel) DO NOTHING`,
              [
                `bdel_${crypto.randomUUID().slice(0, 12)}`,
                ctx.organizationId,
                updateId,
                customerRecord!.id,
                titleRendered,
                bodyRendered,
                canonicalSpaceUrl || null,
                now,
              ]
            );
            return mapUpdateRow(updRow);
          })
        : (() => {
            const db = getDb();
            db.transaction(() => {
              db.prepare(
                `UPDATE business_updates
                 SET status = 'PUBLISHED',
                     published_at = COALESCE(published_at, ?),
                     audience_snapshot_json = ?,
                     materialization_cursor = 1,
                     materialization_total = 1,
                     materialization_status = 'COMPLETED',
                     scheduled_claimed_at = NULL,
                     updated_at = ?
                 WHERE organization_id = ? AND id = ?`
              ).run(now, individualSnapJson, now, ctx.organizationId, updateId);
              db.prepare(
                `INSERT OR IGNORE INTO business_update_deliveries (
                   id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
                   channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PERSONAL_SPACE', 'DELIVERED', NULL, NULL, ?, ?)`
              ).run(
                `bdel_${crypto.randomUUID().slice(0, 12)}`,
                ctx.organizationId,
                updateId,
                customerRecord!.id,
                titleRendered,
                bodyRendered,
                canonicalSpaceUrl || null,
                now,
                now
              );
            })();
            return mapUpdateRow(
              db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId)
            );
          })();

      // Step 2: Emit atomic customer notification + WEB_PUSH outbox + live WS `notification.created`!
      // If notification persistence/enqueue fails, revert update back to priorStatus and fail honestly (zero false success).
      let emitted: Awaited<ReturnType<typeof notificationIntelligenceService.emitNotification>>;
      try {
        emitted = await notificationIntelligenceService.emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: customerRecord.id,
          eventType: existingUpdate.category,
          title: titleRendered.slice(0, 180),
          body: bodyRendered.slice(0, 1000),
          imageUrl: existingUpdate.imageUrl ? sanitizePublicNotificationImageUrl(existingUpdate.imageUrl) : null,
          deepLink: safeDestUrl || shortPath || null,
          groupKey: `bupd:${updateId}`,
          dedupeKey: `bupd_inapp:${updateId}:${customerRecord.id}`,
          metadata: {
            updateId,
            category: existingUpdate.category,
            correlationId,
            ...(existingUpdate.imageUrl ? { imageUrl: sanitizePublicNotificationImageUrl(existingUpdate.imageUrl) } : {}),
          },
        });
      } catch (notifErr) {
        if (priorStatus !== 'PUBLISHED') {
          try {
            if (usePg) {
              await withPostgresTransaction({ tenantContext: ctx }, async pg => {
                await pg.query(
                  `UPDATE business_updates SET status = $1, published_at = NULL, updated_at = $2::timestamptz WHERE organization_id = $3::uuid AND id = $4`,
                  [priorStatus, new Date().toISOString(), ctx.organizationId, updateId]
                );
                await pg.query(
                  `DELETE FROM business_update_deliveries WHERE organization_id = $1::uuid AND update_id = $2 AND customer_id = $3`,
                  [ctx.organizationId, updateId, customerRecord!.id]
                );
              });
            } else {
              const db = getDb();
              db.transaction(() => {
                db.prepare(`UPDATE business_updates SET status = ?, published_at = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
                  priorStatus,
                  new Date().toISOString(),
                  ctx.organizationId,
                  updateId
                );
                db.prepare(`DELETE FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND customer_id = ?`).run(
                  ctx.organizationId,
                  updateId,
                  customerRecord!.id
                );
              })();
            }
          } catch {}
        }
        throw notifErr;
      }

      // Step 3: Record honest WEB_PUSH delivery row + Customer 360 activity (idempotent)
      const pushDeliveryStatus = emitted.webPushQueued ? 'QUEUED' : 'SUPPRESSED';
      try {
        const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
        const actorUuid = isValidUuid(actor) ? actor : null;
        if (usePg) {
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            if (existingUpdate.channels.includes('WEB_PUSH')) {
              await pg.query(
                `INSERT INTO business_update_deliveries (
                   id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
                   channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
                 ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, 'WEB_PUSH', $8, $9, $10, $11::timestamptz, $11::timestamptz)
                 ON CONFLICT (organization_id, update_id, customer_id, channel) DO NOTHING`,
                [
                  `bdel_${crypto.randomUUID().slice(0, 12)}`,
                  ctx.organizationId,
                  updateId,
                  customerRecord!.id,
                  titleRendered,
                  bodyRendered,
                  canonicalSpaceUrl || null,
                  pushDeliveryStatus,
                  emitted.notification.outboxMessageId,
                  emitted.webPushQueued ? null : (emitted.fallbackReason || 'In-app only; no active Web Push device'),
                  now,
                ]
              );
            }
            await pg.query(
              `INSERT INTO customer_activities (
                 id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
               ) VALUES ($1, $2::uuid, $3, 'UPDATE_PUBLISHED', $4, $5::jsonb, 'BUSINESS_UPDATES', $6, $7::uuid, $8::timestamptz, $8::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [
                `act_${crypto.randomUUID().slice(0, 12)}`,
                ctx.organizationId,
                customerRecord!.id,
                `Published update: ${titleRendered}`,
                JSON.stringify({ updateId, notificationId: emitted.notification.id, category: existingUpdate.category, correlationId }),
                `bupd_pub:${updateId}:${customerRecord!.id}`,
                actorUuid,
                now,
              ]
            );
          });
        } else {
          const db = getDb();
          if (existingUpdate.channels.includes('WEB_PUSH')) {
            db.prepare(
              `INSERT OR IGNORE INTO business_update_deliveries (
                 id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
                 channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 'WEB_PUSH', ?, ?, ?, ?, ?)`
            ).run(
              `bdel_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              updateId,
              customerRecord.id,
              titleRendered,
              bodyRendered,
              canonicalSpaceUrl || null,
              pushDeliveryStatus,
              emitted.notification.outboxMessageId,
              emitted.webPushQueued ? null : (emitted.fallbackReason || 'In-app only; no active Web Push device'),
              now,
              now
            );
          }
          db.prepare(
            `INSERT OR IGNORE INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES (?, ?, ?, 'UPDATE_PUBLISHED', ?, ?, 'BUSINESS_UPDATES', ?, ?, ?, ?)`
          ).run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            customerRecord.id,
            `Published update: ${titleRendered}`,
            JSON.stringify({ updateId, notificationId: emitted.notification.id, category: existingUpdate.category, correlationId }),
            `bupd_pub:${updateId}:${customerRecord.id}`,
            actor,
            now,
            now
          );
        }
      } catch {}

      let recallScheduledCount = 0;
      if (existingUpdate.recallPolicy && (existingUpdate.recallPolicy as any).enabled) {
        try {
          const { updateRecallService } = await import('./updateRecallService.ts');
          const rRes = await updateRecallService.scheduleRecallsForUpdate({
            organizationId: ctx.organizationId,
            updateId: persistedUpdate.id,
            customerIds: [customerRecord.id],
            policyRaw: existingUpdate.recallPolicy,
          });
          recallScheduledCount = rRes.scheduledCount;
        } catch {}
      }

      // Record customer-safe UPDATE_PUBLISHED event in Activity Timeline
      try {
        const actId = `act_${crypto.randomUUID().slice(0, 12)}`;
        const pubAt = persistedUpdate.publishedAt || now;
        if (isPostgresEnabled()) {
          await withPostgresTransaction(
            { tenantContext: { organizationId: ctx.organizationId, source: 'system' } },
            async db => {
              await db.query(
                `INSERT INTO customer_activities (
                   id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
                 ) VALUES ($1, $2::uuid, $3, 'UPDATE_PUBLISHED', $4, $5::jsonb, 'RELATIONSHIP_SPACE', $6, NULL, $7::timestamptz, $7::timestamptz)
                 ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
                [
                  actId,
                  ctx.organizationId,
                  customerRecord.id,
                  `New update published: ${persistedUpdate.title}`,
                  JSON.stringify({ updateId: persistedUpdate.id, category: persistedUpdate.category }),
                  `upd_pub:${persistedUpdate.id}:${customerRecord.id}`,
                  pubAt,
                ]
              );
            }
          );
        } else {
          getDb()
            .prepare(
              `INSERT OR IGNORE INTO customer_activities (
                 id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
               ) VALUES (?, ?, ?, 'UPDATE_PUBLISHED', ?, ?, 'RELATIONSHIP_SPACE', ?, 'system', ?, ?)`
            )
            .run(
              actId,
              ctx.organizationId,
              customerRecord.id,
              `New update published: ${persistedUpdate.title}`,
              JSON.stringify({ updateId: persistedUpdate.id, category: persistedUpdate.category }),
              `upd_pub:${persistedUpdate.id}:${customerRecord.id}`,
              pubAt,
              pubAt
            );
        }
      } catch {}

      console.info('[BusinessUpdate] Individual update published', {
        correlationId,
        organizationId: ctx.organizationId,
        updateId,
        notificationId: emitted.notification.id,
        outboxMessageId: emitted.notification.outboxMessageId,
        webPushQueued: emitted.webPushQueued,
        recallScheduledCount,
      });

      return {
        accepted: true,
        correlationId,
        update: persistedUpdate,
        updateId: persistedUpdate.id,
        notificationId: emitted.notification.id,
        outboxMessageId: emitted.notification.outboxMessageId,
        deliveryState: emitted.webPushQueued ? 'QUEUED' : 'DELIVERED',
        retryable: false,
        totalRecipients: 1,
        personalSpaceDelivered: 1,
        webPushQueued: emitted.queuedDeviceCount ?? (emitted.webPushQueued ? 1 : 0),
        recallScheduledCount,
        fallbackReason: emitted.fallbackReason || null,
        materializationStatus: 'COMPLETED',
        materializationCursor: 1,
        materializationTotal: 1,
      };
    }

    // ── PATH 2: Multi-Recipient / Bulk Campaign Async Queue (with pre-0042 schema fallback) ──
    const bulkMeta = (existingUpdate.recallPolicy as any)?.bulkConfig || {};
    const initialTotal =
      typeof opts?.precomputedTotal === 'number' && Number.isFinite(opts.precomputedTotal) && opts.precomputedTotal > 0
        ? Math.floor(opts.precomputedTotal)
        : 0;
    const snapshot = {
      mode: 'KEYSET' as const,
      snapshotCutoffAt: now,
      lastCustomerId: '',
      totalMatched: initialTotal,
      eligibleCustomers: initialTotal,
      excludedCustomers: 0,
      excludeCustomerIds: Array.isArray(bulkMeta.excludeCustomerIds) ? bulkMeta.excludeCustomerIds : [],
      targetBookingId: typeof bulkMeta.targetBookingId === 'string' ? bulkMeta.targetBookingId : null,
      batchSize: Math.max(25, Math.min(250, Number(bulkMeta.batchSize || 100) || 100)),
      concurrency: Math.max(1, Math.min(10, Number(bulkMeta.concurrency || 4) || 4)),
      frozenAt: now,
    };

    let upd: BusinessUpdateRecord | null = null;
    let needsLegacyFallback = false;

    if (usePg) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        try {
          await pg.query(`SAVEPOINT sp_bupd_enqueue_s3b`);
          const updRes = await pg.query(
            `UPDATE business_updates
             SET status = 'PUBLISHED',
                 published_at = COALESCE(published_at, $1::timestamptz),
                 audience_snapshot_json = $2::jsonb,
                 materialization_cursor = 0,
                 materialization_total = $3,
                 materialization_status = 'QUEUED',
                 scheduled_claimed_at = NULL,
                 updated_at = $1::timestamptz
             WHERE organization_id = $4::uuid AND id = $5
             RETURNING *`,
            [now, JSON.stringify(snapshot), initialTotal, ctx.organizationId, updateId]
          );
          upd = mapUpdateRow(updRes.rows[0]);
          await pg.query(`RELEASE SAVEPOINT sp_bupd_enqueue_s3b`);
        } catch (colErr: any) {
          if (colErr?.code !== '42703') throw colErr;
          await pg.query(`ROLLBACK TO SAVEPOINT sp_bupd_enqueue_s3b`);
          needsLegacyFallback = true;
        }
      });
    } else {
      const db = getDb();
      db.prepare(
        `UPDATE business_updates
         SET status = 'PUBLISHED',
             published_at = COALESCE(published_at, ?),
             audience_snapshot_json = ?,
             materialization_cursor = 0,
             materialization_total = ?,
             materialization_status = 'QUEUED',
             scheduled_claimed_at = NULL,
             updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(now, JSON.stringify(snapshot), initialTotal, now, ctx.organizationId, updateId);
      upd = mapUpdateRow(
        db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId)
      );
    }

    if (needsLegacyFallback || !upd) {
      // Pre-0042 PostgreSQL database: execute bounded publishUpdate() cleanly instead of throwing 42703
      const pubRes = await this.publishUpdate(ctx, updateId);
      return {
        accepted: true,
        correlationId,
        update: pubRes.update,
        updateId: pubRes.update.id,
        notificationId: null,
        outboxMessageId: null,
        deliveryState: pubRes.webPushQueued > 0 ? 'QUEUED' : 'DELIVERED',
        retryable: false,
        totalRecipients: pubRes.totalRecipients,
        personalSpaceDelivered: pubRes.personalSpaceDelivered,
        webPushQueued: pubRes.webPushQueued,
        materializationStatus: 'COMPLETED',
        materializationCursor: pubRes.totalRecipients,
        materializationTotal: pubRes.totalRecipients,
      };
    }

    import('../../workers/commWorker.ts')
      .then(m => m.triggerInProcessCommWorkerDrain())
      .catch(err => console.error('[BusinessUpdate] Unable to trigger materialization worker drain', {
        updateId,
        organizationId: ctx.organizationId,
        message: err instanceof Error ? err.message : 'unknown worker trigger error',
      }));

    return {
      accepted: true,
      correlationId,
      update: upd,
      updateId: upd.id,
      notificationId: null,
      outboxMessageId: null,
      deliveryState: 'QUEUED',
      retryable: false,
      totalRecipients: initialTotal,
      materializationStatus: 'QUEUED',
      materializationCursor: 0,
      materializationTotal: initialTotal,
    };
  },

  /**
   * H1: Processes one bounded batch (default 75 recipients) of a queued/materializing campaign
   * from its frozen audience snapshot. Strictly idempotent across restarts and concurrent workers,
   * and aborts cleanly if the campaign was PAUSED, CANCELLED, or ARCHIVED.
   */
  async materializeUpdateBatch(
    ctx: ScopeContext,
    updateId: string,
    batchSize = 100
  ): Promise<{
    processedInBatch: number;
    cursor: number;
    total: number;
    completed: boolean;
    abortedReason?: string;
    personalSpaceDelivered: number;
    webPushQueued: number;
    whatsappQueued: number;
    emailQueued: number;
    smsQueued: number;
    telegramQueued: number;
    suppressedCount: number;
  }> {
    assertStaffContext(ctx);
    let boundedBatch = Math.max(1, Math.min(250, batchSize));
    const usePg = isPostgresEnabled();
    const db = usePg ? null : getDb();
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const actorUuid = isValidUuid(actor) ? actor : null;

    let rawRow: any;
    let companyName = 'Your Company';
    let orgLogoUrl: string | null = null;

    if (usePg) {
      const meta = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const curRes = await pg.query(`SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
        if (!curRes.rows[0]) return null;
        const orgRes = await pg.query(`SELECT display_name FROM organizations WHERE id = $1::uuid`, [ctx.organizationId]);
        const settingsRes = await pg.query(`SELECT branding->>'logoUrl' AS logo_url FROM organization_settings WHERE organization_id = $1::uuid`, [ctx.organizationId]);
        return {
          row: curRes.rows[0],
          cName: String(orgRes.rows[0]?.display_name || 'Your Company'),
          lUrl: settingsRes.rows[0]?.logo_url ? String(settingsRes.rows[0].logo_url) : null,
        };
      });
      if (!meta) {
        return { processedInBatch: 0, cursor: 0, total: 0, completed: true, abortedReason: 'NOT_FOUND', personalSpaceDelivered: 0, webPushQueued: 0, whatsappQueued: 0, emailQueued: 0, smsQueued: 0, telegramQueued: 0, suppressedCount: 0 };
      }
      rawRow = meta.row;
      companyName = meta.cName;
      orgLogoUrl = meta.lUrl;
    } else {
      rawRow = db!.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId);
      if (!rawRow) {
        return { processedInBatch: 0, cursor: 0, total: 0, completed: true, abortedReason: 'NOT_FOUND', personalSpaceDelivered: 0, webPushQueued: 0, whatsappQueued: 0, emailQueued: 0, smsQueued: 0, telegramQueued: 0, suppressedCount: 0 };
      }
      const orgRow = db!.prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
      const settingsRow = db!.prepare(`SELECT logo_url FROM saas_organization_settings WHERE organization_id = ?`).get(ctx.organizationId) as any;
      companyName = String(orgRow?.display_name || 'Your Company');
      orgLogoUrl = settingsRow?.logo_url ? String(settingsRow.logo_url) : null;
    }

    const upd = mapUpdateRow(rawRow);
    if (upd.status === 'PAUSED' || upd.status === 'CANCELLED' || upd.status === 'ARCHIVED') {
      return {
        processedInBatch: 0,
        cursor: upd.materializationCursor || 0,
        total: upd.materializationTotal || 0,
        completed: upd.status !== 'PAUSED',
        abortedReason: `CAMPAIGN_${upd.status}`,
        personalSpaceDelivered: 0,
        webPushQueued: 0,
        whatsappQueued: 0,
        emailQueued: 0,
        smsQueued: 0,
        telegramQueued: 0,
        suppressedCount: 0,
      };
    }

    // Keyset-paginated audience resolution (zero 5,000-row cap, consistent frozen snapshotCutoffAt)
    const existingSnap = parseJsonSafe<{
      mode?: 'KEYSET';
      snapshotCutoffAt?: string;
      lastCustomerId?: string;
      failedCustomerIds?: string[];
      recipientIds?: string[];
      excludeCustomerIds?: string[];
      targetBookingId?: string | null;
      batchSize?: number;
      concurrency?: number;
      totalMatched?: number;
      eligibleCustomers?: number;
      excludedCustomers?: number;
    }>(rawRow.audience_snapshot_json, {});

    const policyBulkCfg = (upd.recallPolicy as any)?.bulkConfig || {};
    const excludeCustomerIds: string[] = Array.isArray(existingSnap.excludeCustomerIds)
      ? existingSnap.excludeCustomerIds
      : Array.isArray(policyBulkCfg.excludeCustomerIds)
        ? policyBulkCfg.excludeCustomerIds
        : [];
    const targetBookingId: string | null =
      typeof existingSnap.targetBookingId === 'string'
        ? existingSnap.targetBookingId
        : typeof policyBulkCfg.targetBookingId === 'string'
          ? policyBulkCfg.targetBookingId
          : null;
    if (typeof existingSnap.batchSize === 'number' && existingSnap.batchSize >= 25 && existingSnap.batchSize <= 250) {
      boundedBatch = Math.min(boundedBatch, existingSnap.batchSize);
    }

    const cursor = Number(rawRow.materialization_cursor || 0);
    const rawPublishedIso =
      rawRow.published_at instanceof Date
        ? rawRow.published_at.toISOString()
        : rawRow.published_at && !Number.isNaN(Date.parse(String(rawRow.published_at)))
          ? new Date(Date.parse(String(rawRow.published_at))).toISOString()
          : now;
    const snapshotCutoffAt = existingSnap.snapshotCutoffAt || rawPublishedIso;
    const lastCustomerId = typeof existingSnap.lastCustomerId === 'string' ? existingSnap.lastCustomerId : '';

    // Ensure status is PUBLISHED on first tick of a SCHEDULED campaign
    if (upd.status === 'SCHEDULED') {
      if (usePg) {
        await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          await pg.query(
            `UPDATE business_updates SET status = 'PUBLISHED', published_at = COALESCE(published_at, $1::timestamptz), materialization_status = 'MATERIALIZING', updated_at = $1::timestamptz
             WHERE organization_id = $2::uuid AND id = $3`,
            [now, ctx.organizationId, updateId]
          );
        });
      } else {
        db!.prepare(
          `UPDATE business_updates SET status = 'PUBLISHED', published_at = COALESCE(published_at, ?), materialization_status = 'MATERIALIZING', updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(now, now, ctx.organizationId, updateId);
      }
    }

    // Fetch ONLY the next bounded keyset batch (boundedBatch + 1 to detect whether more pages remain)
    const keysetRows: Array<{ id: string; customer_name: string; city: string | null }> = usePg
      ? await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, pg =>
          resolveRetentionAudiencePg(pg, ctx.organizationId, {
            audienceRule: upd.audienceRule,
            targetCustomerId: upd.targetCustomerId,
            targetCustomerIds: upd.targetCustomerIds,
            excludeCustomerIds,
            targetSegmentId: upd.targetSegmentId,
            targetProjectId: upd.targetProjectId,
            targetBookingId,
            targetLocation: upd.targetLocation,
            afterCustomerId: lastCustomerId,
            createdAtCutoff: snapshotCutoffAt,
            limit: boundedBatch + 1,
          })
        )
      : resolveRetentionAudienceSqlite(ctx.organizationId, {
          audienceRule: upd.audienceRule,
          targetCustomerId: upd.targetCustomerId,
          targetCustomerIds: upd.targetCustomerIds,
          excludeCustomerIds,
          targetSegmentId: upd.targetSegmentId,
          targetProjectId: upd.targetProjectId,
          targetBookingId,
          targetLocation: upd.targetLocation,
          afterCustomerId: lastCustomerId,
          createdAtCutoff: snapshotCutoffAt,
          limit: boundedBatch + 1,
        });

    const hasMore = keysetRows.length > boundedBatch;
    const chunk = hasMore ? keysetRows.slice(0, boundedBatch) : keysetRows;
    const total = cursor + chunk.length;

    if (chunk.length === 0) {
      if (usePg) {
        await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          await pg.query(
            `UPDATE business_updates SET materialization_status = 'COMPLETED', scheduled_claimed_at = NULL, updated_at = $1::timestamptz
             WHERE organization_id = $2::uuid AND id = $3`,
            [now, ctx.organizationId, updateId]
          );
        });
      } else {
        db!.prepare(
          `UPDATE business_updates SET materialization_status = 'COMPLETED', scheduled_claimed_at = NULL, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(now, ctx.organizationId, updateId);
      }
      return { processedInBatch: 0, cursor, total: cursor, completed: true, personalSpaceDelivered: 0, webPushQueued: 0, whatsappQueued: 0, emailQueued: 0, smsQueued: 0, telegramQueued: 0, suppressedCount: 0 };
    }

    const catKey = categoryPreferenceKey(upd.category);
    const safeDestUrl = sanitizeCampaignDestinationUrl(upd.destinationUrl);
    const hasExternalChannels = (upd.channels || []).some(ch => ch !== 'PERSONAL_SPACE');
    const templateNeedsPortalUrl = /\{\{\s*(?:customer_portal_url|relationship_space_url|relationship_url|business_update_url)\s*\}\}/i.test(
      `${upd.title}\n${upd.message}`
    );
    const chunkCtxMap = await loadCustomerChunkContext(ctx, chunk, upd.targetProjectId);

    // High-volume optimization: pre-load Relationship Spaces, consents, notification preferences,
    // active Web Push subscriptions, and active FCM tokens for the ENTIRE chunk in O(1) SQL queries!
    const chunkIds = chunk.map(c => c.id);
    const existingSpacePathByCustomer = new Map<string, string>();
    const chunkConsentsByCustomer = new Map<string, Map<string, string>>();
    const chunkPrefsByCustomer = new Map<
      string,
      {
        optedOutAll: boolean;
        webPushEnabled: boolean;
        emailEnabled: boolean;
        smsEnabled: boolean;
        whatsappEnabled: boolean;
        telegramEnabled: boolean;
        quietHoursStart: string | null;
        quietHoursEnd: string | null;
        categoryPreferences: NotificationCategoryPreferences;
      }
    >();
    const chunkVapidByCustomer = new Map<string, Array<{ id: string; endpoint: string }>>();
    const chunkFcmByCustomer = new Map<string, Array<{ id: string }>>();

    if (chunkIds.length > 0) {
      if (usePg) {
        await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const spRows = await pg.query<{ id: string; customer_id: string; active_token_version: number; token_hash: string }>(
            `SELECT s.id, s.customer_id, s.active_token_version, t.token_hash
               FROM customer_relationship_spaces s
               JOIN relationship_space_tokens t
                 ON t.organization_id = s.organization_id
                AND t.relationship_space_id = s.id
                AND t.status = 'ACTIVE'
              WHERE s.organization_id = $1::uuid AND s.customer_id = ANY($2::text[]) AND s.status = 'ACTIVE'`,
            [ctx.organizationId, chunkIds]
          );
          for (const r of spRows.rows) {
            const code = buildCanonicalShareCode(ctx.organizationId, String(r.id), Number(r.active_token_version || 1));
            if (r.token_hash === hashRelationshipToken(code)) {
              existingSpacePathByCustomer.set(String(r.customer_id), `/r/${code}`);
            }
          }
          if (hasExternalChannels) {
            const cRows = await pg.query<{ customer_id: string; channel_type: string; consent_status: string }>(
              `SELECT customer_id, channel_type, consent_status FROM customer_comm_consents
               WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[])`,
              [ctx.organizationId, chunkIds]
            );
            for (const r of cRows.rows) {
              const cid = String(r.customer_id);
              let m = chunkConsentsByCustomer.get(cid);
              if (!m) {
                m = new Map<string, string>();
                chunkConsentsByCustomer.set(cid, m);
              }
              m.set(String(r.channel_type).toUpperCase(), String(r.consent_status).toUpperCase());
            }

            try {
              await pg.query(`SAVEPOINT sp_chunk_prefs`);
              const pRows = await pg.query<any>(
                `SELECT customer_id, opted_out_all, web_push_enabled, email_enabled, sms_enabled,
                        whatsapp_enabled, telegram_enabled, quiet_hours_start, quiet_hours_end, category_prefs_json
                 FROM customer_notification_preferences
                 WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[])`,
                [ctx.organizationId, chunkIds]
              );
              await pg.query(`RELEASE SAVEPOINT sp_chunk_prefs`);
              for (const r of pRows.rows) {
                const cats = parseJsonSafe<Partial<NotificationCategoryPreferences>>(r.category_prefs_json, {});
                chunkPrefsByCustomer.set(String(r.customer_id), {
                  optedOutAll: Boolean(r.opted_out_all),
                  webPushEnabled: r.web_push_enabled !== false,
                  emailEnabled: r.email_enabled !== false,
                  smsEnabled: r.sms_enabled !== false,
                  whatsappEnabled: r.whatsapp_enabled !== false,
                  telegramEnabled: r.telegram_enabled !== false,
                  quietHoursStart: r.quiet_hours_start ? String(r.quiet_hours_start) : null,
                  quietHoursEnd: r.quiet_hours_end ? String(r.quiet_hours_end) : null,
                  categoryPreferences: { ...DEFAULT_CATEGORY_PREFS, ...cats },
                });
              }
            } catch {
              try { await pg.query(`ROLLBACK TO SAVEPOINT sp_chunk_prefs`); } catch {}
            }

            if (upd.channels.includes('WEB_PUSH')) {
              try {
                await pg.query(`SAVEPOINT sp_chunk_vapid`);
                const vRows = await pg.query<{ id: string; customer_id: string; endpoint: string }>(
                  `SELECT id, customer_id, endpoint FROM customer_web_push_subscriptions
                   WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) AND status = 'ACTIVE'
                   ORDER BY created_at DESC`,
                  [ctx.organizationId, chunkIds]
                );
                await pg.query(`RELEASE SAVEPOINT sp_chunk_vapid`);
                for (const r of vRows.rows) {
                  const cid = String(r.customer_id);
                  const arr = chunkVapidByCustomer.get(cid) || [];
                  if (arr.length < 5) arr.push({ id: String(r.id), endpoint: String(r.endpoint) });
                  chunkVapidByCustomer.set(cid, arr);
                }
              } catch {
                try { await pg.query(`ROLLBACK TO SAVEPOINT sp_chunk_vapid`); } catch {}
              }
              try {
                await pg.query(`SAVEPOINT sp_chunk_fcm`);
                const fRows = await pg.query<{ id: string; customer_id: string }>(
                  `SELECT id, customer_id FROM customer_fcm_tokens
                   WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) AND status = 'ACTIVE'
                   ORDER BY updated_at DESC`,
                  [ctx.organizationId, chunkIds]
                );
                await pg.query(`RELEASE SAVEPOINT sp_chunk_fcm`);
                for (const r of fRows.rows) {
                  const cid = String(r.customer_id);
                  const arr = chunkFcmByCustomer.get(cid) || [];
                  if (arr.length < 10) arr.push({ id: String(r.id) });
                  chunkFcmByCustomer.set(cid, arr);
                }
              } catch {
                try { await pg.query(`ROLLBACK TO SAVEPOINT sp_chunk_fcm`); } catch {}
              }
            }
          }
        });
      } else {
        const ph = chunkIds.map(() => '?').join(',');
        try {
          const spRows = db!
            .prepare(
              `SELECT s.id, s.customer_id, s.active_token_version, t.token_hash
                 FROM customer_relationship_spaces s
                 JOIN relationship_space_tokens t
                   ON t.organization_id = s.organization_id
                  AND t.relationship_space_id = s.id
                  AND t.status = 'ACTIVE'
                WHERE s.organization_id = ? AND s.customer_id IN (${ph}) AND s.status = 'ACTIVE'`
            )
            .all(ctx.organizationId, ...chunkIds) as Array<{ id: string; customer_id: string; active_token_version: number; token_hash: string }>;
          for (const r of spRows) {
            const code = buildCanonicalShareCode(ctx.organizationId, String(r.id), Number(r.active_token_version || 1));
            if (r.token_hash === hashRelationshipToken(code)) {
              existingSpacePathByCustomer.set(String(r.customer_id), `/r/${code}`);
            }
          }
        } catch {}
        if (hasExternalChannels) {
          const cRows = db!
            .prepare(
              `SELECT customer_id, channel_type, consent_status FROM customer_comm_consents
               WHERE organization_id = ? AND customer_id IN (${ph})`
            )
            .all(ctx.organizationId, ...chunkIds) as Array<{ customer_id: string; channel_type: string; consent_status: string }>;
          for (const r of cRows) {
            const cid = String(r.customer_id);
            let m = chunkConsentsByCustomer.get(cid);
            if (!m) {
              m = new Map<string, string>();
              chunkConsentsByCustomer.set(cid, m);
            }
            m.set(String(r.channel_type).toUpperCase(), String(r.consent_status).toUpperCase());
          }
          try {
            const pRows = db!
              .prepare(
                `SELECT customer_id, opted_out_all, web_push_enabled, email_enabled, sms_enabled,
                        whatsapp_enabled, telegram_enabled, quiet_hours_start, quiet_hours_end, category_prefs_json
                 FROM customer_notification_preferences
                 WHERE organization_id = ? AND customer_id IN (${ph})`
              )
              .all(ctx.organizationId, ...chunkIds) as any[];
            for (const r of pRows) {
              const cats = parseJsonSafe<Partial<NotificationCategoryPreferences>>(r.category_prefs_json, {});
              chunkPrefsByCustomer.set(String(r.customer_id), {
                optedOutAll: Boolean(r.opted_out_all),
                webPushEnabled: r.web_push_enabled !== 0 && r.web_push_enabled !== false,
                emailEnabled: r.email_enabled !== 0 && r.email_enabled !== false,
                smsEnabled: r.sms_enabled !== 0 && r.sms_enabled !== false,
                whatsappEnabled: r.whatsapp_enabled !== 0 && r.whatsapp_enabled !== false,
                telegramEnabled: r.telegram_enabled !== 0 && r.telegram_enabled !== false,
                quietHoursStart: r.quiet_hours_start ? String(r.quiet_hours_start) : null,
                quietHoursEnd: r.quiet_hours_end ? String(r.quiet_hours_end) : null,
                categoryPreferences: { ...DEFAULT_CATEGORY_PREFS, ...cats },
              });
            }
          } catch {}
          if (upd.channels.includes('WEB_PUSH')) {
            try {
              const vRows = db!
                .prepare(
                  `SELECT id, customer_id, endpoint FROM customer_web_push_subscriptions
                   WHERE organization_id = ? AND customer_id IN (${ph}) AND status = 'ACTIVE'
                   ORDER BY created_at DESC`
                )
                .all(ctx.organizationId, ...chunkIds) as Array<{ id: string; customer_id: string; endpoint: string }>;
              for (const r of vRows) {
                const cid = String(r.customer_id);
                const arr = chunkVapidByCustomer.get(cid) || [];
                if (arr.length < 5) arr.push({ id: String(r.id), endpoint: String(r.endpoint) });
                chunkVapidByCustomer.set(cid, arr);
              }
            } catch {}
            try {
              const fRows = db!
                .prepare(
                  `SELECT id, customer_id FROM customer_fcm_tokens
                   WHERE organization_id = ? AND customer_id IN (${ph}) AND status = 'ACTIVE'
                   ORDER BY updated_at DESC`
                )
                .all(ctx.organizationId, ...chunkIds) as Array<{ id: string; customer_id: string }>;
              for (const r of fRows) {
                const cid = String(r.customer_id);
                const arr = chunkFcmByCustomer.get(cid) || [];
                if (arr.length < 10) arr.push({ id: String(r.id) });
                chunkFcmByCustomer.set(cid, arr);
              }
            } catch {}
          }
        }
      }
    }

    let personalSpaceDelivered = 0;
    let recipientFailureCount = 0;
    const failedCustomerIds = Array.isArray(existingSnap.failedCustomerIds)
      ? existingSnap.failedCustomerIds.map(id => String(id)).filter(Boolean)
      : [];
    let webPushQueued = 0;
    let whatsappQueued = 0;
    let emailQueued = 0;
    let smsQueued = 0;
    let telegramQueued = 0;
    let suppressedCount = 0;

    const writeDelivery = async (args: {
      id: string;
      customerId: string;
      renderedTitle: string;
      renderedBody: string;
      spaceUrl: string | null;
      channel: UpdateDeliveryChannel;
      status: string;
      outboxMessageId: string | null;
      errorMessage: string | null;
    }): Promise<boolean> => {
      if (usePg) {
        return withPostgresTransaction({ tenantContext: ctx }, async pg => {
          const r = await pg.query(
            `INSERT INTO business_update_deliveries (
               id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
               channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $12::timestamptz)
             ON CONFLICT (organization_id, update_id, customer_id, channel) DO NOTHING`,
            [args.id, ctx.organizationId, updateId, args.customerId, args.renderedTitle, args.renderedBody, args.spaceUrl, args.channel, args.status, args.outboxMessageId, args.errorMessage, now]
          );
          return (r.rowCount || 0) > 0;
        });
      }
      const info = db!
        .prepare(
          `INSERT OR IGNORE INTO business_update_deliveries (
             id, organization_id, update_id, customer_id, rendered_title, rendered_body, relationship_space_url,
             channel, delivery_status, outbox_message_id, error_message, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(args.id, ctx.organizationId, updateId, args.customerId, args.renderedTitle, args.renderedBody, args.spaceUrl, args.channel, args.status, args.outboxMessageId, args.errorMessage, now, now);
      return info.changes > 0;
    };

    for (const c of chunk) {
      let personalSpacePersistedForRecipient = false;
      try {
      const pCtx = chunkCtxMap.get(c.id) || {
        customerId: c.id,
        customerName: c.customer_name,
        city: c.city,
        phone: null,
        email: null,
        telegramChatId: null,
        projectName: null,
        bookingReference: null,
        purchaseAmount: null,
        lastPurchaseDate: null,
      };
      let shortPath = existingSpacePathByCustomer.get(c.id) || '';
      if (!shortPath && (templateNeedsPortalUrl || hasExternalChannels)) {
        try {
          const linkRes = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: c.id, rotateIfExists: false });
          shortPath = linkRes.shortRelationshipPath;
        } catch {
          shortPath = '';
        }
      }
      const canonicalSpaceUrl = shortPath
        ? (() => {
            const built = buildCustomerRelationshipUrl(shortPath);
            return built.shareUrl || built.effectiveUrl || shortPath;
          })()
        : '';

      const titleRendered = renderRetentionCampaignMessage(upd.title, {
        customerName: c.customer_name,
        companyName,
        campaignName: upd.title,
        projectName: pCtx.projectName,
        bookingReference: pCtx.bookingReference,
        purchaseAmount: pCtx.purchaseAmount,
        lastPurchaseDate: pCtx.lastPurchaseDate,
        customerCity: pCtx.city,
        relationshipSpaceUrl: canonicalSpaceUrl,
        businessUpdateUrl: safeDestUrl || canonicalSpaceUrl,
      }).rendered;
      const bodyRendered = renderRetentionCampaignMessage(upd.message, {
        customerName: c.customer_name,
        companyName,
        campaignName: upd.title,
        projectName: pCtx.projectName,
        bookingReference: pCtx.bookingReference,
        purchaseAmount: pCtx.purchaseAmount,
        lastPurchaseDate: pCtx.lastPurchaseDate,
        customerCity: pCtx.city,
        relationshipSpaceUrl: canonicalSpaceUrl,
        businessUpdateUrl: safeDestUrl || canonicalSpaceUrl,
      }).rendered;

      const psInserted = await writeDelivery({
        id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
        customerId: c.id,
        renderedTitle: titleRendered,
        renderedBody: bodyRendered,
        spaceUrl: canonicalSpaceUrl || null,
        channel: 'PERSONAL_SPACE',
        status: 'DELIVERED',
        outboxMessageId: null,
        errorMessage: null,
      });
      personalSpacePersistedForRecipient = true;
      if (psInserted) {
        personalSpaceDelivered++;
        if (upd.recallPolicy && (upd.recallPolicy as any).enabled) {
          try {
            const { updateRecallService } = await import('./updateRecallService.ts');
            await updateRecallService.scheduleRecallsForUpdate({
              organizationId: ctx.organizationId,
              updateId: upd.id,
              customerIds: [c.id],
              policyRaw: upd.recallPolicy,
            });
          } catch {}
        }
      }

      if (hasExternalChannels) {
      const prefs = chunkPrefsByCustomer.get(c.id) || {
        optedOutAll: false,
        webPushEnabled: true,
        emailEnabled: true,
        smsEnabled: true,
        whatsappEnabled: true,
        telegramEnabled: true,
        quietHoursStart: null,
        quietHoursEnd: null,
        categoryPreferences: { ...DEFAULT_CATEGORY_PREFS },
      };
      const activeSubs = upd.channels.includes('WEB_PUSH') ? chunkVapidByCustomer.get(c.id) || [] : [];
      const activeFcmTokens = upd.channels.includes('WEB_PUSH') ? chunkFcmByCustomer.get(c.id) || [] : [];
      const inQuietHours =
        upd.priority !== 'URGENT' &&
        Boolean(prefs.quietHoursStart && prefs.quietHoursEnd) &&
        isWithinQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd);
      const resolvedIcon = upd.iconUrl || orgLogoUrl;

      const consentMap = chunkConsentsByCustomer.get(c.id) || new Map<string, string>();

      const evalByChannel = new Map<UpdateDeliveryChannel, { eligible: boolean; recipientAddress: string | null; reason?: string }>();
      for (const ch of upd.channels) {
        evalByChannel.set(
          ch,
          evaluateSingleChannelEligibility({
            channel: ch,
            customer: pCtx,
            consentMap,
            optedOutAll: prefs.optedOutAll,
            webPushEnabled: prefs.webPushEnabled,
            categoryAllowed: Boolean(prefs.categoryPreferences[catKey]),
            activePushSubCount: activeSubs.length + activeFcmTokens.length,
            emailEnabled: prefs.emailEnabled,
            smsEnabled: prefs.smsEnabled,
            whatsappEnabled: prefs.whatsappEnabled,
            telegramEnabled: prefs.telegramEnabled,
          })
        );
      }
      const selectedChannels = selectChannelsForRecipient(upd.channels, evalByChannel, upd.routingMode);

      if (upd.channels.includes('WEB_PUSH')) {
        const pushEval = evalByChannel.get('WEB_PUSH');
        if (inQuietHours) {
          await writeDelivery({
            id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
            customerId: c.id,
            renderedTitle: titleRendered,
            renderedBody: bodyRendered,
            spaceUrl: canonicalSpaceUrl || null,
            channel: 'WEB_PUSH',
            status: 'SUPPRESSED',
            outboxMessageId: null,
            errorMessage: `Quiet hours active (${prefs.quietHoursStart}–${prefs.quietHoursEnd}); in-app update delivered without waking device.`,
          });
          suppressedCount++;
        } else if (!selectedChannels.includes('WEB_PUSH') || !pushEval?.eligible) {
          await writeDelivery({
            id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
            customerId: c.id,
            renderedTitle: titleRendered,
            renderedBody: bodyRendered,
            spaceUrl: canonicalSpaceUrl || null,
            channel: 'WEB_PUSH',
            status: 'SUPPRESSED',
            outboxMessageId: null,
            errorMessage: pushEval?.reason || 'Skipped by lowest-cost channel routing',
          });
          suppressedCount++;
        } else {
          let firstOutboxId: string | null = null;
          let queuedAny = false;
          let lastSuppressedMsg: string | null = null;
          for (const tok of activeFcmTokens.slice(0, 10)) {
            const enq = await universalCommEngine.enqueueMessage(ctx, {
              customerId: c.id,
              campaignId: updateId,
              channel: 'WEB_PUSH',
              providerName: 'firebase_fcm',
              messageCategory: upd.priority === 'URGENT' ? 'TRANSACTIONAL' : 'RELATIONSHIP_UPDATE',
              recipientAddress: `fcm:${tok.id}`,
              subject: titleRendered,
              bodyText: bodyRendered,
              payload: {
                pushProvider: 'FCM',
                fcmTokenId: tok.id,
                updateId,
                campaignId: updateId,
                category: upd.category,
                priority: upd.priority,
                requireInteraction: upd.priority === 'URGENT',
                ...(upd.actionLabel ? { actionLabel: upd.actionLabel } : {}),
                deepLink: safeDestUrl || null,
                section: 'updates',
                icon: resolvedIcon,
                ...(upd.imageUrl ? { image: sanitizePublicNotificationImageUrl(upd.imageUrl) } : {}),
                audienceType: 'CUSTOMER',
                mandatory: upd.priority === 'URGENT',
              },
              idempotencyKey: `bupd_fcm:${updateId}:${c.id}:${tok.id}`,
              deferWorkerDrain: true,
            });
            if (!enq.suppressed) {
              queuedAny = true;
              if (!firstOutboxId) firstOutboxId = enq.message.id;
            } else {
              lastSuppressedMsg = enq.message.errorMessage || enq.message.errorCode || 'Suppressed by notification policy';
              if (!firstOutboxId) firstOutboxId = enq.message.id;
            }
          }
          for (const sub of activeSubs.slice(0, 5)) {
            const enq = await universalCommEngine.enqueueMessage(ctx, {
              customerId: c.id,
              campaignId: updateId,
              channel: 'WEB_PUSH',
              messageCategory: upd.priority === 'URGENT' ? 'TRANSACTIONAL' : 'RELATIONSHIP_UPDATE',
              recipientAddress: sub.endpoint,
              subject: titleRendered,
              bodyText: bodyRendered,
              payload: {
                pushProvider: 'VAPID',
                updateId,
                campaignId: updateId,
                category: upd.category,
                priority: upd.priority,
                requireInteraction: upd.priority === 'URGENT',
                ...(upd.actionLabel ? { actionLabel: upd.actionLabel } : {}),
                deepLink: safeDestUrl || null,
                section: 'updates',
                icon: resolvedIcon,
                ...(upd.imageUrl ? { image: sanitizePublicNotificationImageUrl(upd.imageUrl) } : {}),
                subscriptionId: sub.id,
                audienceType: 'CUSTOMER',
                mandatory: upd.priority === 'URGENT',
              },
              idempotencyKey: `bupd_push:${updateId}:${c.id}:${sub.id}`,
              deferWorkerDrain: true,
            });
            if (!enq.suppressed) {
              queuedAny = true;
              if (!firstOutboxId) firstOutboxId = enq.message.id;
            } else {
              lastSuppressedMsg = enq.message.errorMessage || enq.message.errorCode || 'Suppressed by notification policy';
              if (!firstOutboxId) firstOutboxId = enq.message.id;
            }
          }
          if (queuedAny) {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: 'WEB_PUSH',
              status: 'QUEUED',
              outboxMessageId: firstOutboxId,
              errorMessage: null,
            });
            webPushQueued++;
          } else {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: 'WEB_PUSH',
              status: 'SUPPRESSED',
              outboxMessageId: firstOutboxId,
              errorMessage: lastSuppressedMsg || 'Suppressed by notification delivery policy',
            });
            suppressedCount++;
          }
        }
      }

      const outboundChannels: Array<Exclude<UpdateDeliveryChannel, 'PERSONAL_SPACE' | 'WEB_PUSH'>> = ['WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM'];
      for (const ch of outboundChannels) {
        if (!upd.channels.includes(ch)) continue;
        const ev = evalByChannel.get(ch);
        if (!selectedChannels.includes(ch) || !ev?.eligible || !ev.recipientAddress) {
          await writeDelivery({
            id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
            customerId: c.id,
            renderedTitle: titleRendered,
            renderedBody: bodyRendered,
            spaceUrl: canonicalSpaceUrl || null,
            channel: ch,
            status: 'SUPPRESSED',
            outboxMessageId: null,
            errorMessage: ev?.reason || 'Skipped by lowest-cost channel routing',
          });
          suppressedCount++;
          continue;
        }
        const enq = await universalCommEngine.enqueueMessage(ctx, {
          customerId: c.id,
          campaignId: updateId,
          channel: ch,
          messageCategory: 'CAMPAIGN',
          recipientAddress: ev.recipientAddress,
          templateId: upd.templateId || null,
          subject: titleRendered,
          bodyText: bodyRendered,
          payload: {
            updateId,
            campaignId: updateId,
            relationshipSpaceUrl: canonicalSpaceUrl || null,
            destinationUrl: safeDestUrl || canonicalSpaceUrl || null,
            customerName: c.customer_name,
            ...(ch === 'EMAIL'
              ? { htmlBody: renderSafeCampaignEmailHtml({ title: titleRendered, bodyText: bodyRendered, companyName, ctaUrl: safeDestUrl || canonicalSpaceUrl || null }) }
              : {}),
          },
          idempotencyKey: `bupd_${ch === 'WHATSAPP' ? 'wa' : ch.toLowerCase()}:${updateId}:${c.id}`,
          deferWorkerDrain: true,
        });
        if (enq.suppressed) {
          await writeDelivery({
            id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
            customerId: c.id,
            renderedTitle: titleRendered,
            renderedBody: bodyRendered,
            spaceUrl: canonicalSpaceUrl || null,
            channel: ch,
            status: 'SUPPRESSED',
            outboxMessageId: enq.message.id,
            errorMessage: enq.message.errorMessage || 'Suppressed by communication policy',
          });
          suppressedCount++;
        } else {
          await writeDelivery({
            id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
            customerId: c.id,
            renderedTitle: titleRendered,
            renderedBody: bodyRendered,
            spaceUrl: canonicalSpaceUrl || null,
            channel: ch,
            status: 'QUEUED',
            outboxMessageId: enq.message.id,
            errorMessage: null,
          });
          if (ch === 'WHATSAPP') whatsappQueued++;
          else if (ch === 'EMAIL') emailQueued++;
          else if (ch === 'SMS') smsQueued++;
          else if (ch === 'TELEGRAM') telegramQueued++;
        }
      }
      } // end if (hasExternalChannels)

      // L1: In-app customer notification record (idempotent) + live WebSocket notification.created broadcast
      try {
        const notifId = `vntf_${crypto.randomUUID().slice(0, 12)}`;
        let insertedNotifRow: any = null;
        if (usePg) {
          insertedNotifRow = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            const r = await pg.query(
              `INSERT INTO viyaan_notifications (
                 id, organization_id, audience_type, customer_id, user_id, event_type, priority,
                 title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, metadata_json, created_at
               ) VALUES ($1, $2::uuid, 'CUSTOMER', $3, NULL, $4, 'RELEVANT', $5, $6, $7, $8, $9, false, 'IN_APP', $10::jsonb, $11::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
               RETURNING *`,
              [
                notifId,
                ctx.organizationId,
                c.id,
                upd.category,
                titleRendered.slice(0, 180),
                bodyRendered.slice(0, 1000),
                shortPath || null,
                `bupd:${updateId}`,
                `bupd_inapp:${updateId}:${c.id}`,
                JSON.stringify({ updateId, category: upd.category }),
                now,
              ]
            );
            return r.rows[0] || null;
          });
        } else {
          const info = db!
            .prepare(
              `INSERT INTO viyaan_notifications (
                 id, organization_id, audience_type, customer_id, user_id, event_type, priority,
                 title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, metadata_json, created_at
               ) VALUES (?, ?, 'CUSTOMER', ?, NULL, ?, 'RELEVANT', ?, ?, ?, ?, ?, 0, 'IN_APP', ?, ?)
               ON CONFLICT(organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`
            )
            .run(
              notifId,
              ctx.organizationId,
              c.id,
              upd.category,
              titleRendered.slice(0, 180),
              bodyRendered.slice(0, 1000),
              shortPath || null,
              `bupd:${updateId}`,
              `bupd_inapp:${updateId}:${c.id}`,
              JSON.stringify({ updateId, category: upd.category }),
              now
            );
          if (info.changes > 0) {
            insertedNotifRow = db!.prepare(`SELECT * FROM viyaan_notifications WHERE id = ?`).get(notifId);
          }
        }
        if (insertedNotifRow) {
          publishConnectEvent({
            type: 'notification.created',
            organizationId: ctx.organizationId,
            audience: 'STAFF_AND_CUSTOMER',
            customerId: c.id,
            payload: {
              notification: {
                id: String(insertedNotifRow.id),
                organizationId: ctx.organizationId,
                audienceType: 'CUSTOMER',
                customerId: c.id,
                userId: null,
                eventType: String(insertedNotifRow.event_type || upd.category),
                priority: String(insertedNotifRow.priority || 'RELEVANT'),
                title: String(insertedNotifRow.title),
                body: String(insertedNotifRow.body),
                deepLink: insertedNotifRow.deep_link ?? null,
                isRead: false,
                readAt: null,
                deliveryChannel: String(insertedNotifRow.delivery_channel || 'IN_APP'),
                metadata: { updateId, category: upd.category },
                createdAt: String(insertedNotifRow.created_at || now),
              },
            },
          });
        }
      } catch {}

      // Sync Customer 360 activity idempotently
      try {
        if (usePg) {
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            await pg.query(
              `INSERT INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at)
               VALUES ($1, $2::uuid, $3, 'UPDATE_PUBLISHED', $4, $5::jsonb, 'BUSINESS_UPDATES', $6, $7::uuid, $8::timestamptz, $8::timestamptz)
               ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
              [`act_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, c.id, `Published update: ${titleRendered}`, JSON.stringify({ updateId, category: upd.category }), `bupd_pub:${updateId}:${c.id}`, actorUuid, now]
            );
          });
        } else {
          db!
            .prepare(
              `INSERT OR IGNORE INTO customer_activities (id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at)
               VALUES (?, ?, ?, 'UPDATE_PUBLISHED', ?, ?, 'BUSINESS_UPDATES', ?, ?, ?, ?)`
            )
            .run(`act_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, c.id, `Published update: ${titleRendered}`, JSON.stringify({ updateId, category: upd.category }), `bupd_pub:${updateId}:${c.id}`, actor, now, now);
        }
      } catch {}
      } catch (err: any) {
        const message = err instanceof Error ? err.message.slice(0, 500) : 'Recipient materialization failed';
        if (personalSpacePersistedForRecipient) {
          // Personal Space is already durable. Isolate an optional push or external-channel
          // failure so one provider problem cannot block the remaining audience.
          console.error('[BusinessUpdate] External recipient delivery failed after Personal Space persistence', {
            updateId,
            organizationId: ctx.organizationId,
            customerId: c.id,
            message,
          });
        } else {
          recipientFailureCount++;
          if (!failedCustomerIds.includes(c.id)) failedCustomerIds.push(c.id);
          try {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: String(upd.title || 'Customer update').slice(0, 500),
              renderedBody: String(upd.message || '').slice(0, 4000),
              spaceUrl: null,
              channel: 'PERSONAL_SPACE',
              status: 'FAILED',
              outboxMessageId: null,
              errorMessage: message,
            });
          } catch (recordErr: any) {
            console.error('[BusinessUpdate] Unable to persist recipient materialization failure', {
              updateId,
              organizationId: ctx.organizationId,
              customerId: c.id,
              message: recordErr instanceof Error ? recordErr.message.slice(0, 500) : 'failure record write failed',
            });
          }
          console.error('[BusinessUpdate] Recipient materialization failed', {
            updateId,
            organizationId: ctx.organizationId,
            customerId: c.id,
            message,
          });
        }
      }
    }

    const nextCursor = cursor + chunk.length;
    const completed = !hasMore;
    const nextLastId = chunk[chunk.length - 1]?.id || lastCustomerId;
    const preservedTotal = completed
      ? nextCursor
      : Math.max(Number(existingSnap.totalMatched || rawRow.materialization_total || 0), nextCursor);
    const updatedSnapJson = JSON.stringify({
      mode: 'KEYSET',
      snapshotCutoffAt,
      lastCustomerId: nextLastId,
      excludeCustomerIds,
      targetBookingId,
      batchSize: boundedBatch,
      concurrency: Number(existingSnap.concurrency || policyBulkCfg.concurrency || 4),
      totalMatched: preservedTotal,
      eligibleCustomers: preservedTotal,
      excludedCustomers: Number(existingSnap.excludedCustomers || 0) + suppressedCount,
      failedCustomerIds: failedCustomerIds.slice(0, 5000),
      failedRecipientCount: failedCustomerIds.length,
      frozenAt: snapshotCutoffAt,
    });

    const nextMatStatus = completed
      ? (recipientFailureCount > 0 || failedCustomerIds.length > 0 ? 'PARTIALLY_COMPLETED' : 'COMPLETED')
      : 'MATERIALIZING';

    if (usePg) {
      const progressUpdated = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const progress = await pg.query(
          `UPDATE business_updates
           SET audience_snapshot_json = $1::jsonb,
               materialization_cursor = $2,
               materialization_total = $3,
               materialization_status = CASE WHEN status IN ('PAUSED', 'CANCELLED', 'ARCHIVED') THEN materialization_status ELSE $4 END,
               scheduled_claimed_at = CASE WHEN $8::boolean THEN NULL ELSE scheduled_claimed_at END,
               updated_at = $5::timestamptz
           WHERE organization_id = $6::uuid AND id = $7 AND COALESCE(materialization_cursor, 0) = $9
           RETURNING id`,
          [updatedSnapJson, nextCursor, preservedTotal, nextMatStatus, now, ctx.organizationId, updateId, completed, cursor]
        );
        return (progress.rowCount || 0) > 0;
      });
      if (!progressUpdated) {
        const current = await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const res = await pg.query(`SELECT materialization_cursor, materialization_total, materialization_status FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
          return res.rows[0] || null;
        });
        return {
          processedInBatch: 0,
          cursor: Number(current?.materialization_cursor || 0),
          total: Number(current?.materialization_total || 0),
          completed: String(current?.materialization_status || '').toUpperCase() === 'COMPLETED',
          abortedReason: 'CONCURRENT_PROGRESS',
          personalSpaceDelivered: 0,
          webPushQueued: 0,
          whatsappQueued: 0,
          emailQueued: 0,
          smsQueued: 0,
          telegramQueued: 0,
          suppressedCount: 0,
        };
      }
    } else {
      const progress = db!.prepare(
        `UPDATE business_updates
         SET audience_snapshot_json = ?,
             materialization_cursor = ?,
             materialization_total = ?,
             materialization_status = CASE WHEN status IN ('PAUSED', 'CANCELLED', 'ARCHIVED') THEN materialization_status ELSE ? END,
             scheduled_claimed_at = CASE WHEN ? THEN NULL ELSE scheduled_claimed_at END,
             updated_at = ?
         WHERE organization_id = ? AND id = ? AND COALESCE(materialization_cursor, 0) = ?`
      ).run(updatedSnapJson, nextCursor, preservedTotal, nextMatStatus, completed ? 1 : 0, now, ctx.organizationId, updateId, cursor);
      if (progress.changes === 0) {
        const current = db!.prepare(`SELECT materialization_cursor, materialization_total, materialization_status FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId) as any;
        return {
          processedInBatch: 0,
          cursor: Number(current?.materialization_cursor || 0),
          total: Number(current?.materialization_total || 0),
          completed: String(current?.materialization_status || '').toUpperCase() === 'COMPLETED',
          abortedReason: 'CONCURRENT_PROGRESS',
          personalSpaceDelivered: 0,
          webPushQueued: 0,
          whatsappQueued: 0,
          emailQueued: 0,
          smsQueued: 0,
          telegramQueued: 0,
          suppressedCount: 0,
        };
      }
    }

    // Trigger one clean, coalesced worker drain now that the chunk's outbox records are committed
    if (webPushQueued + whatsappQueued + emailQueued + smsQueued + telegramQueued > 0 || !completed) {
      import('../../workers/commWorker.ts')
        .then(m => m.triggerInProcessCommWorkerDrain())
        .catch(err => console.error('[BusinessUpdate] Unable to trigger post-materialization worker drain', {
          updateId,
          organizationId: ctx.organizationId,
          message: err instanceof Error ? err.message : 'unknown worker trigger error',
        }));
    }

    // L1: Emit idempotent staff completion alert when all keyset pages are materialized
    if (completed) {
      try {
        await notificationIntelligenceService.emitNotification(ctx, {
          audienceType: 'STAFF',
          eventType: 'UPDATE_PUBLISHED',
          priority: 'RELEVANT',
          title: `Campaign Materialized — ${upd.title}`,
          body: `Processed ${nextCursor} recipient(s) across ${(upd.channels || []).join(', ')}.`,
          deepLink: `/workspaces/${ctx.organizationId}/campaigns`,
          groupKey: `bupd:${updateId}`,
          dedupeKey: `staff_bupd_pub:${updateId}`,
        });
      } catch {}
    }

    return {
      processedInBatch: chunk.length,
      cursor: nextCursor,
      total: preservedTotal,
      completed,
      personalSpaceDelivered,
      webPushQueued,
      whatsappQueued,
      emailQueued,
      smsQueued,
      telegramQueued,
      suppressedCount,
    };
  },

  async pauseUpdate(ctx: ScopeContext, updateId: string): Promise<{ update: BusinessUpdateRecord; pausedOutboxCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    // L1: Reject pausing terminal ARCHIVED or CANCELLED campaigns
    if (isPostgresEnabled()) {
      const update = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const curRes = await pg.query(`SELECT status FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
        if (!curRes.rows[0]) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found.');
        const curStatus = String(curRes.rows[0].status || '').toUpperCase();
        if (curStatus === 'ARCHIVED' || curStatus === 'CANCELLED') {
          throw new TenantDomainError(409, 'UPDATE_TERMINAL_STATE', `Cannot pause a campaign in terminal '${curStatus}' state.`);
        }
        const res = await pg.query(
          `UPDATE business_updates
           SET status = 'PAUSED',
               materialization_status = CASE WHEN materialization_status IN ('QUEUED', 'MATERIALIZING') THEN 'PAUSED' ELSE materialization_status END,
               scheduled_claimed_at = NULL,
               updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND id = $3 RETURNING *`,
          [now, ctx.organizationId, updateId]
        );
        await pg.query(
          `UPDATE business_update_deliveries SET delivery_status = 'PAUSED', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND update_id = $3 AND delivery_status IN ('CREATED', 'QUEUED')`,
          [now, ctx.organizationId, updateId]
        );
        return mapUpdateRow(res.rows[0]);
      });
      const { pausedCount } = await universalCommEngine.pauseCampaignOutbox(ctx, updateId);
      return { update, pausedOutboxCount: pausedCount };
    }
    const db = getDb();
    const cur = db.prepare(`SELECT status FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId) as { status?: string } | undefined;
    if (!cur) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found.');
    const curStatus = String(cur.status || '').toUpperCase();
    if (curStatus === 'ARCHIVED' || curStatus === 'CANCELLED') {
      throw new TenantDomainError(409, 'UPDATE_TERMINAL_STATE', `Cannot pause a campaign in terminal '${curStatus}' state.`);
    }
    const { pausedCount } = await universalCommEngine.pauseCampaignOutbox(ctx, updateId);
    db.prepare(
      `UPDATE business_updates
       SET status = 'PAUSED',
           materialization_status = CASE WHEN materialization_status IN ('QUEUED', 'MATERIALIZING') THEN 'PAUSED' ELSE materialization_status END,
           scheduled_claimed_at = NULL,
           updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(now, ctx.organizationId, updateId);
    db.prepare(
      `UPDATE business_update_deliveries SET delivery_status = 'PAUSED', updated_at = ?
       WHERE organization_id = ? AND update_id = ? AND delivery_status IN ('CREATED', 'QUEUED')`
    ).run(now, ctx.organizationId, updateId);
    return {
      update: mapUpdateRow(db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId)),
      pausedOutboxCount: pausedCount,
    };
  },

  async resumeUpdate(ctx: ScopeContext, updateId: string): Promise<{ update: BusinessUpdateRecord; resumedOutboxCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const { resumedCount } = await universalCommEngine.resumeCampaignOutbox(ctx, updateId);
    if (isPostgresEnabled()) {
      const update = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = await pg.query(
          `UPDATE business_updates
           SET status = 'PUBLISHED',
               materialization_status = CASE WHEN materialization_status = 'PAUSED' THEN 'MATERIALIZING' ELSE materialization_status END,
               scheduled_claimed_at = NULL,
               updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND id = $3 AND status = 'PAUSED' RETURNING *`,
          [now, ctx.organizationId, updateId]
        );
        if (!res.rows[0]) throw new TenantDomainError(409, 'UPDATE_NOT_PAUSED', 'Only PAUSED campaigns can be resumed.');
        await pg.query(
          `UPDATE business_update_deliveries SET delivery_status = 'QUEUED', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND update_id = $3 AND delivery_status = 'PAUSED'`,
          [now, ctx.organizationId, updateId]
        );
        return mapUpdateRow(res.rows[0]);
      });
      import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
      return { update, resumedOutboxCount: resumedCount };
    }
    const db = getDb();
    const info = db
      .prepare(
        `UPDATE business_updates
         SET status = 'PUBLISHED',
             materialization_status = CASE WHEN materialization_status = 'PAUSED' THEN 'MATERIALIZING' ELSE materialization_status END,
             scheduled_claimed_at = NULL,
             updated_at = ?
         WHERE organization_id = ? AND id = ? AND status = 'PAUSED'`
      )
      .run(now, ctx.organizationId, updateId);
    if (info.changes === 0) throw new TenantDomainError(409, 'UPDATE_NOT_PAUSED', 'Only PAUSED campaigns can be resumed.');
    db.prepare(
      `UPDATE business_update_deliveries SET delivery_status = 'QUEUED', updated_at = ?
       WHERE organization_id = ? AND update_id = ? AND delivery_status = 'PAUSED'`
    ).run(now, ctx.organizationId, updateId);
    import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
    return {
      update: mapUpdateRow(db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId)),
      resumedOutboxCount: resumedCount,
    };
  },

  async sendTestCampaign(
    ctx: ScopeContext,
    input: {
      channel: Exclude<UpdateDeliveryChannel, 'PERSONAL_SPACE'>;
      recipients: string[];
      title: string;
      message: string;
      templateId?: string | null;
      destinationUrl?: string | null;
      fetchImpl?: typeof fetch;
    }
  ) {
    return sendBoundedTestCampaign(ctx, input);
  },

  async getCampaignAnalytics(ctx: ScopeContext, updateId: string) {
    return getUnifiedCampaignAnalytics(ctx, updateId);
  },

  /**
   * Phase 6 — Safe retry-failed for bulk customer updates:
   * Requeues only FAILED / dead-lettered outbox records belonging to this campaign & tenant,
   * never duplicating already SENT or DELIVERED items, and triggers immediate worker drain.
   */
  async retryFailedDeliveries(
    ctx: ScopeContext,
    updateId: string
  ): Promise<{ updateId: string; requeuedCount: number; skippedAlreadyDelivered: number; recoveredPersonalSpaceCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    let requeuedCount = 0;
    let recoveredPersonalSpaceCount = 0;

    if (isPostgresEnabled()) {
      requeuedCount = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const exists = await pg.query(
          `SELECT status FROM business_updates WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, updateId]
        );
        if (!exists.rows[0]) {
          throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
        }
        const curStatus = String(exists.rows[0].status || '').toUpperCase();
        if (curStatus === 'CANCELLED' || curStatus === 'ARCHIVED') {
          throw new TenantDomainError(409, 'UPDATE_TERMINAL', `Cannot retry failed deliveries for a ${curStatus} campaign.`);
        }
        const obRes = await pg.query(
          `UPDATE comm_outbox_messages
              SET status = 'PENDING',
                  attempt_count = 0,
                  next_retry_at = NULL,
                  dead_lettered_at = NULL,
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  error_class = NULL,
                  error_code = NULL,
                  error_message = NULL,
                  updated_at = $1::timestamptz
            WHERE organization_id = $2::uuid
              AND campaign_id = $3
              AND status = 'FAILED'`,
          [now, ctx.organizationId, updateId]
        );
        const personalRes = await pg.query(
          `UPDATE business_update_deliveries
              SET delivery_status = 'DELIVERED',
                  error_message = NULL,
                  updated_at = $1::timestamptz
            WHERE organization_id = $2::uuid
              AND update_id = $3
              AND channel = 'PERSONAL_SPACE'
              AND delivery_status = 'FAILED'`,
          [now, ctx.organizationId, updateId]
        );
        await pg.query(
          `UPDATE business_update_deliveries
              SET delivery_status = 'QUEUED',
                  error_message = NULL,
                  updated_at = $1::timestamptz
            WHERE organization_id = $2::uuid
              AND update_id = $3
              AND channel <> 'PERSONAL_SPACE'
              AND delivery_status = 'FAILED'`,
          [now, ctx.organizationId, updateId]
        );
        recoveredPersonalSpaceCount = personalRes.rowCount || 0;
        return obRes.rowCount || 0;
      });
    } else {
      const db = getDb();
      const exists = db
        .prepare(`SELECT status FROM business_updates WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, updateId) as any;
      if (!exists) {
        throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
      }
      const curStatus = String(exists.status || '').toUpperCase();
      if (curStatus === 'CANCELLED' || curStatus === 'ARCHIVED') {
        throw new TenantDomainError(409, 'UPDATE_TERMINAL', `Cannot retry failed deliveries for a ${curStatus} campaign.`);
      }
      const info = db
        .prepare(
          `UPDATE comm_outbox_messages
              SET status = 'PENDING',
                  attempt_count = 0,
                  next_retry_at = NULL,
                  dead_lettered_at = NULL,
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  error_class = NULL,
                  error_code = NULL,
                  error_message = NULL,
                  updated_at = ?
            WHERE organization_id = ?
              AND campaign_id = ?
              AND status = 'FAILED'`
        )
        .run(now, ctx.organizationId, updateId);
      const personalInfo = db.prepare(
        `UPDATE business_update_deliveries
            SET delivery_status = 'DELIVERED',
                error_message = NULL,
                updated_at = ?
          WHERE organization_id = ?
            AND update_id = ?
            AND channel = 'PERSONAL_SPACE'
            AND delivery_status = 'FAILED'`
      ).run(now, ctx.organizationId, updateId);
      db.prepare(
        `UPDATE business_update_deliveries
            SET delivery_status = 'QUEUED',
                error_message = NULL,
                updated_at = ?
          WHERE organization_id = ?
            AND update_id = ?
            AND channel <> 'PERSONAL_SPACE'
            AND delivery_status = 'FAILED'`
      ).run(now, ctx.organizationId, updateId);
      recoveredPersonalSpaceCount = personalInfo.changes;
      requeuedCount = info.changes;
    }

    if (requeuedCount > 0) {
      import('../../workers/commWorker.ts')
        .then(m => m.triggerInProcessCommWorkerDrain())
        .catch(err => console.error('[BusinessUpdate] Unable to trigger retry worker drain', {
          updateId,
          organizationId: ctx.organizationId,
          message: err instanceof Error ? err.message : 'unknown worker trigger error',
        }));
    }
    return { updateId, requeuedCount: requeuedCount + recoveredPersonalSpaceCount, skippedAlreadyDelivered: 0, recoveredPersonalSpaceCount };
  },

  /**
   * Phase 6 — Provider-Independent No-External-API Capability Matrix.
   * Truthfully reports what works with zero external credentials vs. what requires provider setup.
   */
  async getCapabilityMatrix(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const { updateRecallService } = await import('./updateRecallService.ts');
    const readiness = await updateRecallService.getTenantChannelReadiness(ctx.organizationId);
    const fcmStatus = getFcmRuntimeStatus();
    const vapidReady = Boolean(readiness.webPush?.ready);
    const fcmReady = Boolean(fcmStatus.productionReady);
    return {
      noExternalApiReady: true,
      supportedVariables: SUPPORTED_TEMPLATE_VARIABLES,
      capabilities: {
        campaignCreation: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        reusableTemplates: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        recipientSelectionAndExclusions: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        personalizedPortalLinks: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        persistentAsyncQueues: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        inAppPersonalSpaceDelivery: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        campaignProgressAndHistory: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        retryManagement: { available: true, requiresExternalApi: false, mode: 'NATIVE' },
        browserPush: {
          available: vapidReady || fcmReady,
          requiresExternalApi: true,
          mode: vapidReady || fcmReady ? 'CONFIGURED' : 'NOT_CONFIGURED',
          details: { vapidConfigured: vapidReady, fcmConfigured: fcmReady, detail: readiness.webPush?.detail || null },
        },
        whatsappAutomated: {
          available: Boolean(readiness.whatsapp?.ready),
          requiresExternalApi: true,
          mode: readiness.whatsapp?.ready ? 'OFFICIAL_API_READY' : 'MANUAL_DELIVERY_ONLY',
          reason: readiness.whatsapp?.detail || null,
        },
        emailDelivery: {
          available: Boolean(readiness.email?.ready),
          requiresExternalApi: true,
          mode: readiness.email?.ready ? 'CONFIGURED' : 'NOT_CONFIGURED',
          reason: readiness.email?.detail || null,
        },
        smsDelivery: {
          available: Boolean(readiness.sms?.ready),
          requiresExternalApi: true,
          mode: readiness.sms?.ready ? 'CONFIGURED' : 'NOT_CONFIGURED',
          reason: readiness.sms?.detail || null,
        },
      },
    };
  },

  /**
   * H1 + H3: Atomically claims due SCHEDULED campaigns and active QUEUED/MATERIALIZING campaigns
   * using an expiring 5-minute lease (staleSeconds = 300) so worker crashes never strand a campaign.
   * Releases the lease safely on transient errors and processes recipients in bounded batches.
   */
  async processDueScheduledUpdates(
    limit = 10,
    nowIso = new Date().toISOString(),
    staleSeconds = 300,
    batchSize = 100,
    maxChunksPerCampaign = 5
  ): Promise<number> {
    const staleCutoffIso = new Date(Date.parse(nowIso) - staleSeconds * 1000).toISOString();
    let claimed: Array<{ id: string; organizationId: string; createdBy: string }> = [];
    if (isPostgresEnabled()) {
      try {
        claimed = await withPostgresTransaction({}, async pg => {
          // Promote due SCHEDULED updates via Migration 0048 helper when present (safe savepoint for pre-0048 DBs)
          try {
            await pg.query(`SAVEPOINT sp_promote_due_bupd`);
            await pg.query(`SELECT id FROM public.promote_due_scheduled_business_updates($1)`, [limit]);
            await pg.query(`RELEASE SAVEPOINT sp_promote_due_bupd`);
          } catch (promErr: any) {
            try { await pg.query(`ROLLBACK TO SAVEPOINT sp_promote_due_bupd`); } catch {}
            if (promErr?.code !== '42883') {
              console.warn('[Scheduled Campaign Promote Warning]', {
                pgCode: promErr?.code || null,
                message: promErr?.message || 'promote_due_scheduled_business_updates failed',
              });
            }
          }
          const r = await pg.query<{ id: string; organization_id: string; created_by: string }>(
            `SELECT id, organization_id, created_by FROM public.claim_due_scheduled_business_updates($1, $2)`,
            [limit, staleSeconds]
          );
          return r.rows.map(row => ({
            id: String(row.id),
            organizationId: String(row.organization_id),
            createdBy: String(row.created_by || 'system'),
          }));
        });
      } catch (claimErr: any) {
        console.error('[Scheduled Campaign Claim Error]', {
          pgCode: claimErr?.code || null,
          message: claimErr?.message || 'claim_due_scheduled_business_updates failed',
        });
        throw claimErr;
      }
    } else {
      const db = getDb();
      claimed = db.transaction(() => {
        let due: Array<{ id: string; organization_id: string; created_by: string }> = [];
        try {
          due = db
            .prepare(
              `SELECT id, organization_id, created_by FROM business_updates
               WHERE deleted_at IS NULL
                 AND (
                       (status = 'SCHEDULED' AND scheduled_at IS NOT NULL AND scheduled_at <= ?)
                       OR (materialization_status IN ('QUEUED', 'MATERIALIZING') AND status NOT IN ('PAUSED', 'CANCELLED', 'ARCHIVED'))
                     )
                 AND (scheduled_claimed_at IS NULL OR scheduled_claimed_at <= ?)
               ORDER BY COALESCE(scheduled_at, updated_at) ASC LIMIT ?`
            )
            .all(nowIso, staleCutoffIso, limit) as Array<{ id: string; organization_id: string; created_by: string }>;
        } catch {
          due = db
            .prepare(
              `SELECT id, organization_id, created_by FROM business_updates
               WHERE (
                       (status = 'SCHEDULED' AND scheduled_at IS NOT NULL AND scheduled_at <= ?)
                       OR (materialization_status IN ('QUEUED', 'MATERIALIZING') AND status NOT IN ('PAUSED', 'CANCELLED', 'ARCHIVED'))
                     )
                 AND (scheduled_claimed_at IS NULL OR scheduled_claimed_at <= ?)
               ORDER BY COALESCE(scheduled_at, updated_at) ASC LIMIT ?`
            )
            .all(nowIso, staleCutoffIso, limit) as Array<{ id: string; organization_id: string; created_by: string }>;
        }
        const mark = db.prepare(
          `UPDATE business_updates SET scheduled_claimed_at = ?, updated_at = ?
           WHERE id = ? AND (scheduled_claimed_at IS NULL OR scheduled_claimed_at <= ?)`
        );
        const out: Array<{ id: string; organizationId: string; createdBy: string }> = [];
        for (const row of due) {
          const info = mark.run(nowIso, nowIso, row.id, staleCutoffIso);
          if (info.changes === 1) {
            out.push({
              id: String(row.id),
              organizationId: String(row.organization_id),
              createdBy: String(row.created_by || 'system'),
            });
          }
        }
        return out;
      })();
    }

    let triggered = 0;
    const schedulerSystemUid = '00000000-0000-4000-8000-000000000004';
    for (const item of claimed) {
      const validUserUuid = isValidUuid(item.createdBy) ? item.createdBy : schedulerSystemUid;
      const sysCtx: ScopeContext = {
        organizationId: item.organizationId,
        userId: validUserUuid,
        membershipId: schedulerSystemUid,
        membershipVersion: 1,
        requestId: crypto.randomUUID(),
        roleKeys: ['SYSTEM'],
        permissions: ['org:manage', 'projects:write'],
        source: 'system',
      };
      try {
        const boundedChunks = Math.max(1, Math.min(20, maxChunksPerCampaign));
        let finishedAll = false;
        let aborted = false;
        for (let chunkIdx = 0; chunkIdx < boundedChunks; chunkIdx++) {
          const res = await this.materializeUpdateBatch(sysCtx, item.id, batchSize);
          if (res.completed) {
            finishedAll = true;
            break;
          }
          if (res.abortedReason || res.processedInBatch === 0) {
            aborted = true;
            break;
          }
        }
        // Release the tick lease when more chunks remain so the next worker cycle resumes immediately
        // instead of stalling for `staleSeconds` (critical for 1,000+ / 10,000+ recipient updates).
        if (!finishedAll && !aborted) {
          try {
            if (isPostgresEnabled()) {
              await withPostgresTransaction({ tenantContext: sysCtx }, async pg => {
                await pg.query(
                  `UPDATE business_updates SET scheduled_claimed_at = NULL, updated_at = NOW()
                   WHERE organization_id = $1::uuid AND id = $2 AND materialization_status IN ('QUEUED', 'MATERIALIZING')`,
                  [item.organizationId, item.id]
                );
              });
            } else {
              getDb()
                .prepare(
                  `UPDATE business_updates SET scheduled_claimed_at = NULL, updated_at = ?
                   WHERE organization_id = ? AND id = ? AND materialization_status IN ('QUEUED', 'MATERIALIZING')`
                )
                .run(new Date().toISOString(), item.organizationId, item.id);
            }
          } catch {}
        }
        triggered++;
      } catch (err: any) {
        // Release claim safely on transient failure so next worker cycle can retry idempotently
        try {
          if (isPostgresEnabled()) {
            await withPostgresTransaction({ tenantContext: sysCtx }, async pg => {
              await pg.query(
                `UPDATE business_updates SET scheduled_claimed_at = NULL, updated_at = NOW() WHERE organization_id = $1::uuid AND id = $2`,
                [item.organizationId, item.id]
              );
            });
          } else {
            getDb()
              .prepare(`UPDATE business_updates SET scheduled_claimed_at = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`)
              .run(new Date().toISOString(), item.organizationId, item.id);
          }
        } catch {}
        console.error('[Scheduled Campaign Error]', { updateId: item.id, message: err?.message || 'materialization failed' });
      }
    }
    return triggered;
  },

  /**
   * M1: Atomically cancels PENDING, RETRY_WAIT, and PAUSED campaign outbox messages,
   * prevents further materialization, updates business_updates.status to CANCELLED,
   * and strictly preserves already SENT and DELIVERED historical records. Idempotent.
   */
  async cancelPendingDeliveries(ctx: ScopeContext, updateId: string): Promise<{ cancelledOutboxCount: number; status: 'CANCELLED' }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const exists = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const curRes = await pg.query(`SELECT id FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
        if (!curRes.rows[0]) return false;
        await pg.query(
          `UPDATE business_updates
           SET status = 'CANCELLED', materialization_status = 'CANCELLED', scheduled_claimed_at = NULL, updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND id = $3`,
          [now, ctx.organizationId, updateId]
        );
        await pg.query(
          `UPDATE business_update_deliveries
           SET delivery_status = 'CANCELLED', updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid AND update_id = $3 AND delivery_status IN ('CREATED', 'QUEUED', 'PAUSED')`,
          [now, ctx.organizationId, updateId]
        );
        return true;
      });
      if (!exists) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
      const { cancelledCount } = await universalCommEngine.cancelCampaignOutbox(ctx, updateId, 'Campaign cancelled by staff');
      return { cancelledOutboxCount: cancelledCount, status: 'CANCELLED' };
    }

    const db = getDb();
    const cur = db.prepare(`SELECT id FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId) as any;
    if (!cur) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
    db.prepare(
      `UPDATE business_updates
       SET status = 'CANCELLED', materialization_status = 'CANCELLED', scheduled_claimed_at = NULL, updated_at = ?
       WHERE organization_id = ? AND id = ?`
    ).run(now, ctx.organizationId, updateId);
    db.prepare(
      `UPDATE business_update_deliveries
       SET delivery_status = 'CANCELLED', updated_at = ?
       WHERE organization_id = ? AND update_id = ? AND delivery_status IN ('CREATED', 'QUEUED', 'PAUSED')`
    ).run(now, ctx.organizationId, updateId);
    const { cancelledCount } = await universalCommEngine.cancelCampaignOutbox(ctx, updateId, 'Campaign cancelled by staff');
    return { cancelledOutboxCount: cancelledCount, status: 'CANCELLED' };
  },

  async archiveUpdate(ctx: ScopeContext, updateId: string): Promise<BusinessUpdateRecord> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = await pg.query(
          `UPDATE business_updates SET status = 'ARCHIVED', archived_at = $1::timestamptz, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3 RETURNING *`,
          [now, ctx.organizationId, updateId]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
        return mapUpdateRow(res.rows[0]);
      });
    }
    const db = getDb();
    const info = db
      .prepare(`UPDATE business_updates SET status = 'ARCHIVED', archived_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
      .run(now, now, ctx.organizationId, updateId);
    if (info.changes === 0) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
    return mapUpdateRow(db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId));
  },

  /**
   * Resolves validated CSV-supplied customer identifiers (customer IDs, phones, or emails) strictly
   * inside the active tenant organization. Rejects/ignores cross-tenant IDs and deduplicates matches.
   */
  async resolveCsvCustomerAudience(
    ctx: ScopeContext,
    input: { identifiers: string[] }
  ): Promise<{
    submittedCount: number;
    matchedCustomerIds: string[];
    matchedCustomers: Array<{ id: string; customerName: string; city: string | null; activePushDevices: number }>;
    unmatchedCount: number;
    duplicateInputCount: number;
    pushSubscribedCount: number;
    pushNotSubscribedCount: number;
  }> {
    assertStaffContext(ctx);
    const rawList = (input.identifiers || []).map(x => String(x || '').trim()).filter(Boolean).slice(0, 10_000);
    const uniqueRaw = Array.from(new Set(rawList));
    const duplicateInputCount = rawList.length - uniqueRaw.length;
    if (uniqueRaw.length === 0) {
      return {
        submittedCount: 0,
        matchedCustomerIds: [],
        matchedCustomers: [],
        unmatchedCount: 0,
        duplicateInputCount: 0,
        pushSubscribedCount: 0,
        pushNotSubscribedCount: 0,
      };
    }

    const lowerSet = new Set(uniqueRaw.map(v => v.toLowerCase()));
    const phoneDigits = new Set(uniqueRaw.map(v => v.replace(/[^0-9]/g, '')).filter(d => d.length >= 10));
    const matchedMap = new Map<string, { id: string; customerName: string; city: string | null; activePushDevices: number }>();

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
        const directRes = await pg.query<{ id: string; customer_name: string; city: string | null }>(
          `SELECT id, customer_name, city FROM customers
           WHERE organization_id = $1::uuid AND deleted_at IS NULL
             AND COALESCE(UPPER(customer_status),'ACTIVE') NOT IN ('DELETED','MERGED')
             AND (id = ANY($2::text[]) OR LOWER(COALESCE(external_customer_code,'')) = ANY($3::text[]))`,
          [ctx.organizationId, uniqueRaw, Array.from(lowerSet)]
        );
        for (const r of directRes.rows) {
          matchedMap.set(String(r.id), { id: String(r.id), customerName: String(r.customer_name), city: r.city ?? null, activePushDevices: 0 });
        }

        const contactRes = await pg.query<{ id: string; customer_name: string; city: string | null; val: string }>(
          `SELECT c.id, c.customer_name, c.city, COALESCE(ct.normalized_value, ct.raw_value) AS val
           FROM customer_contacts ct
           JOIN customers c ON c.organization_id = ct.organization_id AND c.id = ct.customer_id
           WHERE ct.organization_id = $1::uuid AND c.deleted_at IS NULL
             AND COALESCE(UPPER(c.customer_status),'ACTIVE') NOT IN ('DELETED','MERGED')
             AND (LOWER(COALESCE(ct.normalized_value, ct.raw_value, '')) = ANY($2::text[])
                  OR regexp_replace(COALESCE(ct.normalized_value, ct.raw_value, ''), '[^0-9]', '', 'g') = ANY($3::text[]))`,
          [ctx.organizationId, Array.from(lowerSet), Array.from(phoneDigits)]
        );
        for (const r of contactRes.rows) {
          if (!matchedMap.has(String(r.id))) {
            matchedMap.set(String(r.id), { id: String(r.id), customerName: String(r.customer_name), city: r.city ?? null, activePushDevices: 0 });
          }
        }

        const ids = Array.from(matchedMap.keys());
        if (ids.length > 0) {
          const vRes = await pg.query<{ customer_id: string; c: number }>(
            `SELECT customer_id, COUNT(*)::int AS c FROM customer_web_push_subscriptions
             WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) AND status = 'ACTIVE' GROUP BY customer_id`,
            [ctx.organizationId, ids]
          );
          for (const r of vRes.rows) {
            const m = matchedMap.get(String(r.customer_id));
            if (m) m.activePushDevices += Number(r.c || 0);
          }
          try {
            await pg.query(`SAVEPOINT sp_csv_fcm`);
            const fRes = await pg.query<{ customer_id: string; c: number }>(
              `SELECT customer_id, COUNT(*)::int AS c FROM customer_fcm_tokens
               WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) AND status = 'ACTIVE' GROUP BY customer_id`,
              [ctx.organizationId, ids]
            );
            await pg.query(`RELEASE SAVEPOINT sp_csv_fcm`);
            for (const r of fRes.rows) {
              const m = matchedMap.get(String(r.customer_id));
              if (m) m.activePushDevices += Number(r.c || 0);
            }
          } catch {
            try { await pg.query(`ROLLBACK TO SAVEPOINT sp_csv_fcm`); } catch {}
          }
        }
      });
    } else {
      const db = getDb();
      const allCusts = db
        .prepare(
          `SELECT id, customer_name, city, external_customer_code FROM customers
           WHERE organization_id = ? AND deleted_at IS NULL AND COALESCE(UPPER(customer_status),'ACTIVE') NOT IN ('DELETED','MERGED')`
        )
        .all(ctx.organizationId) as any[];
      const custById = new Map<string, any>();
      for (const c of allCusts) {
        custById.set(String(c.id), c);
        if (lowerSet.has(String(c.id).toLowerCase()) || (c.external_customer_code && lowerSet.has(String(c.external_customer_code).toLowerCase()))) {
          matchedMap.set(String(c.id), { id: String(c.id), customerName: String(c.customer_name), city: c.city ?? null, activePushDevices: 0 });
        }
      }
      const contacts = db
        .prepare(`SELECT customer_id, COALESCE(normalized_value, raw_value) AS val FROM customer_contacts WHERE organization_id = ?`)
        .all(ctx.organizationId) as any[];
      for (const ct of contacts) {
        const cid = String(ct.customer_id);
        const cust = custById.get(cid);
        if (!cust || matchedMap.has(cid)) continue;
        const val = String(ct.val || '').trim();
        const digits = val.replace(/[^0-9]/g, '');
        if (lowerSet.has(val.toLowerCase()) || (digits.length >= 10 && (phoneDigits.has(digits) || phoneDigits.has(digits.slice(-10))))) {
          matchedMap.set(cid, { id: cid, customerName: String(cust.customer_name), city: cust.city ?? null, activePushDevices: 0 });
        }
      }
      const ids = Array.from(matchedMap.keys());
      if (ids.length > 0) {
        for (let i = 0; i < ids.length; i += 200) {
          const slice = ids.slice(i, i + 200);
          const ph = slice.map(() => '?').join(',');
          try {
            const vRows = db
              .prepare(`SELECT customer_id, COUNT(*) AS c FROM customer_web_push_subscriptions WHERE organization_id = ? AND customer_id IN (${ph}) AND status = 'ACTIVE' GROUP BY customer_id`)
              .all(ctx.organizationId, ...slice) as any[];
            for (const r of vRows) {
              const m = matchedMap.get(String(r.customer_id));
              if (m) m.activePushDevices += Number(r.c || 0);
            }
          } catch {}
          try {
            const fRows = db
              .prepare(`SELECT customer_id, COUNT(*) AS c FROM customer_fcm_tokens WHERE organization_id = ? AND customer_id IN (${ph}) AND status = 'ACTIVE' GROUP BY customer_id`)
              .all(ctx.organizationId, ...slice) as any[];
            for (const r of fRows) {
              const m = matchedMap.get(String(r.customer_id));
              if (m) m.activePushDevices += Number(r.c || 0);
            }
          } catch {}
        }
      }
    }

    const matchedCustomers = Array.from(matchedMap.values());
    const pushSubscribedCount = matchedCustomers.filter(c => c.activePushDevices > 0).length;
    return {
      submittedCount: rawList.length,
      matchedCustomerIds: matchedCustomers.map(c => c.id),
      matchedCustomers: matchedCustomers.slice(0, 200),
      unmatchedCount: Math.max(0, uniqueRaw.length - matchedCustomers.length),
      duplicateInputCount,
      pushSubscribedCount,
      pushNotSubscribedCount: matchedCustomers.length - pushSubscribedCount,
    };
  },

  /**
   * Resolves a realistic per-recipient notification preview (desktop + mobile branded view)
   * without leaking raw access tokens in logs or exposing other customers' data.
   */
  async previewRecipientNotification(
    ctx: ScopeContext,
    input: {
      customerId: string;
      title: string;
      message: string;
      category?: BusinessUpdateCategory;
      priority?: 'NORMAL' | 'HIGH' | 'URGENT';
      actionLabel?: string | null;
      iconUrl?: string | null;
      imageUrl?: string | null;
      destinationUrl?: string | null;
      targetProjectId?: string | null;
    }
  ): Promise<{
    customerId: string;
    customerName: string;
    companyName: string;
    renderedTitle: string;
    renderedBody: string;
    iconUrl: string;
    imageUrl: string | null;
    actionLabel: string;
    priority: 'NORMAL' | 'HIGH' | 'URGENT';
    destinationPreviewLabel: string;
    activePushDeviceCount: number;
    hasActivePushSubscription: boolean;
    quietHoursActive: boolean;
    missingVariables: string[];
  }> {
    assertStaffContext(ctx);
    assertValidTemplateContent({ title: input.title, body: input.message });

    let custRow: { id: string; customer_name: string; city: string | null } | null = null;
    let companyName = 'Your Company';
    let companyIcon = '/viyaan-ai-logo.png';

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
        const cr = await pg.query<any>(
          `SELECT id, customer_name, city FROM customers WHERE organization_id = $1::uuid AND id = $2 AND deleted_at IS NULL LIMIT 1`,
          [ctx.organizationId, input.customerId]
        );
        custRow = cr.rows[0] || null;
        const or = await pg.query<any>(
          `SELECT o.display_name, s.branding FROM organizations o LEFT JOIN organization_settings s ON s.organization_id = o.id WHERE o.id = $1::uuid LIMIT 1`,
          [ctx.organizationId]
        );
        if (or.rows[0]?.display_name) companyName = String(or.rows[0].display_name);
        const br = parseJsonSafe<Record<string, any>>(or.rows[0]?.branding, {});
        if (typeof br.logoUrl === 'string' && br.logoUrl) companyIcon = sanitizePublicNotificationIconUrl(br.logoUrl);
      });
    } else {
      const db = getDb();
      custRow = (db
        .prepare(`SELECT id, customer_name, city FROM customers WHERE organization_id = ? AND id = ? AND deleted_at IS NULL LIMIT 1`)
        .get(ctx.organizationId, input.customerId) as any) || null;
      const org = db
        .prepare(
          `SELECT o.display_name, s.branding FROM saas_organizations o
           LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
           WHERE o.id = ? LIMIT 1`
        )
        .get(ctx.organizationId) as any;
      if (org?.display_name) companyName = String(org.display_name);
      const br = parseJsonSafe<Record<string, any>>(org?.branding, {});
      if (typeof br.logoUrl === 'string' && br.logoUrl) companyIcon = sanitizePublicNotificationIconUrl(br.logoUrl);
    }

    if (!custRow) {
      throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
    }

    const chunkCtx = await loadCustomerChunkContext(ctx, [custRow], input.targetProjectId);
    const pCtx = chunkCtx.get(custRow.id)!;
    const [prefs, subs, fcmToks] = await Promise.all([
      universalCommEngine.getNotificationPreferences(ctx, custRow.id),
      webPushService.listActiveSubscriptions(ctx, custRow.id).catch(() => []),
      fcmPushService.listActiveCustomerTokens(ctx, custRow.id).catch(() => []),
    ]);

    const safeDestUrl = sanitizeCampaignDestinationUrl(input.destinationUrl);
    const maskedPortalPreview = `${resolvePublicAppUrl()}/r/[unique-customer-link]`;
    const titleRes = renderRetentionCampaignMessage(input.title, {
      customerName: custRow.customer_name,
      companyName,
      projectName: pCtx.projectName,
      bookingReference: pCtx.bookingReference,
      purchaseAmount: pCtx.purchaseAmount,
      lastPurchaseDate: pCtx.lastPurchaseDate,
      customerCity: pCtx.city,
      relationshipSpaceUrl: maskedPortalPreview,
      businessUpdateUrl: safeDestUrl || maskedPortalPreview,
    });
    const bodyRes = renderRetentionCampaignMessage(input.message, {
      customerName: custRow.customer_name,
      companyName,
      projectName: pCtx.projectName,
      bookingReference: pCtx.bookingReference,
      purchaseAmount: pCtx.purchaseAmount,
      lastPurchaseDate: pCtx.lastPurchaseDate,
      customerCity: pCtx.city,
      relationshipSpaceUrl: maskedPortalPreview,
      businessUpdateUrl: safeDestUrl || maskedPortalPreview,
    });

    const priority: 'NORMAL' | 'HIGH' | 'URGENT' =
      input.priority === 'URGENT' || input.priority === 'HIGH' ? input.priority : 'NORMAL';
    const quietHoursActive =
      priority !== 'URGENT' &&
      Boolean(prefs.quietHoursStart && prefs.quietHoursEnd) &&
      isWithinQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd);
    const activePushDeviceCount = subs.length + fcmToks.length;

    return {
      customerId: custRow.id,
      customerName: custRow.customer_name,
      companyName,
      renderedTitle: titleRes.rendered,
      renderedBody: bodyRes.rendered,
      iconUrl: input.iconUrl ? sanitizePublicNotificationIconUrl(input.iconUrl) : companyIcon,
      imageUrl: input.imageUrl ? sanitizePublicNotificationImageUrl(input.imageUrl) : null,
      actionLabel: input.actionLabel?.trim() || 'Open Customer Space',
      priority,
      destinationPreviewLabel: safeDestUrl || `${companyName} Personal Customer Space (secure unique link)`,
      activePushDeviceCount,
      hasActivePushSubscription: activePushDeviceCount > 0,
      quietHoursActive,
      missingVariables: Array.from(new Set([...titleRes.missingVariables, ...bodyRes.missingVariables])),
    };
  },

  async listUpdates(ctx: ScopeContext, opts: { status?: string; limit?: number } = {}): Promise<Array<BusinessUpdateRecord & { deliverySummary: Record<string, number> }>> {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(100, opts.limit || 40));
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        let rows: any[] = [];
        try {
          await pg.query(`SAVEPOINT sp_bupd_list_del`);
          const res = opts.status
            ? await pg.query(
                `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status = $2 ORDER BY updated_at DESC LIMIT $3`,
                [ctx.organizationId, opts.status.toUpperCase(), limit]
              )
            : await pg.query(
                `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT $2`,
                [ctx.organizationId, limit]
              );
          await pg.query(`RELEASE SAVEPOINT sp_bupd_list_del`);
          rows = res.rows;
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_bupd_list_del`); } catch {}
          const res = opts.status
            ? await pg.query(
                `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND status = $2 ORDER BY updated_at DESC LIMIT $3`,
                [ctx.organizationId, opts.status.toUpperCase(), limit]
              )
            : await pg.query(
                `SELECT * FROM business_updates WHERE organization_id = $1::uuid ORDER BY updated_at DESC LIMIT $2`,
                [ctx.organizationId, limit]
              );
          rows = res.rows;
        }
        const results: Array<BusinessUpdateRecord & { deliverySummary: Record<string, number> }> = [];
        for (const r of rows) {
          const upd = mapUpdateRow(r);
          const cntRes = await pg.query<{ delivery_status: string; c: number }>(
            `SELECT delivery_status, COUNT(*)::int AS c FROM business_update_deliveries WHERE organization_id = $1::uuid AND update_id = $2 GROUP BY delivery_status`,
            [ctx.organizationId, upd.id]
          );
          const deliverySummary: Record<string, number> = {};
          for (const item of cntRes.rows) {
            deliverySummary[item.delivery_status] = Number(item.c || 0);
          }
          results.push({ ...upd, deliverySummary });
        }
        return results;
      });
    }
    const db = getDb();
    const clauses = ['organization_id = ?', 'deleted_at IS NULL'];
    const params: unknown[] = [ctx.organizationId];
    if (opts.status) {
      clauses.push('status = ?');
      params.push(opts.status.toUpperCase());
    }
    let rows: any[] = [];
    try {
      rows = db
        .prepare(`SELECT * FROM business_updates WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
        .all(...params, limit) as any[];
    } catch {
      rows = db
        .prepare(`SELECT * FROM business_updates WHERE organization_id = ? ${opts.status ? 'AND status = ?' : ''} ORDER BY updated_at DESC LIMIT ?`)
        .all(...params, limit) as any[];
    }

    return rows.map(r => {
      const upd = mapUpdateRow(r);
      const counts = db
        .prepare(
          `SELECT delivery_status, COUNT(*) AS c FROM business_update_deliveries
           WHERE organization_id = ? AND update_id = ? GROUP BY delivery_status`
        )
        .all(ctx.organizationId, upd.id) as Array<{ delivery_status: string; c: number }>;
      const deliverySummary: Record<string, number> = {};
      for (const item of counts) {
        deliverySummary[item.delivery_status] = Number(item.c || 0);
      }
      return { ...upd, deliverySummary };
    });
  },

  async sendInstantUpdate(
    ctx: ScopeContext,
    input: {
      title: string;
      message: string;
      category?: BusinessUpdateCategory;
      priority?: 'NORMAL' | 'HIGH' | 'URGENT';
      imageUrl?: string | null;
      destinationUrl?: string | null;
      audienceRule: BusinessUpdateAudienceRule;
      targetCustomerId?: string | null;
      targetCustomerIds?: string[];
      targetSegmentId?: string | null;
      targetProjectId?: string | null;
      targetLocation?: string | null;
      channels?: UpdateDeliveryChannel[];
      idempotencyKey?: string | null;
      batchSize?: number;
      concurrency?: number;
    }
  ): Promise<{
    deliveryId: string;
    updateId: string;
    updateSource: 'INSTANT_UPDATE';
    status: string;
    materializationStatus: string;
    recipientsSelected: number;
    webPushQueued?: number;
    notificationId?: string | null;
    queuedForBackgroundProcessing: boolean;
  }> {
    assertStaffContext(ctx);
    const channels: UpdateDeliveryChannel[] =
      Array.isArray(input.channels) && input.channels.length > 0
        ? Array.from(new Set<UpdateDeliveryChannel>(['PERSONAL_SPACE', ...input.channels]))
        : ['PERSONAL_SPACE', 'WEB_PUSH'];
    const created = await this.createUpdate(ctx, {
      campaignName: `Instant Update — ${input.title.trim().slice(0, 80)}`,
      title: input.title,
      message: input.message,
      category: input.category || 'CUSTOMER_UPDATE',
      priority: input.priority || 'NORMAL',
      imageUrl: input.imageUrl ?? null,
      destinationUrl: input.destinationUrl ?? null,
      audienceRule: input.audienceRule,
      targetCustomerId: input.targetCustomerId ?? null,
      targetCustomerIds: input.targetCustomerIds,
      targetSegmentId: input.targetSegmentId ?? null,
      targetProjectId: input.targetProjectId ?? null,
      targetLocation: input.targetLocation ?? null,
      channels,
      idempotencyKey: input.idempotencyKey ?? null,
      batchSize: input.batchSize ?? 100,
      concurrency: input.concurrency ?? 4,
      updateSource: 'INSTANT_UPDATE',
    } as any);

    // Compute audience count BEFORE enqueueAsyncPublish so audience_snapshot_json is written ONCE
    // atomically with mode='KEYSET' + snapshotCutoffAt + totalMatched (eliminating post-enqueue race corruption).
    // Fast-path O(1) SQL COUNT(*) for ALL_ELIGIBLE so 10,000+ customer orgs never load full rows into memory.
    let precomputedTotal = input.audienceRule === 'INDIVIDUAL' ? 1 : 0;
    if (input.audienceRule === 'ALL_ELIGIBLE') {
      if (isPostgresEnabled()) {
        precomputedTotal = await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const cntRes = await pg.query<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM customers c
             WHERE c.organization_id = $1::uuid
               AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
               AND c.deleted_at IS NULL`,
            [ctx.organizationId]
          );
          return Number(cntRes.rows[0]?.c || 0);
        });
      } else {
        const cntRow = getDb()
          .prepare(
            `SELECT COUNT(*) AS c FROM customers c
             WHERE c.organization_id = ?
               AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED')
               AND c.deleted_at IS NULL`
          )
          .get(ctx.organizationId) as { c?: number } | undefined;
        precomputedTotal = Number(cntRow?.c || 0);
      }
    } else if (input.audienceRule !== 'INDIVIDUAL') {
      const matched = isPostgresEnabled()
        ? await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg =>
            resolveRetentionAudiencePg(pg, ctx.organizationId, {
              audienceRule: input.audienceRule,
              targetCustomerId: input.targetCustomerId ?? null,
              targetCustomerIds: input.targetCustomerIds,
              targetSegmentId: input.targetSegmentId ?? null,
              targetProjectId: input.targetProjectId ?? null,
              targetLocation: input.targetLocation ?? null,
              limit: 50_000,
            })
          )
        : resolveRetentionAudienceSqlite(ctx.organizationId, {
            audienceRule: input.audienceRule,
            targetCustomerId: input.targetCustomerId ?? null,
            targetCustomerIds: input.targetCustomerIds,
            targetSegmentId: input.targetSegmentId ?? null,
            targetProjectId: input.targetProjectId ?? null,
            targetLocation: input.targetLocation ?? null,
            limit: 50_000,
          });
      precomputedTotal = matched.length;
    }

    const queued = await this.enqueueAsyncPublish(ctx, created.id, { precomputedTotal });
    const recipientsSelected = Math.max(
      precomputedTotal,
      Number(queued.materializationTotal || queued.totalRecipients || 0)
    );
    return {
      deliveryId: created.id,
      updateId: created.id,
      updateSource: 'INSTANT_UPDATE',
      // The business update is stored as PUBLISHED for customer-feed visibility, but
      // the operation is still in progress until the durable Personal Space rows are
      // materialized. Keep the API response truthful during that window.
      status: queued.materializationStatus === 'COMPLETED' ? (queued.update?.status || 'PUBLISHED') : 'PUBLISHING',
      materializationStatus: queued.materializationStatus || 'QUEUED',
      recipientsSelected,
      webPushQueued: typeof (queued as any).webPushQueued === 'number' ? (queued as any).webPushQueued : undefined,
      notificationId: (queued as any).notificationId ?? null,
      queuedForBackgroundProcessing: queued.materializationStatus !== 'COMPLETED',
    };
  },

  async getSimpleDeliveryStatus(
    ctx: ScopeContext,
    updateId: string,
    opts?: { includeAdminDiagnostics?: boolean }
  ): Promise<{
    updateId: string;
    title: string;
    publishedAt: string | null;
    simpleStatus:
      | 'PUBLISHING'
      | 'SENDING'
      | 'DELIVERED_TO_PROVIDER'
      | 'PARTIALLY_DELIVERED'
      | 'COMPLETED'
      | 'COULD_NOT_SEND';
    simpleStatusLabel:
      | 'Publishing'
      | 'Sending'
      | 'Delivered to push provider'
      | 'Partially delivered'
      | 'Completed'
      | 'Could not send';
    simpleStatusDescription: string;
    counts: {
      totalCustomersSelected: number;
      customersEligibleForPush: number;
      successfullyAccepted: number;
      stillSending: number;
      failed: number;
      customersWithoutNotificationsEnabled: number;
    };
    plainLanguageFailures: Array<{ reason: string; hint: string; count: number }>;
    recipientDetails: Array<{
      customerId: string;
      customerName: string;
      statusLabel: string;
      plainReason: string | null;
      updatedAt: string;
    }>;
    canRetryFailed: boolean;
    deliveryState: DistributionDeliveryState;
    stateBreakdown: {
      totalIntendedRecipients: number;
      processing: number;
      availableInPersonalSpace: number;
      pushQueued: number;
      pushAccepted: number;
      retrying: number;
      failed: number;
      completionPercent: number;
    };
    adminDiagnostics?: {
      updateStatus: string;
      materializationStatus: string;
      materializationCursor: number;
      materializationTotal: number;
      providerAccepted: number;
      displayConfirmed: number;
      clicked: number;
      expired: number;
      retrying: number;
      suppressed: number;
      rawFailureCodes: Array<{ code: string; count: number }>;
      workerStatus: string;
      activeWorkers: number;
      workerDiagnostic: string | null;
    };
  }> {
    assertStaffContext(ctx);
    const detail = await this.getUpdateWithDeliveries(ctx, updateId);
    if (!detail) {
      throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Customer update not found in this organization.');
    }
    const analytics = await getUnifiedCampaignAnalytics(ctx, updateId);
    const fn = analytics.funnel;
    const matStatus = String(detail.update.materializationStatus || 'COMPLETED').toUpperCase();
    const isMaterializing = matStatus === 'QUEUED' || matStatus === 'MATERIALIZING';

    const totalCustomersSelected = Math.max(
      Number(fn.audienceMatched || 0),
      Number(detail.update.materializationTotal || 0),
      detail.update.audienceRule === 'INDIVIDUAL' ? 1 : 0
    );
    const successfullyAccepted = Number(fn.providerAccepted || 0);
    const stillSendingOutbox = Number(fn.queued || 0);
    const unmaterializedEstimate = isMaterializing
      ? Math.max(0, totalCustomersSelected - Number(detail.update.materializationCursor || 0))
      : 0;
    const stillSending = stillSendingOutbox + unmaterializedEstimate;
    const personalSpaceFailures = Number((detail as any).personalSpaceFailureCount || 0);
    const failed = Number(fn.failed || 0) + Number(fn.expired || 0) + personalSpaceFailures;
    const customersWithoutNotificationsEnabled = Number(fn.withoutActivePush || 0);
    const pushOutboxTotal = successfullyAccepted + stillSendingOutbox + failed;
    const customersEligibleForPush = isMaterializing
      ? Math.max(pushOutboxTotal, Math.max(0, totalCustomersSelected - customersWithoutNotificationsEnabled))
      : Math.max(
          0,
          Math.min(
            totalCustomersSelected,
            pushOutboxTotal > 0 ? totalCustomersSelected - customersWithoutNotificationsEnabled : 0
          )
        );

    let simpleStatus:
      | 'PUBLISHING'
      | 'SENDING'
      | 'DELIVERED_TO_PROVIDER'
      | 'PARTIALLY_DELIVERED'
      | 'COMPLETED'
      | 'COULD_NOT_SEND';
    let simpleStatusLabel:
      | 'Publishing'
      | 'Sending'
      | 'Delivered to push provider'
      | 'Partially delivered'
      | 'Completed'
      | 'Could not send';
    let simpleStatusDescription: string;

    if (isMaterializing && successfullyAccepted === 0 && failed === 0) {
      simpleStatus = 'PUBLISHING';
      simpleStatusLabel = 'Publishing';
      simpleStatusDescription = 'Preparing your update for each selected customer and starting notification delivery.';
    } else if (stillSending > 0 || isMaterializing) {
      simpleStatus = 'SENDING';
      simpleStatusLabel = 'Sending';
      simpleStatusDescription =
        'Sending notifications in the background. You can leave this page safely — delivery continues automatically.';
    } else if (personalSpaceFailures > 0 && successfullyAccepted === 0) {
      simpleStatus = 'COULD_NOT_SEND';
      simpleStatusLabel = 'Could not send';
      simpleStatusDescription =
        'Some customer updates could not be saved to Relationship Space. Retry the failed recipients to continue safely.';
    } else if (failed > 0 && successfullyAccepted === 0) {
      simpleStatus = 'COULD_NOT_SEND';
      simpleStatusLabel = 'Could not send';
      simpleStatusDescription =
        'Push notifications could not be accepted for the eligible devices. The update is still saved in each customer’s personal Relationship Space.';
    } else if (failed > 0 && successfullyAccepted > 0) {
      simpleStatus = 'PARTIALLY_DELIVERED';
      simpleStatusLabel = 'Partially delivered';
      simpleStatusDescription =
        'Some notifications were accepted by customers’ push services, while others could not be delivered. Check the details below.';
    } else if (successfullyAccepted > 0 && Number(fn.pushDisplayRequestSucceeded || 0) === 0) {
      simpleStatus = 'DELIVERED_TO_PROVIDER';
      simpleStatusLabel = 'Delivered to push provider';
      simpleStatusDescription =
        'Accepted by customers’ browser push services. Actual on-screen display depends on each customer’s device settings and network availability.';
    } else if (successfullyAccepted > 0) {
      simpleStatus = 'COMPLETED';
      simpleStatusLabel = 'Completed';
      simpleStatusDescription =
        'Notifications were accepted by customers’ push services and device display confirmation has been received.';
    } else {
      simpleStatus = 'COMPLETED';
      simpleStatusLabel = 'Completed';
      simpleStatusDescription =
        customersWithoutNotificationsEnabled > 0
          ? 'Your update was saved to each customer’s personal Relationship Space. No selected customers currently have browser notifications enabled.'
          : 'Your update has been published to each selected customer’s personal Relationship Space.';
    }

    const explainCode = (codeRaw: string): { reason: string; hint: string } => {
      const code = String(codeRaw || '').toUpperCase();
      if (
        code.includes('EXPIRED') ||
        code.includes('UNREGISTERED') ||
        code.includes('GONE') ||
        code.includes('410') ||
        code.includes('404') ||
        code.includes('TOKEN_INVALID') ||
        code.includes('INACTIVE_OR_MISSING')
      ) {
        return {
          reason: 'Browser notification permission expired or was reset on the customer’s device',
          hint: 'The expired registration was removed automatically. The customer can re-enable alerts next time they open their Relationship Space.',
        };
      }
      if (code.includes('VAPID_NOT_CONFIGURED') || code.includes('FCM_NOT_CONFIGURED')) {
        return {
          reason: 'Push notification service is not configured on this workspace server',
          hint: 'Ask a workspace administrator to verify the push notification keys.',
        };
      }
      if (code.includes('TIMEOUT') || code.includes('NETWORK') || code.includes('TRANSIENT') || code.includes('429') || code.includes('503') || code.includes('500')) {
        return {
          reason: 'Push service was temporarily busy or unreachable',
          hint: 'Temporary issues are retried automatically, or you can retry failed deliveries.',
        };
      }
      if (code.includes('QUIET_HOURS')) {
        return {
          reason: 'Skipped because of customer quiet hours',
          hint: 'The update is still available inside the customer’s Relationship Space.',
        };
      }
      if (code.includes('OPTED_OUT') || code.includes('SUPPRESSED') || code.includes('CONSENT')) {
        return {
          reason: 'Customer turned off browser notifications',
          hint: 'The update was posted to their Relationship Space without sending an alert.',
        };
      }
      if (code.includes('ENCRYPTION')) {
        return {
          reason: 'Device notification keys were incomplete',
          hint: 'Ask the customer to turn notifications off and back on inside their Relationship Space.',
        };
      }
      return {
        reason: 'The customer’s push service could not accept this notification',
        hint: 'The update is still saved in the customer’s Relationship Space.',
      };
    };

    const groupedFailures = new Map<string, { reason: string; hint: string; count: number }>();
    for (const item of analytics.failureReasons || []) {
      const explained = explainCode(item.code);
      const existing = groupedFailures.get(explained.reason);
      if (existing) existing.count += item.count;
      else groupedFailures.set(explained.reason, { ...explained, count: item.count });
    }

    // Build clean recipient list (prefer WEB_PUSH row per customer, fallback to PERSONAL_SPACE)
    const customerIds = Array.from(new Set(detail.deliveries.map(d => d.customerId))).slice(0, 200);
    const customerNameMap = new Map<string, string>();
    if (customerIds.length > 0) {
      if (isPostgresEnabled()) {
        await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const r = await pg.query<{ id: string; customer_name: string }>(
            `SELECT id, customer_name FROM customers WHERE organization_id = $1::uuid AND id = ANY($2::text[])`,
            [ctx.organizationId, customerIds]
          );
          for (const row of r.rows) customerNameMap.set(String(row.id), String(row.customer_name));
        });
      } else {
        const ph = customerIds.map(() => '?').join(',');
        const rows = getDb()
          .prepare(`SELECT id, customer_name FROM customers WHERE organization_id = ? AND id IN (${ph})`)
          .all(ctx.organizationId, ...customerIds) as Array<{ id: string; customer_name: string }>;
        for (const row of rows) customerNameMap.set(String(row.id), String(row.customer_name));
      }
    }

    const bestDeliveryByCustomer = new Map<string, BusinessUpdateDeliveryRecord>();
    for (const d of detail.deliveries) {
      const cur = bestDeliveryByCustomer.get(d.customerId);
      if (!cur || (cur.channel !== 'WEB_PUSH' && d.channel === 'WEB_PUSH')) {
        bestDeliveryByCustomer.set(d.customerId, d);
      }
    }

    const mapRecipientLabel = (d: BusinessUpdateDeliveryRecord): { statusLabel: string; plainReason: string | null } => {
      if (d.channel !== 'WEB_PUSH') {
        return {
          statusLabel: 'Saved to Relationship Space',
          plainReason: 'Customer does not have browser notifications enabled.',
        };
      }
      const st = String(d.deliveryStatus || '').toUpperCase();
      if (st === 'ACCEPTED_BY_PUSH_SERVICE' || st === 'SENT' || st === 'DELIVERED') {
        return { statusLabel: 'Delivered to push provider', plainReason: null };
      }
      if (st === 'QUEUED' || st === 'PROCESSING' || st === 'CREATED') {
        return { statusLabel: 'Sending', plainReason: null };
      }
      if (st === 'EXPIRED') {
        return {
          statusLabel: 'Could not send',
          plainReason: 'Browser notification permission expired and was cleaned up.',
        };
      }
      if (st === 'SUPPRESSED') {
        const msg = String(d.errorMessage || '').toLowerCase();
        if (msg.includes('quiet hours')) {
          return { statusLabel: 'Saved to Relationship Space', plainReason: 'Paused for customer quiet hours.' };
        }
        return {
          statusLabel: 'Notifications not enabled',
          plainReason: 'Customer has not enabled browser notifications yet.',
        };
      }
      return {
        statusLabel: 'Could not send',
        plainReason: 'The customer’s browser push service could not accept this alert.',
      };
    };

    const recipientDetails = Array.from(bestDeliveryByCustomer.values())
      .slice(0, 100)
      .map(d => {
        const mapped = mapRecipientLabel(d);
        return {
          customerId: d.customerId,
          customerName: customerNameMap.get(d.customerId) || 'Customer',
          statusLabel: mapped.statusLabel,
          plainReason: mapped.plainReason,
          updatedAt: d.updatedAt,
        };
      });

    const availableInPersonalSpace = Number((detail as any).personalSpaceAvailableCount || 0);
    const retryingCount = Number(fn.retrying || 0);
    const deliveryState = resolveDistributionLifecycleState({
      materializationStatus: matStatus,
      totalIntended: totalCustomersSelected,
      availableInPersonalSpace,
      pushQueued: stillSendingOutbox,
      pushAccepted: successfullyAccepted,
      retrying: retryingCount,
      failed,
    });
    const completedUnits = Math.max(availableInPersonalSpace, successfullyAccepted + failed);
    const completionPercent =
      totalCustomersSelected > 0
        ? Math.min(100, Math.round((completedUnits / totalCustomersSelected) * 100))
        : matStatus === 'COMPLETED'
          ? 100
          : 0;

    const response: any = {
      updateId: detail.update.id,
      title: detail.update.title,
      publishedAt: detail.update.publishedAt,
      simpleStatus,
      simpleStatusLabel,
      simpleStatusDescription,
      deliveryState,
      stateBreakdown: {
        totalIntendedRecipients: totalCustomersSelected,
        processing: unmaterializedEstimate,
        availableInPersonalSpace,
        pushQueued: stillSendingOutbox,
        pushAccepted: successfullyAccepted,
        retrying: retryingCount,
        failed,
        completionPercent,
      },
      counts: {
        totalCustomersSelected,
        customersEligibleForPush,
        successfullyAccepted,
        stillSending,
        failed,
        customersWithoutNotificationsEnabled,
      },
      plainLanguageFailures: Array.from(groupedFailures.values()),
      recipientDetails,
      canRetryFailed: Number(fn.failed || 0) > 0 || personalSpaceFailures > 0,
    };

    if (opts?.includeAdminDiagnostics) {
      let workerStatus = 'UNKNOWN';
      let activeWorkers = 0;
      let workerDiagnostic: string | null = null;
      try {
        const { getWorkerHealthMetricsAsync } = await import('../../workers/commWorker.ts');
        const wh = await getWorkerHealthMetricsAsync(ctx);
        workerStatus = wh.workerStatus;
        activeWorkers = wh.activeWorkers;
        workerDiagnostic = wh.diagnosticMessage;
      } catch {}
      response.adminDiagnostics = {
        updateStatus: detail.update.status,
        materializationStatus: matStatus,
        materializationCursor: Number(detail.update.materializationCursor || 0),
        materializationTotal: Number(detail.update.materializationTotal || 0),
        providerAccepted: successfullyAccepted,
        displayConfirmed: Number(fn.pushDisplayRequestSucceeded || 0),
        clicked: Number(fn.notificationClicked || 0),
        expired: Number(fn.expired || 0),
        retrying: Number(fn.retrying || 0),
        suppressed: Number(fn.suppressed || 0),
        rawFailureCodes: analytics.failureReasons || [],
        workerStatus,
        activeWorkers,
        workerDiagnostic,
      };
    }

    return response;
  },

  async listInstantUpdates(ctx: ScopeContext, limit = 25) {
    assertStaffContext(ctx);
    const bounded = Math.max(1, Math.min(100, limit));
    const all = await this.listUpdates(ctx, { limit: Math.min(200, bounded * 3) });
    const filtered = all.filter(u => u.updateSource === 'INSTANT_UPDATE' || u.category === 'CUSTOMER_UPDATE').slice(0, bounded);
    if (filtered.length === 0) return [];

    // Batched single-query aggregation (eliminates N+1 per-update transactions & pool exhaustion)
    const updateIds = filtered.map(u => u.id);
    const statsByUpdate = new Map<
      string,
      {
        targeted: number;
        queued: number;
        sent: number;
        delivered: number;
        opened: number;
        acknowledged: number;
        failed: number;
        suppressed: number;
      }
    >();
    const initStats = () => ({
      targeted: 0,
      queued: 0,
      sent: 0,
      delivered: 0,
      opened: 0,
      acknowledged: 0,
      failed: 0,
      suppressed: 0,
    });

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
        const res = await pg.query<any>(
          `SELECT
             update_id,
             COUNT(DISTINCT customer_id)::int AS targeted,
             COUNT(*) FILTER (WHERE channel = 'PERSONAL_SPACE' AND delivery_status IN ('DELIVERED', 'SENT'))::int AS ps_delivered,
             COUNT(*) FILTER (WHERE channel <> 'PERSONAL_SPACE' AND delivery_status IN ('CREATED', 'QUEUED', 'PROCESSING'))::int AS queued,
             COUNT(*) FILTER (WHERE channel <> 'PERSONAL_SPACE' AND delivery_status IN ('ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED'))::int AS sent,
             COUNT(*) FILTER (WHERE delivery_status = 'DELIVERED')::int AS delivered,
             COUNT(*) FILTER (WHERE delivery_status IN ('FAILED', 'EXPIRED'))::int AS failed,
             COUNT(*) FILTER (WHERE delivery_status IN ('SUPPRESSED', 'CANCELLED'))::int AS suppressed,
             COUNT(*) FILTER (WHERE opened_at IS NOT NULL OR viewed_at IS NOT NULL)::int AS opened,
             COUNT(*) FILTER (WHERE acknowledged_at IS NOT NULL)::int AS acknowledged
           FROM business_update_deliveries
           WHERE organization_id = $1::uuid AND update_id = ANY($2::text[])
           GROUP BY update_id`,
          [ctx.organizationId, updateIds]
        );
        for (const r of res.rows) {
          statsByUpdate.set(String(r.update_id), {
            targeted: Number(r.targeted || 0),
            queued: Number(r.queued || 0),
            sent: Number(r.sent || 0),
            delivered: Math.max(Number(r.ps_delivered || 0), Number(r.delivered || 0)),
            opened: Number(r.opened || 0),
            acknowledged: Number(r.acknowledged || 0),
            failed: Number(r.failed || 0),
            suppressed: Number(r.suppressed || 0),
          });
        }
      });
    } else {
      const db = getDb();
      const ph = updateIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT update_id, customer_id, channel, delivery_status, opened_at, viewed_at, acknowledged_at
           FROM business_update_deliveries
           WHERE organization_id = ? AND update_id IN (${ph})`
        )
        .all(ctx.organizationId, ...updateIds) as any[];
      const customersByUpd = new Map<string, Set<string>>();
      for (const r of rows) {
        const uid = String(r.update_id);
        let st = statsByUpdate.get(uid);
        if (!st) {
          st = initStats();
          statsByUpdate.set(uid, st);
        }
        let cset = customersByUpd.get(uid);
        if (!cset) {
          cset = new Set();
          customersByUpd.set(uid, cset);
        }
        cset.add(String(r.customer_id));
        const ds = String(r.delivery_status || '');
        if (r.channel !== 'PERSONAL_SPACE' && ['CREATED', 'QUEUED', 'PROCESSING'].includes(ds)) st.queued++;
        if (r.channel !== 'PERSONAL_SPACE' && ['ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED'].includes(ds)) st.sent++;
        if (ds === 'DELIVERED') st.delivered++;
        if (ds === 'FAILED' || ds === 'EXPIRED') st.failed++;
        if (ds === 'SUPPRESSED' || ds === 'CANCELLED') st.suppressed++;
        if (r.opened_at || r.viewed_at) st.opened++;
        if (r.acknowledged_at) st.acknowledged++;
      }
      for (const [uid, cset] of customersByUpd.entries()) {
        const st = statsByUpdate.get(uid);
        if (st) st.targeted = cset.size;
      }
    }

    return filtered.map(u => {
      const st = statsByUpdate.get(u.id) || initStats();
      return {
        ...u,
        analytics: {
          targeted: st.targeted,
          queued: st.queued,
          sent: st.sent,
          delivered: st.delivered,
          opened: st.opened,
          acknowledged: st.acknowledged,
          failed: st.failed,
          suppressed: st.suppressed,
        },
      };
    });
  },

  async getUpdateWithDeliveries(ctx: ScopeContext, updateId: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const rRes = await pg.query(`SELECT * FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
        if (!rRes.rows[0]) return null;
        const dRes = await pg.query(
          `SELECT * FROM business_update_deliveries WHERE organization_id = $1::uuid AND update_id = $2 ORDER BY created_at DESC LIMIT 200`,
          [ctx.organizationId, updateId]
        );
        const personalStatsRes = await pg.query(
          `SELECT
             COUNT(*) FILTER (WHERE delivery_status = 'FAILED')::int AS failed_count,
             COUNT(*) FILTER (WHERE COALESCE(delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED'))::int AS available_count
             FROM business_update_deliveries
            WHERE organization_id = $1::uuid
              AND update_id = $2
              AND channel = 'PERSONAL_SPACE'`,
          [ctx.organizationId, updateId]
        );
        const deliverySummary: Record<string, number> = {};
        for (const d of dRes.rows) {
          const st = String(d.delivery_status || 'UNKNOWN');
          deliverySummary[st] = (deliverySummary[st] || 0) + 1;
        }
        return {
          update: mapUpdateRow(rRes.rows[0]),
          deliverySummary,
          deliveries: dRes.rows.map(mapDeliveryRow),
          personalSpaceFailureCount: Number(personalStatsRes.rows[0]?.failed_count || 0),
          personalSpaceAvailableCount: Number(personalStatsRes.rows[0]?.available_count || 0),
        };
      });
    }
    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, updateId);
    if (!row) return null;
    const delRows = db
      .prepare(
        `SELECT * FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? ORDER BY created_at DESC LIMIT 200`
      )
      .all(ctx.organizationId, updateId) as any[];
    const personalStatsRow = db
      .prepare(
        `SELECT
           SUM(CASE WHEN delivery_status = 'FAILED' THEN 1 ELSE 0 END) AS failed_count,
           SUM(CASE WHEN COALESCE(delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED') THEN 1 ELSE 0 END) AS available_count
           FROM business_update_deliveries
          WHERE organization_id = ?
            AND update_id = ?
            AND channel = 'PERSONAL_SPACE'`
      )
      .get(ctx.organizationId, updateId) as { failed_count?: number; available_count?: number } | undefined;
    const deliverySummary: Record<string, number> = {};
    for (const d of delRows) {
      const st = String(d.delivery_status || 'UNKNOWN');
      deliverySummary[st] = (deliverySummary[st] || 0) + 1;
    }
    return {
      update: mapUpdateRow(row),
      deliverySummary,
      deliveries: delRows.map(mapDeliveryRow),
      personalSpaceFailureCount: Number(personalStatsRow?.failed_count || 0),
      personalSpaceAvailableCount: Number(personalStatsRow?.available_count || 0),
    };
  },
};
