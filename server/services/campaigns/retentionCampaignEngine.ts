/**
 * VIYAAN AI — Stage 3B Unified Customer Retention & Omnichannel Campaign Intelligence Engine
 *
 * Converges all automated retention campaigns onto the single durable execution backbone:
 *   Audience Intelligence -> Campaign -> comm_outbox_messages -> DurableCommunicationWorker
 *   -> Tenant Provider Registry / Web Push -> comm_outbox_events -> Truthful Analytics Funnel
 *
 * Strictly multi-tenant (RLS + organization_id), zero duplicate customer databases,
 * fail-closed consent & provider governance, and zero fabricated metrics.
 */
import crypto from 'crypto';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../repositories/types.ts';
import {
  calculateSmsSegments,
  normalizeInternationalPhone,
  SmsSegmentMetrics,
} from '../communications/communicationOrchestrator.ts';
import {
  NotificationCategoryPreferences,
  UniversalCommChannel,
  universalCommEngine,
} from '../communications/universalCommEngine.ts';
import { webPushService } from '../communications/webPushService.ts';
import { buildCustomerRelationshipUrl, isBackendServiceOrigin } from '../relationship/publicUrlPolicy.ts';
import { isBlockedNotificationPathname } from '../communications/notificationDestinationPolicy.ts';
import { relationshipSpaceService } from '../relationship/relationshipSpaceService.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';
import type { SegmentCondition } from '../retention/lifecycleAndRetentionEngine.ts';

function parseJsonSafe<T>(value: unknown, fallback: T): T {
  if (value && typeof value === 'object') return value as T;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch {}
  }
  return fallback;
}

function buildSavedSegmentPredicate(
  conditions: SegmentCondition[],
  logicOperator: 'AND' | 'OR',
  dialect: 'postgres' | 'sqlite',
  firstParameterIndex = 1
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const placeholder = () => dialect === 'postgres' ? `$${firstParameterIndex + params.length}` : '?';
  const addParam = (value: unknown) => {
    params.push(value);
    return placeholder();
  };
  const contactMatch = `(
    EXISTS (
      SELECT 1 FROM customer_contacts cc
      JOIN enquiries e ON e.organization_id = cc.organization_id
       AND (e.customer_phone = cc.raw_value OR e.customer_phone = cc.normalized_value
         OR e.customer_email = cc.raw_value OR e.customer_email = cc.normalized_value)
      WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id
    )
  )`;
  const purchaseExists = `EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id)`;
  const enquiryExists = contactMatch;
  const unresolvedEnquiryExists = contactMatch.replace(
    'WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id',
    `WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND e.status IN ('NEW', 'OPEN')`
  );
  const conditionSql: string[] = [];

  for (const condition of Array.isArray(conditions) ? conditions : []) {
    const field = String(condition?.field || '');
    const operator = String(condition?.operator || 'eq');
    const value = condition?.value;
    const directField: Record<string, string> = {
      lifecycle_stage: `COALESCE(c.lifecycle_stage, '')`,
      city: `COALESCE(c.city, '')`,
      customer_status: `COALESCE(c.customer_status, '')`,
      verification_status: `COALESCE(c.verification_status, '')`,
    };
    if (directField[field]) {
      const p = addParam(String(value ?? ''));
      const lhs = `LOWER(${directField[field]})`;
      const rhs = `LOWER(${p})`;
      conditionSql.push(operator === 'neq' ? `${lhs} <> ${rhs}` : operator === 'contains' ? `${lhs} LIKE '%' || ${rhs} || '%'` : `${lhs} = ${rhs}`);
      continue;
    }
    if (field === 'has_purchases' || field === 'has_enquiries' || field === 'unresolved_enquiry') {
      const expression = field === 'has_purchases' ? purchaseExists : field === 'has_enquiries' ? enquiryExists : unresolvedEnquiryExists;
      const negative = operator === 'is_false' || value === false;
      conditionSql.push(negative ? `NOT ${expression}` : expression);
      continue;
    }
    if (field === 'min_purchases') {
      const p = addParam(Number(value ?? 1));
      conditionSql.push(`(SELECT COUNT(*) FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id) ${operator === 'lte' ? '<=' : '>='} ${p}`);
      continue;
    }
    if (field === 'missing_contact') {
      const phoneExists = `EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND UPPER(COALESCE(cc.contact_type, '')) LIKE '%PHONE%' AND TRIM(COALESCE(NULLIF(cc.normalized_value, ''), cc.raw_value, '')) <> '')`;
      const emailExists = `EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND UPPER(COALESCE(cc.contact_type, '')) LIKE '%EMAIL%' AND TRIM(COALESCE(NULLIF(cc.normalized_value, ''), cc.raw_value, '')) <> '')`;
      const missing = `(NOT ${phoneExists} OR NOT ${emailExists})`;
      conditionSql.push(operator === 'is_false' || value === false ? `NOT ${missing}` : missing);
      continue;
    }
    if (field === 'inactive_days_gt') {
      const p = addParam(Number(value ?? 30));
      const latestInteraction = dialect === 'postgres'
        ? `GREATEST(
            COALESCE(c.last_interaction_at, c.created_at),
            COALESCE((SELECT MAX(COALESCE(ca.occurred_at, ca.created_at)) FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id), c.created_at),
            COALESCE((SELECT MAX(COALESCE(cp.purchase_date::timestamptz, cp.created_at)) FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id), c.created_at),
            COALESCE((SELECT MAX(e.created_at) FROM enquiries e WHERE e.organization_id = c.organization_id AND EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND (e.customer_phone = cc.raw_value OR e.customer_phone = cc.normalized_value OR e.customer_email = cc.raw_value OR e.customer_email = cc.normalized_value))), c.created_at)
          )`
        : `MAX(
            COALESCE(c.last_interaction_at, c.created_at),
            COALESCE((SELECT MAX(COALESCE(ca.occurred_at, ca.created_at)) FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id), c.created_at),
            COALESCE((SELECT MAX(COALESCE(cp.purchase_date, cp.created_at)) FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id), c.created_at),
            COALESCE((SELECT MAX(e.created_at) FROM enquiries e WHERE EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id AND (e.customer_phone = cc.raw_value OR e.customer_phone = cc.normalized_value OR e.customer_email = cc.raw_value OR e.customer_email = cc.normalized_value))), c.created_at)
          )`;
      const ageDays = dialect === 'postgres'
        ? `FLOOR(EXTRACT(EPOCH FROM (NOW() - (${latestInteraction}))) / 86400)`
        : `CAST((julianday('now') - julianday(${latestInteraction})) AS INTEGER)`;
      conditionSql.push(`${ageDays} ${operator === 'lte' ? '<=' : '>='} ${p}`);
      continue;
    }
    if (field === 'project_name') {
      const p = addParam(String(value || '').trim().toLowerCase());
      const comparator = operator === 'eq' ? `= ${p}` : `LIKE '%' || ${p} || '%'`;
      const enquiryProjectMatch = `EXISTS (
        SELECT 1 FROM customer_contacts cc
        JOIN enquiries e ON e.organization_id = cc.organization_id
         AND (e.customer_phone = cc.raw_value OR e.customer_phone = cc.normalized_value
           OR e.customer_email = cc.raw_value OR e.customer_email = cc.normalized_value)
        LEFT JOIN projects ep ON ep.organization_id = e.organization_id AND ep.id = e.project_id
        WHERE cc.organization_id = c.organization_id AND cc.customer_id = c.id
          AND LOWER(COALESCE(ep.name, e.project_id, '')) ${comparator}
      )`;
      const projectMatch = `(
        EXISTS (
          SELECT 1 FROM customer_purchases cp
          LEFT JOIN projects p ON p.organization_id = cp.organization_id AND p.id = cp.project_id
          WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id
            AND LOWER(COALESCE(p.name, cp.project_name_raw, cp.project_id, '')) ${comparator}
        )
        OR ${enquiryProjectMatch}
      )`;
      conditionSql.push(operator === 'neq' ? `NOT ${projectMatch}` : projectMatch);
      continue;
    }
    // Keep unsupported segment conditions fail-closed, matching the lifecycle evaluator.
    conditionSql.push('1 = 0');
  }

  return {
    sql: conditionSql.length > 0 ? `(${conditionSql.join(` ${logicOperator === 'OR' ? 'OR' : 'AND'} `)})` : '1 = 1',
    params,
  };
}

export type RetentionAudienceType =
  | 'INDIVIDUAL'
  | 'ALL_ELIGIBLE'
  | 'SELECTED_CUSTOMERS'
  | 'SEGMENT'
  | 'RECENTLY_ACTIVE'
  | 'INACTIVE'
  | 'EXISTING_BUYERS'
  | 'REPEAT_BUYERS'
  | 'LONG_TERM_BUYERS'
  | 'IMPORTANT_RELATIONS'
  | 'ACTIVE_BOOKINGS'
  | 'PROJECT_INTEREST'
  | 'LOCATION'
  | 'OVERDUE_FOLLOWUPS'
  | 'FOLLOWUPS_DUE'
  | 'NO_INTERACTION'
  | 'UPCOMING_APPOINTMENTS'
  | 'PUSH_SUBSCRIBED'
  | 'PUSH_NOT_SUBSCRIBED'
  | 'RETENTION_RISK';

export type OmnichannelDeliveryChannel =
  | 'PERSONAL_SPACE'
  | 'WEB_PUSH'
  | 'TELEGRAM'
  | 'EMAIL'
  | 'WHATSAPP'
  | 'SMS';

export type ChannelRoutingMode = 'EXPLICIT' | 'AUTO_LOWEST_COST';

export const LOWEST_COST_CHANNEL_ORDER: readonly OmnichannelDeliveryChannel[] = [
  'PERSONAL_SPACE',
  'WEB_PUSH',
  'TELEGRAM',
  'EMAIL',
  'WHATSAPP',
  'SMS',
] as const;

export const CHANNEL_COST_GUIDANCE: Record<
  OmnichannelDeliveryChannel,
  { tier: 'FREE' | 'LOW_COST_OR_FREE_TIER' | 'PAID_PER_MESSAGE'; label: string; note: string }
