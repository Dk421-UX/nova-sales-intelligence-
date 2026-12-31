/**
 * Customer Projects & Bookings/Purchases Management Service
 *
 * - Manages `customer_projects` (assigned catalog-linked OR standalone projects for any industry)
 *   with strict separation between `customer_notes` and `internal_notes`.
 * - Extends existing `customer_purchases` (no duplicate booking table!) with full edit/status/archive
 *   lifecycle, payment status & milestones, registration status, customer-safe `customer_notes`
 *   (keeping existing `notes` strictly internal-only), and explicit `show_amount_to_customer` (default false).
 * - Emits customer-safe `customer_activities` and optional in-app + push notifications respecting consent.
 * - Full PostgreSQL (FORCE RLS) and SQLite parity.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { notificationIntelligenceService } from '../notifications/notificationIntelligenceService.ts';
import { TenantDomainError } from '../tenant/types.ts';

function isSafeProjectMediaUrl(rawUrl: string): boolean {
  const clean = String(rawUrl || '').trim();
  if (!clean || clean.length > 500 || /[\r\n\0\s]/.test(clean)) return false;
  if (clean.startsWith('/api/public/')) return true;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host === '169.254.169.254'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const CUSTOMER_PROJECT_STATUSES = [
  'PLANNING',
  'UPCOMING',
  'IN_PROGRESS',
  'ON_HOLD',
  'COMPLETED',
  'CANCELLED',
] as const;
export type CustomerProjectStatus = (typeof CUSTOMER_PROJECT_STATUSES)[number];

export const CUSTOMER_BOOKING_STATUSES = [
  'INITIATED',
  'PENDING_CONFIRMATION',
  'CONFIRMED',
  'PROCESSING',
  'COMPLETED',
  'CANCELLED',
  // Legacy preserved values:
  'RECORDED',
  'BOOKED',
  'AGREEMENT_SIGNED',
  'PENDING',
] as const;
export type CustomerBookingStatus = (typeof CUSTOMER_BOOKING_STATUSES)[number];

export interface ProjectMilestoneDto {
  id: string;
  title: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED';
  targetDate: string | null;
  completedAt: string | null;
  note: string | null;
}

export interface ProjectMediaItemDto {
  id: string;
  title: string;
  url: string;
  kind: 'IMAGE' | 'DOCUMENT';
}

export interface StaffCustomerProjectDto {
  id: string;
  organizationId: string;
  customerId: string;
  catalogProjectId: string | null;
  title: string;
  description: string | null;
  location: string | null;
  city: string | null;
  category: string | null;
  status: CustomerProjectStatus;
  progressPercent: number;
  startDate: string | null;
  expectedCompletionDate: string | null;
  milestones: ProjectMilestoneDto[];
  customerNotes: string | null;
  internalNotes: string | null;
  media: ProjectMediaItemDto[];
  archivedAt: string | null;
  createdBy: string;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerVisibleProjectDto {
  id: string;
  catalogProjectId: string | null;
  title: string;
  description: string | null;
  location: string | null;
  city: string | null;
  category: string | null;
  status: CustomerProjectStatus;
  progressPercent: number;
  startDate: string | null;
  expectedCompletionDate: string | null;
  milestones: ProjectMilestoneDto[];
  customerNotes: string | null;
  media: ProjectMediaItemDto[];
  updatedAt: string;
  createdAt: string;
}

export interface PaymentMilestoneDto {
  id: string;
  label: string;
  dueDate: string | null;
  status: 'PENDING' | 'PAID' | 'OVERDUE' | 'WAIVED';
  amount?: number | null;
}

export interface StaffCustomerBookingDto {
  id: string;
  organizationId: string;
  customerId: string;
  purchaseReference: string | null;
  projectId: string | null;
  projectName: string | null;
  propertyId: string | null;
  unitLabel: string | null;
  purchaseDate: string | null;
  amount: number | null;
  currency: string;
  transactionStatus: CustomerBookingStatus;
  paymentStatus: string | null;
  paymentMilestones: PaymentMilestoneDto[];
  registrationStatus: string | null;
  showAmountToCustomer: boolean;
  customerNotes: string | null;
  internalNotes: string | null;
  metadata: Record<string, unknown>;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (raw && typeof raw === 'object') return raw as T;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function normalizeDateString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    throw new TenantDomainError(400, 'INVALID_DATE', `Invalid date value: ${s}`);
  }
  return new Date(ms).toISOString().slice(0, 10);
}

function normalizeMilestones(raw: unknown): ProjectMilestoneDto[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 30)
    .map((m: any, idx: number) => {
      const title = String(m?.title || '').trim().slice(0, 160);
      if (!title) return null;
      const st = String(m?.status || 'PENDING').toUpperCase();
      const status: ProjectMilestoneDto['status'] =
        st === 'COMPLETED' || st === 'IN_PROGRESS' ? st : 'PENDING';
      return {
        id: String(m?.id || `ms_${idx + 1}_${crypto.randomUUID().slice(0, 6)}`),
        title,
        status,
        targetDate: m?.targetDate ? normalizeDateString(m.targetDate) : null,
        completedAt: m?.completedAt ? String(m.completedAt).trim().slice(0, 40) : null,
        note: m?.note ? String(m.note).trim().slice(0, 400) : null,
      };
    })
    .filter((x): x is ProjectMilestoneDto => Boolean(x));
}

function normalizeMedia(raw: unknown): ProjectMediaItemDto[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 20)
    .map((m: any, idx: number): ProjectMediaItemDto | null => {
      const url = String(m?.url || '').trim();
      if (!url || !isSafeProjectMediaUrl(url)) return null;
      return {
        id: String(m?.id || `med_${idx + 1}_${crypto.randomUUID().slice(0, 6)}`),
        title: String(m?.title || 'Project Media').trim().slice(0, 140),
        url,
        kind: String(m?.kind || 'IMAGE').toUpperCase() === 'DOCUMENT' ? 'DOCUMENT' : 'IMAGE',
      };
    })
    .filter((x): x is ProjectMediaItemDto => x !== null);
}

function normalizePaymentMilestones(raw: unknown): PaymentMilestoneDto[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 25)
    .map((m: any, idx: number): PaymentMilestoneDto | null => {
      const label = String(m?.label || m?.title || '').trim().slice(0, 160);
      if (!label) return null;
      const st = String(m?.status || 'PENDING').toUpperCase();
      const status: PaymentMilestoneDto['status'] =
        st === 'PAID' || st === 'OVERDUE' || st === 'WAIVED' ? st : 'PENDING';
      const amt = m?.amount !== undefined && m?.amount !== null && m?.amount !== '' ? Number(m.amount) : null;
      return {
        id: String(m?.id || `pms_${idx + 1}_${crypto.randomUUID().slice(0, 6)}`),
        label,
        dueDate: m?.dueDate ? normalizeDateString(m.dueDate) : null,
        status,
        amount: amt !== null && Number.isFinite(amt) ? amt : null,
      };
    })
    .filter((x): x is PaymentMilestoneDto => x !== null);
}

function mapProjectRow(r: any): StaffCustomerProjectDto {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: String(r.customer_id),
    catalogProjectId: r.catalog_project_id ? String(r.catalog_project_id) : null,
    title: String(r.title),
    description: r.description ? String(r.description) : null,
    location: r.location ? String(r.location) : null,
    city: r.city ? String(r.city) : null,
    category: r.category ? String(r.category) : null,
    status: (CUSTOMER_PROJECT_STATUSES.includes(String(r.status || 'IN_PROGRESS').toUpperCase() as any)
      ? String(r.status).toUpperCase()
      : 'IN_PROGRESS') as CustomerProjectStatus,
    progressPercent: Math.max(0, Math.min(100, Number(r.progress_percent || 0))),
    startDate: r.start_date ? String(r.start_date).slice(0, 10) : null,
    expectedCompletionDate: r.expected_completion_date ? String(r.expected_completion_date).slice(0, 10) : null,
    milestones: parseJsonSafe<ProjectMilestoneDto[]>(r.milestones_json, []),
    customerNotes: r.customer_notes ? String(r.customer_notes) : null,
    internalNotes: r.internal_notes ? String(r.internal_notes) : null,
    media: parseJsonSafe<ProjectMediaItemDto[]>(r.media_json, []).filter(m => isSafeProjectMediaUrl(m.url)),
    archivedAt: r.archived_at ? new Date(r.archived_at).toISOString() : null,
    createdBy: String(r.created_by || 'staff'),
    updatedBy: r.updated_by ? String(r.updated_by) : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function toCustomerVisibleProject(p: StaffCustomerProjectDto): CustomerVisibleProjectDto {
  return {
    id: p.id,
    catalogProjectId: p.catalogProjectId,
    title: p.title,
    description: p.description,
    location: p.location,
    city: p.city,
    category: p.category,
    status: p.status,
    progressPercent: p.progressPercent,
    startDate: p.startDate,
    expectedCompletionDate: p.expectedCompletionDate,
    milestones: p.milestones,
    customerNotes: p.customerNotes,
    media: p.media,
    updatedAt: p.updatedAt,
    createdAt: p.createdAt,
  };
}

function mapBookingRow(r: any): StaffCustomerBookingDto {
  const rawStatus = String(r.transaction_status || r.purchase_status || r.status || 'RECORDED').toUpperCase();
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: String(r.customer_id),
    purchaseReference: r.purchase_reference ? String(r.purchase_reference) : null,
    projectId: r.project_id ? String(r.project_id) : null,
    projectName: r.project_name_raw ? String(r.project_name_raw) : null,
    propertyId: r.property_id ? String(r.property_id) : null,
    unitLabel: r.property_number_raw ? String(r.property_number_raw) : null,
    purchaseDate: r.purchase_date ? String(r.purchase_date).slice(0, 10) : null,
    amount: r.amount !== null && r.amount !== undefined ? Number(r.amount) : null,
    currency: String(r.currency || 'INR'),
    transactionStatus: (CUSTOMER_BOOKING_STATUSES.includes(rawStatus as any) ? rawStatus : 'RECORDED') as CustomerBookingStatus,
    paymentStatus: r.payment_status ? String(r.payment_status) : null,
    paymentMilestones: parseJsonSafe<PaymentMilestoneDto[]>(r.payment_milestones_json, []),
    registrationStatus: r.registration_status ? String(r.registration_status) : null,
    showAmountToCustomer: Boolean(r.show_amount_to_customer === true || r.show_amount_to_customer === 1),
    customerNotes: r.customer_notes ? String(r.customer_notes) : null,
    internalNotes: r.notes ? String(r.notes) : null,
    metadata: parseJsonSafe<Record<string, unknown>>(r.metadata_json, {}),
    archivedAt: r.archived_at ? new Date(r.archived_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function assertCustomerInTenant(ctx: ScopeContext, customerId: string): Promise<void> {
  if (!ctx?.organizationId) {
    throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Active company context is required.');
  }
  const cleanId = String(customerId || '').trim();
  if (!cleanId) throw new TenantDomainError(400, 'CUSTOMER_REQUIRED', 'Customer ID is required.');

  if (isPostgresEnabled()) {
    const ok = await runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT 1 FROM customers WHERE organization_id = $1::uuid AND id = $2 AND deleted_at IS NULL AND COALESCE(UPPER(customer_status),'ACTIVE') <> 'DELETED' LIMIT 1`,
        [ctx.organizationId, cleanId]
      );
      return Boolean(res.rows[0]);
    });
    if (!ok) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');
    return;
  }
  const row = getDb()
    .prepare(`SELECT 1 AS ok FROM customers WHERE organization_id = ? AND id = ? AND deleted_at IS NULL AND COALESCE(UPPER(customer_status),'ACTIVE') <> 'DELETED' LIMIT 1`)
    .get(ctx.organizationId, cleanId);
  if (!row) throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');
}

async function recordCustomerActivity(input: {
  organizationId: string;
  customerId: string;
  activityType: string;
  title: string;
  details: Record<string, unknown>;
  dedupeKey: string;
  occurredAt: string;
}): Promise<void> {
  const actId = `act_${crypto.randomUUID().slice(0, 12)}`;
  if (isPostgresEnabled()) {
    try {
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          await db.query(
            `INSERT INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, 'RELATIONSHIP_SPACE', $7, NULL, $8::timestamptz, $8::timestamptz)
             ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
            [actId, input.organizationId, input.customerId, input.activityType, input.title, JSON.stringify(input.details), input.dedupeKey, input.occurredAt]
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
         ) VALUES (?, ?, ?, ?, ?, ?, 'RELATIONSHIP_SPACE', ?, 'system', ?, ?)`
      )
      .run(actId, input.organizationId, input.customerId, input.activityType, input.title, JSON.stringify(input.details), input.dedupeKey, input.occurredAt, input.occurredAt);
  } catch {}
}

export const customerProjectBookingService = {
  // =========================================================================
  // CUSTOMER PROJECTS
  // =========================================================================
  async listCustomerProjectsForStaff(ctx: ScopeContext, customerId: string): Promise<StaffCustomerProjectDto[]> {
    await assertCustomerInTenant(ctx, customerId);
    if (isPostgresEnabled()) {
      const rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_projects WHERE organization_id = $1::uuid AND customer_id = $2 ORDER BY archived_at NULLS FIRST, updated_at DESC LIMIT 100`,
          [ctx.organizationId, customerId]
        );
        return res.rows;
      });
      return rows.map(mapProjectRow);
    }
    const rows = getDb()
      .prepare(
        `SELECT * FROM customer_projects WHERE organization_id = ? AND customer_id = ?
         ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END, updated_at DESC LIMIT 100`
      )
      .all(ctx.organizationId, customerId) as any[];
    return rows.map(mapProjectRow);
  },

  async listCustomerProjectsForCustomer(organizationId: string, customerId: string): Promise<CustomerVisibleProjectDto[]> {
    if (!organizationId || !customerId) return [];
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await withPostgresTransaction(
        { readOnly: true, tenantContext: { organizationId, source: 'system' } },
        async db => {
          try {
            await db.query(`SAVEPOINT sp_cust_proj_list`);
            const res = await db.query<any>(
              `SELECT * FROM customer_projects
               WHERE organization_id = $1::uuid AND customer_id = $2 AND archived_at IS NULL
               ORDER BY updated_at DESC LIMIT 50`,
              [organizationId, customerId]
            );
            await db.query(`RELEASE SAVEPOINT sp_cust_proj_list`);
            return res.rows;
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_cust_proj_list`); } catch {}
            return [];
          }
        }
      );
    } else {
      try {
        rows = getDb()
          .prepare(
            `SELECT * FROM customer_projects
             WHERE organization_id = ? AND customer_id = ? AND archived_at IS NULL
             ORDER BY updated_at DESC LIMIT 50`
          )
          .all(organizationId, customerId) as any[];
      } catch {
        rows = [];
      }
    }
    return rows.map(r => toCustomerVisibleProject(mapProjectRow(r)));
  },

  async createCustomerProject(
    ctx: ScopeContext,
    input: {
      customerId: string;
      catalogProjectId?: string | null;
      title: string;
      description?: string | null;
      location?: string | null;
      city?: string | null;
      category?: string | null;
      status?: CustomerProjectStatus;
      progressPercent?: number;
      startDate?: string | null;
      expectedCompletionDate?: string | null;
      milestones?: unknown;
      customerNotes?: string | null;
      internalNotes?: string | null;
      media?: unknown;
      notifyCustomer?: boolean;
    }
  ): Promise<StaffCustomerProjectDto> {
    await assertCustomerInTenant(ctx, input.customerId);
    let title = String(input.title || '').trim().slice(0, 180);
    let location = input.location ? String(input.location).trim().slice(0, 180) : null;
    let city = input.city ? String(input.city).trim().slice(0, 120) : null;
    let category = input.category ? String(input.category).trim().slice(0, 80) : null;
    const catalogProjectId = input.catalogProjectId ? String(input.catalogProjectId).trim() : null;

    // If linked to an existing catalog project, verify ownership and inherit missing defaults
    if (catalogProjectId) {
      let catalog: any = null;
      if (isPostgresEnabled()) {
        catalog = await runScopedRead(ctx, async db => {
          const res = await db.query<any>(
            `SELECT id, name, location, city, project_type FROM projects WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, catalogProjectId]
          );
          return res.rows[0] || null;
        });
      } else {
        catalog = getDb()
          .prepare(`SELECT id, name, location, city, project_type FROM projects WHERE organization_id = ? AND id = ? LIMIT 1`)
          .get(ctx.organizationId, catalogProjectId);
      }
      if (!catalog) {
        throw new TenantDomainError(404, 'CATALOG_PROJECT_NOT_FOUND', 'Selected catalog project does not belong to this workspace.');
      }
      if (!title) title = String(catalog.name || '').trim();
      if (!location && catalog.location) location = String(catalog.location);
      if (!city && catalog.city) city = String(catalog.city);
      if (!category && catalog.project_type) category = String(catalog.project_type);
    }

    if (!title) {
      throw new TenantDomainError(400, 'PROJECT_TITLE_REQUIRED', 'Project title is required.');
    }

    const rawStatus = String(input.status || 'IN_PROGRESS').toUpperCase();
    if (!CUSTOMER_PROJECT_STATUSES.includes(rawStatus as any)) {
      throw new TenantDomainError(400, 'INVALID_PROJECT_STATUS', `Unsupported project status '${rawStatus}'.`);
    }
    const status = rawStatus as CustomerProjectStatus;
    const progressPercent = Math.max(0, Math.min(100, Math.round(Number(input.progressPercent ?? (status === 'COMPLETED' ? 100 : 0)))));
    const description = input.description ? String(input.description).trim().slice(0, 2000) : null;
    const startDate = normalizeDateString(input.startDate);
    const expectedCompletionDate = normalizeDateString(input.expectedCompletionDate);
    const milestones = normalizeMilestones(input.milestones);
    const media = normalizeMedia(input.media);
    const customerNotes = input.customerNotes ? String(input.customerNotes).trim().slice(0, 2000) : null;
    const internalNotes = input.internalNotes ? String(input.internalNotes).trim().slice(0, 2000) : null;

    const id = `cproj_${crypto.randomUUID().slice(0, 12)}`;
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO customer_projects (
             id, organization_id, customer_id, catalog_project_id, title, description, location, city, category,
             status, progress_percent, start_date, expected_completion_date, milestones_json,
             customer_notes, internal_notes, media_json, created_by, updated_by, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5, $6, $7, $8, $9,
             $10, $11, $12::date, $13::date, $14::jsonb,
             $15, $16, $17::jsonb, $18, $18, $19::timestamptz, $19::timestamptz
           )`,
          [
            id, ctx.organizationId, input.customerId, catalogProjectId, title, description, location, city, category,
            status, progressPercent, startDate, expectedCompletionDate, JSON.stringify(milestones),
            customerNotes, internalNotes, JSON.stringify(media), actor, now,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO customer_projects (
             id, organization_id, customer_id, catalog_project_id, title, description, location, city, category,
             status, progress_percent, start_date, expected_completion_date, milestones_json,
             customer_notes, internal_notes, media_json, created_by, updated_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id, ctx.organizationId, input.customerId, catalogProjectId, title, description, location, city, category,
          status, progressPercent, startDate, expectedCompletionDate, JSON.stringify(milestones),
          customerNotes, internalNotes, JSON.stringify(media), actor, actor, now, now
        );
    }

    await recordCustomerActivity({
      organizationId: ctx.organizationId,
      customerId: input.customerId,
      activityType: 'PROJECT_CREATED',
      title: `Project shared: ${title} (${status.replace(/_/g, ' ')})`,
      details: { projectId: id, status, progressPercent },
      dedupeKey: `proj_create:${id}`,
      occurredAt: now,
    });

    if (input.notifyCustomer !== false) {
      await notificationIntelligenceService
        .emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: input.customerId,
          eventType: 'PROJECT_UPDATE',
          title: `New project update: ${title}`,
          body: description || `Your project "${title}" is now visible in My Projects (${progressPercent}% progress).`,
          deepLink: '/?section=projects',
          groupKey: `proj:${id}`,
          dedupeKey: `cust_proj_created:${id}`,
        })
        .catch(() => {});
    }

    return (await this.getCustomerProjectById(ctx, id))!;
  },

  async getCustomerProjectById(ctx: ScopeContext, projectId: string): Promise<StaffCustomerProjectDto | null> {
    if (!ctx?.organizationId) throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Active company context required.');
    if (isPostgresEnabled()) {
      const row = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_projects WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, projectId]
        );
        return res.rows[0] || null;
      });
      return row ? mapProjectRow(row) : null;
    }
    const row = getDb()
      .prepare(`SELECT * FROM customer_projects WHERE organization_id = ? AND id = ? LIMIT 1`)
      .get(ctx.organizationId, projectId);
    return row ? mapProjectRow(row) : null;
  },

  async updateCustomerProject(
    ctx: ScopeContext,
    projectId: string,
    patch: {
      title?: string;
      description?: string | null;
      location?: string | null;
      city?: string | null;
      category?: string | null;
      status?: CustomerProjectStatus;
      progressPercent?: number;
      startDate?: string | null;
      expectedCompletionDate?: string | null;
      milestones?: unknown;
      customerNotes?: string | null;
      internalNotes?: string | null;
      media?: unknown;
      archive?: boolean;
      notifyCustomer?: boolean;
    },
    expectedCustomerId?: string
  ): Promise<StaffCustomerProjectDto> {
    const existing = await this.getCustomerProjectById(ctx, projectId);
    if (!existing || (expectedCustomerId && existing.customerId !== expectedCustomerId)) {
      throw new TenantDomainError(404, 'CUSTOMER_PROJECT_NOT_FOUND', 'Customer project not found in this company workspace.');
    }

    const title = patch.title !== undefined ? String(patch.title).trim().slice(0, 180) : existing.title;
    if (!title) throw new TenantDomainError(400, 'PROJECT_TITLE_REQUIRED', 'Project title cannot be empty.');
    const status =
      patch.status !== undefined
        ? (() => {
            const up = String(patch.status).toUpperCase();
            if (!CUSTOMER_PROJECT_STATUSES.includes(up as any)) {
              throw new TenantDomainError(400, 'INVALID_PROJECT_STATUS', `Unsupported project status '${up}'.`);
            }
            return up as CustomerProjectStatus;
          })()
        : existing.status;
    const progressPercent =
      patch.progressPercent !== undefined
        ? Math.max(0, Math.min(100, Math.round(Number(patch.progressPercent))))
        : existing.progressPercent;
    const description = patch.description !== undefined ? (patch.description ? String(patch.description).trim().slice(0, 2000) : null) : existing.description;
    const location = patch.location !== undefined ? (patch.location ? String(patch.location).trim().slice(0, 180) : null) : existing.location;
    const city = patch.city !== undefined ? (patch.city ? String(patch.city).trim().slice(0, 120) : null) : existing.city;
    const category = patch.category !== undefined ? (patch.category ? String(patch.category).trim().slice(0, 80) : null) : existing.category;
    const startDate = patch.startDate !== undefined ? normalizeDateString(patch.startDate) : existing.startDate;
    const expectedCompletionDate =
      patch.expectedCompletionDate !== undefined ? normalizeDateString(patch.expectedCompletionDate) : existing.expectedCompletionDate;
    const milestones = patch.milestones !== undefined ? normalizeMilestones(patch.milestones) : existing.milestones;
    const media = patch.media !== undefined ? normalizeMedia(patch.media) : existing.media;
    const customerNotes = patch.customerNotes !== undefined ? (patch.customerNotes ? String(patch.customerNotes).trim().slice(0, 2000) : null) : existing.customerNotes;
    const internalNotes = patch.internalNotes !== undefined ? (patch.internalNotes ? String(patch.internalNotes).trim().slice(0, 2000) : null) : existing.internalNotes;
    const now = new Date().toISOString();
    const archivedAt =
      patch.archive === true ? existing.archivedAt || now : patch.archive === false ? null : existing.archivedAt;
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE customer_projects
           SET title = $1, description = $2, location = $3, city = $4, category = $5,
               status = $6, progress_percent = $7, start_date = $8::date, expected_completion_date = $9::date,
               milestones_json = $10::jsonb, customer_notes = $11, internal_notes = $12, media_json = $13::jsonb,
               archived_at = $14::timestamptz, updated_by = $15, updated_at = $16::timestamptz
           WHERE organization_id = $17::uuid AND id = $18`,
          [
            title, description, location, city, category,
            status, progressPercent, startDate, expectedCompletionDate,
            JSON.stringify(milestones), customerNotes, internalNotes, JSON.stringify(media),
            archivedAt, actor, now, ctx.organizationId, projectId,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE customer_projects
           SET title = ?, description = ?, location = ?, city = ?, category = ?,
               status = ?, progress_percent = ?, start_date = ?, expected_completion_date = ?,
               milestones_json = ?, customer_notes = ?, internal_notes = ?, media_json = ?,
               archived_at = ?, updated_by = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(
          title, description, location, city, category,
          status, progressPercent, startDate, expectedCompletionDate,
          JSON.stringify(milestones), customerNotes, internalNotes, JSON.stringify(media),
          archivedAt, actor, now, ctx.organizationId, projectId
        );
    }

    const meaningfulCustomerChange =
      status !== existing.status ||
      progressPercent !== existing.progressPercent ||
      customerNotes !== existing.customerNotes ||
      JSON.stringify(milestones) !== JSON.stringify(existing.milestones);

    if (meaningfulCustomerChange && !archivedAt) {
      await recordCustomerActivity({
        organizationId: ctx.organizationId,
        customerId: existing.customerId,
        activityType: 'PROJECT_STATUS_CHANGED',
        title: `Project updated: ${title} — ${status.replace(/_/g, ' ')} (${progressPercent}%)`,
        details: { projectId, previousStatus: existing.status, status, progressPercent },
        dedupeKey: `proj_status:${projectId}:${status}:${progressPercent}:${now.slice(0, 16)}`,
        occurredAt: now,
      });

      if (patch.notifyCustomer !== false) {
        await notificationIntelligenceService
          .emitNotification(ctx, {
            audienceType: 'CUSTOMER',
            customerId: existing.customerId,
            eventType: 'PROJECT_UPDATE',
            title: `Project update: ${title}`,
            body: customerNotes || `Status is now ${status.replace(/_/g, ' ')} (${progressPercent}% complete).`,
            deepLink: '/?section=projects',
            groupKey: `proj:${projectId}`,
            dedupeKey: `cust_proj_upd:${projectId}:${now.slice(0, 16)}`,
          })
          .catch(() => {});
      }
    }

    return (await this.getCustomerProjectById(ctx, projectId))!;
  },

  // =========================================================================
  // BOOKINGS & PURCHASES (EXTENDING EXISTING `customer_purchases`)
  // =========================================================================
  async listBookingsForStaff(ctx: ScopeContext, customerId: string): Promise<StaffCustomerBookingDto[]> {
    await assertCustomerInTenant(ctx, customerId);
    if (isPostgresEnabled()) {
      const rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_purchases WHERE organization_id = $1::uuid AND customer_id = $2 ORDER BY archived_at NULLS FIRST, created_at DESC LIMIT 100`,
          [ctx.organizationId, customerId]
        );
        return res.rows;
      });
      return rows.map(mapBookingRow);
    }
    const rows = getDb()
      .prepare(
        `SELECT * FROM customer_purchases WHERE organization_id = ? AND customer_id = ?
         ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END, created_at DESC LIMIT 100`
      )
      .all(ctx.organizationId, customerId) as any[];
    return rows.map(mapBookingRow);
  },

  async createCustomerBooking(
    ctx: ScopeContext,
    input: {
      customerId: string;
      purchaseReference?: string | null;
      projectId?: string | null;
      projectName?: string | null;
      propertyId?: string | null;
      unitLabel?: string | null;
      purchaseDate?: string | null;
      amount?: number | null;
      currency?: string;
      transactionStatus?: CustomerBookingStatus;
      paymentStatus?: string | null;
      paymentMilestones?: unknown;
      registrationStatus?: string | null;
      showAmountToCustomer?: boolean;
      customerNotes?: string | null;
      internalNotes?: string | null;
      metadata?: Record<string, unknown>;
      notifyCustomer?: boolean;
    }
  ): Promise<StaffCustomerBookingDto> {
    await assertCustomerInTenant(ctx, input.customerId);
    const rawStatus = String(input.transactionStatus || 'CONFIRMED').toUpperCase();
    if (!CUSTOMER_BOOKING_STATUSES.includes(rawStatus as any)) {
      throw new TenantDomainError(400, 'INVALID_BOOKING_STATUS', `Unsupported booking status '${rawStatus}'.`);
    }
    const status = rawStatus as CustomerBookingStatus;
    const id = `purch_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const purchaseDate = normalizeDateString(input.purchaseDate);
    const amount = input.amount !== undefined && input.amount !== null && String(input.amount) !== '' ? Number(input.amount) : null;
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      throw new TenantDomainError(400, 'INVALID_AMOUNT', 'Amount must be a non-negative number.');
    }
    const showAmount = Boolean(input.showAmountToCustomer === true);
    const currency = String(input.currency || 'INR').trim().toUpperCase().slice(0, 10) || 'INR';
    const purchaseReference = input.purchaseReference ? String(input.purchaseReference).trim().slice(0, 120) : null;
    const projectId = input.projectId ? String(input.projectId).trim() : null;
    const projectName = input.projectName ? String(input.projectName).trim().slice(0, 180) : null;
    const propertyId = input.propertyId ? String(input.propertyId).trim() : null;
    const unitLabel = input.unitLabel ? String(input.unitLabel).trim().slice(0, 120) : null;
    const paymentStatus = input.paymentStatus ? String(input.paymentStatus).trim().toUpperCase().slice(0, 48) : null;
    const paymentMilestones = normalizePaymentMilestones(input.paymentMilestones);
    const registrationStatus = input.registrationStatus ? String(input.registrationStatus).trim().slice(0, 80) : null;
    const customerNotes = input.customerNotes ? String(input.customerNotes).trim().slice(0, 2000) : null;
    const internalNotes = input.internalNotes ? String(input.internalNotes).trim().slice(0, 2000) : null;
    const metadata = input.metadata && typeof input.metadata === 'object' ? input.metadata : {};

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO customer_purchases (
             id, organization_id, customer_id, purchase_reference, project_id, project_name_raw,
             property_id, property_number_raw, purchase_date, amount, currency,
             transaction_status, verification_status, notes, customer_notes,
             payment_status, payment_milestones_json, registration_status,
             show_amount_to_customer, metadata_json, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5, $6,
             $7, $8, $9::date, $10, $11,
             $12, 'VERIFIED', $13, $14,
             $15, $16::jsonb, $17,
             $18, $19::jsonb, $20::timestamptz, $20::timestamptz
           )`,
          [
            id, ctx.organizationId, input.customerId, purchaseReference, projectId, projectName,
            propertyId, unitLabel, purchaseDate, amount, currency,
            status, internalNotes, customerNotes,
            paymentStatus, JSON.stringify(paymentMilestones), registrationStatus,
            showAmount, JSON.stringify(metadata), now,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO customer_purchases (
             id, organization_id, customer_id, purchase_reference, project_id, project_name_raw,
             property_id, property_number_raw, purchase_date, amount, currency,
             transaction_status, verification_status, notes, customer_notes,
             payment_status, payment_milestones_json, registration_status,
             show_amount_to_customer, metadata_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'VERIFIED', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id, ctx.organizationId, input.customerId, purchaseReference, projectId, projectName,
          propertyId, unitLabel, purchaseDate, amount, currency,
          status, internalNotes, customerNotes,
          paymentStatus, JSON.stringify(paymentMilestones), registrationStatus,
          showAmount ? 1 : 0, JSON.stringify(metadata), now, now
        );
    }

    const label = [projectName, unitLabel || purchaseReference].filter(Boolean).join(' · ') || 'Booking Record';
    await recordCustomerActivity({
      organizationId: ctx.organizationId,
      customerId: input.customerId,
      activityType: 'BOOKING_CREATED',
      title: `Booking recorded: ${label} (${status.replace(/_/g, ' ')})`,
      details: { bookingId: id, status },
      dedupeKey: `booking_create:${id}`,
      occurredAt: now,
    });

    if (input.notifyCustomer !== false) {
      await notificationIntelligenceService
        .emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: input.customerId,
          eventType: 'BOOKING_UPDATE',
          title: `Booking update: ${label}`,
          body: customerNotes || `Your booking status is ${status.replace(/_/g, ' ')}.`,
          deepLink: '/?section=bookings',
          groupKey: `booking:${id}`,
          dedupeKey: `cust_booking_created:${id}`,
        })
        .catch(() => {});
    }

    return (await this.getBookingById(ctx, id))!;
  },

  async getBookingById(ctx: ScopeContext, bookingId: string): Promise<StaffCustomerBookingDto | null> {
    if (!ctx?.organizationId) throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Active company context required.');
    if (isPostgresEnabled()) {
      const row = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_purchases WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, bookingId]
        );
        return res.rows[0] || null;
      });
      return row ? mapBookingRow(row) : null;
    }
    const row = getDb()
      .prepare(`SELECT * FROM customer_purchases WHERE organization_id = ? AND id = ? LIMIT 1`)
      .get(ctx.organizationId, bookingId);
    return row ? mapBookingRow(row) : null;
  },

  async updateCustomerBooking(
    ctx: ScopeContext,
    bookingId: string,
    patch: {
      purchaseReference?: string | null;
      projectId?: string | null;
      projectName?: string | null;
      unitLabel?: string | null;
      purchaseDate?: string | null;
      amount?: number | null;
      currency?: string;
      transactionStatus?: CustomerBookingStatus;
      paymentStatus?: string | null;
      paymentMilestones?: unknown;
      registrationStatus?: string | null;
      showAmountToCustomer?: boolean;
      customerNotes?: string | null;
      internalNotes?: string | null;
      archive?: boolean;
      notifyCustomer?: boolean;
    },
    expectedCustomerId?: string
  ): Promise<StaffCustomerBookingDto> {
    const existing = await this.getBookingById(ctx, bookingId);
    if (!existing || (expectedCustomerId && existing.customerId !== expectedCustomerId)) {
      throw new TenantDomainError(404, 'BOOKING_NOT_FOUND', 'Booking/purchase record not found in this company workspace.');
    }

    const transactionStatus =
      patch.transactionStatus !== undefined
        ? (() => {
            const up = String(patch.transactionStatus).toUpperCase();
            if (!CUSTOMER_BOOKING_STATUSES.includes(up as any)) {
              throw new TenantDomainError(400, 'INVALID_BOOKING_STATUS', `Unsupported booking status '${up}'.`);
            }
            return up as CustomerBookingStatus;
          })()
        : existing.transactionStatus;
    const purchaseReference =
      patch.purchaseReference !== undefined
        ? (patch.purchaseReference ? String(patch.purchaseReference).trim().slice(0, 120) : null)
        : existing.purchaseReference;
    const projectId = patch.projectId !== undefined ? (patch.projectId ? String(patch.projectId).trim() : null) : existing.projectId;
    const projectName = patch.projectName !== undefined ? (patch.projectName ? String(patch.projectName).trim().slice(0, 180) : null) : existing.projectName;
    const unitLabel = patch.unitLabel !== undefined ? (patch.unitLabel ? String(patch.unitLabel).trim().slice(0, 120) : null) : existing.unitLabel;
    const purchaseDate = patch.purchaseDate !== undefined ? normalizeDateString(patch.purchaseDate) : existing.purchaseDate;
    const amount =
      patch.amount !== undefined
        ? (patch.amount === null || String(patch.amount) === '' ? null : Number(patch.amount))
        : existing.amount;
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      throw new TenantDomainError(400, 'INVALID_AMOUNT', 'Amount must be a non-negative number.');
    }
    const currency = patch.currency !== undefined ? (String(patch.currency || 'INR').trim().toUpperCase().slice(0, 10) || 'INR') : existing.currency;
    const paymentStatus = patch.paymentStatus !== undefined ? (patch.paymentStatus ? String(patch.paymentStatus).trim().toUpperCase().slice(0, 48) : null) : existing.paymentStatus;
    const paymentMilestones = patch.paymentMilestones !== undefined ? normalizePaymentMilestones(patch.paymentMilestones) : existing.paymentMilestones;
    const registrationStatus = patch.registrationStatus !== undefined ? (patch.registrationStatus ? String(patch.registrationStatus).trim().slice(0, 80) : null) : existing.registrationStatus;
    const showAmountToCustomer = patch.showAmountToCustomer !== undefined ? Boolean(patch.showAmountToCustomer) : existing.showAmountToCustomer;
    const customerNotes = patch.customerNotes !== undefined ? (patch.customerNotes ? String(patch.customerNotes).trim().slice(0, 2000) : null) : existing.customerNotes;
    const internalNotes = patch.internalNotes !== undefined ? (patch.internalNotes ? String(patch.internalNotes).trim().slice(0, 2000) : null) : existing.internalNotes;
    const now = new Date().toISOString();
    const archivedAt = patch.archive === true ? existing.archivedAt || now : patch.archive === false ? null : existing.archivedAt;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE customer_purchases
           SET purchase_reference = $1, project_id = $2, project_name_raw = $3, property_number_raw = $4,
               purchase_date = $5::date, amount = $6, currency = $7, transaction_status = $8,
               payment_status = $9, payment_milestones_json = $10::jsonb, registration_status = $11,
               show_amount_to_customer = $12, customer_notes = $13, notes = $14,
               archived_at = $15::timestamptz, updated_at = $16::timestamptz
           WHERE organization_id = $17::uuid AND id = $18`,
          [
            purchaseReference, projectId, projectName, unitLabel,
            purchaseDate, amount, currency, transactionStatus,
            paymentStatus, JSON.stringify(paymentMilestones), registrationStatus,
            showAmountToCustomer, customerNotes, internalNotes,
            archivedAt, now, ctx.organizationId, bookingId,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `UPDATE customer_purchases
           SET purchase_reference = ?, project_id = ?, project_name_raw = ?, property_number_raw = ?,
               purchase_date = ?, amount = ?, currency = ?, transaction_status = ?,
               payment_status = ?, payment_milestones_json = ?, registration_status = ?,
               show_amount_to_customer = ?, customer_notes = ?, notes = ?,
               archived_at = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        )
        .run(
          purchaseReference, projectId, projectName, unitLabel,
          purchaseDate, amount, currency, transactionStatus,
          paymentStatus, JSON.stringify(paymentMilestones), registrationStatus,
          showAmountToCustomer ? 1 : 0, customerNotes, internalNotes,
          archivedAt, now, ctx.organizationId, bookingId
        );
    }

    const statusChanged =
      transactionStatus !== existing.transactionStatus ||
      paymentStatus !== existing.paymentStatus ||
      registrationStatus !== existing.registrationStatus ||
      customerNotes !== existing.customerNotes;

    if (statusChanged && !archivedAt) {
      const label = [projectName, unitLabel || purchaseReference].filter(Boolean).join(' · ') || 'Booking Record';
      await recordCustomerActivity({
        organizationId: ctx.organizationId,
        customerId: existing.customerId,
        activityType: 'BOOKING_STATUS_CHANGED',
        title: `Booking updated: ${label} — ${transactionStatus.replace(/_/g, ' ')}`,
        details: { bookingId, previousStatus: existing.transactionStatus, status: transactionStatus, paymentStatus },
        dedupeKey: `booking_status:${bookingId}:${transactionStatus}:${paymentStatus || ''}:${now.slice(0, 16)}`,
        occurredAt: now,
      });

      if (patch.notifyCustomer !== false) {
        await notificationIntelligenceService
          .emitNotification(ctx, {
            audienceType: 'CUSTOMER',
            customerId: existing.customerId,
            eventType: 'BOOKING_UPDATE',
            title: `Booking update: ${label}`,
            body: customerNotes || `Status updated to ${transactionStatus.replace(/_/g, ' ')}.`,
            deepLink: '/?section=bookings',
            groupKey: `booking:${bookingId}`,
            dedupeKey: `cust_booking_upd:${bookingId}:${now.slice(0, 16)}`,
          })
          .catch(() => {});
      }
    }

    return (await this.getBookingById(ctx, bookingId))!;
  },
};
