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
  NotificationCategoryPreferences,
  universalCommEngine,
} from '../communications/universalCommEngine.ts';
import { webPushService } from '../communications/webPushService.ts';
import { notificationIntelligenceService } from '../notifications/notificationIntelligenceService.ts';
import { relationshipSpaceService } from '../relationship/relationshipSpaceService.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';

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

export type BusinessUpdateAudienceRule =
  | 'INDIVIDUAL'
  | 'ALL_ELIGIBLE'
  | 'PROJECT_INTEREST'
  | 'ACTIVE_BOOKINGS'
  | 'EXISTING_BUYERS'
  | 'REPEAT_BUYERS'
  | 'LOCATION'
  | 'UPCOMING_APPOINTMENTS'
  | 'PUSH_SUBSCRIBED'
  | 'OVERDUE_FOLLOWUPS';

export type UpdateDeliveryChannel = 'PERSONAL_SPACE' | 'WEB_PUSH' | 'WHATSAPP' | 'EMAIL' | 'SMS';

export interface BusinessUpdateRecord {
  id: string;
  organizationId: string;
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
  status: BusinessUpdateStatus;
  scheduledAt: string | null;
  publishedAt: string | null;
  expiresAt: string | null;
  archivedAt: string | null;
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
  viewedAt: string | null;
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
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    title: String(r.title),
    message: String(r.message),
    category: (r.category || 'ANNOUNCEMENT') as BusinessUpdateCategory,
    imageUrl: r.image_url ?? null,
    attachmentUrl: r.attachment_url ?? null,
    attachmentName: r.attachment_name ?? null,
    audienceRule: (r.audience_rule || 'INDIVIDUAL') as BusinessUpdateAudienceRule,
    targetCustomerId: r.target_customer_id ?? null,
    targetProjectId: r.target_project_id ?? null,
    targetLocation: r.target_location ?? null,
    channels: parseJsonSafe<UpdateDeliveryChannel[]>(r.channels_json, ['PERSONAL_SPACE', 'WEB_PUSH']),
    templateId: r.template_id ?? null,
    status: (r.status || 'DRAFT') as BusinessUpdateStatus,
    scheduledAt: r.scheduled_at ?? null,
    publishedAt: r.published_at ?? null,
    expiresAt: r.expires_at ?? null,
    archivedAt: r.archived_at ?? null,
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
    viewedAt: r.viewed_at ?? null,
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
      title: string;
      message: string;
      category?: BusinessUpdateCategory;
      imageUrl?: string | null;
      attachmentUrl?: string | null;
      attachmentName?: string | null;
      audienceRule?: BusinessUpdateAudienceRule;
      targetCustomerId?: string | null;
      targetProjectId?: string | null;
      targetLocation?: string | null;
      channels?: UpdateDeliveryChannel[];
      templateId?: string | null;
      status?: 'DRAFT' | 'REVIEW' | 'SCHEDULED';
      scheduledAt?: string | null;
      expiresAt?: string | null;
    }
  ): Promise<BusinessUpdateRecord> {
    assertStaffContext(ctx);
    const id = `bupd_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const channels: UpdateDeliveryChannel[] = Array.isArray(input.channels) && input.channels.length > 0
      ? Array.from(new Set(['PERSONAL_SPACE', ...input.channels])) as UpdateDeliveryChannel[]
      : ['PERSONAL_SPACE', 'WEB_PUSH'];
    const initialStatus: BusinessUpdateStatus =
      input.status === 'REVIEW' || input.status === 'SCHEDULED' ? input.status : 'DRAFT';

    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async db => {
        const res = await db.query(
          `INSERT INTO business_updates (
             id, organization_id, title, message, category, image_url, attachment_url, attachment_name,
             audience_rule, target_customer_id, target_project_id, target_location, channels_json,
             template_id, status, scheduled_at, expires_at, created_by, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, $12, $13::jsonb,
             $14, $15, $16::timestamptz, $17::timestamptz, $18, $19::timestamptz, $19::timestamptz
           ) RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.title.trim().slice(0, 200),
            input.message.trim().slice(0, 4000),
            input.category || 'ANNOUNCEMENT',
            input.imageUrl ?? null,
            input.attachmentUrl ?? null,
            input.attachmentName ?? null,
            input.audienceRule || (input.targetCustomerId ? 'INDIVIDUAL' : 'ALL_ELIGIBLE'),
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
        return mapUpdateRow(res.rows[0]);
      });
    }

    const db = getDb();

    db.prepare(
      `INSERT INTO business_updates (
         id, organization_id, title, message, category, image_url, attachment_url, attachment_name,
         audience_rule, target_customer_id, target_project_id, target_location, channels_json,
         template_id, status, scheduled_at, expires_at, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      ctx.organizationId,
      input.title.trim().slice(0, 200),
      input.message.trim().slice(0, 4000),
      input.category || 'ANNOUNCEMENT',
      input.imageUrl ?? null,
      input.attachmentUrl ?? null,
      input.attachmentName ?? null,
      input.audienceRule || (input.targetCustomerId ? 'INDIVIDUAL' : 'ALL_ELIGIBLE'),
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
            patch.imageUrl !== undefined ? patch.imageUrl : existing.imageUrl,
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
      patch.imageUrl !== undefined ? patch.imageUrl : existing.imageUrl,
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
      targetProjectId?: string | null;
      targetLocation?: string | null;
      channels?: UpdateDeliveryChannel[];
    }
  ) {
    assertStaffContext(ctx);
    const usePg = isPostgresEnabled();
    const db = usePg ? null : getDb();
    let companyName = 'Your Company';
    let matched: Array<{ id: string; customer_name: string; city: string | null }> = [];
    if (usePg) {
      await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const orgRes = await pg.query(`SELECT display_name FROM organizations WHERE id = $1::uuid`, [ctx.organizationId]);
        companyName = String(orgRes.rows[0]?.display_name || 'Your Company');
        matched = await resolveAudienceCustomersPg(pg, ctx.organizationId, input);
      });
    } else {
      const orgRow = db!.prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
      companyName = String(orgRow?.display_name || 'Your Company');
      matched = resolveAudienceCustomersSqlite(ctx.organizationId, input);
    }
    const channels = input.channels || ['PERSONAL_SPACE', 'WEB_PUSH'];
    const catKey = categoryPreferenceKey(input.category || 'ANNOUNCEMENT');

    let pushEligibleCount = 0;
    let whatsappEligibleCount = 0;
    const excluded: Array<{ customerId: string; customerName: string; channel: string; reason: string }> = [];
    const samplePreviews: Array<{
      customerId: string;
      customerName: string;
      renderedTitle: string;
      renderedBody: string;
      relationshipSpaceUrl: string;
      missingVariables: string[];
    }> = [];

    for (const c of matched) {
      const prefs = await universalCommEngine.getNotificationPreferences(ctx, c.id);
      const activeSubs = await webPushService.listActiveSubscriptions(ctx, c.id);
      if (channels.includes('WEB_PUSH')) {
        if (prefs.optedOutAll) {
          excluded.push({ customerId: c.id, customerName: c.customer_name, channel: 'WEB_PUSH', reason: 'Customer opted out of all notifications' });
        } else if (!prefs.webPushEnabled || activeSubs.length === 0) {
          excluded.push({ customerId: c.id, customerName: c.customer_name, channel: 'WEB_PUSH', reason: 'Browser notifications not enabled on an active device' });
        } else if (!prefs.categoryPreferences[catKey]) {
          excluded.push({ customerId: c.id, customerName: c.customer_name, channel: 'WEB_PUSH', reason: `Customer muted ${catKey} notifications` });
        } else {
          pushEligibleCount++;
        }
      }
      let cachedPCtx: { projectName: string | null; bookingReference: string | null; phone: string | null; email: string | null } | null = null;
      const getPCtx = async () => {
        if (cachedPCtx) return cachedPCtx;
        if (usePg) {
          cachedPCtx = await withPostgresTransaction({ tenantContext: ctx }, async pg =>
            loadCustomerPersonalizationContextPg(pg, ctx.organizationId, c.id, input.targetProjectId)
          );
        } else {
          cachedPCtx = loadCustomerPersonalizationContext(ctx.organizationId, c.id, input.targetProjectId);
        }
        return cachedPCtx;
      };
      if (channels.includes('WHATSAPP')) {
        const pCtx = await getPCtx();
        let consentStatus: string | undefined;
        if (usePg) {
          consentStatus = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            const cRes = await pg.query<{ consent_status?: string }>(
              `SELECT consent_status FROM customer_comm_consents
               WHERE organization_id = $1::uuid AND customer_id = $2 AND channel_type IN ('WHATSAPP', 'WHATSAPP_OFFICIAL')
               ORDER BY updated_at DESC LIMIT 1`,
              [ctx.organizationId, c.id]
            );
            return cRes.rows[0]?.consent_status;
          });
        } else {
          const consent = db!
            .prepare(
              `SELECT consent_status FROM customer_comm_consents
               WHERE organization_id = ? AND customer_id = ? AND channel_type IN ('WHATSAPP', 'WHATSAPP_OFFICIAL')
               ORDER BY updated_at DESC LIMIT 1`
            )
            .get(ctx.organizationId, c.id) as { consent_status?: string } | undefined;
          consentStatus = consent?.consent_status;
        }
        if (!pCtx.phone) {
          excluded.push({ customerId: c.id, customerName: c.customer_name, channel: 'WHATSAPP', reason: 'No valid phone number recorded' });
        } else if (consentStatus === 'OPTED_OUT' || consentStatus === 'SUPPRESSED') {
          excluded.push({ customerId: c.id, customerName: c.customer_name, channel: 'WHATSAPP', reason: 'Customer opted out of WhatsApp' });
        } else if (consentStatus !== 'OPTED_IN') {
          excluded.push({ customerId: c.id, customerName: c.customer_name, channel: 'WHATSAPP', reason: 'Confirmed WhatsApp opt-in consent required' });
        } else {
          whatsappEligibleCount++;
        }
      }

      if (samplePreviews.length < 5) {
        const pCtx = await getPCtx();
        const linkInfo = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: c.id, rotateIfExists: false }).catch(() => null);
        const spaceUrl = linkInfo
          ? config.publicAppUrl
            ? `${config.publicAppUrl}${linkInfo.shortRelationshipPath}`
            : linkInfo.shortRelationshipPath
          : '/r/personal-space';
        const tRes = renderPersonalizedUpdateText(input.title, {
          customerName: c.customer_name,
          companyName,
          projectName: pCtx.projectName,
          relationshipSpaceUrl: spaceUrl,
          bookingReference: pCtx.bookingReference,
        });
        const bRes = renderPersonalizedUpdateText(input.message, {
          customerName: c.customer_name,
          companyName,
          projectName: pCtx.projectName,
          relationshipSpaceUrl: spaceUrl,
          bookingReference: pCtx.bookingReference,
        });
        samplePreviews.push({
          customerId: c.id,
          customerName: c.customer_name,
          renderedTitle: tRes.rendered,
          renderedBody: bRes.rendered,
          relationshipSpaceUrl: spaceUrl,
          missingVariables: Array.from(new Set([...tRes.missingVariables, ...bRes.missingVariables])),
        });
      }
    }

    return {
      totalMatched: matched.length,
      personalSpaceEligibleCount: matched.length,
      pushEligibleCount,
      whatsappEligibleCount,
      excludedCount: excluded.length,
      excluded: excluded.slice(0, 50),
      samplePreviews,
      publicDomainConfigured: Boolean(config.publicAppUrl),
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
        const recips = await resolveAudienceCustomersPg(pg, ctx.organizationId, {
          audienceRule: mapped.audienceRule,
          targetCustomerId: mapped.targetCustomerId,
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
      recipients = resolveAudienceCustomersSqlite(ctx.organizationId, {
        audienceRule: checkUpd.audienceRule,
        targetCustomerId: checkUpd.targetCustomerId,
        targetProjectId: checkUpd.targetProjectId,
        targetLocation: checkUpd.targetLocation,
      });
    }
    const upd = mapUpdateRow(cur);
    const catKey = categoryPreferenceKey(upd.category);

    let personalSpaceDelivered = 0;
    let webPushQueued = 0;
    let whatsappQueued = 0;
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

    // Process recipients in bounded chunks so large audiences remain memory-safe
    const CHUNK_SIZE = 100;
    for (let i = 0; i < recipients.length; i += CHUNK_SIZE) {
      const chunk = recipients.slice(i, i + CHUNK_SIZE);
      for (const c of chunk) {
        const pCtx = usePg
          ? await withPostgresTransaction({ tenantContext: ctx }, pg => loadCustomerPersonalizationContextPg(pg, ctx.organizationId, c.id, upd.targetProjectId))
          : loadCustomerPersonalizationContext(ctx.organizationId, c.id, upd.targetProjectId);
        let shortPath = '/r/personal-space';
        try {
          const linkRes = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: c.id, rotateIfExists: false });
          shortPath = linkRes.shortRelationshipPath;
        } catch {
          // If customer space was explicitly revoked, preserve update record without resurrecting revoked token
          shortPath = '';
        }
        const canonicalSpaceUrl = shortPath
          ? config.publicAppUrl
            ? `${config.publicAppUrl}${shortPath}`
            : shortPath
          : '';

        const titleRendered = renderPersonalizedUpdateText(upd.title, {
          customerName: c.customer_name,
          companyName,
          projectName: pCtx.projectName,
          relationshipSpaceUrl: canonicalSpaceUrl,
          bookingReference: pCtx.bookingReference,
        }).rendered;
        const bodyRendered = renderPersonalizedUpdateText(upd.message, {
          customerName: c.customer_name,
          companyName,
          projectName: pCtx.projectName,
          relationshipSpaceUrl: canonicalSpaceUrl,
          bookingReference: pCtx.bookingReference,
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
        if (psInserted) personalSpaceDelivered++;

        // In-app Customer Notification record
        try {
          if (usePg) {
            await withPostgresTransaction({ tenantContext: ctx }, async pg => {
              await pg.query(
                `INSERT INTO viyaan_notifications (
                   id, organization_id, audience_type, customer_id, user_id, event_type, priority,
                   title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, metadata_json, created_at
                 ) VALUES ($1, $2::uuid, 'CUSTOMER', $3, NULL, $4, 'RELEVANT', $5, $6, $7, $8, $9, false, 'IN_APP', $10::jsonb, $11::timestamptz)
                 ON CONFLICT (organization_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
                [
                  `vntf_${crypto.randomUUID().slice(0, 12)}`,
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
            });
          } else {
            db!.prepare(
              `INSERT OR IGNORE INTO viyaan_notifications (
                 id, organization_id, audience_type, customer_id, user_id, event_type, priority,
                 title, body, deep_link, group_key, dedupe_key, is_read, delivery_channel, metadata_json, created_at
               ) VALUES (?, ?, 'CUSTOMER', ?, NULL, ?, 'RELEVANT', ?, ?, ?, ?, ?, 0, 'IN_APP', ?, ?)`
            ).run(
              `vntf_${crypto.randomUUID().slice(0, 12)}`,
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

        // 2. Durable Browser Push (VAPID) delivery
        if (upd.channels.includes('WEB_PUSH')) {
          const activeSubs = await webPushService.listActiveSubscriptions(ctx, c.id);
          if (prefs.optedOutAll || !prefs.webPushEnabled || !prefs.categoryPreferences[catKey] || activeSubs.length === 0) {
            const reason = prefs.optedOutAll
              ? 'Customer opted out of all notifications'
              : !prefs.webPushEnabled
                ? 'Browser notifications disabled by customer'
                : !prefs.categoryPreferences[catKey]
                  ? `Customer disabled ${catKey} notifications`
                  : 'No active browser push device registered';
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: 'WEB_PUSH',
              status: 'SUPPRESSED',
              outboxMessageId: null,
              errorMessage: reason,
            });
            suppressedCount++;
          } else {
            let firstOutboxId: string | null = null;
            let queuedAny = false;
            for (const sub of activeSubs.slice(0, 5)) {
              const enq = await universalCommEngine.enqueueMessage(ctx, {
                customerId: c.id,
                channel: 'WEB_PUSH',
                messageCategory: 'RELATIONSHIP_UPDATE',
                recipientAddress: sub.endpoint,
                subject: titleRendered,
                bodyText: bodyRendered,
                payload: {
                  updateId,
                  category: upd.category,
                  deepLink: shortPath || '/',
                  icon: orgLogoUrl,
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

        // 3. Official Bulk WhatsApp Business Cloud API delivery (strictly NEVER wa.me!)
        if (upd.channels.includes('WHATSAPP')) {
          let consentStatus: string | undefined;
          if (usePg) {
            consentStatus = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
              const cRes = await pg.query<{ consent_status?: string }>(
                `SELECT consent_status FROM customer_comm_consents
                 WHERE organization_id = $1::uuid AND customer_id = $2 AND channel_type IN ('WHATSAPP', 'WHATSAPP_OFFICIAL')
                 ORDER BY updated_at DESC LIMIT 1`,
                [ctx.organizationId, c.id]
              );
              return cRes.rows[0]?.consent_status;
            });
          } else {
            const consent = db!
              .prepare(
                `SELECT consent_status FROM customer_comm_consents
                 WHERE organization_id = ? AND customer_id = ? AND channel_type IN ('WHATSAPP', 'WHATSAPP_OFFICIAL')
                 ORDER BY updated_at DESC LIMIT 1`
              )
              .get(ctx.organizationId, c.id) as { consent_status?: string } | undefined;
            consentStatus = consent?.consent_status;
          }

          if (!pCtx.phone) {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: 'WHATSAPP',
              status: 'SUPPRESSED',
              outboxMessageId: null,
              errorMessage: 'No valid customer phone number recorded',
            });
            suppressedCount++;
          } else if (consentStatus !== 'OPTED_IN') {
            await writeDelivery({
              id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
              customerId: c.id,
              renderedTitle: titleRendered,
              renderedBody: bodyRendered,
              spaceUrl: canonicalSpaceUrl || null,
              channel: 'WHATSAPP',
              status: 'SUPPRESSED',
              outboxMessageId: null,
              errorMessage:
                consentStatus === 'OPTED_OUT'
                  ? 'Customer opted out of WhatsApp'
                  : 'Confirmed WhatsApp opt-in consent required',
            });
            suppressedCount++;
          } else {
            const enq = await universalCommEngine.enqueueMessage(ctx, {
              customerId: c.id,
              channel: 'WHATSAPP',
              messageCategory: 'CAMPAIGN',
              recipientAddress: pCtx.phone,
              templateId: upd.templateId || null,
              subject: titleRendered,
              bodyText: bodyRendered,
              payload: {
                updateId,
                relationshipSpaceUrl: canonicalSpaceUrl || null,
                customerName: c.customer_name,
              },
              idempotencyKey: `bupd_wa:${updateId}:${c.id}`,
            });
            if (enq.suppressed) {
              await writeDelivery({
                id: `bdel_${crypto.randomUUID().slice(0, 12)}`,
                customerId: c.id,
                renderedTitle: titleRendered,
                renderedBody: bodyRendered,
                spaceUrl: canonicalSpaceUrl || null,
                channel: 'WHATSAPP',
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
                channel: 'WHATSAPP',
                status: 'QUEUED',
                outboxMessageId: enq.message.id,
                errorMessage: null,
              });
              whatsappQueued++;
            }
          }
        }
      }
    }

    // Emit Employee Notification Center summary alert
    try {
      await notificationIntelligenceService.emitNotification(ctx, {
        audienceType: 'STAFF',
        eventType: 'UPDATE_PUBLISHED',
        priority: 'RELEVANT',
        title: `Update Published — ${upd.title}`,
        body: `Added to ${personalSpaceDelivered} personal space(s); queued ${webPushQueued} browser push and ${whatsappQueued} WhatsApp message(s).`,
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
      suppressedCount,
    };
  },

  async cancelPendingDeliveries(ctx: ScopeContext, updateId: string): Promise<{ cancelledOutboxCount: number }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      const linked = await withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const curRes = await pg.query(`SELECT id FROM business_updates WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, updateId]);
        if (!curRes.rows[0]) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
        const lRes = await pg.query<{ id: string; outbox_message_id: string }>(
          `SELECT id, outbox_message_id FROM business_update_deliveries
           WHERE organization_id = $1::uuid AND update_id = $2 AND delivery_status IN ('CREATED', 'QUEUED') AND outbox_message_id IS NOT NULL`,
          [ctx.organizationId, updateId]
        );
        return lRes.rows;
      });
      let cancelledOutboxCount = 0;
      for (const row of linked) {
        try {
          await universalCommEngine.cancelMessage(ctx, row.outbox_message_id);
          await withPostgresTransaction({ tenantContext: ctx }, async pg => {
            await pg.query(
              `UPDATE business_update_deliveries SET delivery_status = 'CANCELLED', updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`,
              [now, ctx.organizationId, row.id]
            );
          });
          cancelledOutboxCount++;
        } catch {}
      }
      return { cancelledOutboxCount };
    }
    const db = getDb();
    const cur = db.prepare(`SELECT * FROM business_updates WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, updateId) as any;
    if (!cur) throw new TenantDomainError(404, 'UPDATE_NOT_FOUND', 'Business update not found in this organization.');
    const linked = db
      .prepare(
        `SELECT id, outbox_message_id FROM business_update_deliveries
         WHERE organization_id = ? AND update_id = ? AND delivery_status IN ('CREATED', 'QUEUED') AND outbox_message_id IS NOT NULL`
      )
      .all(ctx.organizationId, updateId) as Array<{ id: string; outbox_message_id: string }>;

    let cancelledOutboxCount = 0;
    for (const row of linked) {
      try {
        await universalCommEngine.cancelMessage(ctx, row.outbox_message_id);
        db.prepare(`UPDATE business_update_deliveries SET delivery_status = 'CANCELLED', updated_at = ? WHERE id = ?`).run(now, row.id);
        cancelledOutboxCount++;
      } catch {
        // Already dispatched or terminal; preserve historical delivery state
      }
    }
    return { cancelledOutboxCount };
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

  async listUpdates(ctx: ScopeContext, opts: { status?: string; limit?: number } = {}): Promise<Array<BusinessUpdateRecord & { deliverySummary: Record<string, number> }>> {
    assertStaffContext(ctx);
    const limit = Math.max(1, Math.min(100, opts.limit || 40));
    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async pg => {
        const res = opts.status
          ? await pg.query(
              `SELECT * FROM business_updates WHERE organization_id = $1::uuid AND status = $2 ORDER BY updated_at DESC LIMIT $3`,
              [ctx.organizationId, opts.status.toUpperCase(), limit]
            )
          : await pg.query(
              `SELECT * FROM business_updates WHERE organization_id = $1::uuid ORDER BY updated_at DESC LIMIT $2`,
              [ctx.organizationId, limit]
            );
        const results: Array<BusinessUpdateRecord & { deliverySummary: Record<string, number> }> = [];
        for (const r of res.rows) {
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
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (opts.status) {
      clauses.push('status = ?');
      params.push(opts.status.toUpperCase());
    }
    const rows = db
      .prepare(`SELECT * FROM business_updates WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as any[];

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
        const deliverySummary: Record<string, number> = {};
        for (const d of dRes.rows) {
          const st = String(d.delivery_status || 'UNKNOWN');
          deliverySummary[st] = (deliverySummary[st] || 0) + 1;
        }
        return {
          update: mapUpdateRow(rRes.rows[0]),
          deliverySummary,
          deliveries: dRes.rows.map(mapDeliveryRow),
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
    const deliverySummary: Record<string, number> = {};
    for (const d of delRows) {
      const st = String(d.delivery_status || 'UNKNOWN');
      deliverySummary[st] = (deliverySummary[st] || 0) + 1;
    }
    return {
      update: mapUpdateRow(row),
      deliverySummary,
      deliveries: delRows.map(mapDeliveryRow),
    };
  },
};