> = {
  PERSONAL_SPACE: {
    tier: 'FREE',
    label: 'Free (In-Portal)',
    note: 'Always persisted in the customer Relationship Space; does not prove the customer viewed it.',
  },
  WEB_PUSH: {
    tier: 'FREE',
    label: 'Free (Standards VAPID)',
    note: 'Requires customer opt-in and active browser subscription (Home Screen install on iOS 16.4+).',
  },
  TELEGRAM: {
    tier: 'FREE',
    label: 'Free (Telegram Bot API)',
    note: 'Requires tenant bot token and a customer-linked Telegram chat ID with opt-in.',
  },
  EMAIL: {
    tier: 'LOW_COST_OR_FREE_TIER',
    label: 'Provider-Metered / Free Tier',
    note: 'Uses tenant-configured Resend, Brevo, SendGrid, SES, SMTP, or Custom Relay.',
  },
  WHATSAPP: {
    tier: 'PAID_PER_MESSAGE',
    label: 'Paid (Meta Cloud API)',
    note: 'Meta charges per conversation/template. Requires explicit OPTED_IN consent and approved template.',
  },
  SMS: {
    tier: 'PAID_PER_MESSAGE',
    label: 'Paid (DLT Per Segment)',
    note: 'Billed per SMS segment by SMS gateway. Requires India TRAI DLT registration and explicit consent.',
  },
};

export interface AudienceResolutionInput {
  audienceRule: RetentionAudienceType;
  targetCustomerId?: string | null;
  targetCustomerIds?: string[] | null;
  excludeCustomerIds?: string[] | null;
  targetSegmentId?: string | null;
  targetProjectId?: string | null;
  targetBookingId?: string | null;
  targetLocation?: string | null;
  activityWindowDays?: number;
  inactivityDays?: number;
  limit?: number;
  /** Keyset pagination cursor: return only customers with id > afterCustomerId ordered by id ASC. */
  afterCustomerId?: string | null;
  /** Frozen snapshot upper bound: exclude customers created after this ISO timestamp. */
  createdAtCutoff?: string | null;
}

export interface AudienceCustomerRow {
  id: string;
  customer_name: string;
  city: string | null;
}

export interface CustomerEnrichedContext {
  customerId: string;
  customerName: string;
  city: string | null;
  phone: string | null;
  email: string | null;
  telegramChatId: string | null;
  projectName: string | null;
  bookingReference: string | null;
  purchaseAmount: number | null;
  lastPurchaseDate: string | null;
}

export interface ChannelEligibilityExclusion {
  customerId: string;
  customerName: string;
  channel: OmnichannelDeliveryChannel;
  reasonCode: string;
  reason: string;
}

export interface UnifiedCampaignAnalyticsFunnel {
  campaignId: string;
  organizationId: string;
  status: string;
  funnel: {
    audienceMatched: number;
    eligibleCustomers: number;
    excludedCustomers: number;
    queued: number;
    processing: number;
    retrying: number;
    processed: number;
    dispatchAttempts: number;
    providerAccepted: number;
    providerDelivered: number;
    pushSwReceived: number;
    pushDisplayRequestSucceeded: number;
    notificationClicked: number;
    emailOpened: number | null;
    emailLinkClicked: number | null;
    relationshipSpaceViewed: number;
    failed: number;
    expired: number;
    suppressed: number;
    withoutActivePush: number;
    skipped: number;
    paused: number;
    cancelled: number;
    completionPercent: number;
    postCampaignPurchases30d: number;
  };
  channelBreakdown: Record<
    string,
    {
      queued: number;
      providerAccepted: number;
      providerDelivered: number;
      failed: number;
      suppressed: number;
      paused: number;
      cancelled: number;
    }
  >;
  failureReasons: Array<{ code: string; count: number }>;
  integrityDisclaimers: string[];
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function sanitizeCampaignDestinationUrl(rawUrl?: string | null): string | null {
  const raw = String(rawUrl || '').trim();
  if (!raw || /[\r\n\0]/.test(raw) || raw.length > 500) return null;
  if (/^(?:javascript|data|vbscript):/i.test(raw) || raw.includes('\\')) return null;
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || raw.includes('..')) return null;
    try {
      const parsedRel = new URL(raw, 'https://placeholder.viyaan.local');
      if (parsedRel.origin !== 'https://placeholder.viyaan.local') return null;
      if (isBlockedNotificationPathname(parsedRel.pathname, { allowSignedCustomerPushLauncher: false })) {
        return null;
      }
      return raw;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (isBackendServiceOrigin(parsed.origin)) return null;
    if (isBlockedNotificationPathname(parsed.pathname, { allowSignedCustomerPushLauncher: false })) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function escapeHtmlForEmail(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderSafeCampaignEmailHtml(input: {
  title: string;
  bodyText: string;
  companyName: string;
  ctaUrl?: string | null;
  ctaLabel?: string;
}): string {
  const safeTitle = escapeHtmlForEmail(input.title);
  const safeBody = escapeHtmlForEmail(input.bodyText).replace(/\r?\n/g, '<br />');
  const safeCompany = escapeHtmlForEmail(input.companyName || 'Our Team');
  const safeUrl = sanitizeCampaignDestinationUrl(input.ctaUrl);
  const ctaHtml = safeUrl
    ? `<p style="margin:20px 0;"><a href="${escapeHtmlForEmail(safeUrl)}" style="display:inline-block;padding:10px 18px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">${escapeHtmlForEmail(input.ctaLabel || 'View Your Personal Space')}</a></p>`
    : '';
  return `<!DOCTYPE html><html><body style="font-family:system-ui,-apple-system,sans-serif;color:#0f172a;line-height:1.6;max-width:600px;margin:0 auto;padding:20px;"><h2 style="margin:0 0 12px;">${safeTitle}</h2><p style="margin:0 0 16px;">${safeBody}</p>${ctaHtml}<hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0;" /><p style="font-size:12px;color:#64748b;">Sent by ${safeCompany}. Manage your notification preferences inside your personal space.</p></body></html>`;
}

/**
 * Safe variable substitution supporting all data-backed Stage 3B personalization tokens.
 */
export function renderRetentionCampaignMessage(
  template: string,
  vars: {
    customerName: string;
    companyName: string;
    campaignName?: string | null;
    projectName?: string | null;
    bookingReference?: string | null;
    purchaseAmount?: number | null;
    lastPurchaseDate?: string | null;
    customerCity?: string | null;
    relationshipSpaceUrl?: string | null;
    businessUpdateUrl?: string | null;
  }
): { rendered: string; missingVariables: string[]; smsMetrics: SmsSegmentMetrics } {
  const missing: string[] = [];
  const formattedAmount =
    typeof vars.purchaseAmount === 'number' && Number.isFinite(vars.purchaseAmount) && vars.purchaseAmount > 0
      ? `INR ${vars.purchaseAmount.toLocaleString('en-IN')}`
      : null;
  const formattedDate =
    vars.lastPurchaseDate && !Number.isNaN(Date.parse(vars.lastPurchaseDate))
      ? new Date(vars.lastPurchaseDate).toISOString().slice(0, 10)
      : null;

  const fullName = String(vars.customerName || '').trim();
  const firstName = fullName ? fullName.split(/\s+/)[0] : '';
  const map: Record<string, string | null | undefined> = {
    customer_name: vars.customerName,
    first_name: firstName || null,
    company_name: vars.companyName,
    business_name: vars.companyName,
    campaign_name: vars.campaignName,
    project_name: vars.projectName,
    target_project: vars.projectName,
    booking_reference: vars.bookingReference,
    purchase_amount: formattedAmount,
    last_purchase_date: formattedDate,
    customer_city: vars.customerCity,
    location: vars.customerCity,
    customer_portal_url: vars.relationshipSpaceUrl,
    relationship_space_url: vars.relationshipSpaceUrl,
    relationship_url: vars.relationshipSpaceUrl,
    business_update_url: vars.businessUpdateUrl || vars.relationshipSpaceUrl,
  };

  const rendered = String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, keyRaw) => {
    const key = String(keyRaw).toLowerCase();
    const val = map[key];
    if (val && String(val).trim()) {
      return String(val).trim();
    }
    if (!missing.includes(key)) missing.push(key);
    switch (key) {
      case 'customer_name':
      case 'first_name':
        return 'Valued Customer';
      case 'company_name':
      case 'business_name':
        return vars.companyName || 'Our Team';
      case 'project_name':
      case 'target_project':
        return 'your project';
      case 'booking_reference':
        return 'your booking';
      case 'customer_city':
      case 'location':
        return 'your area';
      case 'campaign_name':
        return 'our latest update';
      default:
        return '';
    }
  });

  return {
    rendered,
    missingVariables: missing,
    smsMetrics: calculateSmsSegments(rendered),
  };
}

/**
 * Resolves all 14 Stage 3B audience rules strictly scoped to `organizationId` (PostgreSQL).
 * Deduplicates by unique customer_id and excludes MERGED/DELETED profiles.
 */
export async function resolveRetentionAudiencePg(
  db: DbExecutor,
  organizationId: string,
  input: AudienceResolutionInput
): Promise<AudienceCustomerRow[]> {
  const nowIso = new Date().toISOString();
  const isKeyset = input.afterCustomerId !== undefined || Boolean(input.createdAtCutoff);
  const limit = isKeyset
    ? Math.max(1, Math.min(500, Number(input.limit || 75)))
    : Math.max(1, Math.min(50000, Number(input.limit || 2000)));
  const activeClause = `COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL`;
  let savedSegment: { conditions: SegmentCondition[]; logicOperator: 'AND' | 'OR' } | null = null;
  if (input.audienceRule === 'SEGMENT') {
    const segmentId = String(input.targetSegmentId || '').trim();
    if (!segmentId) return [];
    const segmentRes = await db.query<{ conditions: unknown; logic_operator: string }>(
      `SELECT conditions, logic_operator FROM customer_segments WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
      [organizationId, segmentId]
    );
    if (!segmentRes.rows[0]) return [];
    savedSegment = {
      conditions: parseJsonSafe<SegmentCondition[]>(segmentRes.rows[0].conditions, []),
      logicOperator: String(segmentRes.rows[0].logic_operator).toUpperCase() === 'OR' ? 'OR' : 'AND',
    };
  }

  // Keyset pagination path: true O(B) SQL for ALL_ELIGIBLE & SELECTED_CUSTOMERS,
  // supporting 10,000+ customer audiences with zero silent truncation and consistent frozen snapshot boundaries.
  const excludedSet = new Set(
    (input.excludeCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean)
  );
  const applyExclusions = (rows: AudienceCustomerRow[]) =>
    excludedSet.size > 0 ? rows.filter(r => !excludedSet.has(r.id)) : rows;

  if (isKeyset) {
    const afterId = String(input.afterCustomerId || '');
    const cutoff = input.createdAtCutoff || nowIso;
    if (input.audienceRule === 'ALL_ELIGIBLE' && !input.targetBookingId) {
      const excludedArr = Array.from(excludedSet);
      const r = excludedArr.length > 0
        ? await db.query<AudienceCustomerRow>(
            `SELECT c.id, c.customer_name, c.city FROM customers c
             WHERE c.organization_id = $1::uuid AND ${activeClause}
               AND c.id > $2 AND c.created_at <= $3::timestamptz
               AND NOT (c.id = ANY($4::text[]))
             ORDER BY c.id ASC LIMIT $5`,
            [organizationId, afterId, cutoff, excludedArr, limit]
          )
        : await db.query<AudienceCustomerRow>(
            `SELECT c.id, c.customer_name, c.city FROM customers c
             WHERE c.organization_id = $1::uuid AND ${activeClause}
               AND c.id > $2 AND c.created_at <= $3::timestamptz
             ORDER BY c.id ASC LIMIT $4`,
            [organizationId, afterId, cutoff, limit]
          );
      return r.rows;
    }
    if (input.audienceRule === 'SELECTED_CUSTOMERS') {
      const ids = Array.from(new Set((input.targetCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean)));
      if (ids.length === 0) return [];
      const excludedArr = Array.from(excludedSet);
      const r = excludedArr.length > 0
        ? await db.query<AudienceCustomerRow>(
            `SELECT c.id, c.customer_name, c.city FROM customers c
             WHERE c.organization_id = $1::uuid AND ${activeClause}
               AND c.id > $2 AND c.created_at <= $3::timestamptz
               AND c.id = ANY($4::text[]) AND NOT (c.id = ANY($5::text[]))
             ORDER BY c.id ASC LIMIT $6`,
            [organizationId, afterId, cutoff, ids, excludedArr, limit]
          )
        : await db.query<AudienceCustomerRow>(
            `SELECT c.id, c.customer_name, c.city FROM customers c
             WHERE c.organization_id = $1::uuid AND ${activeClause}
               AND c.id > $2 AND c.created_at <= $3::timestamptz
               AND c.id = ANY($4::text[])
             ORDER BY c.id ASC LIMIT $5`,
            [organizationId, afterId, cutoff, ids, limit]
          );
      return r.rows;
    }
    if (input.audienceRule === 'SEGMENT') {
      const excludedArr = Array.from(excludedSet);
      const exclusionClause = excludedArr.length > 0 ? ` AND NOT (c.id = ANY($4::text[]))` : '';
      const predicateStart = 4 + (excludedArr.length > 0 ? 1 : 0);
      const predicateWithCorrectStart = buildSavedSegmentPredicate(savedSegment?.conditions || [], savedSegment?.logicOperator || 'AND', 'postgres', predicateStart);
      const params = [organizationId, afterId, cutoff, ...(excludedArr.length > 0 ? [excludedArr] : []), ...predicateWithCorrectStart.params, limit];
      const limitPlaceholder = `$${params.length}`;
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city
           FROM customers c
          WHERE c.organization_id = $1::uuid AND ${activeClause}
            AND c.id > $2 AND c.created_at <= $3::timestamptz${exclusionClause}
            AND ${predicateWithCorrectStart.sql}
          ORDER BY c.id ASC LIMIT ${limitPlaceholder}`,
        params
      );
      return r.rows;
    }
    const allMatching = await resolveRetentionAudiencePg(db, organizationId, {
      ...input,
      afterCustomerId: undefined,
      createdAtCutoff: undefined,
      limit: 50000,
    });
    const filteredIds = applyExclusions(allMatching)
      .map(r => r.id)
      .filter(id => id > afterId)
      .sort();
    const pageIds = filteredIds.slice(0, limit);
    if (pageIds.length === 0) return [];
    const r = await db.query<AudienceCustomerRow>(
      `SELECT c.id, c.customer_name, c.city FROM customers c
       WHERE c.organization_id = $1::uuid AND c.id = ANY($2::text[]) AND ${activeClause}
         AND c.created_at <= $3::timestamptz
       ORDER BY c.id ASC`,
      [organizationId, pageIds, cutoff]
    );
    return r.rows;
  }

