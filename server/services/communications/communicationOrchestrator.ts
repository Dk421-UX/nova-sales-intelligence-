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
import { isLocalhostOrigin as isLocalhostOriginCanonical, validatePublicOrigin } from '../relationship/publicUrlPolicy.ts';
import {
  buildCanonicalShareCode,
  hashRelationshipToken,
  relationshipSpaceService,
} from '../relationship/relationshipSpaceService.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';
import { resolveWhatsAppProviderStatus } from './providers/whatsappProviders.ts';
import {
  checkOpenWAGatewayHealth,
  getOpenWACircuitState,
  getOpenWASessionStatus,
  OPENWA_DEFAULT_RATE_LIMIT_PER_MIN,
  OPENWA_EXPERIMENTAL_DISCLAIMER,
  OPENWA_LICENSE,
  OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN,
  OPENWA_PINNED_IMAGE,
  OPENWA_PINNED_VERSION,
} from './providers/openwaGatewayService.ts';
import { resolveDistributionLifecycleState } from '../connect/businessUpdateService.ts';
import {
  assertValidTemplateContent,
  escapeCsvFormulaCell,
  renderStrictTemplateText,
} from './templateRegistry.ts';
import { UniversalCommChannel, universalCommEngine } from './universalCommEngine.ts';

export type CommCenterChannel = 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'WHATSAPP_OPENWA' | 'SMS' | 'EMAIL';
export type CommDeliveryMode = 'MANUAL_ASSISTED' | 'AUTOMATED_PROVIDER';
export type CommDistributionPurpose = 'RELATIONSHIP_URL_SHARE' | 'PROJECT_UPDATE' | 'FOLLOWUP' | 'GENERAL' | 'CAMPAIGN';
export type WhatsAppCampaignType =
  | 'PROJECT_UPDATE'
  | 'BOOKING_UPDATE'
  | 'CUSTOMER_NOTIFICATION'
  | 'TRANSACTIONAL'
  | 'APPROVED_MARKETING';

export type DistributionItemStatus =
  | 'ELIGIBLE'
  | 'EXCLUDED'
  | 'QUEUED'
  | 'PROCESSING'
  | 'RETRYING'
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
  queued: number;
  processing: number;
  retrying: number;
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
  batchSize: number;
  concurrency: number;
  currentBatch: number;
  totalBatches: number;
  completionPercent: number;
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
  batchSize: number;
  concurrency: number;
  providerMode: string;
  materializationStatus: string;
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
  if (channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_OPENWA') return 'AUTOMATED_PROVIDER';
  return requested === 'MANUAL_ASSISTED' ? 'MANUAL_ASSISTED' : 'AUTOMATED_PROVIDER';
}

function toUniversalCommChannel(channel: CommCenterChannel): UniversalCommChannel {
  if (channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_OPENWA' || channel === 'WHATSAPP_MESSENGER') return 'WHATSAPP';
  if (channel === 'SMS') return 'SMS';
  return 'EMAIL';
}

function preferredProviderNameForChannel(channel: CommCenterChannel): 'meta_whatsapp' | 'openwa_gateway' | null {
  if (channel === 'WHATSAPP_OPENWA') return 'openwa_gateway';
  if (channel === 'WHATSAPP_CLOUD_API') return 'meta_whatsapp';
  return null;
}

function consentChannelAliases(channel: CommCenterChannel): string[] {
  if (channel === 'WHATSAPP_MESSENGER' || channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_OPENWA') {
    return ['WHATSAPP', 'WHATSAPP_OFFICIAL', 'WHATSAPP_OPENWA'];
  }
  if (channel === 'SMS') return ['SMS', 'SMS_DLT'];
  return ['EMAIL', 'EMAIL_SMTP'];
}

async function resolveTargetCustomersPg(
  db: DbExecutor,
  organizationId: string,
  input: {
    customerIds?: string[];
    excludeCustomerIds?: string[];
    segmentId?: string | null;
    audienceRule?: string | null;
    targetProjectId?: string | null;
    targetBookingId?: string | null;
    targetLocation?: string | null;
  }
): Promise<Array<{ id: string; customer_name: string; city: string | null }>> {
  const excludedSet = new Set(
    (input.excludeCustomerIds || []).map(s => String(s || '').trim()).filter(Boolean)
  );
  const filterExcluded = (rows: Array<{ id: string; customer_name: string; city: string | null }>) =>
    excludedSet.size > 0 ? rows.filter(r => !excludedSet.has(r.id)) : rows;

  const dedupedIds = Array.isArray(input.customerIds)
    ? Array.from(new Set(input.customerIds.map(s => String(s || '').trim()).filter(Boolean))).filter(id => !excludedSet.has(id))
    : [];

  if (dedupedIds.length > 0) {
    const foundMap = new Map<string, { id: string; customer_name: string; city: string | null }>();
    for (let i = 0; i < dedupedIds.length; i += 500) {
      const slice = dedupedIds.slice(i, i + 500);
      const res = await db.query<{ id: string; customer_name: string; city: string | null }>(
        `SELECT id, customer_name, city FROM customers
         WHERE organization_id = $1::uuid AND id = ANY($2::text[])
           AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
         ORDER BY customer_name ASC`,
        [organizationId, slice]
      );
      for (const r of res.rows) foundMap.set(r.id, r);
    }
    return dedupedIds.map(id => foundMap.get(id) || { id, customer_name: 'Unknown Customer', city: null });
  }

  if (input.targetBookingId && String(input.targetBookingId).trim()) {
    const bId = String(input.targetBookingId).trim();
    const res = await db.query<{ id: string; customer_name: string; city: string | null }>(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       JOIN customer_purchases cp ON cp.organization_id = c.organization_id AND cp.customer_id = c.id
       WHERE c.organization_id = $1::uuid
         AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         AND (cp.id = $2 OR LOWER(COALESCE(cp.unit_number_raw, '')) = LOWER($2))
       ORDER BY c.customer_name ASC LIMIT 10000`,
      [organizationId, bId]
    );
    return filterExcluded(res.rows);
  }

  if (input.segmentId) {
    try {
      const segRes = await db.query(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customer_segment_members m
         JOIN customers c ON c.id = m.customer_id AND c.organization_id = m.organization_id
         WHERE m.organization_id = $1::uuid AND m.segment_id = $2
           AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         ORDER BY c.customer_name ASC LIMIT 10000`,
        [organizationId, input.segmentId]
      );
      if (segRes.rows.length > 0) return filterExcluded(segRes.rows);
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
       ORDER BY c.customer_name ASC LIMIT 10000`,
      [organizationId, pid, like]
    );
    return filterExcluded(res.rows);
  }

  if (rule === 'EXISTING_BUYERS') {
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
       ORDER BY c.customer_name ASC LIMIT 10000`,
      [organizationId]
    );
    return filterExcluded(res.rows);
  }

  if (rule === 'OVERDUE_FOLLOWUPS') {
    const res = await db.query(
      `SELECT DISTINCT c.id, c.customer_name, c.city
       FROM customers c
       JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
       WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
         AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < $2::timestamptz
       ORDER BY c.customer_name ASC LIMIT 10000`,
      [organizationId, nowIso]
    );
    return filterExcluded(res.rows);
  }

  if (rule === 'LOCATION' && input.targetLocation?.trim()) {
    const res = await db.query(
      `SELECT id, customer_name, city FROM customers
       WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
         AND LOWER(COALESCE(city, '')) LIKE LOWER($2)
       ORDER BY customer_name ASC LIMIT 10000`,
      [organizationId, `%${input.targetLocation.trim()}%`]
    );
    return filterExcluded(res.rows);
  }

  const res = await db.query(
    `SELECT id, customer_name, city FROM customers
     WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
     ORDER BY customer_name ASC LIMIT 10000`,
    [organizationId]
  );
  return filterExcluded(res.rows);
}

function resolveTargetCustomers(
  organizationId: string,
  input: {
    customerIds?: string[];
    excludeCustomerIds?: string[];
    segmentId?: string | null;
    audienceRule?: string | null;
    targetProjectId?: string | null;
    targetBookingId?: string | null;
    targetLocation?: string | null;
  }
): Array<{ id: string; customer_name: string; city: string | null }> {
  const db = getDb();
  const excludedSet = new Set(
    (input.excludeCustomerIds || []).map(s => String(s || '').trim()).filter(Boolean)
  );
  const filterExcluded = (rows: Array<{ id: string; customer_name: string; city: string | null }>) =>
    excludedSet.size > 0 ? rows.filter(r => !excludedSet.has(r.id)) : rows;

  const dedupedIds = Array.isArray(input.customerIds)
    ? Array.from(new Set(input.customerIds.map(s => String(s || '').trim()).filter(Boolean))).filter(id => !excludedSet.has(id))
    : [];

  if (dedupedIds.length > 0) {
    const foundMap = new Map<string, { id: string; customer_name: string; city: string | null }>();
    for (let i = 0; i < dedupedIds.length; i += 400) {
      const slice = dedupedIds.slice(i, i + 400);
      const placeholders = slice.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT id, customer_name, city FROM customers
           WHERE organization_id = ? AND id IN (${placeholders}) AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
           ORDER BY customer_name ASC`
        )
        .all(organizationId, ...slice) as Array<{ id: string; customer_name: string; city: string | null }>;
      for (const r of rows) foundMap.set(r.id, r);
    }
    // Preserve missing/deleted/cross-tenant customerIds as explicit sentinel entries so validation never silently drops them
    return dedupedIds.map(id => foundMap.get(id) || { id, customer_name: 'Unknown Customer', city: null });
  }

  if (input.targetBookingId && String(input.targetBookingId).trim()) {
    const bId = String(input.targetBookingId).trim();
    const rows = db
      .prepare(
        `SELECT DISTINCT c.id, c.customer_name, c.city
         FROM customers c
         JOIN customer_purchases cp ON cp.organization_id = c.organization_id AND cp.customer_id = c.id
         WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           AND (cp.id = ? OR LOWER(COALESCE(cp.unit_number_raw, '')) = LOWER(?))
         ORDER BY c.customer_name ASC LIMIT 10000`
      )
      .all(organizationId, bId, bId) as any[];
    return filterExcluded(rows);
  }

  if (input.segmentId) {
    try {
      const segRows = db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customer_segment_members m
           JOIN customers c ON c.id = m.customer_id AND c.organization_id = m.organization_id
           WHERE m.organization_id = ? AND m.segment_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           ORDER BY c.customer_name ASC LIMIT 10000`
        )
        .all(organizationId, input.segmentId) as any[];
      if (segRows.length > 0) return filterExcluded(segRows);
    } catch {}
  }

  const rule = String(input.audienceRule || 'ALL_ELIGIBLE').toUpperCase();
  const nowIso = new Date().toISOString();

  if (rule === 'PROJECT_INTEREST') {
    const pid = String(input.targetProjectId || '').trim();
    const pr = pid ? (db.prepare(`SELECT name FROM projects WHERE organization_id = ? AND id = ?`).get(organizationId, pid) as any) : null;
    const pname = pr?.name || pid;
    return filterExcluded(
      db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
             AND (
               EXISTS (SELECT 1 FROM customer_purchases cp WHERE cp.organization_id = c.organization_id AND cp.customer_id = c.id AND (? = '' OR cp.project_id = ? OR LOWER(COALESCE(cp.project_name_raw,'')) LIKE LOWER(?)))
               OR EXISTS (SELECT 1 FROM matching_recommendation_feedback mf WHERE mf.organization_id = c.organization_id AND mf.customer_id = c.id AND mf.feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED'))
               OR EXISTS (SELECT 1 FROM customer_preferences pf WHERE pf.organization_id = c.organization_id AND pf.customer_id = c.id AND (? = '' OR LOWER(COALESCE(pf.notes,'')) LIKE LOWER(?)))
             )
           ORDER BY c.customer_name ASC LIMIT 10000`
        )
        .all(organizationId, pid, pid, `%${pname}%`, pid, `%${pname}%`) as any[]
    );
  }

  if (rule === 'EXISTING_BUYERS') {
    return filterExcluded(
      db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_purchases p ON p.organization_id = c.organization_id AND p.customer_id = c.id
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
           ORDER BY c.customer_name ASC LIMIT 10000`
        )
        .all(organizationId) as any[]
    );
  }

  if (rule === 'OVERDUE_FOLLOWUPS') {
    return filterExcluded(
      db
        .prepare(
          `SELECT DISTINCT c.id, c.customer_name, c.city
           FROM customers c
           JOIN customer_followups f ON f.organization_id = c.organization_id AND f.customer_id = c.id
           WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND c.deleted_at IS NULL
             AND UPPER(f.status) IN ('OPEN', 'PENDING') AND f.due_at < ?
           ORDER BY c.customer_name ASC LIMIT 10000`
        )
        .all(organizationId, nowIso) as any[]
    );
  }

  if (rule === 'LOCATION' && input.targetLocation?.trim()) {
    return filterExcluded(
      db
        .prepare(
          `SELECT id, customer_name, city FROM customers
           WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
             AND LOWER(COALESCE(city, '')) LIKE LOWER(?)
           ORDER BY customer_name ASC LIMIT 10000`
        )
        .all(organizationId, `%${input.targetLocation.trim()}%`) as any[]
    );
  }

  return filterExcluded(
    db
      .prepare(
        `SELECT id, customer_name, city FROM customers
         WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL
         ORDER BY customer_name ASC LIMIT 10000`
      )
      .all(organizationId) as any[]
  );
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
  const queued = Number(b.QUEUED || 0);
  const processing = Number(b.PROCESSING || 0);
  const retrying = Number(b.RETRYING || 0);
  const ready = Number(b.ELIGIBLE || 0);
  const terminalDone = manuallyConfirmed + providerAccepted + delivered + read + failed + suppressed + skipped + cancelled;
  const processed = composerOpened + terminalDone + queued + processing + retrying;
  const remaining = ready + composerOpened + queued + processing + retrying;
  const eligible = Number(r.eligible_count || 0);
  const batchSize = Math.max(25, Math.min(250, Number(r.batch_size || 100) || 100));
  const concurrency = Math.max(1, Math.min(10, Number(r.concurrency || 4) || 4));
  const totalBatches = eligible > 0 ? Math.max(1, Math.ceil(eligible / batchSize)) : 0;
  const currentBatch = eligible > 0 ? Math.min(totalBatches, Math.max(1, Math.ceil((terminalDone + 1) / batchSize))) : 0;
  const completionPercent = eligible > 0 ? Math.min(100, Math.round((terminalDone / eligible) * 100)) : 100;
  return {
    totalRecipients: Number(r.total_recipients || 0),
    eligible,
    excluded: Number(r.excluded_count || 0),
    queued,
    processing,
    retrying,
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
    batchSize,
    concurrency,
    currentBatch,
    totalBatches,
    completionPercent,
  };
}

