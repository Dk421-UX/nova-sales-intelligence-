/**
 * Private Tenant + Customer-Scoped Document Management Service
 *
 * Security invariants:
 * - Every document is strictly scoped to (organization_id, customer_id) with PostgreSQL FORCE RLS.
 * - Stored in private `tenant-customer-documents` bucket (`public: false`); zero public document URLs.
 * - Production fails closed if durable Supabase Storage is unreachable (never silently falls back to ephemeral disk).
 * - Every customer view/download re-verifies tenant ownership, customer ownership, active status,
 *   and expiry on the backend, issuing short-lived (60s) signed URLs or authenticated byte streams.
 * - Immutable audit trail recorded in `customer_document_events` and customer-safe `customer_activities`.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { notificationIntelligenceService } from '../notifications/notificationIntelligenceService.ts';
import {
  createSignedCustomerDocumentDownloadUrl,
  getPrivateCustomerDocumentBuffer,
  PRIVATE_CUSTOMER_DOCUMENTS_BUCKET,
  putPrivateCustomerDocument,
} from '../storage/objectStorage.ts';
import { TenantDomainError } from '../tenant/types.ts';

export const STANDARD_DOCUMENT_CATEGORIES = [
  'AGREEMENTS',
  'INVOICES',
  'RECEIPTS',
  'PROPERTY_DOCUMENTS',
  'PROJECT_DOCUMENTS',
  'IDENTITY_VERIFICATION',
  'OTHER',
] as const;

export type CustomerDocumentStatus = 'ACTIVE' | 'REPLACED' | 'REVOKED' | 'EXPIRED';

export interface StaffCustomerDocumentDto {
  id: string;
  organizationId: string;
  customerId: string;
  projectId: string | null;
  bookingId: string | null;
  title: string;
  description: string | null;
  category: string;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256: string;
  versionNumber: number;
  replacedByDocumentId: string | null;
  status: CustomerDocumentStatus;
  effectiveStatus: CustomerDocumentStatus;
  expiresAt: string | null;
  uploadedBy: string;
  revokedBy: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  firstViewedAt: string | null;
  lastDownloadedAt: string | null;
  downloadCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerVisibleDocumentDto {
  id: string;
  title: string;
  description: string | null;
  category: string;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  versionNumber: number;
  status: CustomerDocumentStatus;
  effectiveStatus: CustomerDocumentStatus;
  isNew: boolean;
  isUpdated: boolean;
  canDownload: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  projectId: string | null;
  bookingId: string | null;
  firstViewedAt: string | null;
  lastDownloadedAt: string | null;
  downloadCount: number;
  uploadedAt: string;
  updatedAt: string;
}

export interface CustomerDocumentEventDto {
  id: string;
  documentId: string;
  customerId: string;
  eventType: 'UPLOADED' | 'REPLACED' | 'VIEWED' | 'DOWNLOADED' | 'REVOKED';
  actorType: 'STAFF' | 'CUSTOMER' | 'SYSTEM';
  actorId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

function normalizeCategory(raw: unknown): string {
  const cleaned = String(raw || 'OTHER')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'OTHER';
}

function normalizeIsoOrNull(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    throw new TenantDomainError(400, 'INVALID_EXPIRY_DATE', 'Expiry date must be a valid ISO date.');
  }
  return new Date(ms).toISOString();
}

function computeEffectiveStatus(status: string, expiresAt: string | null): CustomerDocumentStatus {
  const upper = String(status || 'ACTIVE').toUpperCase() as CustomerDocumentStatus;
  if (upper === 'REVOKED' || upper === 'REPLACED' || upper === 'EXPIRED') return upper;
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    return 'EXPIRED';
  }
  return 'ACTIVE';
}

function mapStaffRow(r: any): StaffCustomerDocumentDto {
  const expiresAt = r.expires_at ? new Date(r.expires_at).toISOString() : null;
  const status = String(r.status || 'ACTIVE').toUpperCase() as CustomerDocumentStatus;
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: String(r.customer_id),
    projectId: r.project_id ? String(r.project_id) : null,
    bookingId: r.booking_id ? String(r.booking_id) : null,
    title: String(r.title),
    description: r.description ? String(r.description) : null,
    category: String(r.category || 'OTHER'),
    originalFilename: String(r.original_filename),
    mimeType: String(r.mime_type),
    fileSizeBytes: Number(r.file_size_bytes || 0),
    sha256: String(r.sha256 || ''),
    versionNumber: Number(r.version_number || 1),
    replacedByDocumentId: r.replaced_by_document_id ? String(r.replaced_by_document_id) : null,
    status,
    effectiveStatus: computeEffectiveStatus(status, expiresAt),
    expiresAt,
    uploadedBy: String(r.uploaded_by || 'staff'),
    revokedBy: r.revoked_by ? String(r.revoked_by) : null,
    revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
    revokeReason: r.revoke_reason ? String(r.revoke_reason) : null,
    firstViewedAt: r.first_viewed_at ? new Date(r.first_viewed_at).toISOString() : null,
    lastDownloadedAt: r.last_downloaded_at ? new Date(r.last_downloaded_at).toISOString() : null,
    downloadCount: Number(r.download_count || 0),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function toCustomerVisibleDto(d: StaffCustomerDocumentDto): CustomerVisibleDocumentDto {
  const canDownload = d.effectiveStatus === 'ACTIVE';
  return {
    id: d.id,
    title: d.title,
    description: d.description,
    category: d.category,
    originalFilename: d.originalFilename,
    mimeType: d.mimeType,
    fileSizeBytes: d.fileSizeBytes,
    versionNumber: d.versionNumber,
    status: d.status,
    effectiveStatus: d.effectiveStatus,
    isNew: canDownload && !d.firstViewedAt,
    isUpdated: canDownload && d.versionNumber > 1,
    canDownload,
    expiresAt: d.expiresAt,
    revokedAt: d.revokedAt,
    projectId: d.projectId,
    bookingId: d.bookingId,
    firstViewedAt: d.firstViewedAt,
    lastDownloadedAt: d.lastDownloadedAt,
    downloadCount: d.downloadCount,
    uploadedAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

function assertStaffContext(ctx: ScopeContext): void {
  if (!ctx?.organizationId) {
    throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Active company context is required.');
  }
}

async function assertCustomerExistsInTenant(ctx: ScopeContext, customerId: string): Promise<{ customerName: string }> {
  const cleanId = String(customerId || '').trim();
  if (!cleanId) {
    throw new TenantDomainError(400, 'CUSTOMER_REQUIRED', 'Customer ID is required.');
  }
  if (isPostgresEnabled()) {
    const row = await runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT customer_name, customer_status, deleted_at FROM customers WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
        [ctx.organizationId, cleanId]
      );
      return res.rows[0] || null;
    });
    if (!row || row.deleted_at || String(row.customer_status || '').toUpperCase() === 'DELETED') {
      throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');
    }
    return { customerName: String(row.customer_name || 'Customer') };
  }

  const row = getDb()
    .prepare(`SELECT customer_name, customer_status, deleted_at FROM customers WHERE organization_id = ? AND id = ? LIMIT 1`)
    .get(ctx.organizationId, cleanId) as any;
  if (!row || row.deleted_at || String(row.customer_status || '').toUpperCase() === 'DELETED') {
    throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this company workspace.');
  }
  return { customerName: String(row.customer_name || 'Customer') };
}

async function recordCustomerActivitySafe(input: {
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
            [
              actId,
              input.organizationId,
              input.customerId,
              input.activityType,
              input.title,
              JSON.stringify(input.details),
              input.dedupeKey,
              input.occurredAt,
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
         ) VALUES (?, ?, ?, ?, ?, ?, 'RELATIONSHIP_SPACE', ?, 'system', ?, ?)`
      )
      .run(
        actId,
        input.organizationId,
        input.customerId,
        input.activityType,
        input.title,
        JSON.stringify(input.details),
        input.dedupeKey,
        input.occurredAt,
        input.occurredAt
      );
  } catch {}
}

export const customerDocumentService = {
  async listForStaff(ctx: ScopeContext, customerId: string): Promise<StaffCustomerDocumentDto[]> {
    assertStaffContext(ctx);
    await assertCustomerExistsInTenant(ctx, customerId);

    if (isPostgresEnabled()) {
      const rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_documents
           WHERE organization_id = $1::uuid AND customer_id = $2
           ORDER BY created_at DESC LIMIT 100`,
          [ctx.organizationId, customerId]
        );
        return res.rows;
      });
      return rows.map(mapStaffRow);
    }

    const rows = getDb()
      .prepare(
        `SELECT * FROM customer_documents
         WHERE organization_id = ? AND customer_id = ?
         ORDER BY created_at DESC LIMIT 100`
      )
      .all(ctx.organizationId, customerId) as any[];
    return rows.map(mapStaffRow);
  },

  async listVisibleForCustomer(organizationId: string, customerId: string): Promise<CustomerVisibleDocumentDto[]> {
    if (!organizationId || !customerId) return [];
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await withPostgresTransaction(
        { readOnly: true, tenantContext: { organizationId, source: 'system' } },
        async db => {
          try {
            await db.query(`SAVEPOINT sp_cust_docs_list`);
            const res = await db.query<any>(
              `SELECT * FROM customer_documents
               WHERE organization_id = $1::uuid AND customer_id = $2 AND status <> 'REPLACED'
               ORDER BY created_at DESC LIMIT 100`,
              [organizationId, customerId]
            );
            await db.query(`RELEASE SAVEPOINT sp_cust_docs_list`);
            return res.rows;
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_cust_docs_list`); } catch {}
            return [];
          }
        }
      );
    } else {
      try {
        rows = getDb()
          .prepare(
            `SELECT * FROM customer_documents
             WHERE organization_id = ? AND customer_id = ? AND status <> 'REPLACED'
             ORDER BY created_at DESC LIMIT 100`
          )
          .all(organizationId, customerId) as any[];
      } catch {
        rows = [];
      }
    }
    return rows.map(r => toCustomerVisibleDto(mapStaffRow(r)));
  },

  async uploadDocument(
    ctx: ScopeContext,
    input: {
      customerId: string;
      title: string;
      description?: string | null;
      category?: string | null;
      expiresAt?: string | null;
      projectId?: string | null;
      bookingId?: string | null;
      originalFilename: string;
      buffer: Buffer;
      declaredMime?: string | null;
      notifyCustomer?: boolean;
    }
  ): Promise<StaffCustomerDocumentDto> {
    assertStaffContext(ctx);
    await assertCustomerExistsInTenant(ctx, input.customerId);

    const title = String(input.title || '').trim();
    if (!title || title.length > 180) {
      throw new TenantDomainError(400, 'INVALID_DOCUMENT_TITLE', 'Document title is required (1–180 characters).');
    }
    const description = input.description ? String(input.description).trim().slice(0, 1000) : null;
    const category = normalizeCategory(input.category);
    const expiresAt = normalizeIsoOrNull(input.expiresAt);
    const projectId = input.projectId ? String(input.projectId).trim().slice(0, 120) : null;
    const bookingId = input.bookingId ? String(input.bookingId).trim().slice(0, 120) : null;

    const docId = `cdoc_${crypto.randomUUID().slice(0, 12)}`;
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';
    const now = new Date().toISOString();

    let stored;
    try {
      stored = await putPrivateCustomerDocument({
        organizationId: ctx.organizationId,
        customerId: input.customerId,
        documentId: docId,
        originalFilename: input.originalFilename,
        buffer: input.buffer,
        declaredMime: input.declaredMime,
      });
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : 'Document storage failed.';
      const isStorage = /Durable private document storage|Supabase private document/i.test(msg);
      throw new TenantDomainError(
        isStorage ? 503 : 400,
        isStorage ? 'DOCUMENT_STORAGE_UNAVAILABLE' : 'INVALID_DOCUMENT_FILE',
        msg
      );
    }

    const evtId = `cdoc_evt_${crypto.randomUUID().slice(0, 12)}`;
    const safeFilename = String(input.originalFilename || `document${stored.ext}`).trim().slice(0, 180);

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO customer_documents (
             id, organization_id, customer_id, project_id, booking_id,
             title, description, category, original_filename,
             storage_bucket, storage_key, mime_type, file_size_bytes, sha256,
             version_number, status, expires_at, uploaded_by, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13, $14,
             1, 'ACTIVE', $15::timestamptz, $16, $17::timestamptz, $17::timestamptz
           )`,
          [
            docId,
            ctx.organizationId,
            input.customerId,
            projectId,
            bookingId,
            title,
            description,
            category,
            safeFilename,
            PRIVATE_CUSTOMER_DOCUMENTS_BUCKET,
            stored.storageKey,
            stored.mimeType,
            stored.sizeBytes,
            stored.sha256,
            expiresAt,
            actor,
            now,
          ]
        );
        await db.query(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES ($1, $2::uuid, $3, $4, 'UPLOADED', 'STAFF', $5, $6::jsonb, $7::timestamptz)`,
          [
            evtId,
            ctx.organizationId,
            docId,
            input.customerId,
            actor,
            JSON.stringify({ category, fileSizeBytes: stored.sizeBytes, mimeType: stored.mimeType, versionNumber: 1 }),
            now,
          ]
        );
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO customer_documents (
             id, organization_id, customer_id, project_id, booking_id,
             title, description, category, original_filename,
             storage_bucket, storage_key, mime_type, file_size_bytes, sha256,
             version_number, status, expires_at, uploaded_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ACTIVE', ?, ?, ?, ?)`
        ).run(
          docId,
          ctx.organizationId,
          input.customerId,
          projectId,
          bookingId,
          title,
          description,
          category,
          safeFilename,
          PRIVATE_CUSTOMER_DOCUMENTS_BUCKET,
          stored.storageKey,
          stored.mimeType,
          stored.sizeBytes,
          stored.sha256,
          expiresAt,
          actor,
          now,
          now
        );
        db.prepare(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, 'UPLOADED', 'STAFF', ?, ?, ?)`
        ).run(
          evtId,
          ctx.organizationId,
          docId,
          input.customerId,
          actor,
          JSON.stringify({ category, fileSizeBytes: stored.sizeBytes, mimeType: stored.mimeType, versionNumber: 1 }),
          now
        );
      })();
    }

    await recordCustomerActivitySafe({
      organizationId: ctx.organizationId,
      customerId: input.customerId,
      activityType: 'DOCUMENT_UPLOADED',
      title: `New document shared: ${title}`,
      details: { documentId: docId, category, versionNumber: 1 },
      dedupeKey: `doc_upload:${docId}`,
      occurredAt: now,
    });

    if (input.notifyCustomer !== false) {
      await notificationIntelligenceService
        .emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: input.customerId,
          eventType: 'DOCUMENT_SHARED',
          title: `New document shared: ${title}`,
          body: description || `A new ${category.replace(/_/g, ' ').toLowerCase()} document is ready in My Documents.`,
          deepLink: '/?section=documents',
          groupKey: `doc:${docId}`,
          dedupeKey: `cust_doc_shared:${docId}`,
        })
        .catch(() => {});
    }

    return (await this.getStaffDocumentById(ctx, docId))!;
  },

  async replaceDocument(
    ctx: ScopeContext,
    existingDocumentId: string,
    input: {
      expectedCustomerId?: string;
      title?: string;
      description?: string | null;
      category?: string | null;
      expiresAt?: string | null;
      originalFilename: string;
      buffer: Buffer;
      declaredMime?: string | null;
      notifyCustomer?: boolean;
    }
  ): Promise<StaffCustomerDocumentDto> {
    assertStaffContext(ctx);
    const prev = await this.getStaffDocumentById(ctx, existingDocumentId);
    if (!prev || (input.expectedCustomerId && prev.customerId !== input.expectedCustomerId)) {
      throw new TenantDomainError(404, 'DOCUMENT_NOT_FOUND', 'Document not found in this company workspace.');
    }
    if (prev.status === 'REVOKED') {
      throw new TenantDomainError(409, 'DOCUMENT_REVOKED', 'Cannot replace a revoked document. Upload a new document instead.');
    }

    const newDocId = `cdoc_${crypto.randomUUID().slice(0, 12)}`;
    const nextVersion = prev.versionNumber + 1;
    const title = input.title !== undefined ? String(input.title).trim() : prev.title;
    if (!title || title.length > 180) {
      throw new TenantDomainError(400, 'INVALID_DOCUMENT_TITLE', 'Document title is required (1–180 characters).');
    }
    const description = input.description !== undefined ? (input.description ? String(input.description).trim().slice(0, 1000) : null) : prev.description;
    const category = input.category !== undefined ? normalizeCategory(input.category) : prev.category;
    const expiresAt = input.expiresAt !== undefined ? normalizeIsoOrNull(input.expiresAt) : prev.expiresAt;
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';
    const now = new Date().toISOString();

    // Upload replacement BEFORE modifying DB so storage failure preserves the existing document untouched
    let stored;
    try {
      stored = await putPrivateCustomerDocument({
        organizationId: ctx.organizationId,
        customerId: prev.customerId,
        documentId: newDocId,
        originalFilename: input.originalFilename,
        buffer: input.buffer,
        declaredMime: input.declaredMime,
      });
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : 'Replacement document storage failed.';
      const isStorage = /Durable private document storage|Supabase private document/i.test(msg);
      throw new TenantDomainError(
        isStorage ? 503 : 400,
        isStorage ? 'DOCUMENT_STORAGE_UNAVAILABLE' : 'INVALID_DOCUMENT_FILE',
        msg
      );
    }

    const safeFilename = String(input.originalFilename || `document${stored.ext}`).trim().slice(0, 180);
    const evtId = `cdoc_evt_${crypto.randomUUID().slice(0, 12)}`;
    const prevEvtId = `cdoc_evt_${crypto.randomUUID().slice(0, 12)}`;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO customer_documents (
             id, organization_id, customer_id, project_id, booking_id,
             title, description, category, original_filename,
             storage_bucket, storage_key, mime_type, file_size_bytes, sha256,
             version_number, status, expires_at, uploaded_by, created_at, updated_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13, $14,
             $15, 'ACTIVE', $16::timestamptz, $17, $18::timestamptz, $18::timestamptz
           )`,
          [
            newDocId,
            ctx.organizationId,
            prev.customerId,
            prev.projectId,
            prev.bookingId,
            title,
            description,
            category,
            safeFilename,
            PRIVATE_CUSTOMER_DOCUMENTS_BUCKET,
            stored.storageKey,
            stored.mimeType,
            stored.sizeBytes,
            stored.sha256,
            nextVersion,
            expiresAt,
            actor,
            now,
          ]
        );
        await db.query(
          `UPDATE customer_documents
           SET status = 'REPLACED', replaced_by_document_id = $1, updated_at = $2::timestamptz
           WHERE organization_id = $3::uuid AND id = $4`,
          [newDocId, now, ctx.organizationId, prev.id]
        );
        await db.query(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES
             ($1, $2::uuid, $3, $4, 'REPLACED', 'STAFF', $5, $6::jsonb, $7::timestamptz),
             ($8, $2::uuid, $9, $4, 'UPLOADED', 'STAFF', $5, $10::jsonb, $7::timestamptz)`,
          [
            prevEvtId,
            ctx.organizationId,
            prev.id,
            prev.customerId,
            actor,
            JSON.stringify({ replacedByDocumentId: newDocId, nextVersion }),
            now,
            evtId,
            newDocId,
            JSON.stringify({ replacesDocumentId: prev.id, versionNumber: nextVersion, fileSizeBytes: stored.sizeBytes }),
          ]
        );
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO customer_documents (
             id, organization_id, customer_id, project_id, booking_id,
             title, description, category, original_filename,
             storage_bucket, storage_key, mime_type, file_size_bytes, sha256,
             version_number, status, expires_at, uploaded_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
        ).run(
          newDocId,
          ctx.organizationId,
          prev.customerId,
          prev.projectId,
          prev.bookingId,
          title,
          description,
          category,
          safeFilename,
          PRIVATE_CUSTOMER_DOCUMENTS_BUCKET,
          stored.storageKey,
          stored.mimeType,
          stored.sizeBytes,
          stored.sha256,
          nextVersion,
          expiresAt,
          actor,
          now,
          now
        );
        db.prepare(
          `UPDATE customer_documents SET status = 'REPLACED', replaced_by_document_id = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(newDocId, now, ctx.organizationId, prev.id);
        db.prepare(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, 'REPLACED', 'STAFF', ?, ?, ?)`
        ).run(
          prevEvtId,
          ctx.organizationId,
          prev.id,
          prev.customerId,
          actor,
          JSON.stringify({ replacedByDocumentId: newDocId, nextVersion }),
          now
        );
        db.prepare(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, 'UPLOADED', 'STAFF', ?, ?, ?)`
        ).run(
          evtId,
          ctx.organizationId,
          newDocId,
          prev.customerId,
          actor,
          JSON.stringify({ replacesDocumentId: prev.id, versionNumber: nextVersion, fileSizeBytes: stored.sizeBytes }),
          now
        );
      })();
    }

    await recordCustomerActivitySafe({
      organizationId: ctx.organizationId,
      customerId: prev.customerId,
      activityType: 'DOCUMENT_REPLACED',
      title: `Updated document (v${nextVersion}): ${title}`,
      details: { documentId: newDocId, previousDocumentId: prev.id, versionNumber: nextVersion },
      dedupeKey: `doc_replace:${newDocId}`,
      occurredAt: now,
    });

    if (input.notifyCustomer !== false) {
      await notificationIntelligenceService
        .emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: prev.customerId,
          eventType: 'DOCUMENT_SHARED',
          title: `Document updated: ${title}`,
          body: `Version ${nextVersion} of "${title}" is now available in My Documents.`,
          deepLink: '/?section=documents',
          groupKey: `doc:${newDocId}`,
          dedupeKey: `cust_doc_replaced:${newDocId}`,
        })
        .catch(() => {});
    }

    return (await this.getStaffDocumentById(ctx, newDocId))!;
  },

  async revokeDocument(
    ctx: ScopeContext,
    documentId: string,
    reason?: string | null,
    expectedCustomerId?: string
  ): Promise<StaffCustomerDocumentDto> {
    assertStaffContext(ctx);
    const existing = await this.getStaffDocumentById(ctx, documentId);
    if (!existing || (expectedCustomerId && existing.customerId !== expectedCustomerId)) {
      throw new TenantDomainError(404, 'DOCUMENT_NOT_FOUND', 'Document not found in this company workspace.');
    }
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'staff';
    const now = new Date().toISOString();
    const cleanReason = reason ? String(reason).trim().slice(0, 240) : 'Access revoked by company administrator';
    const evtId = `cdoc_evt_${crypto.randomUUID().slice(0, 12)}`;

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `UPDATE customer_documents
           SET status = 'REVOKED', revoked_by = $1, revoked_at = $2::timestamptz, revoke_reason = $3, updated_at = $2::timestamptz
           WHERE organization_id = $4::uuid AND id = $5`,
          [actor, now, cleanReason, ctx.organizationId, documentId]
        );
        await db.query(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES ($1, $2::uuid, $3, $4, 'REVOKED', 'STAFF', $5, $6::jsonb, $7::timestamptz)`,
          [evtId, ctx.organizationId, documentId, existing.customerId, actor, JSON.stringify({ reason: cleanReason }), now]
        );
      });
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `UPDATE customer_documents SET status = 'REVOKED', revoked_by = ?, revoked_at = ?, revoke_reason = ?, updated_at = ?
           WHERE organization_id = ? AND id = ?`
        ).run(actor, now, cleanReason, now, ctx.organizationId, documentId);
        db.prepare(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, 'REVOKED', 'STAFF', ?, ?, ?)`
        ).run(evtId, ctx.organizationId, documentId, existing.customerId, actor, JSON.stringify({ reason: cleanReason }), now);
      })();
    }

    return (await this.getStaffDocumentById(ctx, documentId))!;
  },

  async getStaffDocumentById(ctx: ScopeContext, documentId: string): Promise<StaffCustomerDocumentDto | null> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      const row = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_documents WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, documentId]
        );
        return res.rows[0] || null;
      });
      return row ? mapStaffRow(row) : null;
    }
    const row = getDb()
      .prepare(`SELECT * FROM customer_documents WHERE organization_id = ? AND id = ? LIMIT 1`)
      .get(ctx.organizationId, documentId) as any;
    return row ? mapStaffRow(row) : null;
  },

  async listDocumentEvents(
    ctx: ScopeContext,
    documentId: string,
    expectedCustomerId?: string
  ): Promise<CustomerDocumentEventDto[]> {
    assertStaffContext(ctx);
    if (expectedCustomerId) {
      const doc = await this.getStaffDocumentById(ctx, documentId);
      if (!doc || doc.customerId !== expectedCustomerId) {
        throw new TenantDomainError(404, 'DOCUMENT_NOT_FOUND', 'Document not found in this company workspace.');
      }
    }
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_document_events
           WHERE organization_id = $1::uuid AND document_id = $2
           ORDER BY created_at DESC LIMIT 100`,
          [ctx.organizationId, documentId]
        );
        return res.rows;
      });
    } else {
      rows = getDb()
        .prepare(
          `SELECT * FROM customer_document_events
           WHERE organization_id = ? AND document_id = ?
           ORDER BY created_at DESC LIMIT 100`
        )
        .all(ctx.organizationId, documentId) as any[];
    }
    return rows.map(r => ({
      id: String(r.id),
      documentId: String(r.document_id),
      customerId: String(r.customer_id),
      eventType: r.event_type,
      actorType: r.actor_type,
      actorId: r.actor_id ? String(r.actor_id) : null,
      metadata: typeof r.metadata_json === 'object' && r.metadata_json ? r.metadata_json : (() => { try { return JSON.parse(String(r.metadata_json || '{}')); } catch { return {}; } })(),
      createdAt: new Date(r.created_at).toISOString(),
    }));
  },

  /**
   * Authorizes a customer document view/download with strict (organizationId, customerId, documentId)
   * verification. Rejects cross-customer/cross-tenant ID tampering (404), revoked (403), and expired/replaced (410).
   */
  async authorizeCustomerDownload(input: {
    organizationId: string;
    customerId: string;
    documentId: string;
    mode?: 'view' | 'download';
    ttlSeconds?: number;
  }): Promise<{
    document: CustomerVisibleDocumentDto;
    provider: 'supabase' | 'local-private';
    signedUrl: string | null;
    expiresInSeconds: number;
    buffer: Buffer | null;
    mimeType: string;
    filename: string;
  }> {
    const mode = input.mode === 'view' ? 'view' : 'download';
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await withPostgresTransaction(
        { readOnly: true, tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          const res = await db.query<any>(
            `SELECT * FROM customer_documents
             WHERE organization_id = $1::uuid AND customer_id = $2 AND id = $3 LIMIT 1`,
            [input.organizationId, input.customerId, input.documentId]
          );
          return res.rows[0] || null;
        }
      );
    } else {
      row = getDb()
        .prepare(
          `SELECT * FROM customer_documents
           WHERE organization_id = ? AND customer_id = ? AND id = ? LIMIT 1`
        )
        .get(input.organizationId, input.customerId, input.documentId) as any;
    }

    if (!row) {
      throw new TenantDomainError(404, 'DOCUMENT_NOT_FOUND', 'Document not found in your personal space.');
    }
    const mapped = mapStaffRow(row);
    if (mapped.effectiveStatus === 'REVOKED') {
      throw new TenantDomainError(403, 'DOCUMENT_REVOKED', 'Access to this document has been revoked by your company.');
    }
    if (mapped.effectiveStatus === 'REPLACED') {
      throw new TenantDomainError(410, 'DOCUMENT_REPLACED', 'This document version has been replaced by a newer version.');
    }
    if (mapped.effectiveStatus === 'EXPIRED') {
      throw new TenantDomainError(410, 'DOCUMENT_EXPIRED', 'This document has expired and is no longer available for download.');
    }

    const storageKey = String(row.storage_key);
    const signed = await createSignedCustomerDocumentDownloadUrl({
      organizationId: input.organizationId,
      customerId: input.customerId,
      storageKey,
      downloadFilename: mapped.originalFilename,
      ttlSeconds: input.ttlSeconds ?? 60,
    });

    let buffer: Buffer | null = null;
    if (!signed.signedUrl) {
      buffer = await getPrivateCustomerDocumentBuffer({
        organizationId: input.organizationId,
        customerId: input.customerId,
        storageKey,
      });
    }

    // Record audit event & access metrics
    const now = new Date().toISOString();
    const evtId = `cdoc_evt_${crypto.randomUUID().slice(0, 12)}`;
    const eventType = mode === 'view' ? 'VIEWED' : 'DOWNLOADED';
    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          await db.query(
            `UPDATE customer_documents
             SET first_viewed_at = COALESCE(first_viewed_at, $1::timestamptz),
                 last_downloaded_at = CASE WHEN $2 = 'DOWNLOADED' THEN $1::timestamptz ELSE last_downloaded_at END,
                 download_count = download_count + CASE WHEN $2 = 'DOWNLOADED' THEN 1 ELSE 0 END,
                 updated_at = $1::timestamptz
             WHERE organization_id = $3::uuid AND customer_id = $4 AND id = $5`,
            [now, eventType, input.organizationId, input.customerId, mapped.id]
          );
          await db.query(
            `INSERT INTO customer_document_events (
               id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, 'CUSTOMER', $4, $6::jsonb, $7::timestamptz)`,
            [evtId, input.organizationId, mapped.id, input.customerId, eventType, JSON.stringify({ provider: signed.provider, mode }), now]
          );
        }
      );
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `UPDATE customer_documents
           SET first_viewed_at = COALESCE(first_viewed_at, ?),
               last_downloaded_at = CASE WHEN ? = 'DOWNLOADED' THEN ? ELSE last_downloaded_at END,
               download_count = download_count + CASE WHEN ? = 'DOWNLOADED' THEN 1 ELSE 0 END,
               updated_at = ?
           WHERE organization_id = ? AND customer_id = ? AND id = ?`
        ).run(now, eventType, now, eventType, now, input.organizationId, input.customerId, mapped.id);
        db.prepare(
          `INSERT INTO customer_document_events (
             id, organization_id, document_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, ?, 'CUSTOMER', ?, ?, ?)`
        ).run(evtId, input.organizationId, mapped.id, input.customerId, eventType, input.customerId, JSON.stringify({ provider: signed.provider, mode }), now);
      })();
    }

    const hourBucket = now.slice(0, 13);
    await recordCustomerActivitySafe({
      organizationId: input.organizationId,
      customerId: input.customerId,
      activityType: 'DOCUMENT_ACCESSED',
      title: `${mode === 'view' ? 'Viewed' : 'Downloaded'} document: ${mapped.title}`,
      details: { documentId: mapped.id, mode },
      dedupeKey: `doc_access:${mapped.id}:${mode}:${hourBucket}`,
      occurredAt: now,
    });

    return {
      document: toCustomerVisibleDto({
        ...mapped,
        firstViewedAt: mapped.firstViewedAt || now,
        lastDownloadedAt: eventType === 'DOWNLOADED' ? now : mapped.lastDownloadedAt,
        downloadCount: mapped.downloadCount + (eventType === 'DOWNLOADED' ? 1 : 0),
      }),
      provider: signed.provider,
      signedUrl: signed.signedUrl,
      expiresInSeconds: signed.expiresInSeconds,
      buffer,
      mimeType: mapped.mimeType,
      filename: mapped.originalFilename,
    };
  },

  async authorizeStaffDownload(
    ctx: ScopeContext,
    documentId: string,
    expectedCustomerId?: string
  ): Promise<{
    document: StaffCustomerDocumentDto;
    provider: 'supabase' | 'local-private';
    signedUrl: string | null;
    expiresInSeconds: number;
    buffer: Buffer | null;
    mimeType: string;
    filename: string;
  }> {
    assertStaffContext(ctx);
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM customer_documents WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
          [ctx.organizationId, documentId]
        );
        return res.rows[0] || null;
      });
    } else {
      row = getDb()
        .prepare(`SELECT * FROM customer_documents WHERE organization_id = ? AND id = ? LIMIT 1`)
        .get(ctx.organizationId, documentId) as any;
    }
    if (!row || (expectedCustomerId && String(row.customer_id) !== expectedCustomerId)) {
      throw new TenantDomainError(404, 'DOCUMENT_NOT_FOUND', 'Document not found in this company workspace.');
    }
    const mapped = mapStaffRow(row);
    const storageKey = String(row.storage_key);
    const signed = await createSignedCustomerDocumentDownloadUrl({
      organizationId: ctx.organizationId,
      customerId: mapped.customerId,
      storageKey,
      downloadFilename: mapped.originalFilename,
      ttlSeconds: 60,
    });
    let buffer: Buffer | null = null;
    if (!signed.signedUrl) {
      buffer = await getPrivateCustomerDocumentBuffer({
        organizationId: ctx.organizationId,
        customerId: mapped.customerId,
        storageKey,
      });
    }
    return {
      document: mapped,
      provider: signed.provider,
      signedUrl: signed.signedUrl,
      expiresInSeconds: signed.expiresInSeconds,
      buffer,
      mimeType: mapped.mimeType,
      filename: mapped.originalFilename,
    };
  },
};