  if (input.targetBookingId && String(input.targetBookingId).trim()) {
    const bId = String(input.targetBookingId).trim();
    const r = await db.query<AudienceCustomerRow>(
      `SELECT DISTINCT c.id, c.customer_name, c.city FROM customers c
       JOIN customer_purchases cp ON cp.organization_id = c.organization_id AND cp.customer_id = c.id
       WHERE c.organization_id = $1::uuid AND ${activeClause}
         AND (cp.id = $2 OR LOWER(COALESCE(cp.unit_number_raw, '')) = LOWER($2))
       ORDER BY c.customer_name ASC LIMIT $3`,
      [organizationId, bId, limit]
    );
    return applyExclusions(r.rows);
  }

  const resolveRawPg = async (): Promise<AudienceCustomerRow[]> => {
  switch (input.audienceRule) {
    case 'INDIVIDUAL': {
      if (!input.targetCustomerId) return [];
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city FROM customers c
         WHERE c.organization_id = $1::uuid AND c.id = $2 AND ${activeClause}`,
        [organizationId, input.targetCustomerId]
      );
      return r.rows;
    }
    case 'SELECTED_CUSTOMERS': {
      const ids = Array.from(new Set((input.targetCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean)));
      if (ids.length === 0) return [];
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city FROM customers c
         WHERE c.organization_id = $1::uuid AND c.id = ANY($2::text[]) AND ${activeClause}
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, ids, limit]
      );
      return r.rows;
    }
    case 'SEGMENT': {
      const predicate = buildSavedSegmentPredicate(savedSegment?.conditions || [], savedSegment?.logicOperator || 'AND', 'postgres', 2);
      const params = [organizationId, ...predicate.params, limit];
      return (await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city
           FROM customers c
          WHERE c.organization_id = $1::uuid AND ${activeClause}
            AND ${predicate.sql}
          ORDER BY c.customer_name ASC LIMIT $${params.length}`,
        params
      )).rows;
    }
    case 'RECENTLY_ACTIVE': {
      const days = Math.max(1, Math.min(90, Number(input.activityWindowDays || 14)));
      const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND (
             EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND COALESCE(ca.occurred_at, ca.created_at) >= $2::timestamptz)
             OR EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND COALESCE(cp.purchase_date::timestamptz, cp.created_at) >= $2::timestamptz)
           )
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, sinceIso, limit]
      );
      return r.rows;
    }
    case 'INACTIVE': {
      const days = Math.max(7, Math.min(365, Number(input.inactivityDays || 60)));
      const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND NOT EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND COALESCE(ca.occurred_at, ca.created_at) >= $2::timestamptz)
           AND NOT EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND COALESCE(cp.purchase_date::timestamptz, cp.created_at) >= $2::timestamptz)
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, cutoffIso, limit]
      );
      return r.rows;
    }
    case 'RETENTION_RISK': {
      const riskCutoff = new Date(Date.now() - 45 * 86_400_000).toISOString();
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND (
             UPPER(COALESCE(c.customer_status, '')) IN ('AT_RISK', 'DORMANT', 'CHURN_RISK')
             OR EXISTS (
               SELECT 1 FROM customer_followups f
               WHERE f.organization_id = c.organization_id AND f.customer_id = c.id
                 AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < $2::timestamptz
             )
             OR (
               EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id)
               AND NOT EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND COALESCE(ca.occurred_at, ca.created_at) >= $3::timestamptz)
             )
           )
         ORDER BY c.customer_name ASC LIMIT $4`,
        [organizationId, nowIso, riskCutoff, limit]
      );
      return r.rows;
    }
    case 'PUSH_SUBSCRIBED': {
      const afterId = typeof input.afterCustomerId === 'string' ? input.afterCustomerId.trim() : '';
      try {
        await db.query(`SAVEPOINT sp_ret_push_sub_fcm`);
        const r = await db.query<AudienceCustomerRow>(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = $1::uuid AND ${activeClause}
             AND ($2 = '' OR c.id > $2)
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
           ORDER BY c.id ASC LIMIT $3`,
          [organizationId, afterId, limit]
        );
        await db.query(`RELEASE SAVEPOINT sp_ret_push_sub_fcm`);
        return r.rows;
      } catch {
        try { await db.query(`ROLLBACK TO SAVEPOINT sp_ret_push_sub_fcm`); } catch {}
        const r = await db.query<AudienceCustomerRow>(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_web_push_subscriptions s ON s.organization_id = c.organization_id AND s.customer_id = c.id
           WHERE c.organization_id = $1::uuid AND ${activeClause} AND s.status = 'ACTIVE'
             AND ($2 = '' OR c.id > $2)
           ORDER BY c.id ASC LIMIT $3`,
          [organizationId, afterId, limit]
        );
        return r.rows;
      }
    }
    case 'PUSH_NOT_SUBSCRIBED': {
      const afterId = typeof input.afterCustomerId === 'string' ? input.afterCustomerId.trim() : '';
      try {
        await db.query(`SAVEPOINT sp_ret_push_unsub_fcm`);
        const r = await db.query<AudienceCustomerRow>(
          `SELECT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = $1::uuid AND ${activeClause}
             AND ($2 = '' OR c.id > $2)
             AND NOT EXISTS (
               SELECT 1 FROM customer_web_push_subscriptions s
               WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
             )
             AND NOT EXISTS (
               SELECT 1 FROM customer_fcm_tokens f
               WHERE f.organization_id = c.organization_id AND f.customer_id = c.id AND f.status = 'ACTIVE'
             )
           ORDER BY c.id ASC LIMIT $3`,
          [organizationId, afterId, limit]
        );
        await db.query(`RELEASE SAVEPOINT sp_ret_push_unsub_fcm`);
        return r.rows;
      } catch {
        try { await db.query(`ROLLBACK TO SAVEPOINT sp_ret_push_unsub_fcm`); } catch {}
        const r = await db.query<AudienceCustomerRow>(
          `SELECT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = $1::uuid AND ${activeClause}
             AND ($2 = '' OR c.id > $2)
             AND NOT EXISTS (
               SELECT 1 FROM customer_web_push_subscriptions s
               WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
             )
           ORDER BY c.id ASC LIMIT $3`,
          [organizationId, afterId, limit]
        );
        return r.rows;
      }
    }
    case 'PROJECT_INTEREST': {
      const pid = String(input.targetProjectId || '').trim();
      const projRes = pid
        ? await db.query<{ name?: string }>(`SELECT name FROM projects WHERE organization_id = $1::uuid AND id = $2`, [organizationId, pid])
        : { rows: [] };
      const pname = projRes.rows[0]?.name || pid;
      const like = `%${pname}%`;
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND (
             EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND ($2 = '' OR cp.project_id = $2 OR LOWER(COALESCE(cp.project_name_raw,'')) LIKE LOWER($3)))
             OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
             OR EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND ($2 = '' OR LOWER(COALESCE(ca.title,'') || ' ' || COALESCE(ca.details::text,'')) LIKE LOWER($3)))
             OR EXISTS (SELECT 1 FROM customer_preferences pf WHERE pf.organization_id = c.organization_id AND pf.customer_id = c.id AND ($2 = '' OR LOWER(COALESCE(pf.notes,'')) LIKE LOWER($3)))
           )
         ORDER BY c.customer_name ASC LIMIT $4`,
        [organizationId, pid, like, limit]
      );
      return r.rows;
    }
    case 'ACTIVE_BOOKINGS': {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND (
             EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND UPPER(COALESCE(cp.transaction_status, 'RECORDED')) IN ('BOOKED', 'RESERVED', 'ACTIVE', 'CONFIRMED'))
             OR EXISTS (SELECT 1 FROM inventory_status_history h WHERE h.organization_id = c.organization_id AND h.new_owner_customer_id = c.id AND UPPER(h.new_status) = 'BOOKED')
           )
         ORDER BY c.customer_name ASC LIMIT $2`,
        [organizationId, limit]
      );
      return r.rows;
    }
    case 'EXISTING_BUYERS': {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
           AND p.deleted_at IS NULL AND p.archived_at IS NULL
         WHERE c.organization_id = $1::uuid AND ${activeClause}
         ORDER BY c.customer_name ASC LIMIT $2`,
        [organizationId, limit]
      );
      return r.rows;
    }
    case 'REPEAT_BUYERS': {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
           AND p.deleted_at IS NULL AND p.archived_at IS NULL
         WHERE c.organization_id = $1::uuid AND ${activeClause}
         GROUP BY c.id, c.customer_name, c.city HAVING COUNT(p.id) >= 2
         ORDER BY c.customer_name ASC LIMIT $2`,
        [organizationId, limit]
      );
      return r.rows;
    }
    case 'LONG_TERM_BUYERS': {
      const cutoffDate = new Date(Date.now() - 365 * 86_400_000).toISOString();
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
           AND p.deleted_at IS NULL AND p.archived_at IS NULL
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND COALESCE(p.purchase_date::timestamptz, p.created_at) <= $2::timestamptz
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, cutoffDate, limit]
      );
      return r.rows;
    }
    case 'IMPORTANT_RELATIONS': {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         LEFT JOIN (
           SELECT customer_id, COUNT(*)::int AS pcnt, COALESCE(SUM(amount), 0)::float8 AS psum
           FROM customer_purchases
           WHERE organization_id = $1::uuid AND deleted_at IS NULL AND archived_at IS NULL
           GROUP BY customer_id
         ) ps ON ps.customer_id = c.id
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND (
             COALESCE(ps.pcnt, 0) >= 2
             OR COALESCE(ps.psum, 0) >= 2500000
             OR UPPER(COALESCE(c.verification_status, '')) = 'VERIFIED' AND COALESCE(ps.pcnt, 0) >= 1
           )
         ORDER BY c.customer_name ASC LIMIT $2`,
        [organizationId, limit]
      );
      return r.rows;
    }
    case 'LOCATION': {
      const loc = String(input.targetLocation || '').trim();
      if (!loc) return [];
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND LOWER(COALESCE(c.city, '')) LIKE LOWER($2)
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, `%${loc}%`, limit]
      );
      return r.rows;
    }
    case 'OVERDUE_FOLLOWUPS': {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < $2::timestamptz
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, nowIso, limit]
      );
      return r.rows;
    }
    case 'FOLLOWUPS_DUE': {
      const dueEndIso = new Date(Date.now() + 86_400_000).toISOString();
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at <= $2::timestamptz
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, dueEndIso, limit]
      );
      return r.rows;
    }
    case 'NO_INTERACTION': {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND NOT EXISTS (
             SELECT 1 FROM customer_activities a
             WHERE a.organization_id = c.organization_id AND a.customer_id = c.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM comm_outbox_messages m
             WHERE m.organization_id = c.organization_id AND m.customer_id = c.id
           )
         ORDER BY c.customer_name ASC LIMIT $2`,
        [organizationId, limit]
      );
      return r.rows;
    }
    case 'UPCOMING_APPOINTMENTS': {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
         WHERE c.organization_id = $1::uuid AND ${activeClause}
           AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at >= $2::timestamptz
         ORDER BY c.customer_name ASC LIMIT $3`,
        [organizationId, nowIso, limit]
      );
      return r.rows;
    }
    case 'ALL_ELIGIBLE':
    default: {
      const r = await db.query<AudienceCustomerRow>(
        `SELECT c.id, c.customer_name, c.city FROM customers c
         WHERE c.organization_id = $1::uuid AND ${activeClause}
         ORDER BY c.customer_name ASC LIMIT $2`,
        [organizationId, limit]
      );
      return r.rows;
    }
  }
  };
  return applyExclusions(await resolveRawPg());
}