function mapBatchRow(r: any, statusBreakdown: Record<string, number> = {}): DistributionBatchRecord {
  const deliveryMode = r.delivery_mode as CommDeliveryMode;
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    name: String(r.name),
    purpose: r.purpose as CommDistributionPurpose,
    channel: r.channel as CommCenterChannel,
    deliveryMode,
    subjectTemplate: r.subject_template ?? null,
    bodyTemplate: String(r.body_template),
    templateId: r.template_id ?? null,
    targetProjectId: r.target_project_id ?? null,
    segmentId: r.segment_id ?? null,
    status: String(r.status),
    totalRecipients: Number(r.total_recipients || 0),
    eligibleCount: Number(r.eligible_count || 0),
    excludedCount: Number(r.excluded_count || 0),
    batchSize: Math.max(25, Math.min(250, Number(r.batch_size || 100) || 100)),
    concurrency: Math.max(1, Math.min(10, Number(r.concurrency || 4) || 4)),
    providerMode: String(r.provider_mode || (deliveryMode === 'AUTOMATED_PROVIDER' ? 'OFFICIAL_CLOUD_API' : 'MANUAL_DELIVERY')),
    materializationStatus: String(r.materialization_status || 'COMPLETED'),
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
      excludeCustomerIds?: string[];
      segmentId?: string | null;
      audienceRule?: string | null;
      targetProjectId?: string | null;
      targetBookingId?: string | null;
      targetLocation?: string | null;
      publicBaseUrlOverride?: string | null;
      requirePublicUrl?: boolean;
      previewLimit?: number;
    }
  ): Promise<{
    channel: CommCenterChannel;
    deliveryMode: CommDeliveryMode;
    providerMode: string;
    publicUrlConfigured: boolean;
    publicUrlWarning: string | null;
    totalRequested: number;
    eligibleCount: number;
    excludedCount: number;
    exclusionSummary: PreviewExclusionSummary;
    duplicateRecipientWarnings: DuplicateRecipientWarning[];
    recipients: ValidatedRecipientPreview[];
    recipientsTruncated: boolean;
    urlIsolationVerified: boolean;
  }> {
    assertStaffContext(ctx);
    assertValidTemplateContent({
      subject: input.subjectTemplate ?? null,
      body: input.bodyTemplate,
    });
    const usePg = isPostgresEnabled();
    const db = usePg ? null : getDb();
    const deliveryMode = defaultDeliveryModeForChannel(input.channel, input.deliveryMode);
    const purpose: CommDistributionPurpose = input.purpose || 'RELATIONSHIP_URL_SHARE';
    const { origin, warning: publicUrlWarning } = resolvePublicOrigin(input.publicBaseUrlOverride);
    const bodyNeedsUrl =
      /\{\{\s*(?:relationship_space_url|customer_portal_url)\s*\}\}/i.test(input.bodyTemplate) ||
      purpose === 'RELATIONSHIP_URL_SHARE';
    const requirePublicUrl = input.requirePublicUrl !== false;

    const aliases = consentChannelAliases(input.channel);
    const isEmail = input.channel === 'EMAIL';

    const waStatus =
      input.channel === 'WHATSAPP_CLOUD_API' || input.channel === 'WHATSAPP_OPENWA' || input.channel === 'WHATSAPP_MESSENGER'
        ? await resolveWhatsAppProviderStatus(ctx).catch(() => null)
        : null;
    const providerMode =
      deliveryMode === 'MANUAL_ASSISTED'
        ? 'MANUAL_DELIVERY'
        : input.channel === 'WHATSAPP_OPENWA'
          ? 'OPENWA_GATEWAY'
          : input.channel === 'WHATSAPP_CLOUD_API'
            ? waStatus?.providerMode === 'APPROVED_BSP' ? 'APPROVED_BSP' : 'OFFICIAL_CLOUD_API'
            : waStatus?.providerMode || 'OFFICIAL_CLOUD_API';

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
          let tpl: { approval_status?: string; template_scope?: string; provider_template_name?: string | null; channel_type?: string } | undefined;
          try {
            await pg.query(`SAVEPOINT sp_tpl_chk_p6`);
            const tRes = await pg.query<any>(
              `SELECT approval_status, template_scope, provider_template_name, channel_type FROM comm_templates WHERE organization_id = $1::uuid AND id = $2`,
              [ctx.organizationId, input.templateId]
            );
            tpl = tRes.rows[0];
            await pg.query(`RELEASE SAVEPOINT sp_tpl_chk_p6`);
          } catch (err: any) {
            if (err?.code !== '42703') throw err;
            await pg.query(`ROLLBACK TO SAVEPOINT sp_tpl_chk_p6`);
            const tRes = await pg.query<any>(
              `SELECT approval_status, provider_template_name, channel_type FROM comm_templates WHERE organization_id = $1::uuid AND id = $2`,
              [ctx.organizationId, input.templateId]
            );
            tpl = tRes.rows[0];
          }
          if (!tpl) {
            templateUnapprovedReason = 'Selected WhatsApp template was not found in this organization.';
          } else if (String(tpl.approval_status || '').toUpperCase() !== 'APPROVED') {
            templateUnapprovedReason =
              String(tpl.template_scope || '').toUpperCase() === 'INTERNAL_CRM'
                ? `Internal CRM template is '${tpl.approval_status || 'DRAFT'}' and must be an APPROVED WhatsApp provider template before automated sending.`
                : `WhatsApp template is '${tpl.approval_status || 'DRAFT'}' and must be APPROVED before automated sending.`;
          } else if (String(tpl.channel_type || 'WHATSAPP_OFFICIAL').toUpperCase() !== 'WHATSAPP_OFFICIAL') {
            templateUnapprovedReason = 'Selected template is an internal CRM/non-WhatsApp template and cannot be dispatched via WhatsApp Cloud API.';
          } else if (String(tpl.template_scope || '').toUpperCase() === 'WHATSAPP_PROVIDER_TEMPLATE' && !String(tpl.provider_template_name || '').trim()) {
            templateUnapprovedReason = 'Approved WhatsApp provider template is missing a verified Meta/BSP provider_template_name.';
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
        let tpl: { approval_status?: string; template_scope?: string; provider_template_name?: string | null; channel_type?: string } | undefined;
        try {
          tpl = db!
            .prepare(`SELECT approval_status, template_scope, provider_template_name, channel_type FROM comm_templates WHERE organization_id = ? AND id = ?`)
            .get(ctx.organizationId, input.templateId) as any;
        } catch {
          tpl = db!
            .prepare(`SELECT approval_status, provider_template_name, channel_type FROM comm_templates WHERE organization_id = ? AND id = ?`)
            .get(ctx.organizationId, input.templateId) as any;
        }
        if (!tpl) {
          templateUnapprovedReason = 'Selected WhatsApp template was not found in this organization.';
        } else if (String(tpl.approval_status || '').toUpperCase() !== 'APPROVED') {
          templateUnapprovedReason =
            String(tpl.template_scope || '').toUpperCase() === 'INTERNAL_CRM'
              ? `Internal CRM template is '${tpl.approval_status || 'DRAFT'}' and must be an APPROVED WhatsApp provider template before automated sending.`
              : `WhatsApp template is '${tpl.approval_status || 'DRAFT'}' and must be APPROVED before automated sending.`;
        } else if (String(tpl.channel_type || 'WHATSAPP_OFFICIAL').toUpperCase() !== 'WHATSAPP_OFFICIAL') {
          templateUnapprovedReason = 'Selected template is an internal CRM/non-WhatsApp template and cannot be dispatched via WhatsApp Cloud API.';
        } else if (String(tpl.template_scope || '').toUpperCase() === 'WHATSAPP_PROVIDER_TEMPLATE' && !String(tpl.provider_template_name || '').trim()) {
          templateUnapprovedReason = 'Approved WhatsApp provider template is missing a verified Meta/BSP provider_template_name.';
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
    const contactTypes = isEmail ? ['EMAIL', 'ALTERNATE_EMAIL'] : ['PHONE', 'ALTERNATE_PHONE'];

    // High-volume O(N/200) chunked batch loading — eliminates 4*N sequential DB queries for 2,000-10,000 recipients
    const CHUNK_SIZE = 200;
    for (let offset = 0; offset < candidates.length; offset += CHUNK_SIZE) {
      const slice = candidates.slice(offset, offset + CHUNK_SIZE);
      const sliceIds = slice.map(c => c.id);
      const custById = new Map<string, { id: string; customer_name: string; city: string | null; customer_status?: string; deleted_at?: string | null }>();
      const contactByCust = new Map<string, string>();
      const consentByCust = new Map<string, string>();
      const purchByCust = new Map<string, any>();
      const existingSpaceByCust = new Map<string, { id: string; shortCode: string }>();

      if (usePg) {
        await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
          const [cRes, ctRes, csRes, pRes, spRes] = await Promise.all([
            pg.query<any>(
              `SELECT id, customer_name, city, customer_status, deleted_at FROM customers
               WHERE organization_id = $1::uuid AND id = ANY($2::text[])`,
              [ctx.organizationId, sliceIds]
            ),
            pg.query<{ customer_id: string; val: string }>(
              `SELECT DISTINCT ON (customer_id) customer_id, COALESCE(normalized_value, raw_value) AS val
               FROM customer_contacts
               WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) AND contact_type = ANY($3::text[])
               ORDER BY customer_id, is_primary DESC, created_at ASC`,
              [ctx.organizationId, sliceIds, contactTypes]
            ),
            pg.query<{ customer_id: string; consent_status: string }>(
              `SELECT DISTINCT ON (customer_id) customer_id, consent_status
               FROM customer_comm_consents
               WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[]) AND channel_type = ANY($3::text[])
               ORDER BY customer_id, updated_at DESC`,
              [ctx.organizationId, sliceIds, aliases]
            ),
            pg.query<any>(
              `SELECT DISTINCT ON (customer_id) customer_id, project_name_raw, property_number_raw, purchase_reference
               FROM customer_purchases
               WHERE organization_id = $1::uuid AND customer_id = ANY($2::text[])
               ORDER BY customer_id, COALESCE(purchase_date::timestamptz, created_at) DESC`,
              [ctx.organizationId, sliceIds]
            ),
            pg.query<{ id: string; customer_id: string; active_token_version: number; token_hash: string }>(
              `SELECT s.id, s.customer_id, s.active_token_version, t.token_hash
                 FROM customer_relationship_spaces s
                 JOIN relationship_space_tokens t
                   ON t.organization_id = s.organization_id
                  AND t.relationship_space_id = s.id
                  AND t.status = 'ACTIVE'
                WHERE s.organization_id = $1::uuid AND s.customer_id = ANY($2::text[]) AND s.status = 'ACTIVE'`,
              [ctx.organizationId, sliceIds]
            ),
          ]);
          for (const r of cRes.rows) custById.set(String(r.id), r);
          for (const r of ctRes.rows) if (r.val) contactByCust.set(String(r.customer_id), String(r.val));
          for (const r of csRes.rows) if (r.consent_status) consentByCust.set(String(r.customer_id), String(r.consent_status));
          for (const r of pRes.rows) purchByCust.set(String(r.customer_id), r);
          for (const r of spRes.rows) {
            const code = buildCanonicalShareCode(ctx.organizationId, String(r.id), Number(r.active_token_version || 1));
            if (r.token_hash === hashRelationshipToken(code)) {
              existingSpaceByCust.set(String(r.customer_id), { id: String(r.id), shortCode: code });
            }
          }
        });
      } else {
        const ph = sliceIds.map(() => '?').join(',');
        const cRows = db!
          .prepare(`SELECT id, customer_name, city, customer_status, deleted_at FROM customers WHERE organization_id = ? AND id IN (${ph})`)
          .all(ctx.organizationId, ...sliceIds) as any[];
        for (const r of cRows) custById.set(String(r.id), r);

        const ctRows = db!
          .prepare(
            `SELECT customer_id, COALESCE(normalized_value, raw_value) AS val FROM customer_contacts
             WHERE organization_id = ? AND customer_id IN (${ph}) AND contact_type IN (${contactTypes.map(() => '?').join(',')})
             ORDER BY is_primary DESC, created_at ASC`
          )
          .all(ctx.organizationId, ...sliceIds, ...contactTypes) as Array<{ customer_id: string; val?: string }>;
        for (const r of ctRows) {
          if (r.val && !contactByCust.has(String(r.customer_id))) contactByCust.set(String(r.customer_id), String(r.val));
        }

        const csRows = db!
          .prepare(
            `SELECT customer_id, consent_status FROM customer_comm_consents
             WHERE organization_id = ? AND customer_id IN (${ph}) AND channel_type IN (${aliases.map(() => '?').join(',')})
             ORDER BY updated_at DESC`
          )
          .all(ctx.organizationId, ...sliceIds, ...aliases) as Array<{ customer_id: string; consent_status?: string }>;
        for (const r of csRows) {
          if (r.consent_status && !consentByCust.has(String(r.customer_id))) consentByCust.set(String(r.customer_id), String(r.consent_status));
        }

        const pRows = db!
          .prepare(
            `SELECT customer_id, project_name_raw, property_number_raw, purchase_reference FROM customer_purchases
             WHERE organization_id = ? AND customer_id IN (${ph})
             ORDER BY COALESCE(purchase_date, created_at) DESC`
          )
          .all(ctx.organizationId, ...sliceIds) as any[];
        for (const r of pRows) {
          if (!purchByCust.has(String(r.customer_id))) purchByCust.set(String(r.customer_id), r);
        }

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
            .all(ctx.organizationId, ...sliceIds) as Array<{ id: string; customer_id: string; active_token_version: number; token_hash: string }>;
          for (const r of spRows) {
            const code = buildCanonicalShareCode(ctx.organizationId, String(r.id), Number(r.active_token_version || 1));
            if (r.token_hash === hashRelationshipToken(code)) {
              existingSpaceByCust.set(String(r.customer_id), { id: String(r.id), shortCode: code });
            }
          }
        } catch {}
      }

      for (const c of slice) {
        const custCheck = custById.get(c.id);
        const contactVal = contactByCust.get(c.id);
        const consentStatus = consentByCust.get(c.id);
        const purch = purchByCust.get(c.id) || null;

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

        // 3. Resolve Permanent Relationship Space URL (reuses preloaded active space or creates once, NEVER rotates on resend!)
        let spaceId: string | null = null;
        let spacePath: string | null = null;
        let spaceUrl: string | null = null;

        if (!exclusionReason) {
          try {
            const preloaded = existingSpaceByCust.get(custCheck.id);
            if (preloaded) {
              spaceId = preloaded.id;
              spacePath = `/r/${preloaded.shortCode}`;
            } else {
              const linkRes = await relationshipSpaceService.issueShortShareLink(ctx, {
                customerId: custCheck.id,
                rotateIfExists: false,
              });
              spaceId = linkRes.space.id;
              spacePath = linkRes.shortRelationshipPath;
            }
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

        // Invariant: customer portal URL must NEVER be a wa.me link
        if (!exclusionReason && spaceUrl && /(?:^https?:\/\/)?wa\.me\//i.test(spaceUrl)) {
          throw new TenantDomainError(500, 'INVALID_PORTAL_URL', 'Refused distribution: portal URL cannot point to wa.me.');
        }

        // Strict 1:1 URL isolation invariant check
        if (!exclusionReason && spacePath) {
          const existingOwner = seenUrls.get(spacePath);
          if (existingOwner && existingOwner !== custCheck.id) {
            throw new TenantDomainError(500, 'URL_ISOLATION_VIOLATION', 'Refused distribution: duplicate Relationship Space URL detected across different customers.');
          }
          seenUrls.set(spacePath, custCheck.id);
        }

        // 4. Personalize subject & body for THIS customer only via strict variable registry
        const projectName = targetProjectName || purch?.project_name_raw || null;
        const bookingRef = purch?.purchase_reference || (purch?.property_number_raw ? `Unit ${purch.property_number_raw}` : null);

        const subjRendered = input.subjectTemplate
          ? renderStrictTemplateText(
              input.subjectTemplate,
              {
                customerName: custCheck.customer_name,
                companyName,
                projectName,
                customerPortalUrl: spaceUrl,
                relationshipSpaceUrl: spaceUrl,
                bookingReference: bookingRef,
                customerCity: custCheck.city ?? null,
              },
              { strict: false }
            )
          : null;
        const bodyRendered = renderStrictTemplateText(
          input.bodyTemplate,
          {
            customerName: custCheck.customer_name,
            companyName,
            projectName,
            customerPortalUrl: spaceUrl,
            relationshipSpaceUrl: spaceUrl,
            bookingReference: bookingRef,
            customerCity: custCheck.city ?? null,
          },
          { strict: false }
        );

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
    const maxReturn = typeof input.previewLimit === 'number' && input.previewLimit > 0 ? input.previewLimit : recipients.length;
    const returnedRecipients = recipients.length > maxReturn ? recipients.slice(0, maxReturn) : recipients;
    return {
      channel: input.channel,
      deliveryMode,
      providerMode,
      publicUrlConfigured: Boolean(origin),
      publicUrlWarning,
      totalRequested: recipients.length,
      eligibleCount,
      excludedCount: recipients.length - eligibleCount,
      exclusionSummary,
      duplicateRecipientWarnings,
      recipients: returnedRecipients,
      recipientsTruncated: recipients.length > returnedRecipients.length,
      urlIsolationVerified: true,
    };
  },

  /**
   * Persists a durable Distribution Batch + per-recipient rows in controlled 100-row chunks
   * (avoiding single giant transactions for 2,000-10,000 recipients) so both Manual Delivery
   * and Automated Provider batches can be tracked, audited, exported, paused, retried, and cancelled.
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
      excludeCustomerIds?: string[];
      segmentId?: string | null;
      audienceRule?: string | null;
      targetProjectId?: string | null;
      targetBookingId?: string | null;
      targetLocation?: string | null;
      publicBaseUrlOverride?: string | null;
      requirePublicUrl?: boolean;
      batchSize?: number;
      concurrency?: number;
      campaignType?: WhatsAppCampaignType | null;
      scheduledFor?: string | null;
    }
  ): Promise<{
    batch: DistributionBatchRecord;
    items: DistributionItemRecord[];
    totalItemsCount: number;
    hasMoreItems: boolean;
    publicUrlWarning: string | null;
  }> {
    assertStaffContext(ctx);
    const preview = await this.validateAndPreviewDistribution(ctx, { ...input, previewLimit: undefined });
    const batchId = `dist_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const configuredBatchSize = Math.max(
      10,
      Math.min(
        input.channel === 'WHATSAPP_OPENWA' ? OPENWA_MAX_SAFE_RATE_LIMIT_PER_MIN : 250,
        Number(input.batchSize || (input.channel === 'WHATSAPP_OPENWA' ? OPENWA_DEFAULT_RATE_LIMIT_PER_MIN : 100)) || 100
      )
    );
    const configuredConcurrency = Math.max(
      1,
      Math.min(input.channel === 'WHATSAPP_OPENWA' ? 2 : 10, Number(input.concurrency || (input.channel === 'WHATSAPP_OPENWA' ? 1 : 4)) || 4)
    );
    const scheduledForIso =
      input.scheduledFor && !Number.isNaN(Date.parse(input.scheduledFor))
        ? new Date(input.scheduledFor).toISOString()
        : null;
    const configJson = JSON.stringify({
      batchSize: configuredBatchSize,
      concurrency: configuredConcurrency,
      excludeCustomerIds: input.excludeCustomerIds || [],
      targetBookingId: input.targetBookingId || null,
      providerMode: preview.providerMode,
      campaignType: input.campaignType || null,
      scheduledFor: scheduledForIso,
    });

    if (isPostgresEnabled()) {
      // 1. Insert batch header
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        try {
          await pg.query(`SAVEPOINT sp_dist_batch_p6`);
          await pg.query(
            `INSERT INTO comm_distribution_batches (
               id, organization_id, name, purpose, channel, delivery_mode, subject_template, body_template,
               template_id, target_project_id, segment_id, status, total_recipients, eligible_count, excluded_count,
               batch_size, concurrency, provider_mode, materialization_status, materialization_cursor, config_json,
               created_by, created_at, updated_at
             ) VALUES (
               $1, $2::uuid, $3, $4, $5, $6, $7, $8,
               $9, $10, $11, 'READY', $12, $13, $14,
               $15, $16, $17, 'COMPLETED', $12, $18::jsonb,
               $19, $20::timestamptz, $20::timestamptz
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
              configuredBatchSize,
              configuredConcurrency,
              preview.providerMode,
              configJson,
              actor,
              now,
            ]
          );
          await pg.query(`RELEASE SAVEPOINT sp_dist_batch_p6`);
        } catch (err: any) {
          if (err?.code !== '42703') throw err;
          await pg.query(`ROLLBACK TO SAVEPOINT sp_dist_batch_p6`);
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
        }
      });

      // 2. Insert recipient items in bounded 100-row chunk transactions (never 1 giant transaction)
      for (let i = 0; i < preview.recipients.length; i += 100) {
        const chunk = preview.recipients.slice(i, i + 100);
        await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          for (const r of chunk) {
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
      }
    } else {
      const db = getDb();
      // 1. Insert batch header
      try {
        db.prepare(
          `INSERT INTO comm_distribution_batches (
             id, organization_id, name, purpose, channel, delivery_mode, subject_template, body_template,
             template_id, target_project_id, segment_id, status, total_recipients, eligible_count, excluded_count,
             batch_size, concurrency, provider_mode, materialization_status, materialization_cursor, config_json,
             created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY', ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?)`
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
          configuredBatchSize,
          configuredConcurrency,
          preview.providerMode,
          preview.totalRequested,
          configJson,
          actor,
          now,
          now
        );
      } catch {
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
      }

      // 2. Insert recipient items in bounded 100-row transactions
      const insItem = db.prepare(
        `INSERT OR IGNORE INTO comm_distribution_items (
           id, organization_id, batch_id, customer_id, customer_name, recipient_address,
           relationship_space_id, relationship_space_url, rendered_subject, rendered_body,
           channel, delivery_mode, status, exclusion_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insertChunkTx = db.transaction((chunk: ValidatedRecipientPreview[]) => {
        for (const r of chunk) {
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
      });
      for (let i = 0; i < preview.recipients.length; i += 100) {
        insertChunkTx(preview.recipients.slice(i, i + 100));
      }
    }

    const detail = await this.getBatchDetail(ctx, batchId, { limit: 250, offset: 0 });
    return {
      batch: detail!.batch,
      items: detail!.items,
      totalItemsCount: detail!.totalItemsCount,
      hasMoreItems: detail!.hasMoreItems,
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
      let cfgMeta: Record<string, any> = {};
      try {
        cfgMeta =
          typeof bRow.config_json === 'string'
            ? JSON.parse(bRow.config_json)
            : (bRow.config_json && typeof bRow.config_json === 'object' ? bRow.config_json : {});
      } catch {}
      const preferredProviderName = preferredProviderNameForChannel(bRow.channel as CommCenterChannel);
      const scheduledForBatch =
        typeof cfgMeta.scheduledFor === 'string' && !Number.isNaN(Date.parse(cfgMeta.scheduledFor))
          ? cfgMeta.scheduledFor
          : bRow.scheduled_for
            ? String(bRow.scheduled_for)
            : null;
      const enq = await universalCommEngine.enqueueMessage(ctx, {
        customerId: item.customer_id,
        channel: uChannel,
        providerName: preferredProviderName,
        scheduledFor: scheduledForBatch,
        messageCategory: bRow.purpose === 'CAMPAIGN' ? 'CAMPAIGN' : 'RELATIONSHIP_UPDATE',
        recipientAddress: item.recipient_address,
        templateId: bRow.template_id ?? null,
        subject: item.rendered_subject ?? bRow.name,
        bodyText: item.rendered_body,
        payload: {
          distributionBatchId: batchId,
          distributionItemId: item.id,
          purpose: bRow.purpose,
          providerMode: bRow.provider_mode || cfgMeta.providerMode || null,
          campaignType: cfgMeta.campaignType || null,
        },
        idempotencyKey: `dist:${batchId}:${item.customer_id}:${uChannel}:${preferredProviderName || 'default'}`,
        deferWorkerDrain: items.length > 25,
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

    const detail = await this.getBatchDetail(ctx, batchId, { limit: 250, offset: 0 });
    if (queuedCount > 0) {
      import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
    }
    return {
      batch: detail!.batch,
      queuedCount,
      suppressedCount,
      skippedAlreadyProcessed,
    };
  },

  /**
   * Phase 6 — Retry ONLY failed items in a distribution batch safely.
   * Preserves already SENT, DELIVERED, and READ items untouched.
   */
  async retryFailedBatchItems(
    ctx: ScopeContext,
    batchId: string
  ): Promise<{ batch: DistributionBatchRecord; requeuedCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const usePg = isPostgresEnabled();
    let failedItems: Array<{ id: string; customer_id: string; recipient_address: string | null; rendered_subject: string | null; rendered_body: string; outbox_message_id: string | null; retry_count?: number }> = [];
    let batchRow: any = null;

    if (usePg) {
      const snap = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const bRes = await pg.query(`SELECT * FROM comm_distribution_batches WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, batchId]);
        if (!bRes.rows[0]) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
        if (bRes.rows[0].status === 'CANCELLED') {
          throw new TenantDomainError(409, 'BATCH_CANCELLED', 'Cancelled batches cannot be retried.');
        }
        const fRes = await pg.query<any>(
          `SELECT id, customer_id, recipient_address, rendered_subject, rendered_body, outbox_message_id
             FROM comm_distribution_items
            WHERE organization_id = $1::uuid AND batch_id = $2 AND status = 'FAILED'`,
          [ctx.organizationId, batchId]
        );
        return { batch: bRes.rows[0], failed: fRes.rows };
      });
      batchRow = snap.batch;
      failedItems = snap.failed;
    } else {
      const db = getDb();
      batchRow = db.prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, batchId);
      if (!batchRow) throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Distribution batch not found.');
      if (batchRow.status === 'CANCELLED') {
        throw new TenantDomainError(409, 'BATCH_CANCELLED', 'Cancelled batches cannot be retried.');
      }
      failedItems = db
        .prepare(
          `SELECT id, customer_id, recipient_address, rendered_subject, rendered_body, outbox_message_id
             FROM comm_distribution_items
            WHERE organization_id = ? AND batch_id = ? AND status = 'FAILED'`
        )
        .all(ctx.organizationId, batchId) as any[];
    }

    let requeuedCount = 0;
    const isAutomated = batchRow.delivery_mode === 'AUTOMATED_PROVIDER';
    const uChannel = toUniversalCommChannel(batchRow.channel as CommCenterChannel);

    for (const item of failedItems) {
      if (isAutomated && item.recipient_address) {
        if (item.outbox_message_id) {
          if (usePg) {
            await withPostgresTransaction({ tenantContext: ctx }, async pg => {
              await pg.query(
                `UPDATE comm_outbox_messages
                    SET status = 'PENDING', attempt_count = 0, next_retry_at = NULL, dead_lettered_at = NULL,
                        lease_owner = NULL, lease_expires_at = NULL, error_class = NULL, error_code = NULL,
                        error_message = NULL, updated_at = $1::timestamptz
                  WHERE organization_id = $2::uuid AND id = $3 AND status = 'FAILED'`,
                [now, ctx.organizationId, item.outbox_message_id]
              );
              try {
                await pg.query(`SAVEPOINT sp_retry_cnt`);
                await pg.query(
                  `UPDATE comm_distribution_items
                      SET status = 'QUEUED', retry_count = COALESCE(retry_count, 0) + 1, error_message = NULL, updated_at = $1::timestamptz
                    WHERE organization_id = $2::uuid AND id = $3`,
                  [now, ctx.organizationId, item.id]
                );
                await pg.query(`RELEASE SAVEPOINT sp_retry_cnt`);
              } catch {
                await pg.query(`ROLLBACK TO SAVEPOINT sp_retry_cnt`);
                await pg.query(
                  `UPDATE comm_distribution_items SET status = 'QUEUED', error_message = NULL, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
                  [now, ctx.organizationId, item.id]
                );
              }
            });
          } else {
            const db = getDb();
            db.prepare(
              `UPDATE comm_outbox_messages
                  SET status = 'PENDING', attempt_count = 0, next_retry_at = NULL, dead_lettered_at = NULL,
                      lease_owner = NULL, lease_expires_at = NULL, error_class = NULL, error_code = NULL,
                      error_message = NULL, updated_at = ?
                WHERE organization_id = ? AND id = ? AND status = 'FAILED'`
            ).run(now, ctx.organizationId, item.outbox_message_id);
            try {
              db.prepare(
                `UPDATE comm_distribution_items SET status = 'QUEUED', retry_count = COALESCE(retry_count, 0) + 1, error_message = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`
              ).run(now, ctx.organizationId, item.id);
            } catch {
              db.prepare(
                `UPDATE comm_distribution_items SET status = 'QUEUED', error_message = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`
              ).run(now, ctx.organizationId, item.id);
            }
          }
          requeuedCount++;
        } else {
          const enq = await universalCommEngine.enqueueMessage(ctx, {
            customerId: item.customer_id,
            channel: uChannel,
            messageCategory: batchRow.purpose === 'CAMPAIGN' ? 'CAMPAIGN' : 'RELATIONSHIP_UPDATE',
            recipientAddress: item.recipient_address,
            templateId: batchRow.template_id ?? null,
            subject: item.rendered_subject ?? batchRow.name,
            bodyText: item.rendered_body,
            payload: { distributionBatchId: batchId, distributionItemId: item.id, purpose: batchRow.purpose },
            idempotencyKey: `dist_retry:${batchId}:${item.customer_id}:${Date.now()}`,
          });
          if (!enq.suppressed) {
            if (usePg) {
              await withPostgresTransaction({ tenantContext: ctx }, async pg => {
                await pg.query(
                  `UPDATE comm_distribution_items SET status = 'QUEUED', outbox_message_id = $1, error_message = NULL, updated_at = $2::timestamptz WHERE organization_id = $3::uuid AND id = $4`,
                  [enq.message.id, now, ctx.organizationId, item.id]
                );
              });
            } else {
              getDb()
                .prepare(`UPDATE comm_distribution_items SET status = 'QUEUED', outbox_message_id = ?, error_message = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`)
                .run(enq.message.id, now, ctx.organizationId, item.id);
            }
            requeuedCount++;
          }
        }
      } else if (!isAutomated) {
        if (usePg) {
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            await pg.query(
              `UPDATE comm_distribution_items SET status = 'ELIGIBLE', error_message = NULL, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
              [now, ctx.organizationId, item.id]
            );
          });
        } else {
          getDb()
            .prepare(`UPDATE comm_distribution_items SET status = 'ELIGIBLE', error_message = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`)
            .run(now, ctx.organizationId, item.id);
        }
        requeuedCount++;
      }
    }

    if (requeuedCount > 0) {
      if (usePg) {
        await withPostgresTransaction({ tenantContext: ctx }, async pg => {
          await pg.query(
            `UPDATE comm_distribution_batches SET status = 'IN_PROGRESS', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
            [now, ctx.organizationId, batchId]
          );
        });
      } else {
        getDb()
          .prepare(`UPDATE comm_distribution_batches SET status = 'IN_PROGRESS', updated_at = ? WHERE organization_id = ? AND id = ?`)
          .run(now, ctx.organizationId, batchId);
      }
      if (isAutomated) {
        import('../../workers/commWorker.ts').then(m => m.triggerInProcessCommWorkerDrain()).catch(() => {});
      }
    }

    const detail = await this.getBatchDetail(ctx, batchId, { limit: 250, offset: 0 });
    return { batch: detail!.batch, requeuedCount };
  },

  /**
   * Phase 6 — Formula-injection-safe CSV export for MANUAL DELIVERY operator workflows.
   * Never marks prepared records as sent; explicitly labels manual delivery mode.
   */
  async exportBatchAsSafeCsv(
    ctx: ScopeContext,
    batchId: string
  ): Promise<{ filename: string; csv: string; rowCount: number }> {
    assertStaffContext(ctx);
    const detail = await this.getBatchDetail(ctx, batchId, { limit: 10000, offset: 0 });
    if (!detail) {
      throw new TenantDomainError(404, 'BATCH_NOT_FOUND', 'Communication batch not found.');
    }
    const modeLabel =
      detail.batch.deliveryMode === 'MANUAL_ASSISTED' ? 'MANUAL_DELIVERY_NOT_SENT' : detail.batch.providerMode;
    const headers = [
      'customer_id',
      'customer_name',
      'recipient_contact',
      'customer_portal_url',
      'personalized_message',
      'delivery_status',
      'delivery_mode',
      'exclusion_reason',
    ];
    const lines = [headers.join(',')];
    for (const item of detail.items) {
      lines.push(
        [
          escapeCsvFormulaCell(item.customerId),
          escapeCsvFormulaCell(item.customerName),
          escapeCsvFormulaCell(item.recipientAddress || ''),
          escapeCsvFormulaCell(item.relationshipSpaceUrl || ''),
          escapeCsvFormulaCell(item.renderedBody),
          escapeCsvFormulaCell(item.status),
          escapeCsvFormulaCell(modeLabel),
          escapeCsvFormulaCell(item.exclusionReason || ''),
        ].join(',')
      );
    }
    const safeSlug = detail.batch.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || batchId;
    return {
      filename: `viyaan-whatsapp-${safeSlug}-${batchId}.csv`,
      csv: lines.join('\r\n') + '\r\n',
      rowCount: detail.items.length,
    };
  },

  /**
   * Phase 6 — Tenant-isolated suppression list management reusing `comm_suppressions`.
   */
  async listSuppressions(ctx: ScopeContext, channelType?: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
        const res = channelType
          ? await pg.query<any>(
              `SELECT id, customer_id, channel_type, masked_contact, reason, source, notes, created_at
                 FROM comm_suppressions
                WHERE organization_id = $1::uuid AND channel_type = $2
                ORDER BY created_at DESC LIMIT 200`,
              [ctx.organizationId, channelType]
            )
          : await pg.query<any>(
              `SELECT id, customer_id, channel_type, masked_contact, reason, source, notes, created_at
                 FROM comm_suppressions
                WHERE organization_id = $1::uuid
                ORDER BY created_at DESC LIMIT 200`,
              [ctx.organizationId]
            );
        return res.rows;
      });
    }
    const db = getDb();
    return channelType
      ? db
          .prepare(
            `SELECT id, customer_id, channel_type, masked_contact, reason, source, notes, created_at
               FROM comm_suppressions
              WHERE organization_id = ? AND channel_type = ?
              ORDER BY created_at DESC LIMIT 200`
          )
          .all(ctx.organizationId, channelType)
      : db
          .prepare(
            `SELECT id, customer_id, channel_type, masked_contact, reason, source, notes, created_at
               FROM comm_suppressions
              WHERE organization_id = ?
              ORDER BY created_at DESC LIMIT 200`
          )
          .all(ctx.organizationId);
  },

  async addSuppression(
    ctx: ScopeContext,
    input: {
      channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT';
      contact: string;
      customerId?: string | null;
      reason: string;
      notes?: string | null;
    }
  ) {
    assertStaffContext(ctx);
    const id = `sup_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const isEmail = input.channelType === 'EMAIL_SMTP';
    let normalized = '';
    if (isEmail) {
      normalized = input.contact.trim().toLowerCase();
      if (!EMAIL_RE.test(normalized)) {
        throw new TenantDomainError(400, 'INVALID_EMAIL', 'Please enter a valid email address to suppress.');
      }
    } else {
      const norm = normalizeInternationalPhone(input.contact);
      if (!norm.valid || !norm.displayE164) {
        throw new TenantDomainError(400, 'INVALID_PHONE', 'Please enter a valid phone number to suppress.');
      }
      normalized = norm.displayE164.toLowerCase();
    }
    const masked = isEmail
      ? `${normalized.slice(0, 2)}***@${normalized.split('@')[1] || ''}`
      : `${normalized.slice(0, 4)}****${normalized.slice(-3)}`;

    const rawReason = String(input.reason || 'OPT_OUT').trim().toUpperCase();
    const canonicalReason = (
      ['OPT_OUT', 'UNSUBSCRIBE', 'HARD_BOUNCE', 'SPAM_COMPLAINT', 'ADMIN_SUPPRESSED'].includes(rawReason)
        ? rawReason
        : rawReason.includes('UNSUB')
          ? 'UNSUBSCRIBE'
          : rawReason.includes('BOUNCE')
            ? 'HARD_BOUNCE'
            : rawReason.includes('SPAM') || rawReason.includes('COMPLAINT')
              ? 'SPAM_COMPLAINT'
              : rawReason.includes('OPT')
                ? 'OPT_OUT'
                : 'ADMIN_SUPPRESSED'
    );
    const effectiveNotes =
      input.notes?.trim() || (rawReason !== canonicalReason ? input.reason.trim().slice(0, 200) : null);

    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = await pg.query<any>(
          `INSERT INTO comm_suppressions (
             id, organization_id, customer_id, channel_type, normalized_contact, masked_contact, reason, source, notes, created_at
           ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, 'STAFF_ADMIN', $8, $9::timestamptz)
           ON CONFLICT (organization_id, channel_type, normalized_contact) DO UPDATE SET
             reason = EXCLUDED.reason, notes = EXCLUDED.notes, customer_id = COALESCE(EXCLUDED.customer_id, comm_suppressions.customer_id)
           RETURNING id, customer_id, channel_type, masked_contact, reason, source, notes, created_at`,
          [id, ctx.organizationId, input.customerId || null, input.channelType, normalized, masked, canonicalReason, effectiveNotes, now]
        );
        return res.rows[0];
      });
    }
    const db = getDb();
    db.prepare(
      `INSERT INTO comm_suppressions (
         id, organization_id, customer_id, channel_type, normalized_contact, masked_contact, reason, source, notes, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'STAFF_ADMIN', ?, ?)
       ON CONFLICT(organization_id, channel_type, normalized_contact) DO UPDATE SET
         reason = excluded.reason, notes = excluded.notes`
    ).run(id, ctx.organizationId, input.customerId || null, input.channelType, normalized, masked, canonicalReason, effectiveNotes, now);
    return db
      .prepare(
        `SELECT id, customer_id, channel_type, masked_contact, reason, source, notes, created_at
           FROM comm_suppressions
          WHERE organization_id = ? AND channel_type = ? AND normalized_contact = ?`
      )
      .get(ctx.organizationId, input.channelType, normalized);
  },

  async removeSuppression(ctx: ScopeContext, suppressionId: string): Promise<{ deleted: boolean }> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = await pg.query(
          `DELETE FROM comm_suppressions WHERE organization_id = $1::uuid AND id = $2`,
          [ctx.organizationId, suppressionId]
        );
        return { deleted: (res.rowCount || 0) > 0 };
      });
    }
    const info = getDb()
      .prepare(`DELETE FROM comm_suppressions WHERE organization_id = ? AND id = ?`)
      .run(ctx.organizationId, suppressionId);
    return { deleted: info.changes > 0 };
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

  async getBatchDetail(
    ctx: ScopeContext,
    batchId: string,
    opts?: { limit?: number; offset?: number; status?: string }
  ): Promise<{
    batch: DistributionBatchRecord;
    items: DistributionItemRecord[];
    totalItemsCount: number;
    hasMoreItems: boolean;
  } | null> {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(10000, Number(opts?.limit || 500) || 500));
    const offset = Math.max(0, Number(opts?.offset || 0) || 0);
    const filterStatus = opts?.status ? String(opts.status).trim().toUpperCase() : null;

    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const bRes = await pg.query(`SELECT * FROM comm_distribution_batches WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, batchId]);
        if (!bRes.rows[0]) return null;
        const cntRes = await pg.query<{ status: string; c: number }>(
          `SELECT status, COUNT(*)::int AS c FROM comm_distribution_items WHERE organization_id = $1::uuid AND batch_id = $2 GROUP BY status`,
          [ctx.organizationId, batchId]
        );
        const breakdown: Record<string, number> = {};
        let totalAll = 0;
        for (const r of cntRes.rows) {
          breakdown[r.status] = Number(r.c || 0);
          totalAll += Number(r.c || 0);
        }
        const iRes = filterStatus
          ? await pg.query(
              `SELECT * FROM comm_distribution_items
                WHERE organization_id = $1::uuid AND batch_id = $2 AND status = $3
                ORDER BY created_at ASC LIMIT $4 OFFSET $5`,
              [ctx.organizationId, batchId, filterStatus, limit, offset]
            )
          : await pg.query(
              `SELECT * FROM comm_distribution_items
                WHERE organization_id = $1::uuid AND batch_id = $2
                ORDER BY created_at ASC LIMIT $3 OFFSET $4`,
              [ctx.organizationId, batchId, limit, offset]
            );
        const filteredTotal = filterStatus ? Number(breakdown[filterStatus] || 0) : totalAll;
        return {
          batch: mapBatchRow(bRes.rows[0], breakdown),
          items: iRes.rows.map(mapItemRow),
          totalItemsCount: filteredTotal,
          hasMoreItems: offset + iRes.rows.length < filteredTotal,
        };
      });
    }
    const db = getDb();
    const bRow = db.prepare(`SELECT * FROM comm_distribution_batches WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, batchId);
    if (!bRow) return null;
    const cntRows = db
      .prepare(`SELECT status, COUNT(*) AS c FROM comm_distribution_items WHERE organization_id = ? AND batch_id = ? GROUP BY status`)
      .all(ctx.organizationId, batchId) as Array<{ status: string; c: number }>;
    const breakdown: Record<string, number> = {};
    let totalAll = 0;
    for (const r of cntRows) {
      breakdown[r.status] = Number(r.c || 0);
      totalAll += Number(r.c || 0);
    }
    const iRows = filterStatus
      ? (db
          .prepare(
            `SELECT * FROM comm_distribution_items
              WHERE organization_id = ? AND batch_id = ? AND status = ?
              ORDER BY created_at ASC LIMIT ? OFFSET ?`
          )
          .all(ctx.organizationId, batchId, filterStatus, limit, offset) as any[])
      : (db
          .prepare(
            `SELECT * FROM comm_distribution_items
              WHERE organization_id = ? AND batch_id = ?
              ORDER BY created_at ASC LIMIT ? OFFSET ?`
          )
          .all(ctx.organizationId, batchId, limit, offset) as any[]);
    const filteredTotal = filterStatus ? Number(breakdown[filterStatus] || 0) : totalAll;
    return {
      batch: mapBatchRow(bRow, breakdown),
      items: iRows.map(mapItemRow),
      totalItemsCount: filteredTotal,
      hasMoreItems: offset + iRows.length < filteredTotal,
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

  /**
   * One-Click Automated WhatsApp Campaign Launch (Phase 5.5):
   * Atomically creates the immutable audience snapshot batch AND queues jobs into the durable outbox.
   */
  async launchCampaignOneClick(
    ctx: ScopeContext,
    input: {
      name: string;
      channel: 'WHATSAPP_CLOUD_API' | 'WHATSAPP_OPENWA';
      purpose?: CommDistributionPurpose;
      campaignType?: WhatsAppCampaignType | null;
      scheduledFor?: string | null;
      bodyTemplate: string;
      templateId?: string | null;
      customerIds?: string[];
      excludeCustomerIds?: string[];
      segmentId?: string | null;
      audienceRule?: string | null;
      targetProjectId?: string | null;
      targetBookingId?: string | null;
      targetLocation?: string | null;
      requirePublicUrl?: boolean;
      batchSize?: number;
      concurrency?: number;
      confirmed: boolean;
    }
  ) {
    assertStaffContext(ctx);
    if (!input.confirmed) {
      throw new TenantDomainError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required to launch a bulk WhatsApp campaign.');
    }
    if (input.channel !== 'WHATSAPP_CLOUD_API' && input.channel !== 'WHATSAPP_OPENWA') {
      throw new TenantDomainError(400, 'AUTOMATED_CHANNEL_REQUIRED', 'One-click launch is supported only for automated WhatsApp channels (Meta Cloud API or OpenWA Gateway).');
    }
    const created = await this.createDistributionBatch(ctx, {
      ...input,
      deliveryMode: 'AUTOMATED_PROVIDER',
      purpose: input.purpose || 'CAMPAIGN',
    });
    const dispatched = await this.dispatchAutomatedBatch(ctx, created.batch.id, { confirmed: true });
    return {
      ...dispatched,
      publicUrlWarning: created.publicUrlWarning,
    };
  },

  /**
   * Safely pauses all active/ready OpenWA batches on gateway disconnection or session failure
   * without switching providers or removing Customer Relationship Space updates.
   */
  async pauseActiveOpenWABatches(ctx: ScopeContext, _reason: string): Promise<{ pausedCount: number }> {
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const count = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = await pg.query(
          `UPDATE comm_distribution_batches
           SET status = 'PAUSED', paused_at = $1::timestamptz, updated_at = $1::timestamptz
           WHERE organization_id = $2::uuid
             AND channel = 'WHATSAPP_OPENWA'
             AND status IN ('READY', 'IN_PROGRESS')`,
          [now, ctx.organizationId]
        );
        return res.rowCount || 0;
      });
      return { pausedCount: count };
    }
    const info = getDb()
      .prepare(
        `UPDATE comm_distribution_batches
         SET status = 'PAUSED', paused_at = ?, updated_at = ?
         WHERE organization_id = ?
           AND channel = 'WHATSAPP_OPENWA'
           AND status IN ('READY', 'IN_PROGRESS')`
      )
      .run(now, now, ctx.organizationId);
    return { pausedCount: info.changes };
  },

  /**
   * Part 8 & Phase 6 — Unified Admin Communication Dashboard Summary.
   * Strictly separates all 5 delivery surfaces so incompatible states are NEVER merged:
   *   1. updateDistribution (Customer Relationship Space)
   *   2. whatsappManual (Free Manual / Operator Confirmed)
   *   3. whatsappOpenwa (Experimental / Unofficial Self-Hosted Gateway)
   *   4. whatsappAutomated (Official Meta Cloud API / Approved BSP)
   *   5. browserNotifications (Web Push VAPID / FCM Service Worker receipts)
   */
  async getUnifiedCommunicationDashboard(
    ctx: ScopeContext,
    filters?: UnifiedCommunicationDashboardFilters
  ): Promise<UnifiedCommunicationDashboardSummary> {
    assertStaffContext(ctx);
    const orgId = ctx.organizationId;
    const waStatus = await resolveWhatsAppProviderStatus(ctx);
    const circuit = getOpenWACircuitState(orgId);
    const cleanDateFrom = filters?.dateFrom && !Number.isNaN(Date.parse(filters.dateFrom)) ? new Date(filters.dateFrom).toISOString() : null;
    const cleanDateTo = filters?.dateTo && !Number.isNaN(Date.parse(filters.dateTo)) ? new Date(filters.dateTo).toISOString() : null;
    const cleanProjectId = filters?.projectId?.trim() || null;
    const cleanBatchId = filters?.batchId?.trim() || null;
    const cleanStatus = filters?.status?.trim().toUpperCase() || null;

    const summary: UnifiedCommunicationDashboardSummary = {
      generatedAt: new Date().toISOString(),
      filtersApplied: {
        provider: filters?.provider || 'ALL',
        status: cleanStatus,
        projectId: cleanProjectId,
        dateFrom: cleanDateFrom,
        dateTo: cleanDateTo,
        batchId: cleanBatchId,
      },
      updateDistribution: {
        totalUpdatesPublished: 0,
        totalIntendedRecipients: 0,
        availableInPersonalSpace: 0,
        processingOrQueued: 0,
        failedPersonalSpace: 0,
        recentUpdates: [],
      },
      whatsappManual: {
        totalBatches: 0,
        activeOrInterruptedBatches: 0,
        preparedPending: 0,
        composerOpenedNotSent: 0,
        manuallyConfirmedSent: 0,
        skipped: 0,
        excludedOrOptedOut: 0,
        failed: 0,
      },
      whatsappOpenwa: {
        providerConfigured: waStatus.openwaConfigured,
        experimentalUnofficial: true,
        pinnedVersion: OPENWA_PINNED_VERSION,
        license: OPENWA_LICENSE,
        circuitBreakerState: circuit.state,
        totalBatches: 0,
        activeBatches: 0,
        completedBatches: 0,
        failedBatches: 0,
        queuedOrRetrying: 0,
        providerAccepted: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        suppressed: 0,
      },
      whatsappAutomated: {
        providerConfigured: waStatus.metaConfigured,
        providerLabel: waStatus.metaConfigured ? 'Official WhatsApp Cloud API Ready' : waStatus.label,
        providerMode: waStatus.metaConfigured ? 'OFFICIAL_CLOUD_API' : waStatus.providerMode,
        totalBatches: 0,
        activeBatches: 0,
        completedBatches: 0,
        failedBatches: 0,
        queuedOrRetrying: 0,
        providerAccepted: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        suppressed: 0,
      },
      browserNotifications: {
        activeSubscribedDevices: 0,
        vapidDevices: 0,
        fcmDevices: 0,
        pushQueuedOrRetrying: 0,
        pushAcceptedByProvider: 0,
        displayConfirmed: 0,
        clicked: 0,
        failedOrExpired: 0,
        suppressed: 0,
      },
    };

    const num = (v: unknown) => Number(v || 0);

    if (isPostgresEnabled()) {
      await withPostgresTransaction({ readOnly: true, tenantContext: ctx }, async pg => {
        // Panel 1: Customer Update Distribution
        try {
          await pg.query(`SAVEPOINT sp_dash_p1`);
          const uRes = await pg.query<any>(
            `SELECT COUNT(*)::int AS total_updates,
                    COALESCE(SUM(COALESCE(materialization_total, 0)), 0)::int AS total_intended,
                    COUNT(*) FILTER (WHERE materialization_status IN ('QUEUED', 'MATERIALIZING'))::int AS active_mat
               FROM business_updates
              WHERE organization_id = $1::uuid AND status IN ('PUBLISHED', 'SCHEDULED', 'PAUSED')`,
            [orgId]
          );
          summary.updateDistribution.totalUpdatesPublished = num(uRes.rows[0]?.total_updates);
          summary.updateDistribution.totalIntendedRecipients = num(uRes.rows[0]?.total_intended);
          summary.updateDistribution.processingOrQueued = num(uRes.rows[0]?.active_mat);

          const dRes = await pg.query<any>(
            `SELECT
               COUNT(*) FILTER (WHERE COALESCE(delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED'))::int AS avail,
               COUNT(*) FILTER (WHERE delivery_status = 'FAILED')::int AS failed
               FROM business_update_deliveries
              WHERE organization_id = $1::uuid AND channel = 'PERSONAL_SPACE'`,
            [orgId]
          );
          summary.updateDistribution.availableInPersonalSpace = num(dRes.rows[0]?.avail);
          summary.updateDistribution.failedPersonalSpace = num(dRes.rows[0]?.failed);

          const recRes = await pg.query<any>(
            `SELECT u.id, u.title, u.materialization_status, u.materialization_total, u.published_at,
                    COALESCE(SUM(CASE WHEN d.channel = 'PERSONAL_SPACE' AND COALESCE(d.delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED') THEN 1 ELSE 0 END), 0)::int AS avail,
                    COALESCE(SUM(CASE WHEN d.channel = 'PERSONAL_SPACE' AND d.delivery_status = 'FAILED' THEN 1 ELSE 0 END), 0)::int AS failed,
                    COALESCE(SUM(CASE WHEN d.channel = 'WEB_PUSH' AND d.delivery_status IN ('QUEUED', 'PROCESSING') THEN 1 ELSE 0 END), 0)::int AS push_q,
                    COALESCE(SUM(CASE WHEN d.channel = 'WEB_PUSH' AND d.delivery_status IN ('ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED') THEN 1 ELSE 0 END), 0)::int AS push_acc
               FROM business_updates u
               LEFT JOIN business_update_deliveries d ON d.update_id = u.id AND d.organization_id = u.organization_id
              WHERE u.organization_id = $1::uuid AND u.status IN ('PUBLISHED', 'SCHEDULED', 'PAUSED')
              GROUP BY u.id
              ORDER BY COALESCE(u.published_at, u.created_at) DESC LIMIT 6`,
            [orgId]
          );
          summary.updateDistribution.recentUpdates = recRes.rows.map((r: any) => ({
            id: String(r.id),
            title: String(r.title),
            deliveryState: resolveDistributionLifecycleState({
              materializationStatus: String(r.materialization_status || 'COMPLETED'),
              totalIntended: num(r.materialization_total),
              availableInPersonalSpace: num(r.avail),
              pushQueued: num(r.push_q),
              pushAccepted: num(r.push_acc),
              retrying: 0,
              failed: num(r.failed),
            }),
            totalRecipients: num(r.materialization_total),
            availableInPersonalSpace: num(r.avail),
            failed: num(r.failed),
            publishedAt: r.published_at ? String(r.published_at) : null,
          }));
          await pg.query(`RELEASE SAVEPOINT sp_dash_p1`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p1`); } catch {}
        }

        // Panel 2: WhatsApp Free Manual Distribution
        try {
          await pg.query(`SAVEPOINT sp_dash_p2`);
          const bRes = await pg.query<any>(
            `SELECT COUNT(*)::int AS total_batches,
                    COUNT(*) FILTER (WHERE status IN ('READY', 'IN_PROGRESS', 'PAUSED'))::int AS active_batches
               FROM comm_distribution_batches
              WHERE organization_id = $1::uuid AND delivery_mode = 'MANUAL_ASSISTED' AND channel = 'WHATSAPP_MESSENGER'`,
            [orgId]
          );
          summary.whatsappManual.totalBatches = num(bRes.rows[0]?.total_batches);
          summary.whatsappManual.activeOrInterruptedBatches = num(bRes.rows[0]?.active_batches);

          const iRes = await pg.query<any>(
            `SELECT status, COUNT(*)::int AS c
               FROM comm_distribution_items
              WHERE organization_id = $1::uuid AND delivery_mode = 'MANUAL_ASSISTED' AND channel = 'WHATSAPP_MESSENGER'
              GROUP BY status`,
            [orgId]
          );
          for (const r of iRes.rows) {
            const st = String(r.status || '').toUpperCase();
            const c = num(r.c);
            if (st === 'ELIGIBLE') summary.whatsappManual.preparedPending += c;
            else if (st === 'MANUAL_COMPOSER_OPENED') summary.whatsappManual.composerOpenedNotSent += c;
            else if (st === 'MANUALLY_CONFIRMED_SENT') summary.whatsappManual.manuallyConfirmedSent += c;
            else if (st === 'SKIPPED') summary.whatsappManual.skipped += c;
            else if (st === 'EXCLUDED' || st === 'SUPPRESSED') summary.whatsappManual.excludedOrOptedOut += c;
            else if (st === 'FAILED') summary.whatsappManual.failed += c;
          }
          await pg.query(`RELEASE SAVEPOINT sp_dash_p2`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p2`); } catch {}
        }

        // Panel 3: WhatsApp Official Automated API (Meta Cloud API / BSP)
        try {
          await pg.query(`SAVEPOINT sp_dash_p3`);
          const bRes = await pg.query<any>(
            `SELECT COUNT(*)::int AS total_batches,
                    COUNT(*) FILTER (WHERE status IN ('READY', 'IN_PROGRESS', 'PAUSED'))::int AS active_batches,
                    COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_batches,
                    COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_batches
               FROM comm_distribution_batches
              WHERE organization_id = $1::uuid AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_CLOUD_API'
                AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
                AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
                AND ($4::text IS NULL OR target_project_id = $4::text)
                AND ($5::text IS NULL OR id = $5::text)`,
            [orgId, cleanDateFrom, cleanDateTo, cleanProjectId, cleanBatchId]
          );
          summary.whatsappAutomated.totalBatches = num(bRes.rows[0]?.total_batches);
          summary.whatsappAutomated.activeBatches = num(bRes.rows[0]?.active_batches);
          summary.whatsappAutomated.completedBatches = num(bRes.rows[0]?.completed_batches);
          summary.whatsappAutomated.failedBatches = num(bRes.rows[0]?.failed_batches);

          const iRes = await pg.query<any>(
            `SELECT status, COUNT(*)::int AS c
               FROM comm_distribution_items
              WHERE organization_id = $1::uuid AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_CLOUD_API'
                AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
                AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
                AND ($4::text IS NULL OR batch_id = $4::text)
                AND ($5::text IS NULL OR UPPER(status) = $5::text)
              GROUP BY status`,
            [orgId, cleanDateFrom, cleanDateTo, cleanBatchId, cleanStatus]
          );
          for (const r of iRes.rows) {
            const st = String(r.status || '').toUpperCase();
            const c = num(r.c);
            if (st === 'QUEUED' || st === 'PROCESSING' || st === 'RETRYING') summary.whatsappAutomated.queuedOrRetrying += c;
            else if (st === 'PROVIDER_ACCEPTED' || st === 'SENT') summary.whatsappAutomated.providerAccepted += c;
            else if (st === 'DELIVERED') summary.whatsappAutomated.delivered += c;
            else if (st === 'READ') summary.whatsappAutomated.read += c;
            else if (st === 'FAILED') summary.whatsappAutomated.failed += c;
            else if (st === 'SUPPRESSED' || st === 'EXCLUDED') summary.whatsappAutomated.suppressed += c;
          }
          await pg.query(`RELEASE SAVEPOINT sp_dash_p3`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p3`); } catch {}
        }

        // Panel 3B: WhatsApp OpenWA Self-Hosted Gateway (Experimental / Unofficial)
        try {
          await pg.query(`SAVEPOINT sp_dash_p3_openwa`);
          const bRes = await pg.query<any>(
            `SELECT COUNT(*)::int AS total_batches,
                    COUNT(*) FILTER (WHERE status IN ('READY', 'IN_PROGRESS', 'PAUSED'))::int AS active_batches,
                    COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_batches,
                    COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_batches
               FROM comm_distribution_batches
              WHERE organization_id = $1::uuid AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_OPENWA'
                AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
                AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
                AND ($4::text IS NULL OR target_project_id = $4::text)
                AND ($5::text IS NULL OR id = $5::text)`,
            [orgId, cleanDateFrom, cleanDateTo, cleanProjectId, cleanBatchId]
          );
          summary.whatsappOpenwa.totalBatches = num(bRes.rows[0]?.total_batches);
          summary.whatsappOpenwa.activeBatches = num(bRes.rows[0]?.active_batches);
          summary.whatsappOpenwa.completedBatches = num(bRes.rows[0]?.completed_batches);
          summary.whatsappOpenwa.failedBatches = num(bRes.rows[0]?.failed_batches);

          const iRes = await pg.query<any>(
            `SELECT status, COUNT(*)::int AS c
               FROM comm_distribution_items
              WHERE organization_id = $1::uuid AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_OPENWA'
                AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
                AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
                AND ($4::text IS NULL OR batch_id = $4::text)
                AND ($5::text IS NULL OR UPPER(status) = $5::text)
              GROUP BY status`,
            [orgId, cleanDateFrom, cleanDateTo, cleanBatchId, cleanStatus]
          );
          for (const r of iRes.rows) {
            const st = String(r.status || '').toUpperCase();
            const c = num(r.c);
            if (st === 'QUEUED' || st === 'PROCESSING' || st === 'RETRYING') summary.whatsappOpenwa.queuedOrRetrying += c;
            else if (st === 'PROVIDER_ACCEPTED' || st === 'SENT') summary.whatsappOpenwa.providerAccepted += c;
            else if (st === 'DELIVERED') summary.whatsappOpenwa.delivered += c;
            else if (st === 'READ') summary.whatsappOpenwa.read += c;
            else if (st === 'FAILED') summary.whatsappOpenwa.failed += c;
            else if (st === 'SUPPRESSED' || st === 'EXCLUDED') summary.whatsappOpenwa.suppressed += c;
          }
          await pg.query(`RELEASE SAVEPOINT sp_dash_p3_openwa`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p3_openwa`); } catch {}
        }

        // Panel 4: Browser Notifications (Web Push + FCM)
        try {
          await pg.query(`SAVEPOINT sp_dash_p4_vapid`);
          const vRes = await pg.query<any>(
            `SELECT COUNT(*)::int AS c FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND status = 'ACTIVE'`,
            [orgId]
          );
          summary.browserNotifications.vapidDevices = num(vRes.rows[0]?.c);
          await pg.query(`RELEASE SAVEPOINT sp_dash_p4_vapid`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p4_vapid`); } catch {}
        }
        try {
          await pg.query(`SAVEPOINT sp_dash_p4_fcm`);
          const fRes = await pg.query<any>(
            `SELECT COUNT(*)::int AS c FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND status = 'ACTIVE'`,
            [orgId]
          );
          summary.browserNotifications.fcmDevices = num(fRes.rows[0]?.c);
          await pg.query(`RELEASE SAVEPOINT sp_dash_p4_fcm`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p4_fcm`); } catch {}
        }
        summary.browserNotifications.activeSubscribedDevices =
          summary.browserNotifications.vapidDevices + summary.browserNotifications.fcmDevices;

        try {
          await pg.query(`SAVEPOINT sp_dash_p4_del`);
          const pRes = await pg.query<any>(
            `SELECT delivery_status, COUNT(*)::int AS c
               FROM business_update_deliveries
              WHERE organization_id = $1::uuid AND channel = 'WEB_PUSH'
              GROUP BY delivery_status`,
            [orgId]
          );
          for (const r of pRes.rows) {
            const st = String(r.delivery_status || '').toUpperCase();
            const c = num(r.c);
            if (st === 'QUEUED' || st === 'PROCESSING' || st === 'RETRYING' || st === 'CREATED') {
              summary.browserNotifications.pushQueuedOrRetrying += c;
            } else if (st === 'ACCEPTED_BY_PUSH_SERVICE' || st === 'SENT' || st === 'DELIVERED') {
              summary.browserNotifications.pushAcceptedByProvider += c;
            } else if (st === 'FAILED' || st === 'EXPIRED') {
              summary.browserNotifications.failedOrExpired += c;
            } else if (st === 'SUPPRESSED') {
              summary.browserNotifications.suppressed += c;
            }
          }
          await pg.query(`RELEASE SAVEPOINT sp_dash_p4_del`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p4_del`); } catch {}
        }
        try {
          await pg.query(`SAVEPOINT sp_dash_p4_rec`);
          const rcRes = await pg.query<any>(
            `SELECT
               COUNT(*) FILTER (WHERE e.new_status = 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED')::int AS display_cnt,
               COUNT(*) FILTER (WHERE e.new_status = 'NOTIFICATION_CLICKED')::int AS clicked_cnt
               FROM comm_outbox_events e
               JOIN comm_outbox_messages m ON m.id = e.message_id AND m.organization_id = e.organization_id
              WHERE e.organization_id = $1::uuid AND m.channel = 'WEB_PUSH'`,
            [orgId]
          );
          summary.browserNotifications.displayConfirmed = num(rcRes.rows[0]?.display_cnt);
          summary.browserNotifications.clicked = num(rcRes.rows[0]?.clicked_cnt);
          await pg.query(`RELEASE SAVEPOINT sp_dash_p4_rec`);
        } catch {
          try { await pg.query(`ROLLBACK TO SAVEPOINT sp_dash_p4_rec`); } catch {}
        }
      });
    } else {
      const db = getDb();
      // Panel 1: Customer Update Distribution
      try {
        const uRow = db
          .prepare(
            `SELECT COUNT(*) AS total_updates,
                    COALESCE(SUM(COALESCE(materialization_total, 0)), 0) AS total_intended,
                    SUM(CASE WHEN materialization_status IN ('QUEUED', 'MATERIALIZING') THEN 1 ELSE 0 END) AS active_mat
               FROM business_updates
              WHERE organization_id = ? AND status IN ('PUBLISHED', 'SCHEDULED', 'PAUSED')`
          )
          .get(orgId) as any;
        summary.updateDistribution.totalUpdatesPublished = num(uRow?.total_updates);
        summary.updateDistribution.totalIntendedRecipients = num(uRow?.total_intended);
        summary.updateDistribution.processingOrQueued = num(uRow?.active_mat);

        const dRow = db
          .prepare(
            `SELECT
               SUM(CASE WHEN COALESCE(delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED') THEN 1 ELSE 0 END) AS avail,
               SUM(CASE WHEN delivery_status = 'FAILED' THEN 1 ELSE 0 END) AS failed
               FROM business_update_deliveries
              WHERE organization_id = ? AND channel = 'PERSONAL_SPACE'`
          )
          .get(orgId) as any;
        summary.updateDistribution.availableInPersonalSpace = num(dRow?.avail);
        summary.updateDistribution.failedPersonalSpace = num(dRow?.failed);

        const recRows = db
          .prepare(
            `SELECT u.id, u.title, u.materialization_status, u.materialization_total, u.published_at,
                    COALESCE(SUM(CASE WHEN d.channel = 'PERSONAL_SPACE' AND COALESCE(d.delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED') THEN 1 ELSE 0 END), 0) AS avail,
                    COALESCE(SUM(CASE WHEN d.channel = 'PERSONAL_SPACE' AND d.delivery_status = 'FAILED' THEN 1 ELSE 0 END), 0) AS failed,
                    COALESCE(SUM(CASE WHEN d.channel = 'WEB_PUSH' AND d.delivery_status IN ('QUEUED', 'PROCESSING') THEN 1 ELSE 0 END), 0) AS push_q,
                    COALESCE(SUM(CASE WHEN d.channel = 'WEB_PUSH' AND d.delivery_status IN ('ACCEPTED_BY_PUSH_SERVICE', 'SENT', 'DELIVERED') THEN 1 ELSE 0 END), 0) AS push_acc
               FROM business_updates u
               LEFT JOIN business_update_deliveries d ON d.update_id = u.id AND d.organization_id = u.organization_id
              WHERE u.organization_id = ? AND u.status IN ('PUBLISHED', 'SCHEDULED', 'PAUSED')
              GROUP BY u.id
              ORDER BY COALESCE(u.published_at, u.created_at) DESC LIMIT 6`
          )
          .all(orgId) as any[];
        summary.updateDistribution.recentUpdates = recRows.map(r => ({
          id: String(r.id),
          title: String(r.title),
          deliveryState: resolveDistributionLifecycleState({
            materializationStatus: String(r.materialization_status || 'COMPLETED'),
            totalIntended: num(r.materialization_total),
            availableInPersonalSpace: num(r.avail),
            pushQueued: num(r.push_q),
            pushAccepted: num(r.push_acc),
            retrying: 0,
            failed: num(r.failed),
          }),
          totalRecipients: num(r.materialization_total),
          availableInPersonalSpace: num(r.avail),
          failed: num(r.failed),
          publishedAt: r.published_at ? String(r.published_at) : null,
        }));
      } catch {}

      // Panel 2: WhatsApp Free Manual Distribution
      try {
        const bRow = db
          .prepare(
            `SELECT COUNT(*) AS total_batches,
                    SUM(CASE WHEN status IN ('READY', 'IN_PROGRESS', 'PAUSED') THEN 1 ELSE 0 END) AS active_batches
               FROM comm_distribution_batches
              WHERE organization_id = ? AND delivery_mode = 'MANUAL_ASSISTED' AND channel = 'WHATSAPP_MESSENGER'`
          )
          .get(orgId) as any;
        summary.whatsappManual.totalBatches = num(bRow?.total_batches);
        summary.whatsappManual.activeOrInterruptedBatches = num(bRow?.active_batches);

        const iRows = db
          .prepare(
            `SELECT status, COUNT(*) AS c
               FROM comm_distribution_items
              WHERE organization_id = ? AND delivery_mode = 'MANUAL_ASSISTED' AND channel = 'WHATSAPP_MESSENGER'
              GROUP BY status`
          )
          .all(orgId) as any[];
        for (const r of iRows) {
          const st = String(r.status || '').toUpperCase();
          const c = num(r.c);
          if (st === 'ELIGIBLE') summary.whatsappManual.preparedPending += c;
          else if (st === 'MANUAL_COMPOSER_OPENED') summary.whatsappManual.composerOpenedNotSent += c;
          else if (st === 'MANUALLY_CONFIRMED_SENT') summary.whatsappManual.manuallyConfirmedSent += c;
          else if (st === 'SKIPPED') summary.whatsappManual.skipped += c;
          else if (st === 'EXCLUDED' || st === 'SUPPRESSED') summary.whatsappManual.excludedOrOptedOut += c;
          else if (st === 'FAILED') summary.whatsappManual.failed += c;
        }
      } catch {}

      // Panel 3: WhatsApp Official Automated API (Meta Cloud API / BSP)
      try {
        const bRow = db
          .prepare(
            `SELECT COUNT(*) AS total_batches,
                    SUM(CASE WHEN status IN ('READY', 'IN_PROGRESS', 'PAUSED') THEN 1 ELSE 0 END) AS active_batches,
                    SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_batches,
                    SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed_batches
               FROM comm_distribution_batches
              WHERE organization_id = ? AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_CLOUD_API'
                AND (? IS NULL OR created_at >= ?)
                AND (? IS NULL OR created_at <= ?)
                AND (? IS NULL OR target_project_id = ?)
                AND (? IS NULL OR id = ?)`
          )
          .get(orgId, cleanDateFrom, cleanDateFrom, cleanDateTo, cleanDateTo, cleanProjectId, cleanProjectId, cleanBatchId, cleanBatchId) as any;
        summary.whatsappAutomated.totalBatches = num(bRow?.total_batches);
        summary.whatsappAutomated.activeBatches = num(bRow?.active_batches);
        summary.whatsappAutomated.completedBatches = num(bRow?.completed_batches);
        summary.whatsappAutomated.failedBatches = num(bRow?.failed_batches);

        const iRows = db
          .prepare(
            `SELECT status, COUNT(*) AS c
               FROM comm_distribution_items
              WHERE organization_id = ? AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_CLOUD_API'
                AND (? IS NULL OR created_at >= ?)
                AND (? IS NULL OR created_at <= ?)
                AND (? IS NULL OR batch_id = ?)
                AND (? IS NULL OR UPPER(status) = ?)
              GROUP BY status`
          )
          .all(orgId, cleanDateFrom, cleanDateFrom, cleanDateTo, cleanDateTo, cleanBatchId, cleanBatchId, cleanStatus, cleanStatus) as any[];
        for (const r of iRows) {
          const st = String(r.status || '').toUpperCase();
          const c = num(r.c);
          if (st === 'QUEUED' || st === 'PROCESSING' || st === 'RETRYING') summary.whatsappAutomated.queuedOrRetrying += c;
          else if (st === 'PROVIDER_ACCEPTED' || st === 'SENT') summary.whatsappAutomated.providerAccepted += c;
          else if (st === 'DELIVERED') summary.whatsappAutomated.delivered += c;
          else if (st === 'READ') summary.whatsappAutomated.read += c;
          else if (st === 'FAILED') summary.whatsappAutomated.failed += c;
          else if (st === 'SUPPRESSED' || st === 'EXCLUDED') summary.whatsappAutomated.suppressed += c;
        }
      } catch {}

      // Panel 3B: WhatsApp OpenWA Self-Hosted Gateway (Experimental / Unofficial)
      try {
        const bRow = db
          .prepare(
            `SELECT COUNT(*) AS total_batches,
                    SUM(CASE WHEN status IN ('READY', 'IN_PROGRESS', 'PAUSED') THEN 1 ELSE 0 END) AS active_batches,
                    SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_batches,
                    SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed_batches
               FROM comm_distribution_batches
              WHERE organization_id = ? AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_OPENWA'
                AND (? IS NULL OR created_at >= ?)
                AND (? IS NULL OR created_at <= ?)
                AND (? IS NULL OR target_project_id = ?)
                AND (? IS NULL OR id = ?)`
          )
          .get(orgId, cleanDateFrom, cleanDateFrom, cleanDateTo, cleanDateTo, cleanProjectId, cleanProjectId, cleanBatchId, cleanBatchId) as any;
        summary.whatsappOpenwa.totalBatches = num(bRow?.total_batches);
        summary.whatsappOpenwa.activeBatches = num(bRow?.active_batches);
        summary.whatsappOpenwa.completedBatches = num(bRow?.completed_batches);
        summary.whatsappOpenwa.failedBatches = num(bRow?.failed_batches);

        const iRows = db
          .prepare(
            `SELECT status, COUNT(*) AS c
               FROM comm_distribution_items
              WHERE organization_id = ? AND delivery_mode = 'AUTOMATED_PROVIDER' AND channel = 'WHATSAPP_OPENWA'
                AND (? IS NULL OR created_at >= ?)
                AND (? IS NULL OR created_at <= ?)
                AND (? IS NULL OR batch_id = ?)
                AND (? IS NULL OR UPPER(status) = ?)
              GROUP BY status`
          )
          .all(orgId, cleanDateFrom, cleanDateFrom, cleanDateTo, cleanDateTo, cleanBatchId, cleanBatchId, cleanStatus, cleanStatus) as any[];
        for (const r of iRows) {
          const st = String(r.status || '').toUpperCase();
          const c = num(r.c);
          if (st === 'QUEUED' || st === 'PROCESSING' || st === 'RETRYING') summary.whatsappOpenwa.queuedOrRetrying += c;
          else if (st === 'PROVIDER_ACCEPTED' || st === 'SENT') summary.whatsappOpenwa.providerAccepted += c;
          else if (st === 'DELIVERED') summary.whatsappOpenwa.delivered += c;
          else if (st === 'READ') summary.whatsappOpenwa.read += c;
          else if (st === 'FAILED') summary.whatsappOpenwa.failed += c;
          else if (st === 'SUPPRESSED' || st === 'EXCLUDED') summary.whatsappOpenwa.suppressed += c;
        }
      } catch {}

      // Panel 4: Browser Notifications (Web Push + FCM)
      try {
        const vRow = db
          .prepare(`SELECT COUNT(*) AS c FROM customer_web_push_subscriptions WHERE organization_id = ? AND status = 'ACTIVE'`)
          .get(orgId) as any;
        summary.browserNotifications.vapidDevices = num(vRow?.c);
      } catch {}
      try {
        const fRow = db
          .prepare(`SELECT COUNT(*) AS c FROM customer_fcm_tokens WHERE organization_id = ? AND status = 'ACTIVE'`)
          .get(orgId) as any;
        summary.browserNotifications.fcmDevices = num(fRow?.c);
      } catch {}
      summary.browserNotifications.activeSubscribedDevices =
        summary.browserNotifications.vapidDevices + summary.browserNotifications.fcmDevices;

      try {
        const pRows = db
          .prepare(
            `SELECT delivery_status, COUNT(*) AS c
               FROM business_update_deliveries
              WHERE organization_id = ? AND channel = 'WEB_PUSH'
              GROUP BY delivery_status`
          )
          .all(orgId) as any[];
        for (const r of pRows) {
          const st = String(r.delivery_status || '').toUpperCase();
          const c = num(r.c);
          if (st === 'QUEUED' || st === 'PROCESSING' || st === 'RETRYING' || st === 'CREATED') {
            summary.browserNotifications.pushQueuedOrRetrying += c;
          } else if (st === 'ACCEPTED_BY_PUSH_SERVICE' || st === 'SENT' || st === 'DELIVERED') {
            summary.browserNotifications.pushAcceptedByProvider += c;
          } else if (st === 'FAILED' || st === 'EXPIRED') {
            summary.browserNotifications.failedOrExpired += c;
          } else if (st === 'SUPPRESSED') {
            summary.browserNotifications.suppressed += c;
          }
        }
      } catch {}
      try {
        const rcRow = db
          .prepare(
            `SELECT
               SUM(CASE WHEN e.new_status = 'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED' THEN 1 ELSE 0 END) AS display_cnt,
               SUM(CASE WHEN e.new_status = 'NOTIFICATION_CLICKED' THEN 1 ELSE 0 END) AS clicked_cnt
               FROM comm_outbox_events e
               JOIN comm_outbox_messages m ON m.id = e.message_id AND m.organization_id = e.organization_id
              WHERE e.organization_id = ? AND m.channel = 'WEB_PUSH'`
          )
          .get(orgId) as any;
        summary.browserNotifications.displayConfirmed = num(rcRow?.display_cnt);
        summary.browserNotifications.clicked = num(rcRow?.clicked_cnt);
      } catch {}
    }

    return summary;
  },
};

