/**
 * VIYAAN CONNECT — Universal Communication Orchestrator
 *
 * One shared backend orchestration layer for:
 * - Individual & Bulk Permanent Relationship URL Distribution
 * - Manual Assisted Channels (WhatsApp Messenger click-to-chat, manual SMS, manual Email)
 * - Automated Provider Channels (Official WhatsApp Cloud API, SMS Gateway, Email SMTP/Relay)
 * - Strict Pre-Send Recipient Validation (tenant, phone/email, permanent URL, consent, suppression, dedupe)
 * - Durable Per-Recipient Tracking & Resume Across Interruptions
 * - Unified Customer 360 Communication History & Timeline Synchronization
 *
 * Zero tenant-specific hardcoding. Never logs raw customer tokens.
 */
import crypto from 'crypto';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { renderPersonalizedUpdateText } from '../connect/businessUpdateService.ts';
import { isLocalhostOrigin as isLocalhostOriginCanonical, validatePublicOrigin } from '../relationship/publicUrlPolicy.ts';
import { relationshipSpaceService } from '../relationship/relationshipSpaceService.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';
import { UniversalCommChannel, universalCommEngine } from './universalCommEngine.ts';

export type CommCenterChannel = 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'SMS' | 'EMAIL';
export type CommDeliveryMode = 'MANUAL_ASSISTED' | 'AUTOMATED_PROVIDER';
export type CommDistributionPurpose = 'RELATIONSHIP_URL_SHARE' | 'PROJECT_UPDATE' | 'FOLLOWUP' | 'GENERAL' | 'CAMPAIGN';

export type DistributionItemStatus =
  | 'ELIGIBLE'
  | 'EXCLUDED'
  | 'QUEUED'
  | 'PROCESSING'
  | 'MANUAL_COMPOSER_OPENED'
  | 'MANUALLY_CONFIRMED_SENT'
  | 'PROVIDER_ACCEPTED'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'SKIPPED'
  | 'FAILED'
  | 'SUPPRESSED'
  | 'CANCELLED';

export interface DistributionBatchMetrics {
  totalRecipients: number;
  eligible: number;
  excluded: number;
  processed: number;
  composerOpened: number;
  manuallyConfirmed: number;
  providerAccepted: number;
  delivered: number;
  read: number;
  failed: number;
  suppressed: number;
  skipped: number;
  cancelled: number;
  remaining: number;
}

export interface PreviewExclusionSummary {
  missingContact: number;
  invalidContact: number;
  missingConsent: number;
  revokedOrUnavailableSpace: number;
  deletedOrUnavailable: number;
  suppressed: number;
  other: number;
}

export interface DuplicateRecipientWarning {
  recipientAddress: string;
  customerIds: string[];
  customerNames: string[];
}

export interface SmsSegmentMetrics {
  characterCount: number;
  encoding: 'GSM_7' | 'UNICODE';
  segments: number;
  charsPerSegment: number;
}

export interface ValidatedRecipientPreview {
  customerId: string;
  customerName: string;
  city: string | null;
  eligible: boolean;
  exclusionReason: string | null;
  recipientAddress: string | null;
  displayAddress: string | null;
  relationshipSpaceId: string | null;
  relationshipSpacePath: string | null;
  relationshipSpaceUrl: string | null;
  renderedSubject: string | null;
  renderedBody: string;
  composerUrl: string | null;
  smsMetrics: SmsSegmentMetrics | null;
  missingVariables: string[];
}