/**
 * Resolves all 14 Stage 3B audience rules strictly scoped to `organizationId` (SQLite).
 */
export function resolveRetentionAudienceSqlite(
  organizationId: string,
  input: AudienceResolutionInput
): AudienceCustomerRow[] {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const isKeyset = input.afterCustomerId !== undefined || Boolean(input.createdAtCutoff);
  const limit = isKeyset
    ? Math.max(1, Math.min(500, Number(input.limit || 75)))
    : Math.max(1, Math.min(50000, Number(input.limit || 2000)));
  const activeClause = `COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL`;
  let savedSegment: { conditions: SegmentCondition[]; logicOperator: 'AND' | 'OR' } | null = null;
  if (input.audienceRule === 'SEGMENT') {
    const segmentId = String(input.targetSegmentId || '').trim();
    if (!segmentId) return [];
    const segmentRow = db
      .prepare(`SELECT conditions, logic_operator FROM customer_segments WHERE organization_id = ? AND id = ? LIMIT 1`)
      .get(organizationId, segmentId) as { conditions?: unknown; logic_operator?: string } | undefined;
    if (!segmentRow) return [];
    savedSegment = {
      conditions: parseJsonSafe<SegmentCondition[]>(segmentRow.conditions, []),
      logicOperator: String(segmentRow.logic_operator).toUpperCase() === 'OR' ? 'OR' : 'AND',
    };
  }
  const excludedSet = new Set(
    (input.excludeCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean)
  );
  const applyExclusions = (rows: AudienceCustomerRow[]) =>
    excludedSet.size > 0 ? rows.filter(r => !excludedSet.has(r.id)) : rows;

  // Keyset pagination path: true O(B) SQL for ALL_ELIGIBLE supporting 10,000+ recipients
  // with zero silent truncation and consistent frozen snapshot boundaries (created_at <= createdAtCutoff).
  if (isKeyset) {
    const afterId = String(input.afterCustomerId || '');
    const cutoff = input.createdAtCutoff || nowIso;
    if (input.audienceRule === 'ALL_ELIGIBLE' && !input.targetBookingId) {
      if (excludedSet.size === 0) {
        return db
          .prepare(
            `SELECT c.id, c.customer_name, c.city FROM customers c
             WHERE c.organization_id = ? AND ${activeClause}
               AND c.id > ? AND c.created_at <= ?
             ORDER BY c.id ASC LIMIT ?`
          )
          .all(organizationId, afterId, cutoff, limit) as AudienceCustomerRow[];
      }
      // Pull a slightly wider page when exclusions are active so we still fill `limit` rows cleanly
      const collected: AudienceCustomerRow[] = [];
      let scanCursor = afterId;
      while (collected.length < limit) {
        const chunkRows = db
          .prepare(
            `SELECT c.id, c.customer_name, c.city FROM customers c
             WHERE c.organization_id = ? AND ${activeClause}
               AND c.id > ? AND c.created_at <= ?
             ORDER BY c.id ASC LIMIT ?`
          )
          .all(organizationId, scanCursor, cutoff, limit) as AudienceCustomerRow[];
        if (chunkRows.length === 0) break;
        scanCursor = chunkRows[chunkRows.length - 1].id;
        for (const r of chunkRows) {
          if (!excludedSet.has(r.id)) {
            collected.push(r);
            if (collected.length >= limit) break;
          }
        }
        if (chunkRows.length < limit) break;
      }
      return collected;
    }
    if (input.audienceRule === 'SELECTED_CUSTOMERS') {
      const ids = Array.from(new Set((input.targetCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean)));
      if (ids.length === 0) return [];
      const placeholders = ids.map(() => '?').join(',');
      const exclusionClause = excludedSet.size > 0
        ? ` AND c.id NOT IN (${Array.from(excludedSet).map(() => '?').join(',')})`
        : '';
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND c.id > ? AND c.created_at <= ?
             AND c.id IN (${placeholders})${exclusionClause}
           ORDER BY c.id ASC LIMIT ?`
        )
        .all(
          organizationId,
          afterId,
          cutoff,
          ...ids,
          ...Array.from(excludedSet),
          limit
        ) as AudienceCustomerRow[];
    }
    if (input.audienceRule === 'SEGMENT') {
      const exclusionClause = excludedSet.size > 0
        ? ` AND c.id NOT IN (${Array.from(excludedSet).map(() => '?').join(',')})`
        : '';
      const predicate = buildSavedSegmentPredicate(savedSegment?.conditions || [], savedSegment?.logicOperator || 'AND', 'sqlite');
      try {
        return db
          .prepare(
            `SELECT DISTINCT c.id, c.customer_name, c.city
             FROM customers c
             WHERE c.organization_id = ? AND ${activeClause}
               AND c.id > ? AND c.created_at <= ?${exclusionClause}
               AND ${predicate.sql}
             ORDER BY c.id ASC LIMIT ?`
          )
          .all(organizationId, afterId, cutoff, ...Array.from(excludedSet), ...predicate.params, limit) as AudienceCustomerRow[];
      } catch {
        return [];
      }
    }
    const allMatching = resolveRetentionAudienceSqlite(organizationId, {
      ...input,
      afterCustomerId: undefined,
      createdAtCutoff: undefined,
      limit: 50000,
    });
    const pageIds = applyExclusions(allMatching)
      .map(r => r.id)
      .filter(id => id > afterId)
      .sort()
      .slice(0, limit);
    if (pageIds.length === 0) return [];
    const ph = pageIds.map(() => '?').join(',');
    return db
      .prepare(
        `SELECT c.id, c.customer_name, c.city FROM customers c
         WHERE c.organization_id = ? AND c.id IN (${ph}) AND ${activeClause}
           AND c.created_at <= ?
         ORDER BY c.id ASC`
      )
      .all(organizationId, ...pageIds, cutoff) as AudienceCustomerRow[];
  }

  if (input.targetBookingId && String(input.targetBookingId).trim()) {
    const bId = String(input.targetBookingId).trim();
    const rows = db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city FROM customers c
         JOIN customer_purchases cp ON cp.organization_id = c.organization_id AND cp.customer_id = c.id
         WHERE c.organization_id = ? AND ${activeClause}
           AND (cp.id = ? OR LOWER(COALESCE(cp.unit_number_raw, '')) = LOWER(?))
         ORDER BY c.customer_name ASC LIMIT ?`
      )
      .all(organizationId, bId, bId, limit) as AudienceCustomerRow[];
    return applyExclusions(rows);
  }

  const resolveRawSqlite = (): AudienceCustomerRow[] => {
  switch (input.audienceRule) {
    case 'INDIVIDUAL': {
      if (!input.targetCustomerId) return [];
      const row = db
        .prepare(`SELECT c.id, c.customer_name, c.city FROM customers c WHERE c.organization_id = ? AND c.id = ? AND ${activeClause}`)
        .get(organizationId, input.targetCustomerId) as AudienceCustomerRow | undefined;
      return row ? [row] : [];
    }
    case 'SELECTED_CUSTOMERS': {
      const ids = Array.from(new Set((input.targetCustomerIds || []).map(x => String(x || '').trim()).filter(Boolean)));
      if (ids.length === 0) return [];
      const placeholders = ids.map(() => '?').join(',');
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city FROM customers c
           WHERE c.organization_id = ? AND c.id IN (${placeholders}) AND ${activeClause}
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, ...ids, limit) as AudienceCustomerRow[];
    }
    case 'SEGMENT': {
      const predicate = buildSavedSegmentPredicate(savedSegment?.conditions || [], savedSegment?.logicOperator || 'AND', 'sqlite');
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND ${predicate.sql}
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, ...predicate.params, limit) as AudienceCustomerRow[];
    }
    case 'RECENTLY_ACTIVE': {
      const days = Math.max(1, Math.min(90, Number(input.activityWindowDays || 14)));
      const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND (
               EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND COALESCE(ca.occurred_at, ca.created_at) >= ?)
               OR EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND COALESCE(cp.purchase_date, cp.created_at) >= ?)
             )
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, sinceIso, sinceIso, limit) as AudienceCustomerRow[];
    }
    case 'INACTIVE': {
      const days = Math.max(7, Math.min(365, Number(input.inactivityDays || 60)));
      const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND NOT EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND COALESCE(ca.occurred_at, ca.created_at) >= ?)
             AND NOT EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND COALESCE(cp.purchase_date, cp.created_at) >= ?)
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, cutoffIso, cutoffIso, limit) as AudienceCustomerRow[];
    }
    case 'RETENTION_RISK': {
      const riskCutoff = new Date(Date.now() - 45 * 86_400_000).toISOString();
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND (
               UPPER(COALESCE(c.customer_status, '')) IN ('AT_RISK', 'DORMANT', 'CHURN_RISK')
               OR EXISTS (
                 SELECT 1 FROM customer_followups f
                 WHERE f.organization_id = c.organization_id AND f.customer_id = c.id
                   AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < ?
               )
               OR (
                 EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id)
                 AND NOT EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND COALESCE(ca.occurred_at, ca.created_at) >= ?)
               )
             )
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, nowIso, riskCutoff, limit) as AudienceCustomerRow[];
    }
    case 'PUSH_SUBSCRIBED': {
      const afterId = typeof input.afterCustomerId === 'string' ? input.afterCustomerId.trim() : '';
      try {
        return db
          .prepare(
            `SELECT DISTINCT c.id, c.customer_name, c.city
             FROM customers c
             WHERE c.organization_id = ? AND ${activeClause}
               AND (? = '' OR c.id > ?)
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
             ORDER BY c.id ASC LIMIT ?`
          )
          .all(organizationId, afterId, afterId, limit) as AudienceCustomerRow[];
      } catch {
        return db
          .prepare(
            `SELECT DISTINCT c.id, c.customer_name, c.city
             FROM customers c
             JOIN customer_web_push_subscriptions s ON s.organization_id = c.organization_id AND s.customer_id = c.id
             WHERE c.organization_id = ? AND ${activeClause} AND s.status = 'ACTIVE'
               AND (? = '' OR c.id > ?)
             ORDER BY c.id ASC LIMIT ?`
          )
          .all(organizationId, afterId, afterId, limit) as AudienceCustomerRow[];
      }
    }
    case 'PUSH_NOT_SUBSCRIBED': {
      const afterId = typeof input.afterCustomerId === 'string' ? input.afterCustomerId.trim() : '';
      try {
        return db
          .prepare(
            `SELECT c.id, c.customer_name, c.city
             FROM customers c
             WHERE c.organization_id = ? AND ${activeClause}
               AND (? = '' OR c.id > ?)
               AND NOT EXISTS (
                 SELECT 1 FROM customer_web_push_subscriptions s
                 WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM customer_fcm_tokens f
                 WHERE f.organization_id = c.organization_id AND f.customer_id = c.id AND f.status = 'ACTIVE'
               )
             ORDER BY c.id ASC LIMIT ?`
          )
          .all(organizationId, afterId, afterId, limit) as AudienceCustomerRow[];
      } catch {
        return db
          .prepare(
            `SELECT c.id, c.customer_name, c.city
             FROM customers c
             WHERE c.organization_id = ? AND ${activeClause}
               AND (? = '' OR c.id > ?)
               AND NOT EXISTS (
                 SELECT 1 FROM customer_web_push_subscriptions s
                 WHERE s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
               )
             ORDER BY c.id ASC LIMIT ?`
          )
          .all(organizationId, afterId, afterId, limit) as AudienceCustomerRow[];
      }
    }
    case 'PROJECT_INTEREST': {
      const pid = String(input.targetProjectId || '').trim();
      const proj = pid
        ? (db.prepare(`SELECT name FROM projects WHERE organization_id = ? AND id = ?`).get(organizationId, pid) as { name?: string } | undefined)
        : undefined;
      const pname = proj?.name || pid;
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND (
               EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND (? = '' OR cp.project_id = ? OR LOWER(COALESCE(cp.project_name_raw,'')) LIKE LOWER(?)))
               OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
               OR EXISTS (SELECT 1 FROM customer_activities ca WHERE ca.organization_id = c.organization_id AND ca.customer_id = c.id AND (? = '' OR LOWER(COALESCE(ca.title,'') || ' ' || COALESCE(ca.details,'')) LIKE LOWER(?)))
               OR EXISTS (SELECT 1 FROM customer_preferences pf WHERE pf.organization_id = c.organization_id AND pf.customer_id = c.id AND (? = '' OR LOWER(COALESCE(pf.notes,'')) LIKE LOWER(?)))
             )
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, pid, pid, `%${pname}%`, pid, `%${pname}%`, pid, `%${pname}%`, limit) as AudienceCustomerRow[];
    }
    case 'ACTIVE_BOOKINGS':
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND (
               EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND UPPER(COALESCE(cp.transaction_status, 'RECORDED')) IN ('BOOKED', 'RESERVED', 'ACTIVE', 'CONFIRMED'))
               OR EXISTS (SELECT 1 FROM inventory_status_history h WHERE h.organization_id = c.organization_id AND h.new_owner_customer_id = c.id AND UPPER(h.new_status) = 'BOOKED')
             )
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, limit) as AudienceCustomerRow[];
    case 'EXISTING_BUYERS':
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
             AND p.deleted_at IS NULL AND p.archived_at IS NULL
           WHERE c.organization_id = ? AND ${activeClause}
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, limit) as AudienceCustomerRow[];
    case 'REPEAT_BUYERS':
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
             AND p.deleted_at IS NULL AND p.archived_at IS NULL
           WHERE c.organization_id = ? AND ${activeClause}
           GROUP BY c.id, c.customer_name, c.city HAVING COUNT(p.id) >= 2
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, limit) as AudienceCustomerRow[];
    case 'LONG_TERM_BUYERS': {
      const cutoffDate = new Date(Date.now() - 365 * 86_400_000).toISOString();
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
             AND p.deleted_at IS NULL AND p.archived_at IS NULL
           WHERE c.organization_id = ? AND ${activeClause}
             AND COALESCE(p.purchase_date, p.created_at) <= ?
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, cutoffDate, limit) as AudienceCustomerRow[];
    }
    case 'IMPORTANT_RELATIONS':
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           LEFT JOIN (
             SELECT customer_id, COUNT(*) AS pcnt, COALESCE(SUM(amount), 0) AS psum
             FROM customer_purchases
             WHERE organization_id = ? AND deleted_at IS NULL AND archived_at IS NULL
             GROUP BY customer_id
           ) ps ON ps.customer_id = c.id
           WHERE c.organization_id = ? AND ${activeClause}
             AND (
               COALESCE(ps.pcnt, 0) >= 2
               OR COALESCE(ps.psum, 0) >= 2500000
               OR (UPPER(COALESCE(c.verification_status, '')) = 'VERIFIED' AND COALESCE(ps.pcnt, 0) >= 1)
             )
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, organizationId, limit) as AudienceCustomerRow[];
    case 'LOCATION': {
      const loc = String(input.targetLocation || '').trim();
      if (!loc) return [];
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND LOWER(COALESCE(c.city, '')) LIKE LOWER(?)
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, `%${loc}%`, limit) as AudienceCustomerRow[];
    }
    case 'OVERDUE_FOLLOWUPS':
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
           WHERE c.organization_id = ? AND ${activeClause}
             AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < ?
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, nowIso, limit) as AudienceCustomerRow[];
    case 'FOLLOWUPS_DUE': {
      const dueEndIso = new Date(Date.now() + 86_400_000).toISOString();
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
           WHERE c.organization_id = ? AND ${activeClause}
             AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at <= ?
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, dueEndIso, limit) as AudienceCustomerRow[];
    }
    case 'NO_INTERACTION':
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
             AND NOT EXISTS (
               SELECT 1 FROM customer_activities a
               WHERE a.organization_id = c.organization_id AND a.customer_id = c.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM comm_outbox_messages m
               WHERE m.organization_id = c.organization_id AND m.customer_id = c.id
             )
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, limit) as AudienceCustomerRow[];
    case 'UPCOMING_APPOINTMENTS':
      return db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
           WHERE c.organization_id = ? AND ${activeClause}
             AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at >= ?
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, nowIso, limit) as AudienceCustomerRow[];
    case 'ALL_ELIGIBLE':
    default:
      return db
        .prepare(
          `SELECT c.id, c.customer_name, c.city FROM customers c
           WHERE c.organization_id = ? AND ${activeClause}
           ORDER BY c.customer_name ASC LIMIT ?`
        )
        .all(organizationId, limit) as AudienceCustomerRow[];
  }
  };
  return applyExclusions(resolveRawSqlite());
}