export interface UnifiedCommunicationDashboardFilters {
  provider?: 'ALL' | 'OPENWA' | 'META' | 'MANUAL';
  status?: string | null;
  projectId?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  batchId?: string | null;
}

export interface UnifiedCommunicationDashboardSummary {
  generatedAt: string;
  filtersApplied?: {
    provider: string;
    status: string | null;
    projectId: string | null;
    dateFrom: string | null;
    dateTo: string | null;
    batchId: string | null;
  };
  updateDistribution: {
    totalUpdatesPublished: number;
    totalIntendedRecipients: number;
    availableInPersonalSpace: number;
    processingOrQueued: number;
    failedPersonalSpace: number;
    recentUpdates: Array<{
      id: string;
      title: string;
      deliveryState: string;
      totalRecipients: number;
      availableInPersonalSpace: number;
      failed: number;
      publishedAt: string | null;
    }>;
  };
  whatsappManual: {
    totalBatches: number;
    activeOrInterruptedBatches: number;
    preparedPending: number;
    composerOpenedNotSent: number;
    manuallyConfirmedSent: number;
    skipped: number;
    excludedOrOptedOut: number;
    failed: number;
  };
  whatsappOpenwa: {
    providerConfigured: boolean;
    experimentalUnofficial: true;
    pinnedVersion: string;
    license: string;
    circuitBreakerState: string;
    totalBatches: number;
    activeBatches: number;
    completedBatches: number;
    failedBatches: number;
    queuedOrRetrying: number;
    providerAccepted: number;
    delivered: number;
    read: number;
    failed: number;
    suppressed: number;
  };
  whatsappAutomated: {
    providerConfigured: boolean;
    providerLabel: string;
    providerMode: string;
    totalBatches: number;
    activeBatches: number;
    completedBatches: number;
    failedBatches: number;
    queuedOrRetrying: number;
    providerAccepted: number;
    delivered: number;
    read: number;
    failed: number;
    suppressed: number;
  };
  browserNotifications: {
    activeSubscribedDevices: number;
    vapidDevices: number;
    fcmDevices: number;
    pushQueuedOrRetrying: number;
    pushAcceptedByProvider: number;
    displayConfirmed: number;
    clicked: number;
    failedOrExpired: number;
    suppressed: number;
  };
}