export interface DistributionBatchRecord {
  id: string;
  organizationId: string;
  name: string;
  purpose: CommDistributionPurpose;
  channel: CommCenterChannel;
  deliveryMode: CommDeliveryMode;
  subjectTemplate: string | null;
  bodyTemplate: string;
  templateId: string | null;
  targetProjectId: string | null;
  segmentId: string | null;
  status: string;
  totalRecipients: number;
  eligibleCount: number;
  excludedCount: number;
  statusBreakdown: Record<string, number>;
  metrics: DistributionBatchMetrics;
  pausedAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DistributionItemRecord {
  id: string;
  organizationId: string;
  batchId: string;
  customerId: string;
  customerName: string;
  recipientAddress: string | null;
  relationshipSpaceId: string | null;
  relationshipSpaceUrl: string | null;
  renderedSubject: string | null;
  renderedBody: string;
  channel: CommCenterChannel;
  deliveryMode: CommDeliveryMode;
  status: DistributionItemStatus;
  exclusionReason: string | null;
  outboxMessageId: string | null;
  providerMessageId: string | null;
  errorMessage: string | null;
  composerUrl: string | null;
  openedAt: string | null;
  confirmedSentAt: string | null;
  deliveredAt: string | null;
  skippedAt: string | null;
  confirmedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const GSM_7_BASIC_RE = /^[\r\n @£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;

export function isLocalhostOrigin(url: string | null | undefined): boolean {
  return isLocalhostOriginCanonical(url);
}

export function normalizeInternationalPhone(rawPhone: string | null | undefined, defaultCountryCode = '91'): {
  valid: boolean;
  e164Digits: string | null;
  displayE164: string | null;
} {
  const raw = String(rawPhone || '').trim();
  if (!raw) return { valid: false, e164Digits: null, displayE164: null };
  const hasPlus = raw.startsWith('+');
  const digits = raw.replace(/\D/g, '');
  const cc = String(defaultCountryCode || '91').replace(/\D/g, '') || '91';
  if (digits.length < 10 || digits.length > 15) return { valid: false, e164Digits: null, displayE164: null };

  let intl = '';
  if (hasPlus) intl = digits;
  else if (digits.startsWith('00') && digits.length >= 12) intl = digits.slice(2);
  else if (digits.length === 10) intl = `${cc}${digits}`;
  else if (digits.length === 11 && digits.startsWith('0')) intl = `${cc}${digits.slice(1)}`;
  else intl = digits;

  if (intl.length < 10 || intl.length > 15 || /^0+$/.test(intl)) {
    return { valid: false, e164Digits: null, displayE164: null };
  }
  return { valid: true, e164Digits: intl, displayE164: `+${intl}` };
}

export function calculateSmsSegments(text: string): SmsSegmentMetrics {
  const str = String(text || '');
  const isGsm = GSM_7_BASIC_RE.test(str);
  const len = str.length;
  if (isGsm) {
    const segments = len === 0 ? 0 : len <= 160 ? 1 : Math.ceil(len / 153);
    return { characterCount: len, encoding: 'GSM_7', segments, charsPerSegment: len <= 160 ? 160 : 153 };
  }
  const segments = len === 0 ? 0 : len <= 70 ? 1 : Math.ceil(len / 67);
  return { characterCount: len, encoding: 'UNICODE', segments, charsPerSegment: len <= 70 ? 70 : 67 };
}

export function buildManualComposerUrl(input: {
  channel: CommCenterChannel;
  recipientAddress: string | null;
  subject?: string | null;
  body: string;
}): string | null {
  if (!input.recipientAddress) return null;
  if (input.channel === 'WHATSAPP_MESSENGER') {
    const norm = normalizeInternationalPhone(input.recipientAddress);
    if (!norm.valid || !norm.e164Digits) return null;
    return `https://wa.me/${norm.e164Digits}?text=${encodeURIComponent(input.body)}`;
  }
  if (input.channel === 'SMS') {
    const norm = normalizeInternationalPhone(input.recipientAddress);
    if (!norm.valid || !norm.displayE164) return null;
    return `sms:${norm.displayE164}?body=${encodeURIComponent(input.body)}`;
  }
  if (input.channel === 'EMAIL') {
    if (!EMAIL_RE.test(input.recipientAddress.trim())) return null;
    const subj = encodeURIComponent(input.subject || 'Your Personal Relationship Space');
    const body = encodeURIComponent(input.body);
    return `mailto:${encodeURIComponent(input.recipientAddress.trim())}?subject=${subj}&body=${body}`;
  }
  return null;
}

export function resolvePublicOrigin(override?: string | null): {
  origin: string | null;
  warning: string | null;
  status: string;
  diagnosticCode: string | null;
} {
  const v = validatePublicOrigin(override);
  return {
    origin: v.origin,
    warning: v.warning,
    status: v.status,
    diagnosticCode: v.diagnosticCode,
  };
}

function defaultDeliveryModeForChannel(channel: CommCenterChannel, requested?: CommDeliveryMode): CommDeliveryMode {
  if (channel === 'WHATSAPP_MESSENGER') return 'MANUAL_ASSISTED';
  if (channel === 'WHATSAPP_CLOUD_API') return 'AUTOMATED_PROVIDER';
  return requested === 'MANUAL_ASSISTED' ? 'MANUAL_ASSISTED' : 'AUTOMATED_PROVIDER';
}

function toUniversalCommChannel(channel: CommCenterChannel): UniversalCommChannel {
  if (channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_MESSENGER') return 'WHATSAPP';
  if (channel === 'SMS') return 'SMS';
  return 'EMAIL';
}

function consentChannelAliases(channel: CommCenterChannel): string[] {
  if (channel === 'WHATSAPP_MESSENGER' || channel === 'WHATSAPP_CLOUD_API') return ['WHATSAPP', 'WHATSAPP_OFFICIAL'];
  if (channel === 'SMS') return ['SMS', 'SMS_DLT'];
  return ['EMAIL', 'EMAIL_SMTP'];
}

async function resolveTargetCustomersPg(
  db: DbExecutor,
  organizationId: string,
  input: {
    customerIds?: string[];
    segmentId?: string | null;
    audienceRule?: string | null;
    targetProjectId?: string | null;
    targetLocation?: string | null;
  }
): Promise<Array<{ id: string; customer_name: string; city: string | null }>> {
  const dedupedIds = Array.isArray(input.customerIds)
    ? Array.from(new Set(input.customerIds.map(s => String(s || '').trim()).filter(Boolean)))
    : [];

  if (dedupedIds.length > 0) {
    const res = await db.query<{ id: string; customer_name: string; city: string | null }>(
      `SELECT id, customer_name, city FROM customers
       WHERE organization_id = $1::uuid AND id = ANY($2::text[])
         AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
       ORDER BY customer_name ASC`,
      [organizationId, dedupedIds]
    );
    const foundMap = new Map(res.rows.map(r => [r.id, r]));
    return dedupedIds.map(id => foundMap.get(id) || { id, customer_name: 'Unknown Customer', city: null });
  }

  if (input.segmentId) {
    try {
      const segRes = await db.query(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customer_segment_members m
         JOIN customers c ON c.id = m.customer_id AND c.organization_id = m.organization_id
         WHERE m.organization_id = $1::uuid AND m.segment_id = $2
           AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         ORDER BY c.customer_name ASC`,
        [organizationId, input.segmentId]
      );
      if (segRes.rows.length > 0) return segRes.rows;
    } catch {}
  }

  const rule = String(input.audienceRule || 'ALL_ELIGIBLE').toUpperCase();
  const nowIso = new Date().toISOString();

  if (rule === 'PROJECT_INTEREST') {
    const pid = String(input.targetProjectId || '').trim();
    const prRes = pid
      ? await db.query(`SELECT name FROM projects WHERE organization_id = $1::uuid AND id = $2`, [organizationId, pid])
      : { rows: [] };
    const pname = prRes.rows[0]?.name || pid;
    const like = `%${pname}%`;
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         AND (
           EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND ($2 = '' OR cp.project_id = $2 OR LOWER(COALESCE(cp.project_name_raw,'')) LIKE LOWER($3)))
           OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
           OR EXISTS (SELECT 1 FROM customer_preferences pf WHERE pf.organization_id = c.organization_id AND pf.customer_id = c.id AND ($2 = '' OR LOWER(COALESCE(pf.notes,'')) LIKE LOWER($3)))
         )
       ORDER BY c.customer_name ASC`,
      [organizationId, pid, like]
    );
    return res.rows;
  }

  if (rule === 'EXISTING_BUYERS') {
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

  if (rule === 'OVERDUE_FOLLOWUPS') {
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

  if (rule === 'LOCATION' && input.targetLocation?.trim()) {
    const res = await db.query(
      `SELECT id, customer_name, city FROM customers
       WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
         AND LOWER(COALESCE(city, '')) LIKE LOWER($2)
       ORDER BY customer_name ASC`,
      [organizationId, `%${input.targetLocation.trim()}%`]
    );
    return res.rows;
  }

  const res = await db.query(
    `SELECT id, customer_name, city FROM customers
     WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
     ORDER BY customer_name ASC LIMIT 500`,
    [organizationId]
  );
  return res.rows;
}

function resolveTargetCustomers(
  organizationId: string,
  input: {
    customerIds?: string[];
    segmentId?: string | null;
    audienceRule?: string | null;
    targetProjectId?: string | null;
    targetLocation?: string | null;
  }
): Array<{ id: string; customer_name: string; city: string | null }> {
  const db = getDb();
  const dedupedIds = Array.isArray(input.customerIds)
    ? Array.from(new Set(input.customerIds.map(s => String(s || '').trim()).filter(Boolean)))
    : [];

  if (dedupedIds.length > 0) {
    const placeholders = dedupedIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, customer_name, city FROM customers
         WHERE organization_id = ? AND id IN (${placeholders}) AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
         ORDER BY customer_name ASC`
      )
      .all(organizationId, ...dedupedIds) as Array<{ id: string; customer_name: string; city: string | null }>;
    // Preserve missing/deleted/cross-tenant customerIds as explicit sentinel entries so validation never silently drops them
    const foundMap = new Map(rows.map(r => [r.id, r]));
    return dedupedIds.map(id => foundMap.get(id) || { id, customer_name: 'Unknown Customer', city: null });
  }

  if (input.segmentId) {
    try {
      const segRows = db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customer_segment_members m
           JOIN customers c ON c.id = m.customer_id AND c.organization_id = m.organization_id
           WHERE m.organization_id = ? AND m.segment_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           ORDER BY c.customer_name ASC`
        )
        .all(organizationId, input.segmentId) as any[];
      if (segRows.length > 0) return segRows;
    } catch {}
  }

  const rule = String(input.audienceRule || 'ALL_ELIGIBLE').toUpperCase();
  const nowIso = new Date().toISOString();

  if (rule === 'PROJECT_INTEREST') {
    const pid = String(input.targetProjectId || '').trim();
    const pr = pid ? (db.prepare(`SELECT name FROM projects WHERE organization_id = ? AND id = ?`).get(organizationId, pid) as any) : null;
    const pname = pr?.name || pid;
    return db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND (
             EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND (? = '' OR cp.project_id = ? OR LOWER(COALESCE(cp.project_name_raw,'')) LIKE LOWER(?)))
             OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
             OR EXISTS (SELECT 1 FROM customer_preferences pf WHERE pf.organization_id = c.organization_id AND pf.customer_id = c.id AND (? = '' OR LOWER(COALESCE(pf.notes,'')) LIKE LOWER(?)))
           )
         ORDER BY c.customer_name ASC`
      )
      .all(organizationId, pid, pid, `%${pname}%`, pid, `%${pname}%`) as any[];
  }

  if (rule === 'EXISTING_BUYERS') {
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

  if (rule === 'OVERDUE_FOLLOWUPS') {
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

  if (rule === 'LOCATION' && input.targetLocation?.trim()) {
    return db
      .prepare(
        `SELECT id, customer_name, city FROM customers
         WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
           AND LOWER(COALESCE(city, '')) LIKE LOWER(?)
         ORDER BY customer_name ASC`
      )
      .all(organizationId, `%${input.targetLocation.trim()}%`) as any[];
  }

  return db
    .prepare(
      `SELECT id, customer_name, city FROM customers
       WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
       ORDER BY customer_name ASC LIMIT 500`
    )
    .all(organizationId) as any[];
}

function computeBatchMetrics(r: any, b: Record<string, number>): DistributionBatchMetrics {
  const composerOpened = Number(b.MANUAL_COMPOSER_OPENED || 0);
  const manuallyConfirmed = Number(b.MANUALLY_CONFIRMED_SENT || 0);
  const providerAccepted = Number(b.PROVIDER_ACCEPTED || 0) + Number(b.SENT || 0);
  const delivered = Number(b.DELIVERED || 0);
  const read = Number(b.READ || 0);
  const failed = Number(b.FAILED || 0);
  const suppressed = Number(b.SUPPRESSED || 0);
  const skipped = Number(b.SKIPPED || 0);
  const cancelled = Number(b.CANCELLED || 0);
  const queued = Number(b.QUEUED || 0) + Number(b.PROCESSING || 0);
  const ready = Number(b.ELIGIBLE || 0);
  const processed = composerOpened + manuallyConfirmed + providerAccepted + delivered + read + failed + suppressed + skipped + cancelled + queued;
  const remaining = ready + composerOpened;
  return {
    totalRecipients: Number(r.total_recipients || 0),
    eligible: Number(r.eligible_count || 0),
    excluded: Number(r.excluded_count || 0),
    processed,
    composerOpened,
    manuallyConfirmed,
    providerAccepted,
    delivered,
    read,
    failed,
    suppressed,
    skipped,
    cancelled,
    remaining,
  };
}

function mapBatchRow(r: any, statusBreakdown: Record<string, number> = {}): DistributionBatchRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    name: String(r.name),
    purpose: r.purpose as CommDistributionPurpose,
    channel: r.channel as CommCenterChannel,
    deliveryMode: r.delivery_mode as CommDeliveryMode,
    subjectTemplate: r.subject_template ?? null,
    bodyTemplate: String(r.body_template),
    templateId: r.template_id ?? null,
    targetProjectId: r.target_project_id ?? null,
    segmentId: r.segment_id ?? null,
    status: String(r.status),
    totalRecipients: Number(r.total_recipients || 0),
    eligibleCount: Number(r.eligible_count || 0),
    excludedCount: Number(r.excluded_count || 0),
    statusBreakdown,
    metrics: computeBatchMetrics(r, statusBreakdown),
    pausedAt: r.paused_at ?? null,
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapItemRow(r: any): DistributionItemRecord {
  const channel = r.channel as CommCenterChannel;
  const deliveryMode = r.delivery_mode as CommDeliveryMode;
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    batchId: String(r.batch_id),
    customerId: String(r.customer_id),
    customerName: String(r.customer_name),
    recipientAddress: r.recipient_address ?? null,
    relationshipSpaceId: r.relationship_space_id ?? null,
    relationshipSpaceUrl: r.relationship_space_url ?? null,
    renderedSubject: r.rendered_subject ?? null,
    renderedBody: String(r.rendered_body),
    channel,
    deliveryMode,
    status: r.status as DistributionItemStatus,
    exclusionReason: r.exclusion_reason ?? null,
    outboxMessageId: r.outbox_message_id ?? null,
    providerMessageId: r.provider_message_id ?? null,
    errorMessage: r.error_message ?? null,
    composerUrl:
      deliveryMode === 'MANUAL_ASSISTED' && r.status !== 'EXCLUDED'
        ? buildManualComposerUrl({
            channel,
            recipientAddress: r.recipient_address ?? null,
            subject: r.rendered_subject ?? null,
            body: String(r.rendered_body),
          })
        : null,
    openedAt: r.opened_at ?? null,
    confirmedSentAt: r.confirmed_sent_at ?? null,
    deliveredAt: r.delivered_at ?? null,
    skippedAt: r.skipped_at ?? null,
    confirmedBy: r.confirmed_by ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

async function logCustomerActivitySafe(input: {
  organizationId: string;
  customerId: string;
  activityType: string;
  title: string;
  details: Record<string, unknown>;
  source: string;
  dedupeKey: string;
  actor: string;
  occurredAt?: string;
}) {
  const ts = input.occurredAt || new Date().toISOString();
  if (isPostgresEnabled()) {
    try {
      const actorUuid = isValidUuid(input.actor) ? input.actor : null;
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          await db.query(
            `INSERT INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7, $8, $9::uuid, $10::timestamptz, $10::timestamptz)
             ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
            [
              `act_${crypto.randomUUID().slice(0, 12)}`,
              input.organizationId,
              input.customerId,
              input.activityType,
              input.title.slice(0, 200),
              JSON.stringify(input.details),
              input.source,
              input.dedupeKey,
              actorUuid,
              ts,
            ]
          );
        }
      );
    } catch {}
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO customer_activities (
           id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `act_${crypto.randomUUID().slice(0, 12)}`,
        input.organizationId,
        input.customerId,
        input.activityType,
        input.title.slice(0, 200),
        JSON.stringify(input.details),
        input.source,
        input.dedupeKey,
        input.actor,
        ts,
        ts
      );
  } catch {}
}