/**
 * Batch-loads contacts, latest purchase metadata, and Telegram chat IDs for a chunk of customers
 * in O(1) queries per chunk (eliminates N+1 per-customer queries for 1,000+ recipient campaigns).
 */
export async function loadCustomerChunkContext(
  ctx: ScopeContext,
  customers: AudienceCustomerRow[],
  targetProjectId?: string | null
): Promise<Map<string, CustomerEnrichedContext>> {
  const result = new Map<string, CustomerEnrichedContext>();
  if (customers.length === 0) return result;
  const ids = customers.map(c => c.id);

  for (const c of customers) {
    result.set(c.id, {
      customerId: c.id,
      customerName: c.customer_name,
      city: c.city ?? null,
      phone: null,
      email: null,
      telegramChatId: null,
      projectName: null,
      bookingReference: null,
      purchaseAmount: null,
      lastPurchaseDate: null,
    });
  }

  let defaultProjectName: string | null = null;
  if (isPostgresEnabled()) {
    await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
      if (targetProjectId) {
        const pr = await pg.query<{ name?: string }>(
          `SELECT name FROM projects WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, targetProjectId]
        );
        if (pr.rows[0]?.name) defaultProjectName = String(pr.rows[0].name);
      }
      const contactRows = await pg.query<any>(
        `SELECT customer_id, contact_type, COALESCE(normalized_value, raw_value) AS val
         FROM customer_contacts
         WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[])
         ORDER BY is_primary DESC, created_at ASC`,
        [ctx.organizationId, ids]
      );
      for (const r of contactRows.rows) {
        const entry = result.get(String(r.customer_id));
        if (!entry) continue;
        const ct = String(r.contact_type || '').toUpperCase();
        const val = String(r.val || '').trim();
        if (!val) continue;
        if (!entry.phone && (ct === 'PHONE' || ct === 'ALTERNATE_PHONE')) entry.phone = val;
        if (!entry.email && (ct === 'EMAIL' || ct === 'ALTERNATE_EMAIL')) entry.email = val;
        if (!entry.telegramChatId && (ct === 'TELEGRAM' || ct === 'TELEGRAM_CHAT_ID')) entry.telegramChatId = val;
      }
      const purchRows = await pg.query<any>(
        `SELECT DISTINCT ON (customer_id)
           customer_id, project_name_raw, property_number_raw, purchase_reference, amount, purchase_date, created_at
         FROM customer_purchases
         WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[])
         ORDER BY customer_id, COALESCE(purchase_date::timestamptz, created_at) DESC`,
        [ctx.organizationId, ids]
      );
      for (const p of purchRows.rows) {
        const entry = result.get(String(p.customer_id));
        if (!entry) continue;
        entry.projectName = defaultProjectName || (p.project_name_raw ? String(p.project_name_raw) : null);
        entry.bookingReference = p.purchase_reference || (p.property_number_raw ? `Unit ${p.property_number_raw}` : null);
        entry.purchaseAmount = p.amount !== null && p.amount !== undefined ? Number(p.amount) : null;
        entry.lastPurchaseDate = p.purchase_date ? String(p.purchase_date) : p.created_at ? String(p.created_at) : null;
      }
    });
  } else {
    const db = getDb();
    if (targetProjectId) {
      const pr = db
        .prepare(`SELECT name FROM projects WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, targetProjectId) as any;
      if (pr?.name) defaultProjectName = String(pr.name);
    }
    const ph = ids.map(() => '?').join(',');
    const contactRows = db
      .prepare(
        `SELECT customer_id, contact_type, COALESCE(normalized_value, raw_value) AS val
         FROM customer_contacts
         WHERE organization_id = ? AND customer_id IN (${ph})
         ORDER BY is_primary DESC, created_at ASC`
      )
      .all(ctx.organizationId, ...ids) as any[];
    for (const r of contactRows) {
      const entry = result.get(String(r.customer_id));
      if (!entry) continue;
      const ct = String(r.contact_type || '').toUpperCase();
      const val = String(r.val || '').trim();
      if (!val) continue;
      if (!entry.phone && (ct === 'PHONE' || ct === 'ALTERNATE_PHONE')) entry.phone = val;
      if (!entry.email && (ct === 'EMAIL' || ct === 'ALTERNATE_EMAIL')) entry.email = val;
      if (!entry.telegramChatId && (ct === 'TELEGRAM' || ct === 'TELEGRAM_CHAT_ID')) entry.telegramChatId = val;
    }
    const purchRows = db
      .prepare(
        `SELECT customer_id, project_name_raw, property_number_raw, purchase_reference, amount, purchase_date, created_at
         FROM customer_purchases
         WHERE organization_id = ? AND customer_id IN (${ph})
         ORDER BY COALESCE(purchase_date, created_at) DESC`
      )
      .all(ctx.organizationId, ...ids) as any[];
    for (const p of purchRows) {
      const entry = result.get(String(p.customer_id));
      if (!entry || entry.lastPurchaseDate) continue;
      entry.projectName = defaultProjectName || (p.project_name_raw ? String(p.project_name_raw) : null);
      entry.bookingReference = p.purchase_reference || (p.property_number_raw ? `Unit ${p.property_number_raw}` : null);
      entry.purchaseAmount = p.amount !== null && p.amount !== undefined ? Number(p.amount) : null;
      entry.lastPurchaseDate = p.purchase_date ? String(p.purchase_date) : p.created_at ? String(p.created_at) : null;
    }
  }

  if (defaultProjectName) {
    for (const entry of result.values()) {
      if (!entry.projectName) entry.projectName = defaultProjectName;
    }
  }
  return result;
}

/**
 * Evaluates a single customer's eligibility for a specific delivery channel using fail-closed governance.
 */
export function evaluateSingleChannelEligibility(input: {
  channel: OmnichannelDeliveryChannel;
  customer: CustomerEnrichedContext;
  consentMap: Map<string, string>;
  optedOutAll: boolean;
  webPushEnabled: boolean;
  categoryAllowed: boolean;
  activePushSubCount: number;
  emailEnabled: boolean;
  smsEnabled: boolean;
  whatsappEnabled: boolean;
  telegramEnabled: boolean;
  providerConfigured?: boolean;
}): { eligible: boolean; recipientAddress: string | null; reasonCode?: string; reason?: string } {
  const { channel, customer, consentMap } = input;
  if (channel === 'PERSONAL_SPACE') {
    return { eligible: true, recipientAddress: customer.customerId };
  }
  if (input.optedOutAll) {
    return { eligible: false, recipientAddress: null, reasonCode: 'OPTED_OUT_ALL', reason: 'Customer opted out of all notifications' };
  }
  if (channel === 'WEB_PUSH') {
    if (!input.webPushEnabled || input.activePushSubCount === 0) {
      return { eligible: false, recipientAddress: null, reasonCode: 'NO_ACTIVE_PUSH_SUBSCRIPTION', reason: 'No active browser push subscription' };
    }
    if (!input.categoryAllowed) {
      return { eligible: false, recipientAddress: null, reasonCode: 'CATEGORY_MUTED', reason: 'Customer muted this notification category' };
    }
    return { eligible: true, recipientAddress: 'WEB_PUSH_ACTIVE_DEVICES' };
  }
  if (input.providerConfigured === false) {
    return { eligible: false, recipientAddress: null, reasonCode: 'PROVIDER_NOT_CONFIGURED', reason: `${channel} provider is not configured for this workspace` };
  }
  if (channel === 'EMAIL') {
    if (!input.emailEnabled) {
      return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer disabled email notifications' };
    }
    const email = (customer.email || '').trim();
    if (!email) return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_EMAIL', reason: 'No email address recorded' };
    if (!EMAIL_RE.test(email)) return { eligible: false, recipientAddress: null, reasonCode: 'INVALID_EMAIL', reason: 'Email address format is invalid' };
    const consent = consentMap.get('EMAIL') || consentMap.get('EMAIL_SMTP');
    if (consent === 'OPTED_OUT' || consent === 'SUPPRESSED') {
      return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer opted out of email' };
    }
    if (consent !== 'OPTED_IN') {
      return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_CONSENT', reason: 'Confirmed email opt-in consent required' };
    }
    return { eligible: true, recipientAddress: email };
  }
  if (channel === 'WHATSAPP') {
    if (!input.whatsappEnabled) {
      return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer disabled WhatsApp notifications' };
    }
    if (!customer.phone) return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_PHONE', reason: 'No phone number recorded' };
    const norm = normalizeInternationalPhone(customer.phone);
    if (!norm.valid || !norm.displayE164) return { eligible: false, recipientAddress: null, reasonCode: 'INVALID_PHONE', reason: 'Phone number format is invalid' };
    const consent = consentMap.get('WHATSAPP') || consentMap.get('WHATSAPP_OFFICIAL');
    if (consent === 'OPTED_OUT' || consent === 'SUPPRESSED') {
      return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer opted out of WhatsApp' };
    }
    if (consent !== 'OPTED_IN') {
      return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_CONSENT', reason: 'Confirmed WhatsApp opt-in consent required' };
    }
    return { eligible: true, recipientAddress: norm.displayE164 };
  }
  if (channel === 'SMS') {
    if (!input.smsEnabled) {
      return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer disabled SMS notifications' };
    }
    if (!customer.phone) return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_PHONE', reason: 'No phone number recorded' };
    const norm = normalizeInternationalPhone(customer.phone);
    if (!norm.valid || !norm.displayE164) return { eligible: false, recipientAddress: null, reasonCode: 'INVALID_PHONE', reason: 'Phone number format is invalid' };
    const consent = consentMap.get('SMS') || consentMap.get('SMS_DLT');
    if (consent === 'OPTED_OUT' || consent === 'SUPPRESSED') {
      return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer opted out of SMS' };
    }
    if (consent !== 'OPTED_IN') {
      return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_CONSENT', reason: 'Confirmed SMS opt-in consent required' };
    }
    return { eligible: true, recipientAddress: norm.displayE164 };
  }
  // TELEGRAM
  if (!input.telegramEnabled) {
    return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer disabled Telegram notifications' };
  }
  if (!customer.telegramChatId) {
    return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_TELEGRAM_CHAT_ID', reason: 'No customer-linked Telegram chat ID recorded' };
  }
  const tgConsent = consentMap.get('TELEGRAM') || consentMap.get('TELEGRAM_BOT');
  if (tgConsent === 'OPTED_OUT' || tgConsent === 'SUPPRESSED') {
    return { eligible: false, recipientAddress: null, reasonCode: 'CHANNEL_OPTED_OUT', reason: 'Customer opted out of Telegram' };
  }
  if (tgConsent !== 'OPTED_IN') {
    return { eligible: false, recipientAddress: null, reasonCode: 'MISSING_CONSENT', reason: 'Confirmed Telegram opt-in consent required' };
  }
  return { eligible: true, recipientAddress: customer.telegramChatId };
}