export const communicationOrchestrator = {
  /**
   * Validates every recipient independently, resolves each customer's permanent Relationship Space URL
   * without regenerating existing tokens, enforces consent & suppressions, and verifies strict 1:1
   * recipient-to-URL isolation before any batch is created or dispatched.
   */
  async validateAndPreviewDistribution(
    ctx: ScopeContext,
    input: {
      channel: CommCenterChannel;
      deliveryMode?: CommDeliveryMode;
      purpose?: CommDistributionPurpose;
      subjectTemplate?: string | null;
      bodyTemplate: string;
      templateId?: string | null;
      customerIds?: string[];
      segmentId?: string | null;
      audienceRule?: string | null;
      targetProjectId?: string | null;
      targetLocation?: string | null;
      publicBaseUrlOverride?: string | null;
      requirePublicUrl?: boolean;
    }
  ): Promise<{
    channel: CommCenterChannel;
    deliveryMode: CommDeliveryMode;
    publicUrlConfigured: boolean;
    publicUrlWarning: string | null;
    totalRequested: number;
    eligibleCount: number;
    excludedCount: number;
    exclusionSummary: PreviewExclusionSummary;
    duplicateRecipientWarnings: DuplicateRecipientWarning[];
    recipients: ValidatedRecipientPreview[];
    urlIsolationVerified: boolean;
  }> {
    assertStaffContext(ctx);
    const usePg = isPostgresEnabled();
    const db = usePg ? null : getDb();
    const deliveryMode = defaultDeliveryModeForChannel(input.channel, input.deliveryMode);
    const purpose: CommDistributionPurpose = input.purpose || 'RELATIONSHIP_URL_SHARE';
    const { origin, warning: publicUrlWarning } = resolvePublicOrigin(input.publicBaseUrlOverride);
    const bodyNeedsUrl = /\{\{\s*relationship_space_url\s*\}\}/i.test(input.bodyTemplate) || purpose === 'RELATIONSHIP_URL_SHARE';
    const requirePublicUrl = input.requirePublicUrl !== false;

    const aliases = consentChannelAliases(input.channel);
    const isEmail = input.channel === 'EMAIL';

    let companyName = 'Your Company';
    let targetProjectName: string | null = null;
    let candidates: Array<{ id: string; customer_name: string; city: string | null }> = [];
    const suppressedContacts = new Set<string>();
    const suppressedCustomerIds = new Set<string>();
    let templateUnapprovedReason: string | null = null;

    if (usePg) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const orgRes = await pg.query(`SELECT display_name FROM organizations WHERE id = $1::uuid`, [ctx.organizationId]);
        companyName = String(orgRes.rows[0]?.display_name || 'Your Company');
        if (input.targetProjectId) {
          const prRes = await pg.query(`SELECT name FROM projects WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, input.targetProjectId]);
          targetProjectName = prRes.rows[0]?.name ? String(prRes.rows[0].name) : null;
        }
        candidates = await resolveTargetCustomersPg(pg, ctx.organizationId, input);
        try {
          const supRes = await pg.query<{ normalized_contact: string | null; customer_id: string | null }>(
            `SELECT normalized_contact, customer_id FROM comm_suppressions
             WHERE organization_id = $1::uuid AND channel_type = ANY($2::text[])`,
            [ctx.organizationId, aliases]
          );
          for (const s of supRes.rows) {
            if (s.normalized_contact) suppressedContacts.add(s.normalized_contact.trim().toLowerCase());
            if (s.customer_id) suppressedCustomerIds.add(String(s.customer_id));
          }
        } catch {}
        if (input.channel === 'WHATSAPP_CLOUD_API' && input.templateId) {
          const tRes = await pg.query<{ approval_status?: string }>(
            `SELECT approval_status FROM comm_templates WHERE organization_id = $1::uuid AND id = $2`,
            [ctx.organizationId, input.templateId]
          );
          const tpl = tRes.rows[0];
          if (!tpl) {
            templateUnapprovedReason = 'Selected WhatsApp template was not found in this organization.';
          } else if (String(tpl.approval_status || '').toUpperCase() !== 'APPROVED') {
            templateUnapprovedReason = `WhatsApp template is '${tpl.approval_status || 'DRAFT'}' and must be APPROVED before automated sending.`;
          }
        }
      });
    } else {
      const orgRow = db!.prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
      companyName = String(orgRow?.display_name || 'Your Company');
      const targetProject = input.targetProjectId
        ? (db!.prepare(`SELECT name FROM projects WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, input.targetProjectId) as any)
        : null;
      targetProjectName = targetProject?.name ? String(targetProject.name) : null;
      candidates = resolveTargetCustomers(ctx.organizationId, input);
      try {
        const supRows = db!
          .prepare(
            `SELECT normalized_contact, customer_id FROM comm_suppressions
             WHERE organization_id = ? AND channel_type IN (${aliases.map(() => '?').join(',')})`
          )
          .all(ctx.organizationId, ...aliases) as Array<{ normalized_contact: string | null; customer_id: string | null }>;
        for (const s of supRows) {
          if (s.normalized_contact) suppressedContacts.add(s.normalized_contact.trim().toLowerCase());
          if (s.customer_id) suppressedCustomerIds.add(String(s.customer_id));
        }
      } catch {}
      if (input.channel === 'WHATSAPP_CLOUD_API' && input.templateId) {
        const tpl = db!
          .prepare(`SELECT approval_status FROM comm_templates WHERE organization_id = ? AND id = ?`)
          .get(ctx.organizationId, input.templateId) as { approval_status?: string } | undefined;
        if (!tpl) {
          templateUnapprovedReason = 'Selected WhatsApp template was not found in this organization.';
        } else if (String(tpl.approval_status || '').toUpperCase() !== 'APPROVED') {
          templateUnapprovedReason = `WhatsApp template is '${tpl.approval_status || 'DRAFT'}' and must be APPROVED before automated sending.`;
        }
      }
    }

    const seenUrls = new Map<string, string>();
    const addressToCustomers = new Map<string, Array<{ id: string; name: string }>>();
    const exclusionSummary: PreviewExclusionSummary = {
      missingContact: 0,
      invalidContact: 0,
      missingConsent: 0,
      revokedOrUnavailableSpace: 0,
      deletedOrUnavailable: 0,
      suppressed: 0,
      other: 0,
    };
    const recipients: ValidatedRecipientPreview[] = [];

    for (const c of candidates) {
      const contactTypes = isEmail ? ['EMAIL', 'ALTERNATE_EMAIL'] : ['PHONE', 'ALTERNATE_PHONE'];
      let custCheck: { id: string; customer_name: string; city: string | null; customer_status?: string; deleted_at?: string | null } | undefined;
      let contactVal: string | undefined;
      let consentStatus: string | undefined;
      let purch: any = null;

      if (usePg) {
        const snap = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          const cRes = await pg.query<any>(
            `SELECT id, customer_name, city, customer_status, deleted_at FROM customers WHERE organization_id = $1::uuid AND id = $2`,
            [ctx.organizationId, c.id]
          );
          const customer = cRes.rows[0];
          if (!customer) return { customer: undefined, ct: undefined, cs: undefined, p: null };
          const ctRes = await pg.query<{ val?: string }>(
            `SELECT COALESCE(normalized_value, raw_value) AS val FROM customer_contacts
             WHERE organization_id = $1::uuid AND customer_id = $2 AND contact_type = ANY($3::text[])
             ORDER BY is_primary DESC, created_at ASC LIMIT 1`,
            [ctx.organizationId, customer.id, contactTypes]
          );
          const csRes = await pg.query<{ consent_status?: string }>(
            `SELECT consent_status FROM customer_comm_consents
             WHERE organization_id = $1::uuid AND customer_id = $2 AND channel_type = ANY($3::text[])
             ORDER BY updated_at DESC LIMIT 1`,
            [ctx.organizationId, customer.id, aliases]
          );
          const pRes = await pg.query<any>(
            `SELECT project_name_raw, property_number_raw, purchase_reference FROM customer_purchases
             WHERE organization_id = $1::uuid AND customer_id = $2
             ORDER BY COALESCE(purchase_date::timestamptz, created_at) DESC LIMIT 1`,
            [ctx.organizationId, customer.id]
          );
          return { customer, ct: ctRes.rows[0]?.val, cs: csRes.rows[0]?.consent_status, p: pRes.rows[0] || null };
        });
        custCheck = snap.customer;
        contactVal = snap.ct;
        consentStatus = snap.cs;
        purch = snap.p;
      } else {
        custCheck = db!
          .prepare(`SELECT id, customer_name, city, customer_status, deleted_at FROM customers WHERE organization_id = ? AND id = ?`)
          .get(ctx.organizationId, c.id) as any;
        if (custCheck) {
          const ct = db!
            .prepare(
              `SELECT COALESCE(normalized_value, raw_value) AS val FROM customer_contacts
               WHERE organization_id = ? AND customer_id = ? AND contact_type IN (${contactTypes.map(() => '?').join(',')})
               ORDER BY is_primary DESC, created_at ASC LIMIT 1`
            )
            .get(ctx.organizationId, custCheck.id, ...contactTypes) as { val?: string } | undefined;
          contactVal = ct?.val;
          const consent = db!
            .prepare(
              `SELECT consent_status FROM customer_comm_consents
               WHERE organization_id = ? AND customer_id = ? AND channel_type IN (${aliases.map(() => '?').join(',')})
               ORDER BY updated_at DESC LIMIT 1`
            )
            .get(ctx.organizationId, custCheck.id, ...aliases) as { consent_status?: string } | undefined;
          consentStatus = consent?.consent_status;
          purch = db!
            .prepare(
              `SELECT project_name_raw, property_number_raw, purchase_reference FROM customer_purchases
               WHERE organization_id = ? AND customer_id = ?
               ORDER BY COALESCE(purchase_date, created_at) DESC LIMIT 1`
            )
            .get(ctx.organizationId, custCheck.id) as any;
        }
      }

      const isDeleted = Boolean(custCheck && (String(custCheck.customer_status || '').toUpperCase() === 'DELETED' || custCheck.deleted_at));
      const isMerged = Boolean(custCheck && String(custCheck.customer_status || '').toUpperCase() === 'MERGED');
      if (!custCheck || isDeleted || isMerged) {
        exclusionSummary.deletedOrUnavailable += 1;
        recipients.push({
          customerId: c.id,
          customerName: custCheck?.customer_name || c.customer_name,
          city: null,
          eligible: false,
          exclusionReason: isDeleted
            ? 'Customer has been deleted and cannot receive communications.'
            : 'Customer not found in this organization or has been merged.',
          recipientAddress: null,
          displayAddress: null,
          relationshipSpaceId: null,
          relationshipSpacePath: null,
          relationshipSpaceUrl: null,
          renderedSubject: null,
          renderedBody: '',
          composerUrl: null,
          smsMetrics: null,
          missingVariables: [],
        });
        continue;
      }

      // 1. Contact resolution & validation
      let recipientAddress: string | null = null;
      let displayAddress: string | null = null;
      let exclusionReason: string | null = null;

      if (isEmail) {
        const emailVal = String(contactVal || '').trim();
        if (!emailVal) {
          exclusionReason = 'Missing email address.';
          exclusionSummary.missingContact += 1;
        } else if (!EMAIL_RE.test(emailVal)) {
          exclusionReason = 'Invalid email address format.';
          exclusionSummary.invalidContact += 1;
        } else {
          recipientAddress = emailVal.toLowerCase();
          displayAddress = emailVal;
        }
      } else {
        const rawPhoneStr = String(contactVal || '').trim();
        const norm = normalizeInternationalPhone(rawPhoneStr);
        if (!rawPhoneStr) {
          exclusionReason = 'Missing phone number.';
          exclusionSummary.missingContact += 1;
        } else if (!norm.valid || !norm.displayE164) {
          exclusionReason = 'Invalid international phone number.';
          exclusionSummary.invalidContact += 1;
        } else {
          recipientAddress = norm.displayE164;
          displayAddress = norm.displayE164;
        }
      }

      if (recipientAddress) {
        const key = recipientAddress.toLowerCase();
        const arr = addressToCustomers.get(key) || [];
        arr.push({ id: custCheck.id, name: custCheck.customer_name });
        addressToCustomers.set(key, arr);
      }

      // 2. Suppression & Consent checks
      if (!exclusionReason && (suppressedCustomerIds.has(custCheck.id) || (recipientAddress && suppressedContacts.has(recipientAddress.toLowerCase())))) {
        exclusionReason = 'Recipient is on the organization suppression list.';
        exclusionSummary.suppressed += 1;
      }

      if (!exclusionReason) {
        const cs = String(consentStatus || '').toUpperCase();
        if (cs === 'OPTED_OUT' || cs === 'SUPPRESSED') {
          exclusionReason = `Customer has opted out of ${isEmail ? 'email' : input.channel === 'SMS' ? 'SMS' : 'WhatsApp'} communications.`;
          exclusionSummary.missingConsent += 1;
        } else if (deliveryMode === 'AUTOMATED_PROVIDER' && (purpose === 'CAMPAIGN' || input.channel === 'WHATSAPP_CLOUD_API') && cs !== 'OPTED_IN') {
          exclusionReason = 'Explicit customer opt-in consent is required for automated provider delivery.';
          exclusionSummary.missingConsent += 1;
        }
      }

      if (!exclusionReason && templateUnapprovedReason) {
        exclusionReason = templateUnapprovedReason;
        exclusionSummary.other += 1;
      }

      // 3. Resolve Permanent Relationship Space URL (retrieves existing, NEVER rotates on resend!)
      let spaceId: string | null = null;
      let spacePath: string | null = null;
      let spaceUrl: string | null = null;

      if (!exclusionReason) {
        try {
          const linkRes = await relationshipSpaceService.issueShortShareLink(ctx, {
            customerId: custCheck.id,
            rotateIfExists: false,
          });
          spaceId = linkRes.space.id;
          spacePath = linkRes.shortRelationshipPath;
          if (origin) {
            spaceUrl = `${origin}${spacePath}`;
          } else if (bodyNeedsUrl && requirePublicUrl) {
            exclusionReason =
              config.nodeEnv === 'production'
                ? 'Customer portal domain is not configured yet. Ask your workspace administrator to enable your live HTTPS domain before sending portal links.'
                : 'Public customer domain (PUBLIC_APP_URL) is not configured; localhost links cannot be sent to customers.';
            exclusionSummary.revokedOrUnavailableSpace += 1;
          } else {
            spaceUrl = spacePath;
          }
        } catch (err: any) {
          exclusionReason = err?.message || 'Customer Relationship Space is revoked or unavailable.';
          exclusionSummary.revokedOrUnavailableSpace += 1;
        }
      }

      // Strict 1:1 URL isolation invariant check
      if (!exclusionReason && spacePath) {
        const existingOwner = seenUrls.get(spacePath);
        if (existingOwner && existingOwner !== custCheck.id) {
          throw new TenantDomainError(500, 'URL_ISOLATION_VIOLATION', 'Refused distribution: duplicate Relationship Space URL detected across different customers.');
        }
        seenUrls.set(spacePath, custCheck.id);
      }

      // 4. Personalize subject & body for THIS customer only
      const projectName = targetProjectName || purch?.project_name_raw || null;
      const bookingRef = purch?.purchase_reference || (purch?.property_number_raw ? `Unit ${purch.property_number_raw}` : null);

      const subjRendered = input.subjectTemplate
        ? renderPersonalizedUpdateText(input.subjectTemplate, {
            customerName: custCheck.customer_name,
            companyName,
            projectName,
            relationshipSpaceUrl: spaceUrl,
            bookingReference: bookingRef,
          })
        : null;
      const bodyRendered = renderPersonalizedUpdateText(input.bodyTemplate, {
        customerName: custCheck.customer_name,
        companyName,
        projectName,
        relationshipSpaceUrl: spaceUrl,
        bookingReference: bookingRef,
      });

      const missingVars = Array.from(new Set([...(subjRendered?.missingVariables || []), ...bodyRendered.missingVariables]));
      const composerUrl =
        !exclusionReason && deliveryMode === 'MANUAL_ASSISTED'
          ? buildManualComposerUrl({
              channel: input.channel,
              recipientAddress,
              subject: subjRendered?.rendered || null,
              body: bodyRendered.rendered,
            })
          : null;

      recipients.push({
        customerId: custCheck.id,
        customerName: custCheck.customer_name,
        city: custCheck.city ?? null,
        eligible: !exclusionReason,
        exclusionReason,
        recipientAddress,
        displayAddress,
        relationshipSpaceId: spaceId,
        relationshipSpacePath: spacePath,
        relationshipSpaceUrl: spaceUrl,
        renderedSubject: subjRendered?.rendered || null,
        renderedBody: bodyRendered.rendered,
        composerUrl,
        smsMetrics: input.channel === 'SMS' ? calculateSmsSegments(bodyRendered.rendered) : null,
        missingVariables: missingVars,
      });
    }

    const duplicateRecipientWarnings: DuplicateRecipientWarning[] = [];
    for (const [addr, list] of addressToCustomers.entries()) {
      if (list.length > 1) {
        duplicateRecipientWarnings.push({
          recipientAddress: addr,
          customerIds: list.map(x => x.id),
          customerNames: list.map(x => x.name),
        });
      }
    }

    const eligibleCount = recipients.filter(r => r.eligible).length;
    return {
      channel: input.channel,
      deliveryMode,
      publicUrlConfigured: Boolean(origin),
      publicUrlWarning,
      totalRequested: recipients.length,
      eligibleCount,
      excludedCount: recipients.length - eligibleCount,
      exclusionSummary,
      duplicateRecipientWarnings,
      recipients,
      urlIsolationVerified: true,
    };
  },

  /**
   * Persists a durable Distribution Batch + per-recipient rows so both Manual Assisted
   * (e.g. Bulk WhatsApp Messenger) and Automated Provider batches can be tracked, audited,
   * cancelled, and resumed across sessions/restarts.
   */
  async createDistributionBatch(
    ctx: ScopeContext,
    input: {
      name: string;
      channel: CommCenterChannel;
      deliveryMode?: CommDeliveryMode;
      purpose?: CommDistributionPurpose;
      subjectTemplate?: string | null;
      bodyTemplate: string;
      templateId?: string | null;
      customerIds?: string[];
      segmentId?: string | null;
      audienceRule?: string | null;
      targetProjectId?: string | null;
      targetLocation?: string | null;
      publicBaseUrlOverride?: string | null;
      requirePublicUrl?: boolean;
    }
  ): Promise<{
    batch: DistributionBatchRecord;
    items: DistributionItemRecord[];
    publicUrlWarning: string | null;
  }> {
    assertStaffContext(ctx);
    const preview = await this.validateAndPreviewDistribution(ctx, input);
    const batchId = `dist_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        await pg.query(
          `INSERT INTO comm_distribution_batches (
             id, organization_id, name, purpose, channel, delivery_mode, subject_template, body_template,
             template_id, target_project_id, segment_id, status, total_recipients, eligible_count, excluded_count,
             created_by, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, 'READY', $12, $13, $14,
             $15, $16::timestamptz, $16::timestamptz
           )`,
          [
            batchId,
            ctx.organizationId,
            input.name.trim().slice(0, 180),
            input.purpose || 'RELATIONSHIP_URL_SHARE',
            preview.channel,
            preview.deliveryMode,
            input.subjectTemplate ?? null,
            input.bodyTemplate.trim().slice(0, 4000),
            input.templateId ?? null,
            input.targetProjectId ?? null,
            input.segmentId ?? null,
            preview.totalRequested,
            preview.eligibleCount,
            preview.excludedCount,
            actor,
            now,
          ]
        );
        for (const r of preview.recipients) {
          await pg.query(
            `INSERT INTO comm_distribution_items (
               id, organization_id, batch_id, customer_id, customer_name, recipient_address,
               relationship_space_id, relationship_space_url, rendered_subject, rendered_body,
               channel, delivery_mode, status, exclusion_reason, created_at, updated_at
             ) VALUES (
               $1, $2::uuid, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13, $14, $15::timestamptz, $15::timestamptz
             ) ON CONFLICT (organization_id, batch_id, customer_id) DO NOTHING`,
            [
              `ditm_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              batchId,
              r.customerId,
              r.customerName,
              r.recipientAddress,
              r.relationshipSpaceId,
              r.relationshipSpaceUrl,
              r.renderedSubject,
              r.renderedBody,
              preview.channel,
              preview.deliveryMode,
              r.eligible ? 'ELIGIBLE' : 'EXCLUDED',
              r.exclusionReason,
              now,
            ]
          );
        }
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO comm_distribution_batches (
             id, organization_id, name, purpose, channel, delivery_mode, subject_template, body_template,
             template_id, target_project_id, segment_id, status, total_recipients, eligible_count, excluded_count,
             created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY', ?, ?, ?, ?, ?, ?)`
        ).run(
          batchId,
          ctx.organizationId,
          input.name.trim().slice(0, 180),
          input.purpose || 'RELATIONSHIP_URL_SHARE',
          preview.channel,
          preview.deliveryMode,
          input.subjectTemplate ?? null,
          input.bodyTemplate.trim().slice(0, 4000),
          input.templateId ?? null,
          input.targetProjectId ?? null,
          input.segmentId ?? null,
          preview.totalRequested,
          preview.eligibleCount,
          preview.excludedCount,
          actor,
          now,
          now
        );

        const insItem = db.prepare(
          `INSERT OR IGNORE INTO comm_distribution_items (
             id, organization_id, batch_id, customer_id, customer_name, recipient_address,
             relationship_space_id, relationship_space_url, rendered_subject, rendered_body,
             channel, delivery_mode, status, exclusion_reason, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        for (const r of preview.recipients) {
          insItem.run(
            `ditm_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            batchId,
            r.customerId,
            r.customerName,
            r.recipientAddress,
            r.relationshipSpaceId,
            r.relationshipSpaceUrl,
            r.renderedSubject,
            r.renderedBody,
            preview.channel,
            preview.deliveryMode,
            r.eligible ? 'ELIGIBLE' : 'EXCLUDED',
            r.exclusionReason,
            now,
            now
          );
        }
      })();
    }

    const detail = await this.getBatchDetail(ctx, batchId);
    return {
      batch: detail!.batch,
      items: detail!.items,
      publicUrlWarning: preview.publicUrlWarning,
    };
  },

  /**
   * Starts or resumes an AUTOMATED_PROVIDER batch (WhatsApp Cloud API, SMS Provider, Email Provider).
   * Enqueues durable idempotent jobs into existing `comm_outbox_messages` for `DurableCommunicationWorker`.
   * Requires explicit confirmation (`confirmed: true`) before initiating bulk automated delivery.
   */
  async dispatchAutomatedBatch(
    ctx: ScopeContext,
    batchId: string,
    opts: { confirmed: boolean; resumeOnly?: boolean }
  ): Promise<{
    batch: DistributionBatchRecord;
    queuedCount: number;
    suppressedCount: number;
    skippedAlreadyProcessed: number;
  }> {
    assertStaffContext(ctx);
    if (!opts.confirmed) {
      throw new TenantDomainError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required before initiating automated message delivery.');
    }
    const usePg = isPostgresEnabled();
    const db = usePg ? null : getDb();
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const targetStatuses = opts.resumeOnly ? ['ELIGIBLE', 'FAILED'] : ['ELIGIBLE'];

    let bRow: any;
    let items: any[] = [];
    let skippedAlreadyProcessed = 0;

    if (usePg) {
      const snap = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const bRes = await pg.query(`SELECT * FROM comm_distribution_batches WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, batchId]);
        const batch = bRes.rows[0];
        if (!batch) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found in this organization.');
        if (batch.delivery_mode !== 'AUTOMATED_PROVIDER') {
          throw new TenantDomainError(
            409,
            'MANUAL_BATCH_CANNOT_AUTO_DISPATCH',
            'Manual assisted batches (such as WhatsApp Messenger click-to-chat) must be opened and confirmed individually by staff.'
          );
        }
        const iRes = await pg.query(
          `SELECT * FROM comm_distribution_items
           WHERE organization_id = $1::uuid AND batch_id = $2 AND status = ANY($3::text[])
           ORDER BY created_at ASC`,
          [ctx.organizationId, batchId, targetStatuses]
        );
        const cntRes = await pg.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM comm_distribution_items
           WHERE organization_id = $1::uuid AND batch_id = $2 AND status IN ('QUEUED', 'PROCESSING', 'PROVIDER_ACCEPTED', 'SENT', 'DELIVERED', 'READ')`,
          [ctx.organizationId, batchId]
        );
        return { batch, items: iRes.rows, processed: Number(cntRes.rows[0]?.c || 0) };
      });
      bRow = snap.batch;
      items = snap.items;
      skippedAlreadyProcessed = snap.processed;
    } else {
      bRow = db!
        .prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, batchId) as any;
      if (!bRow) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found in this organization.');
      if (bRow.delivery_mode !== 'AUTOMATED_PROVIDER') {
        throw new TenantDomainError(
          409,
          'MANUAL_BATCH_CANNOT_AUTO_DISPATCH',
          'Manual assisted batches (such as WhatsApp Messenger click-to-chat) must be opened and confirmed individually by staff.'
        );
      }
      items = db!
        .prepare(
          `SELECT * FROM comm_distribution_items
           WHERE organization_id = ? AND batch_id = ? AND status IN (${targetStatuses.map(() => '?').join(',')})
           ORDER BY created_at ASC`
        )
        .all(ctx.organizationId, batchId, ...targetStatuses) as any[];
      const alreadyProcessedRow = db!
        .prepare(
          `SELECT COUNT(*) AS c FROM comm_distribution_items
           WHERE organization_id = ? AND batch_id = ? AND status IN ('QUEUED', 'PROCESSING', 'PROVIDER_ACCEPTED', 'SENT', 'DELIVERED', 'READ')`
        )
        .get(ctx.organizationId, batchId) as { c: number };
      skippedAlreadyProcessed = Number(alreadyProcessedRow?.c || 0);
    }

    let queuedCount = 0;
    let suppressedCount = 0;
    const uChannel = toUniversalCommChannel(bRow.channel as CommCenterChannel);

    for (const item of items) {
      if (!item.recipient_address) {
        if (usePg) {
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            await pg.query(
              `UPDATE comm_distribution_items SET status = 'EXCLUDED', exclusion_reason = 'Missing recipient address', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
              [now, ctx.organizationId, item.id]
            );
          });
        } else {
          db!.prepare(`UPDATE comm_distribution_items SET status = 'EXCLUDED', exclusion_reason = 'Missing recipient address', updated_at = ? WHERE id = ?`).run(now, item.id);
        }
        continue;
      }
      const enq = await universalCommEngine.enqueueMessage(ctx, {
        customerId: item.customer_id,
        channel: uChannel,
        messageCategory: bRow.purpose === 'CAMPAIGN' ? 'CAMPAIGN' : 'RELATIONSHIP_UPDATE',
        recipientAddress: item.recipient_address,
        templateId: bRow.template_id ?? null,
        subject: item.rendered_subject ?? bRow.name,
        bodyText: item.rendered_body,
        payload: {
          distributionBatchId: batchId,
          distributionItemId: item.id,
          purpose: bRow.purpose,
        },
        idempotencyKey: `dist:${batchId}:${item.customer_id}:${uChannel}`,
      });

      if (enq.suppressed) {
        suppressedCount++;
        if (usePg) {
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            await pg.query(
              `UPDATE comm_distribution_items
               SET status = 'SUPPRESSED', outbox_message_id = $1, error_message = $2, updated_at = $3::timestamptz
               WHERE organization_id = $4::uuid AND id = $5`,
              [enq.message.id, enq.message.errorMessage || 'Suppressed by communication policy', now, ctx.organizationId, item.id]
            );
          });
        } else {
          db!.prepare(
            `UPDATE comm_distribution_items
             SET status = 'SUPPRESSED', outbox_message_id = ?, error_message = ?, updated_at = ?
             WHERE organization_id = ? AND id = ?`
          ).run(enq.message.id, enq.message.errorMessage || 'Suppressed by communication policy', now, ctx.organizationId, item.id);
        }

        await logCustomerActivitySafe({
          organizationId: ctx.organizationId,
          customerId: item.customer_id,
          activityType: 'COMM_SUPPRESSED',
          title: `${uChannel} message suppressed`,
          details: { batchId, itemId: item.id, channel: bRow.channel, reason: enq.message.errorMessage },
          source: 'COMM_CENTER',
          dedupeKey: `dist_sup:${batchId}:${item.customer_id}`,
          actor,
          occurredAt: now,
        });
      } else {
        queuedCount++;
        if (usePg) {
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            await pg.query(
              `UPDATE comm_distribution_items
               SET status = 'QUEUED', outbox_message_id = $1, error_message = NULL, updated_at = $2::timestamptz
               WHERE organization_id = $3::uuid AND id = $4`,
              [enq.message.id, now, ctx.organizationId, item.id]
            );
          });
        } else {
          db!.prepare(
            `UPDATE comm_distribution_items
             SET status = 'QUEUED', outbox_message_id = ?, error_message = NULL, updated_at = ?
             WHERE organization_id = ? AND id = ?`
          ).run(enq.message.id, now, ctx.organizationId, item.id);
        }

        await logCustomerActivitySafe({
          organizationId: ctx.organizationId,
          customerId: item.customer_id,
          activityType: 'COMM_QUEUED',
          title: `${uChannel} message queued for provider delivery`,
          details: { batchId, itemId: item.id, channel: bRow.channel, deliveryMode: bRow.delivery_mode, outboxMessageId: enq.message.id },
          source: 'COMM_CENTER',
          dedupeKey: `dist_q:${batchId}:${item.customer_id}`,
          actor,
          occurredAt: now,
        });
      }
    }

    if (usePg) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        await pg.query(
          `UPDATE comm_distribution_batches SET status = 'IN_PROGRESS', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
          [now, ctx.organizationId, batchId]
        );
      });
    } else {
      db!.prepare(`UPDATE comm_distribution_batches SET status = 'IN_PROGRESS', updated_at = ? WHERE organization_id = ? AND id = ?`).run(
        now,
        ctx.organizationId,
        batchId
      );
    }

    const detail = await this.getBatchDetail(ctx, batchId);
    return {
      batch: detail!.batch,
      queuedCount,
      suppressedCount,
      skippedAlreadyProcessed,
    };
  },

  /**
   * Records an explicit manual workflow state transition for an assisted recipient item:
   * - OPEN_COMPOSER -> MANUAL_COMPOSER_OPENED (NEVER marks SENT or DELIVERED!)
   * - CONFIRM_SENT -> MANUALLY_CONFIRMED_SENT (distinguished from provider-confirmed delivery)
   * - CANCEL -> CANCELLED
   */
  async recordManualItemAction(
    ctx: ScopeContext,
    itemId: string,
    action: 'OPEN_COMPOSER' | 'CONFIRM_SENT' | 'SKIP' | 'CANCEL'
  ): Promise<DistributionItemRecord> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';

    if (isPostgresEnabled()) {
      const updated = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const rowRes = await pg.query(`SELECT * FROM comm_distribution_items WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, itemId]);
        const row = rowRes.rows[0];
        if (!row) throw new TenantDomainError(404, 'DISTRIBUTION_ITEM_NOT_FOUND', 'Distribution item not found.');
        if (row.status === 'EXCLUDED') {
          throw new TenantDomainError(409, 'RECIPIENT_EXCLUDED', 'Excluded recipients cannot be processed.');
        }

        if (action === 'OPEN_COMPOSER') {
          const nextStatus = row.status === 'MANUALLY_CONFIRMED_SENT' ? 'MANUALLY_CONFIRMED_SENT' : 'MANUAL_COMPOSER_OPENED';
          await pg.query(
            `UPDATE comm_distribution_items SET status = $1, opened_at = COALESCE(opened_at, $2::timestamptz), updated_at = $2::timestamptz
             WHERE organization_id = $3::uuid AND id = $4`,
            [nextStatus, now, ctx.organizationId, itemId]
          );
          await pg.query(
            `UPDATE comm_distribution_batches SET status = 'IN_PROGRESS', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
            [now, ctx.organizationId, row.batch_id]
          );
          return { row, activity: { activityType: 'MANUAL_COMPOSER_OPENED', title: `Opened ${String(row.channel).replace(/_/g, ' ')} composer for review`, details: { batchId: row.batch_id, itemId, channel: row.channel, deliveryMode: row.delivery_mode, status: 'MANUAL_COMPOSER_OPENED' }, dedupeKey: `manual_open:${itemId}` } };
        } else if (action === 'CONFIRM_SENT') {
          await pg.query(
            `UPDATE comm_distribution_items
             SET status = 'MANUALLY_CONFIRMED_SENT', opened_at = COALESCE(opened_at, $1::timestamptz), confirmed_sent_at = $1::timestamptz, confirmed_by = $2, updated_at = $1::timestamptz
             WHERE organization_id = $3::uuid AND id = $4`,
            [now, actor, ctx.organizationId, itemId]
          );
          if (row.relationship_space_id) {
            try {
              await pg.query(
                `UPDATE customer_relationship_spaces SET last_shared_at = $1::timestamptz, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
                [now, ctx.organizationId, row.relationship_space_id]
              );
            } catch {}
          }
          const remRes = await pg.query<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM comm_distribution_items
             WHERE organization_id = $1::uuid AND batch_id = $2 AND status IN ('ELIGIBLE', 'MANUAL_COMPOSER_OPENED')`,
            [ctx.organizationId, row.batch_id]
          );
          const nextBatchStatus = Number(remRes.rows[0]?.c || 0) === 0 ? 'COMPLETED' : 'IN_PROGRESS';
          await pg.query(
            `UPDATE comm_distribution_batches SET status = $1, paused_at = NULL, updated_at = $2::timestamptz WHERE organization_id = $3::uuid AND id = $4`,
            [nextBatchStatus, now, ctx.organizationId, row.batch_id]
          );
          return { row, activity: { activityType: 'MANUALLY_CONFIRMED_SENT', title: `Employee confirmed manual ${String(row.channel).replace(/_/g, ' ')} send`, details: { batchId: row.batch_id, itemId, channel: row.channel, deliveryMode: row.delivery_mode, status: 'MANUALLY_CONFIRMED_SENT', note: 'Confirmed manually by employee (distinct from provider delivery receipt).' }, dedupeKey: `manual_sent:${itemId}` } };
        } else if (action === 'SKIP') {
          await pg.query(
            `UPDATE comm_distribution_items SET status = 'SKIPPED', skipped_at = $1::timestamptz, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
            [now, ctx.organizationId, itemId]
          );
          const remRes = await pg.query<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM comm_distribution_items
             WHERE organization_id = $1::uuid AND batch_id = $2 AND status IN ('ELIGIBLE', 'MANUAL_COMPOSER_OPENED')`,
            [ctx.organizationId, row.batch_id]
          );
          const nextBatchStatus = Number(remRes.rows[0]?.c || 0) === 0 ? 'COMPLETED' : 'IN_PROGRESS';
          await pg.query(
            `UPDATE comm_distribution_batches SET status = $1, updated_at = $2::timestamptz WHERE organization_id = $3::uuid AND id = $4`,
            [nextBatchStatus, now, ctx.organizationId, row.batch_id]
          );
          return { row, activity: { activityType: 'COMM_RECIPIENT_SKIPPED', title: `Skipped recipient in ${String(row.channel).replace(/_/g, ' ')} distribution batch`, details: { batchId: row.batch_id, itemId, channel: row.channel, status: 'SKIPPED' }, dedupeKey: `manual_skip:${itemId}` } };
        } else {
          await pg.query(
            `UPDATE comm_distribution_items SET status = 'CANCELLED', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
            [now, ctx.organizationId, itemId]
          );
          return { row, activity: null };
        }
      });

      if (updated.activity) {
        await logCustomerActivitySafe({
          organizationId: ctx.organizationId,
          customerId: updated.row.customer_id,
          ...updated.activity,
          source: 'COMM_CENTER',
          actor,
          occurredAt: now,
        });
      }
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = await pg.query(`SELECT * FROM comm_distribution_items WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, itemId]);
        return mapItemRow(res.rows[0]);
      });
    }

    const db = getDb();
    const row = db
      .prepare(`SELECT * FROM comm_distribution_items WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, itemId) as any;
    if (!row) throw new TenantDomainError(404, 'DISTRIBUTION_ITEM_NOT_FOUND', 'Distribution item not found.');
    if (row.status === 'EXCLUDED') {
      throw new TenantDomainError(409, 'RECIPIENT_EXCLUDED', 'Excluded recipients cannot be processed.');
    }

    if (action === 'OPEN_COMPOSER') {
      const nextStatus = row.status === 'MANUALLY_CONFIRMED_SENT' ? 'MANUALLY_CONFIRMED_SENT' : 'MANUAL_COMPOSER_OPENED';
      db.prepare(
        `UPDATE comm_distribution_items SET status = ?, opened_at = COALESCE(opened_at, ?), updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(nextStatus, now, now, ctx.organizationId, itemId);
      db.prepare(`UPDATE comm_distribution_batches SET status = 'IN_PROGRESS', updated_at = ? WHERE organization_id = ? AND id = ?`).run(
        now,
        ctx.organizationId,
        row.batch_id
      );

      await logCustomerActivitySafe({
        organizationId: ctx.organizationId,
        customerId: row.customer_id,
        activityType: 'MANUAL_COMPOSER_OPENED',
        title: `Opened ${String(row.channel).replace(/_/g, ' ')} composer for review`,
        details: {
          batchId: row.batch_id,
          itemId,
          channel: row.channel,
          deliveryMode: row.delivery_mode,
          status: 'MANUAL_COMPOSER_OPENED',
        },
        source: 'COMM_CENTER',
        dedupeKey: `manual_open:${itemId}`,
        actor,
        occurredAt: now,
      });
    } else if (action === 'CONFIRM_SENT') {
      db.prepare(
        `UPDATE comm_distribution_items
         SET status = 'MANUALLY_CONFIRMED_SENT', opened_at = COALESCE(opened_at, ?), confirmed_sent_at = ?, confirmed_by = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(now, now, actor, now, ctx.organizationId, itemId);

      if (row.relationship_space_id) {
        try {
          db.prepare(`UPDATE customer_relationship_spaces SET last_shared_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
            now,
            now,
            ctx.organizationId,
            row.relationship_space_id
          );
        } catch {}
      }

      await logCustomerActivitySafe({
        organizationId: ctx.organizationId,
        customerId: row.customer_id,
        activityType: 'MANUALLY_CONFIRMED_SENT',
        title: `Employee confirmed manual ${String(row.channel).replace(/_/g, ' ')} send`,
        details: {
          batchId: row.batch_id,
          itemId,
          channel: row.channel,
          deliveryMode: row.delivery_mode,
          status: 'MANUALLY_CONFIRMED_SENT',
          note: 'Confirmed manually by employee (distinct from provider delivery receipt).',
        },
        source: 'COMM_CENTER',
        dedupeKey: `manual_sent:${itemId}`,
        actor,
        occurredAt: now,
      });

      const remaining = db
        .prepare(
          `SELECT COUNT(*) AS c FROM comm_distribution_items
           WHERE organization_id = ? AND batch_id = ? AND status IN ('ELIGIBLE', 'MANUAL_COMPOSER_OPENED')`
        )
        .get(ctx.organizationId, row.batch_id) as { c: number };
      const nextBatchStatus = Number(remaining?.c || 0) === 0 ? 'COMPLETED' : 'IN_PROGRESS';
      db.prepare(`UPDATE comm_distribution_batches SET status = ?, paused_at = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
        nextBatchStatus,
        now,
        ctx.organizationId,
        row.batch_id
      );
    } else if (action === 'SKIP') {
      db.prepare(
        `UPDATE comm_distribution_items
         SET status = 'SKIPPED', skipped_at = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(now, now, ctx.organizationId, itemId);

      await logCustomerActivitySafe({
        organizationId: ctx.organizationId,
        customerId: row.customer_id,
        activityType: 'COMM_RECIPIENT_SKIPPED',
        title: `Skipped recipient in ${String(row.channel).replace(/_/g, ' ')} distribution batch`,
        details: { batchId: row.batch_id, itemId, channel: row.channel, status: 'SKIPPED' },
        source: 'COMM_CENTER',
        dedupeKey: `manual_skip:${itemId}`,
        actor,
        occurredAt: now,
      });

      const remaining = db
        .prepare(
          `SELECT COUNT(*) AS c FROM comm_distribution_items
           WHERE organization_id = ? AND batch_id = ? AND status IN ('ELIGIBLE', 'MANUAL_COMPOSER_OPENED')`
        )
        .get(ctx.organizationId, row.batch_id) as { c: number };
      const nextBatchStatus = Number(remaining?.c || 0) === 0 ? 'COMPLETED' : 'IN_PROGRESS';
      db.prepare(`UPDATE comm_distribution_batches SET status = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
        nextBatchStatus,
        now,
        ctx.organizationId,
        row.batch_id
      );
    } else {
      db.prepare(`UPDATE comm_distribution_items SET status = 'CANCELLED', updated_at = ? WHERE organization_id = ? AND id = ?`).run(
        now,
        ctx.organizationId,
        itemId
      );
    }

    const updated = db.prepare(`SELECT * FROM comm_distribution_items WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, itemId);
    return mapItemRow(updated);
  },

  async pauseBatch(ctx: ScopeContext, batchId: string): Promise<DistributionBatchRecord> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const bRes = await pg.query(`SELECT status FROM comm_distribution_batches WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, batchId]);
        const bRow = bRes.rows[0];
        if (!bRow) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
        if (bRow.status === 'COMPLETED' || bRow.status === 'CANCELLED') {
          throw new TenantDomainError(409, 'BATCH_ALREADY_FINALIZED', `Cannot pause a ${String(bRow.status).toLowerCase()} batch.`);
        }
        await pg.query(
          `UPDATE comm_distribution_batches SET status = 'PAUSED', paused_at = $1::timestamptz, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
          [now, ctx.organizationId, batchId]
        );
      });
      const detail = await this.getBatchDetail(ctx, batchId);
      return detail!.batch;
    }
    const db = getDb();
    const bRow = db.prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, batchId) as any;
    if (!bRow) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
    if (bRow.status === 'COMPLETED' || bRow.status === 'CANCELLED') {
      throw new TenantDomainError(409, 'BATCH_ALREADY_FINALIZED', `Cannot pause a ${bRow.status.toLowerCase()} batch.`);
    }
    db.prepare(`UPDATE comm_distribution_batches SET status = 'PAUSED', paused_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
      now,
      now,
      ctx.organizationId,
      batchId
    );
    const detail = await this.getBatchDetail(ctx, batchId);
    return detail!.batch;
  },

  async resumeBatch(ctx: ScopeContext, batchId: string): Promise<DistributionBatchRecord> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const bRes = await pg.query(`SELECT status FROM comm_distribution_batches WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, batchId]);
        const bRow = bRes.rows[0];
        if (!bRow) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
        if (bRow.status === 'CANCELLED') {
          throw new TenantDomainError(409, 'BATCH_CANCELLED', 'Cancelled batches cannot be resumed.');
        }
        const remRes = await pg.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM comm_distribution_items
           WHERE organization_id = $1::uuid AND batch_id = $2 AND status IN ('ELIGIBLE', 'MANUAL_COMPOSER_OPENED')`,
          [ctx.organizationId, batchId]
        );
        const nextStatus = Number(remRes.rows[0]?.c || 0) === 0 ? 'COMPLETED' : 'IN_PROGRESS';
        await pg.query(
          `UPDATE comm_distribution_batches SET status = $1, paused_at = NULL, updated_at = $2::timestamptz WHERE organization_id = $3::uuid AND id = $4`,
          [nextStatus, now, ctx.organizationId, batchId]
        );
      });
      const detail = await this.getBatchDetail(ctx, batchId);
      return detail!.batch;
    }
    const db = getDb();
    const bRow = db.prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, batchId) as any;
    if (!bRow) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
    if (bRow.status === 'CANCELLED') {
      throw new TenantDomainError(409, 'BATCH_CANCELLED', 'Cancelled batches cannot be resumed.');
    }
    const remaining = db
      .prepare(
        `SELECT COUNT(*) AS c FROM comm_distribution_items
         WHERE organization_id = ? AND batch_id = ? AND status IN ('ELIGIBLE', 'MANUAL_COMPOSER_OPENED')`
      )
      .get(ctx.organizationId, batchId) as { c: number };
    const nextStatus = Number(remaining?.c || 0) === 0 ? 'COMPLETED' : 'IN_PROGRESS';
    db.prepare(`UPDATE comm_distribution_batches SET status = ?, paused_at = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`).run(
      nextStatus,
      now,
      ctx.organizationId,
      batchId
    );
    const detail = await this.getBatchDetail(ctx, batchId);
    return detail!.batch;
  },

  async cancelBatch(ctx: ScopeContext, batchId: string): Promise<{ cancelledCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const pendingItems = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const bRes = await pg.query(`SELECT id FROM comm_distribution_batches WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, batchId]);
        if (!bRes.rows[0]) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
        const pRes = await pg.query<{ id: string; outbox_message_id: string | null }>(
          `SELECT id, outbox_message_id FROM comm_distribution_items
           WHERE organization_id = $1::uuid AND batch_id = $2 AND status IN ('ELIGIBLE', 'QUEUED', 'MANUAL_COMPOSER_OPENED')`,
          [ctx.organizationId, batchId]
        );
        return pRes.rows;
      });
      let cancelledCount = 0;
      for (const item of pendingItems) {
        if (item.outbox_message_id) {
          try {
            await universalCommEngine.cancelMessage(ctx, item.outbox_message_id);
          } catch {
            continue;
          }
        }
        await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          await pg.query(
            `UPDATE comm_distribution_items SET status = 'CANCELLED', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
            [now, ctx.organizationId, item.id]
          );
        });
        cancelledCount++;
      }
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        await pg.query(
          `UPDATE comm_distribution_batches SET status = 'CANCELLED', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
          [now, ctx.organizationId, batchId]
        );
      });
      return { cancelledCount };
    }
    const db = getDb();
    const bRow = db.prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, batchId);
    if (!bRow) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
    const pendingItems = db
      .prepare(
        `SELECT id, outbox_message_id FROM comm_distribution_items
         WHERE organization_id = ? AND batch_id = ? AND status IN ('ELIGIBLE', 'QUEUED', 'MANUAL_COMPOSER_OPENED')`
      )
      .all(ctx.organizationId, batchId) as Array<{ id: string; outbox_message_id: string | null }>;

    let cancelledCount = 0;
    for (const item of pendingItems) {
      if (item.outbox_message_id) {
        try {
          await universalCommEngine.cancelMessage(ctx, item.outbox_message_id);
        } catch {
          continue; // Already dispatched — preserve historical status
        }
      }
      db.prepare(`UPDATE comm_distribution_items SET status = 'CANCELLED', updated_at = ? WHERE organization_id = ? AND id = ?`).run(
        now,
        ctx.organizationId,
        item.id
      );
      cancelledCount++;
    }
    db.prepare(`UPDATE comm_distribution_batches SET status = 'CANCELLED', updated_at = ? WHERE organization_id = ? AND id = ?`).run(
      now,
      ctx.organizationId,
      batchId
    );
    return { cancelledCount };
  },

  async listBatches(ctx: ScopeContext, limit = 30): Promise<DistributionBatchRecord[]> {
    assertStaffContext(ctx);
    const bounded = Math.max(1, Math.min(100, limit));
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = await pg.query(
          `SELECT * FROM comm_distribution_batches WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT $2`,
          [ctx.organizationId, bounded]
        );
        const out: DistributionBatchRecord[] = [];
        for (const r of res.rows) {
          const cntRes = await pg.query<{ status: string; c: number }>(
            `SELECT status, COUNT(*)::int AS c FROM comm_distribution_items WHERE organization_id = $1::uuid AND batch_id = $2 GROUP BY status`,
            [ctx.organizationId, r.id]
          );
          const breakdown: Record<string, number> = {};
          for (const c of cntRes.rows) breakdown[c.status] = Number(c.c || 0);
          out.push(mapBatchRow(r, breakdown));
        }
        return out;
      });
    }
    const db = getDb();
    const rows = db
      .prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(ctx.organizationId, bounded) as any[];
    return rows.map(r => {
      const counts = db
        .prepare(`SELECT status, COUNT(*) AS c FROM comm_distribution_items WHERE organization_id = ? AND batch_id = ? GROUP BY status`)
        .all(ctx.organizationId, r.id) as Array<{ status: string; c: number }>;
      const breakdown: Record<string, number> = {};
      for (const c of counts) breakdown[c.status] = Number(c.c || 0);
      return mapBatchRow(r, breakdown);
    });
  },

  async getBatchDetail(ctx: ScopeContext, batchId: string): Promise<{ batch: DistributionBatchRecord; items: DistributionItemRecord[] } | null> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const bRes = await pg.query(`SELECT * FROM comm_distribution_batches WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, batchId]);
        if (!bRes.rows[0]) return null;
        const iRes = await pg.query(
          `SELECT * FROM comm_distribution_items WHERE organization_id = $1::uuid AND batch_id = $2 ORDER BY created_at ASC`,
          [ctx.organizationId, batchId]
        );
        const breakdown: Record<string, number> = {};
        for (const r of iRes.rows) breakdown[r.status] = (breakdown[r.status] || 0) + 1;
        return {
          batch: mapBatchRow(bRes.rows[0], breakdown),
          items: iRes.rows.map(mapItemRow),
        };
      });
    }
    const db = getDb();
    const bRow = db.prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, batchId);
    if (!bRow) return null;
    const iRows = db
      .prepare(`SELECT * FROM comm_distribution_items WHERE organization_id = ? AND batch_id = ? ORDER BY created_at ASC`)
      .all(ctx.organizationId, batchId) as any[];
    const breakdown: Record<string, number> = {};
    for (const r of iRows) breakdown[r.status] = (breakdown[r.status] || 0) + 1;
    return {
      batch: mapBatchRow(bRow, breakdown),
      items: iRows.map(mapItemRow),
    };
  },

  /**
   * Unified per-customer communication history for Customer 360.
   * Consolidates distribution items (manual + automated) and direct outbox messages with exact status distinctions.
   */
  async getCustomerCommunicationHistory(ctx: ScopeContext, customerId: string) {
    assertStaffContext(ctx);
    let distRows: any[] = [];
    let outboxRows: any[] = [];
    if (isPostgresEnabled()) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const dRes = await pg.query(
          `SELECT i.*, b.name AS batch_name, b.purpose AS batch_purpose
           FROM comm_distribution_items i
           JOIN comm_distribution_batches b ON b.id = i.batch_id AND b.organization_id = i.organization_id
           WHERE i.organization_id = $1::uuid AND i.customer_id = $2
           ORDER BY i.updated_at DESC LIMIT 50`,
          [ctx.organizationId, customerId]
        );
        const oRes = await pg.query(
          `SELECT * FROM comm_outbox_messages
           WHERE organization_id = $1::uuid AND customer_id = $2
           ORDER BY updated_at DESC LIMIT 50`,
          [ctx.organizationId, customerId]
        );
        distRows = dRes.rows;
        outboxRows = oRes.rows;
      });
    } else {
      const db = getDb();
      distRows = db
        .prepare(
          `SELECT i.*, b.name AS batch_name, b.purpose AS batch_purpose
           FROM comm_distribution_items i
           JOIN comm_distribution_batches b ON b.id = i.batch_id AND b.organization_id = i.organization_id
           WHERE i.organization_id = ? AND i.customer_id = ?
           ORDER BY i.updated_at DESC LIMIT 50`
        )
        .all(ctx.organizationId, customerId) as any[];
      outboxRows = db
        .prepare(
          `SELECT * FROM comm_outbox_messages
           WHERE organization_id = ? AND customer_id = ?
           ORDER BY updated_at DESC LIMIT 50`
        )
        .all(ctx.organizationId, customerId) as any[];
    }

    const linkedOutboxIds = new Set(distRows.map(r => r.outbox_message_id).filter(Boolean));
    const entries: Array<{
      id: string;
      source: 'DISTRIBUTION' | 'OUTBOX';
      channel: string;
      deliveryMode: string;
      title: string;
      recipientAddress: string | null;
      status: string;
      providerMessageId: string | null;
      errorMessage: string | null;
      timestamp: string;
      batchId?: string | null;
    }> = [];

    for (const d of distRows) {
      entries.push({
        id: String(d.id),
        source: 'DISTRIBUTION',
        channel: String(d.channel),
        deliveryMode: String(d.delivery_mode),
        title: String(d.batch_name || d.rendered_subject || 'Relationship Communication'),
        recipientAddress: d.recipient_address ?? null,
        status: String(d.status),
        providerMessageId: d.provider_message_id ?? null,
        errorMessage: d.error_message || d.exclusion_reason || null,
        timestamp: String(d.delivered_at || d.confirmed_sent_at || d.opened_at || d.updated_at || d.created_at),
        batchId: String(d.batch_id),
      });
    }

    for (const o of outboxRows) {
      if (linkedOutboxIds.has(o.id)) continue;
      entries.push({
        id: String(o.id),
        source: 'OUTBOX',
        channel: String(o.channel),
        deliveryMode: 'AUTOMATED_PROVIDER',
        title: String(o.subject || `${o.channel} Message`),
        recipientAddress: o.recipient_address ?? null,
        status: o.status === 'SENT' ? 'PROVIDER_ACCEPTED' : String(o.status),
        providerMessageId: o.provider_message_id ?? null,
        errorMessage: o.error_message ?? null,
        timestamp: String(o.delivered_at || o.sent_at || o.updated_at || o.created_at),
        batchId: null,
      });
    }

    entries.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
    return entries.slice(0, 60);
  },

  async logRelationshipUrlCopied(ctx: ScopeContext, customerId: string) {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';
    await logCustomerActivitySafe({
      organizationId: ctx.organizationId,
      customerId,
      activityType: 'RELATIONSHIP_URL_COPIED',
      title: 'Employee copied personal Relationship Space URL',
      details: { action: 'COPY_URL' },
      source: 'CRM_360',
      dedupeKey: `url_copy:${customerId}:${now.slice(0, 16)}`,
      actor,
      occurredAt: now,
    });
    return { logged: true, timestamp: now };
  },
};