/**
 * Selects channels for a recipient honoring either EXPLICIT selection or AUTO_LOWEST_COST
 * (strictly bounded to the business owner's allowed channels — never silently substitutes disallowed channels).
 */
export function selectChannelsForRecipient(
  allowedChannels: OmnichannelDeliveryChannel[],
  eligibleByChannel: Map<OmnichannelDeliveryChannel, { eligible: boolean; recipientAddress: string | null }>,
  routingMode: ChannelRoutingMode
): OmnichannelDeliveryChannel[] {
  const uniqueAllowed = Array.from(new Set(allowedChannels));
  if (routingMode === 'EXPLICIT') {
    return uniqueAllowed.filter(ch => eligibleByChannel.get(ch)?.eligible);
  }
  // AUTO_LOWEST_COST: include PERSONAL_SPACE if allowed, plus the single lowest-cost eligible outbound channel
  const chosen: OmnichannelDeliveryChannel[] = [];
  if (uniqueAllowed.includes('PERSONAL_SPACE') && eligibleByChannel.get('PERSONAL_SPACE')?.eligible) {
    chosen.push('PERSONAL_SPACE');
  }
  for (const ch of LOWEST_COST_CHANNEL_ORDER) {
    if (ch === 'PERSONAL_SPACE') continue;
    if (uniqueAllowed.includes(ch) && eligibleByChannel.get(ch)?.eligible) {
      chosen.push(ch);
      break;
    }
  }
  return chosen;
}

/**
 * Sends a bounded test campaign to 1–3 explicitly specified test addresses.
 * Never targets real customers silently and never pollutes production campaign analytics.
 */
export async function sendBoundedTestCampaign(
  ctx: ScopeContext,
  input: {
    channel: Exclude<OmnichannelDeliveryChannel, 'PERSONAL_SPACE'>;
    recipients: string[];
    title: string;
    message: string;
    templateId?: string | null;
    destinationUrl?: string | null;
    fetchImpl?: typeof fetch;
  }
): Promise<{
  testMode: true;
  channel: string;
  results: Array<{ recipient: string; finalStatus: string; providerMessageId: string | null; errorMessage?: string | null }>;
}> {
  assertStaffContext(ctx);
  const uniqueRecips = Array.from(new Set((input.recipients || []).map(r => String(r || '').trim()).filter(Boolean)));
  if (uniqueRecips.length === 0 || uniqueRecips.length > 3) {
    throw new TenantDomainError(400, 'INVALID_TEST_RECIPIENTS', 'Test campaigns require between 1 and 3 explicit test recipients.');
  }

  const results: Array<{ recipient: string; finalStatus: string; providerMessageId: string | null; errorMessage?: string | null }> = [];
  const safeDest = sanitizeCampaignDestinationUrl(input.destinationUrl);
  const previewLink = buildCustomerRelationshipUrl('/r/test-preview');
  const rendered = renderRetentionCampaignMessage(input.message, {
    customerName: 'Test Recipient',
    companyName: 'Your Workspace',
    campaignName: input.title,
    relationshipSpaceUrl: safeDest || previewLink.shareUrl || previewLink.effectiveUrl || '/r/test-preview',
  }).rendered;

  for (const recipient of uniqueRecips) {
    const enq = await universalCommEngine.enqueueMessage(ctx, {
      customerId: null, // Never links to real customer analytics or Customer 360
      campaignId: null, // Never inflates production campaign analytics
      channel: input.channel as UniversalCommChannel,
      messageCategory: 'TRANSACTIONAL',
      recipientAddress: recipient,
      templateId: input.templateId || null,
      subject: `[TEST] ${input.title}`,
      bodyText: rendered,
      payload: {
        isTestCampaign: true,
        deepLink: safeDest || '/',
      },
      idempotencyKey: `test_cmp:${ctx.organizationId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`,
    });
    const dispatched = await universalCommEngine.dispatchClaimedMessage(enq.message, {
      fetchImpl: input.fetchImpl,
    });
    results.push({
      recipient,
      finalStatus: dispatched.finalStatus,
      providerMessageId: dispatched.providerMessageId,
      errorMessage: dispatched.finalStatus === 'SENT' ? null : enq.message.errorMessage || 'Test delivery failed',
    });
  }

  return { testMode: true, channel: input.channel, results };
}

/**
 * Truthful unified campaign analytics funnel aggregating indexed `comm_outbox_messages`,
 * `comm_outbox_events` (including Stage 3A push telemetry), `business_update_deliveries`,
 * and correlated post-campaign `customer_purchases` within a 30-day observation window.
 */
export async function getUnifiedCampaignAnalytics(
  ctx: ScopeContext,
  campaignId: string
): Promise<UnifiedCampaignAnalyticsFunnel> {
  assertStaffContext(ctx);
  let status = 'UNKNOWN';
  let publishedAt: string | null = null;
  let audienceMatched = 0;
  let eligibleCustomers = 0;
  let excludedCustomers = 0;
  let relationshipSpaceViewed = 0;
  let withoutActivePush = 0;
  let postCampaignPurchases30d = 0;

  const outboxRows: Array<{
    channel: string;
    status: string;
    attempt_count: number;
    error_code: string | null;
    customer_id: string | null;
  }> = [];
  const eventRows: Array<{ new_status: string; event_source: string; metadata_json: unknown }> = [];

  if (isPostgresEnabled()) {
    await runScopedRead(ctx, async pg => {
      const toIso = (v: unknown): string | null => {
        if (!v) return null;
        if (v instanceof Date) return v.toISOString();
        const s = String(v);
        const ms = Date.parse(s);
        return Number.isFinite(ms) ? new Date(ms).toISOString() : s;
      };
      const updRes = await pg.query<any>(
        `SELECT status, published_at, audience_snapshot_json FROM business_updates WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
        [ctx.organizationId, campaignId]
      );
      if (updRes.rows[0]) {
        status = String(updRes.rows[0].status || 'UNKNOWN');
        publishedAt = toIso(updRes.rows[0].published_at);
        const snap = updRes.rows[0].audience_snapshot_json;
        if (snap && typeof snap === 'object') {
          audienceMatched = Number(snap.totalMatched || 0);
          eligibleCustomers = Number(snap.eligibleCustomers || 0);
          excludedCustomers = Number(snap.excludedCustomers || 0);
        }
      } else {
        const cmpRes = await pg.query<any>(
          `SELECT status, created_at FROM campaign_studio_campaigns WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, campaignId]
        );
        if (cmpRes.rows[0]) {
          status = String(cmpRes.rows[0].status || 'UNKNOWN');
          publishedAt = toIso(cmpRes.rows[0].created_at);
        }
      }

      const obRes = await pg.query<any>(
        `SELECT channel, status, attempt_count, error_code, customer_id
         FROM comm_outbox_messages
         WHERE organization_id = $1::uuid
           AND (campaign_id = $2 OR (campaign_id IS NULL AND payload_json::text LIKE $3))`,
        [ctx.organizationId, campaignId, `%${campaignId}%`]
      );
      outboxRows.push(...obRes.rows);

      const evRes = await pg.query<any>(
        `SELECT e.new_status, e.event_source, e.metadata_json
         FROM comm_outbox_events e
         JOIN comm_outbox_messages m ON m.id = e.message_id AND m.organization_id = e.organization_id
         WHERE e.organization_id = $1::uuid
           AND (m.campaign_id = $2 OR (m.campaign_id IS NULL AND m.payload_json::text LIKE $3))`,
        [ctx.organizationId, campaignId, `%${campaignId}%`]
      );
      eventRows.push(...evRes.rows);

      const viewRes = await pg.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM business_update_deliveries
         WHERE organization_id = $1::uuid AND update_id = $2 AND channel = 'PERSONAL_SPACE' AND viewed_at IS NOT NULL`,
        [ctx.organizationId, campaignId]
      );
      relationshipSpaceViewed = Number(viewRes.rows[0]?.c || 0);

      const noPushRes = await pg.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM business_update_deliveries
         WHERE organization_id = $1::uuid AND update_id = $2 AND channel = 'WEB_PUSH' AND delivery_status = 'SUPPRESSED'
           AND (
             LOWER(COALESCE(error_message, '')) LIKE '%subscription%'
             OR LOWER(COALESCE(error_message, '')) LIKE '%no active%'
             OR LOWER(COALESCE(error_message, '')) LIKE '%not enabled%'
           )`,
        [ctx.organizationId, campaignId]
      );
      withoutActivePush = Number(noPushRes.rows[0]?.c || 0);

      if (publishedAt) {
        const recipientIds = Array.from(new Set(outboxRows.map(r => r.customer_id).filter(Boolean) as string[]));
        if (recipientIds.length > 0) {
          const endIso = new Date(Date.parse(publishedAt) + 30 * 86_400_000).toISOString();
          const pRes = await pg.query<{ c: string }>(
            `SELECT COUNT(DISTINCT customer_id)::text AS c FROM customer_purchases
             WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[])
               AND COALESCE(purchase_date::timestamptz, created_at) >= $3::timestamptz
               AND COALESCE(purchase_date::timestamptz, created_at) <= $4::timestamptz`,
            [ctx.organizationId, recipientIds, publishedAt, endIso]
          );
          postCampaignPurchases30d = Number(pRes.rows[0]?.c || 0);
        }
      }
    });
  } else {
    const db = getDb();
    const updRow = db
      .prepare(`SELECT status, published_at, audience_snapshot_json FROM business_updates WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, campaignId) as any;
    if (updRow) {
      status = String(updRow.status || 'UNKNOWN');
      publishedAt = updRow.published_at ? String(updRow.published_at) : null;
      if (updRow.audience_snapshot_json) {
        try {
          const snap = JSON.parse(String(updRow.audience_snapshot_json));
          audienceMatched = Number(snap.totalMatched || 0);
          eligibleCustomers = Number(snap.eligibleCustomers || 0);
          excludedCustomers = Number(snap.excludedCustomers || 0);
        } catch {}
      }
    } else {
      const cmpRow = db
        .prepare(`SELECT status, created_at FROM campaign_studio_campaigns WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, campaignId) as any;
      if (cmpRow) {
        status = String(cmpRow.status || 'UNKNOWN');
        publishedAt = cmpRow.created_at ? String(cmpRow.created_at) : null;
      }
    }

    const ob = db
      .prepare(
        `SELECT channel, status, attempt_count, error_code, customer_id
         FROM comm_outbox_messages
         WHERE organization_id = ?
           AND (campaign_id = ? OR (campaign_id IS NULL AND payload_json LIKE ?))`
      )
      .all(ctx.organizationId, campaignId, `%${campaignId}%`) as any[];
    outboxRows.push(...ob);

    const ev = db
      .prepare(
        `SELECT e.new_status, e.event_source, e.metadata_json
         FROM comm_outbox_events e
         JOIN comm_outbox_messages m ON m.id = e.message_id AND m.organization_id = e.organization_id
         WHERE e.organization_id = ?
           AND (m.campaign_id = ? OR (m.campaign_id IS NULL AND m.payload_json LIKE ?))`
      )
      .all(ctx.organizationId, campaignId, `%${campaignId}%`) as any[];
    eventRows.push(...ev);

    const vRow = db
      .prepare(
        `SELECT COUNT(*) AS c FROM business_update_deliveries
         WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE' AND viewed_at IS NOT NULL`
      )
      .get(ctx.organizationId, campaignId) as any;
    relationshipSpaceViewed = Number(vRow?.c || 0);

    const noPushRow = db
      .prepare(
        `SELECT COUNT(*) AS c FROM business_update_deliveries
         WHERE organization_id = ? AND update_id = ? AND channel = 'WEB_PUSH' AND delivery_status = 'SUPPRESSED'
           AND (
             LOWER(COALESCE(error_message, '')) LIKE '%subscription%'
             OR LOWER(COALESCE(error_message, '')) LIKE '%no active%'
             OR LOWER(COALESCE(error_message, '')) LIKE '%not enabled%'
           )`
      )
      .get(ctx.organizationId, campaignId) as any;
    withoutActivePush = Number(noPushRow?.c || 0);

    if (publishedAt) {
      const recipientIds = Array.from(new Set(outboxRows.map(r => r.customer_id).filter(Boolean) as string[]));
      if (recipientIds.length > 0) {
        const ph = recipientIds.map(() => '?').join(',');
        const endIso = new Date(Date.parse(publishedAt) + 30 * 86_400_000).toISOString();
        const pRow = db
          .prepare(
            `SELECT COUNT(DISTINCT customer_id) AS c FROM customer_purchases
             WHERE organization_id = ? AND customer_id IN (${ph})
               AND COALESCE(purchase_date, created_at) >= ?
               AND COALESCE(purchase_date, created_at) <= ?`
          )
          .get(ctx.organizationId, ...recipientIds, publishedAt, endIso) as any;
        postCampaignPurchases30d = Number(pRow?.c || 0);
      }
    }
  }

  let queued = 0;
  let processing = 0;
  let retrying = 0;
  let dispatchAttempts = 0;
  let providerAccepted = 0;
  let providerDelivered = 0;
  let failed = 0;
  let expired = 0;
  let suppressed = 0;
  let paused = 0;
  let cancelled = 0;

  const channelBreakdown: UnifiedCampaignAnalyticsFunnel['channelBreakdown'] = {};
  const failureMap = new Map<string, number>();

  for (const r of outboxRows) {
    const ch = String(r.channel || 'UNKNOWN');
    if (!channelBreakdown[ch]) {
      channelBreakdown[ch] = { queued: 0, providerAccepted: 0, providerDelivered: 0, failed: 0, suppressed: 0, paused: 0, cancelled: 0 };
    }
    const st = String(r.status || '');
    dispatchAttempts += Number(r.attempt_count || 0);
    if (st === 'PENDING') {
      queued++;
      channelBreakdown[ch].queued++;
    } else if (st === 'PROCESSING') {
      queued++;
      processing++;
      channelBreakdown[ch].queued++;
    } else if (st === 'RETRY_WAIT') {
      queued++;
      retrying++;
      channelBreakdown[ch].queued++;
    } else if (st === 'SENT') {
      providerAccepted++;
      channelBreakdown[ch].providerAccepted++;
    } else if (st === 'DELIVERED') {
      providerAccepted++;
      providerDelivered++;
      channelBreakdown[ch].providerAccepted++;
      channelBreakdown[ch].providerDelivered++;
    } else if (st === 'FAILED') {
      const code = String(r.error_code || 'UNKNOWN_ERROR');
      if (
        code === 'PUSH_SUBSCRIPTION_EXPIRED' ||
        code === 'FCM_TOKEN_INVALID' ||
        code === 'FCM_TOKEN_UNREGISTERED' ||
        code === 'FCM_UNREGISTERED' ||
        code === 'FCM_REGISTRATION_TOKEN_NOT_REGISTERED' ||
        code === 'FCM_TOKEN_INACTIVE_OR_MISSING' ||
        code === 'SUBSCRIPTION_GONE' ||
        code === '410_GONE' ||
        code === 'PUSH_HTTP_410' ||
        code === 'PUSH_HTTP_404'
      ) {
        expired++;
      } else {
        failed++;
      }
      channelBreakdown[ch].failed++;
      failureMap.set(code, (failureMap.get(code) || 0) + 1);
    } else if (st === 'SUPPRESSED') {
      suppressed++;
      channelBreakdown[ch].suppressed++;
    } else if (st === 'PAUSED') {
      paused++;
      channelBreakdown[ch].paused++;
    } else if (st === 'CANCELLED') {
      cancelled++;
      channelBreakdown[ch].cancelled++;
    }
  }

  let pushSwReceived = 0;
  let pushDisplayRequestSucceeded = 0;
  let notificationClicked = 0;
  let emailOpenedCount = 0;
  let emailLinkClickedCount = 0;

  for (const e of eventRows) {
    const ns = String(e.new_status || '');
    if (ns === 'SERVICE_WORKER_RECEIVED') pushSwReceived++;
    else if (ns === 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED') pushDisplayRequestSucceeded++;
    else if (ns === 'NOTIFICATION_CLICKED') notificationClicked++;
    else if (ns === 'EMAIL_OPENED') emailOpenedCount++;
    else if (ns === 'EMAIL_CLICKED') emailLinkClickedCount++;
  }

  const uniqueOutboxCustomers = new Set(outboxRows.map(r => r.customer_id).filter(Boolean)).size;
  if (audienceMatched === 0) audienceMatched = uniqueOutboxCustomers;
  if (eligibleCustomers === 0) eligibleCustomers = uniqueOutboxCustomers;

  const terminalCount = providerAccepted + failed + expired + suppressed + cancelled;
  const totalTracked = Math.max(outboxRows.length, audienceMatched);
  const processed = outboxRows.length > 0 ? terminalCount : audienceMatched;
  const completionPercent =
    totalTracked > 0 ? Math.min(100, Math.round((processed / totalTracked) * 100)) : status === 'PUBLISHED' ? 100 : 0;

  return {
    campaignId,
    organizationId: ctx.organizationId,
    status,
    funnel: {
      audienceMatched,
      eligibleCustomers,
      excludedCustomers,
      queued,
      processing,
      retrying,
      processed,
      dispatchAttempts,
      providerAccepted,
      providerDelivered,
      pushSwReceived,
      pushDisplayRequestSucceeded,
      notificationClicked,
      emailOpened: emailOpenedCount > 0 ? emailOpenedCount : null,
      emailLinkClicked: emailLinkClickedCount > 0 ? emailLinkClickedCount : null,
      relationshipSpaceViewed,
      failed,
      expired,
      suppressed,
      withoutActivePush,
      skipped: suppressed + excludedCustomers,
      paused,
      cancelled,
      completionPercent,
      postCampaignPurchases30d,
    },
    channelBreakdown,
    failureReasons: Array.from(failureMap.entries())
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count),
    integrityDisclaimers: [
      'Queued messages are awaiting worker dispatch and are never counted as sent or delivered.',
      'Provider Accepted indicates HTTP 2xx acceptance by the push service or messaging provider, not confirmed device delivery.',
      'Push Display Request Succeeded confirms service worker showNotification() resolved; OS banner visibility depends on device settings.',
      'Post-campaign purchases (30-day window) reflect correlation with recorded purchases, not proven causation.',
    ],
  };
}
