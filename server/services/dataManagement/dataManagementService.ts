/**
 * VIYAAN AI — Phase 7 Unified Enterprise Data Management, Recovery & Storage Consistency Engine
 *
 * Provides one authoritative, multi-tenant, RBAC-governed framework for:
 * - Application-wide data category visibility, record counts, and measurable object storage usage.
 * - Standard operations: Delete One, Delete Selected, Clear Section, Clear Filtered,
 *   Clear All Eligible, Archive, Restore, Permanent Delete, and Purge Expired Trash.
 * - Safe Clear History semantics that NEVER delete underlying business entities (customers, bookings,
 *   projects, active campaigns, or immutable legal/financial audit trails).
 * - Fail-closed object storage deletion + durable `storage_cleanup_queue` + orphan reconciliation.
 * - Configurable recovery windows (default 30 days) with Trash inspection and one-click restore.
 * - Immutable `data_deletion_audit_logs` + asynchronous `data_management_jobs` progress for large deletes.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { customerRepository } from '../../repositories/customerRepository.ts';
import { invalidateBusinessPulseCache } from '../intelligence/universalBusinessInsightsService.ts';
import { escapeCsvFormulaCell } from '../communications/templateRegistry.ts';
import {
  deletePrivateCustomerDocumentStrict,
  deleteTenantManagedObjectStrict,
  listTenantStoredObjects,
  PRIVATE_CUSTOMER_DOCUMENTS_BUCKET,
  PRIVATE_IMPORTS_BUCKET,
  PUBLIC_TENANT_BRANDING_BUCKET,
} from '../storage/objectStorage.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';

export type DataManagementCategory =
  | 'customers'
  | 'customer_documents'
  | 'campaigns_updates'
  | 'templates'
  | 'notification_history'
  | 'communication_history'
  | 'activity_history'
  | 'search_ai_history'
  | 'import_history'
  | 'temporary_records'
  | 'properties';

export type DataOperationType =
  | 'DELETE_ONE'
  | 'DELETE_SELECTED'
  | 'CLEAR_SECTION'
  | 'CLEAR_FILTERED'
  | 'CLEAR_ALL_ELIGIBLE'
  | 'ARCHIVE'
  | 'RESTORE'
  | 'PERMANENT_DELETE'
  | 'PURGE_EXPIRED_TRASH'
  | 'STORAGE_RECONCILE';

export interface DataRetentionPolicyDto {
  organizationId: string;
  recoveryWindowDays: number;
  notificationHistoryDays: number;
  communicationHistoryDays: number;
  temporaryRecordsDays: number;
  protectFinancialRecords: boolean;
  protectAuditLogs: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface DataCategorySummaryDto {
  key: DataManagementCategory;
  title: string;
  description: string;
  plainLanguageNote: string;
  activeCount: number;
  archivedCount: number;
  deletedCount: number;
  storageBytes: number | null;
  supportsSoftDelete: boolean;
  supportsArchive: boolean;
  supportsRestore: boolean;
  supportsClearHistory: boolean;
  isHistoryCategory: boolean;
  legalProtectionNote: string | null;
}

export interface DataCategoryRecordItem {
  id: string;
  category: DataManagementCategory;
  title: string;
  subtitle: string;
  status: string;
  isDeleted: boolean;
  isArchived: boolean;
  sizeBytes: number | null;
  createdAt: string;
  deletedAt: string | null;
  recoveryExpiresAt: string | null;
  daysRemaining: number | null;
  canRestore: boolean;
  canPermanentlyDelete: boolean;
  protectedReason: string | null;
  metadata?: Record<string, unknown>;
}

export interface OperationImpactPreviewDto {
  category: DataManagementCategory;
  operationType: DataOperationType;
  affectedCount: number;
  relatedAffectedCount: number;
  filesAffectedCount: number;
  protectedBlockedCount: number;
  restorable: boolean;
  recoveryWindowDays: number;
  recoveryExpiresAt: string | null;
  isPermanent: boolean;
  requiresExtraConfirmation: boolean;
  confirmationPhrase: string | null;
  willRunAsync: boolean;
  plainLanguageSummary: string;
  warnings: string[];
}

export interface DataOperationRequest {
  category: DataManagementCategory;
  operationType: DataOperationType;
  ids?: string[];
  search?: string;
  statusFilter?: string;
  olderThanDays?: number;
  reason?: string;
  confirmPermanent?: boolean;
  confirmationPhrase?: string;
  idempotencyKey?: string;
  /** When true and affected volume exceeds async threshold, returns QUEUED/RUNNING job immediately and processes in background chunks. */
  asyncIfLarge?: boolean;
  /** Test-only injection for verifying fail-closed storage deletion behavior */
  simulateStorageError?: string | null;
}

export interface DataManagementJobDto {
  id: string;
  organizationId: string;
  operationType: DataOperationType;
  category: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'PARTIAL' | 'FAILED' | 'CANCELLED';
  totalItems: number;
  processedItems: number;
  failedItems: number;
  progressPercent: number;
  summary: Record<string, unknown>;
  errorMessage: string | null;
  requestedBy: string;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeletionAuditLogDto {
  id: string;
  jobId: string | null;
  operationType: string;
  category: string;
  actionMode: string;
  affectedCount: number;
  relatedAffectedCount: number;
  filesAffectedCount: number;
  restorable: boolean;
  recoveryExpiresAt: string | null;
  actorUserId: string;
  actorLabel: string | null;
  reason: string | null;
  filterSummary: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface StorageReconciliationReportDto {
  organizationId: string;
  scannedAt: string;
  totalObjectsFound: number;
  totalStoredBytes: number;
  buckets: Record<string, { objectCount: number; totalBytes: number }>;
  orphanObjects: Array<{
    bucket: string;
    assetKind: 'CUSTOMER_DOCUMENT' | 'IMPORT_SOURCE' | 'BRANDING_ASSET';
    storageKey: string;
    sizeBytes: number;
  }>;
  missingObjectReferences: Array<{
    entityType: 'customer_document' | 'import' | 'branding';
    entityId: string;
    bucket: string;
    storageKey: string;
  }>;
  pendingCleanupQueueCount: number;
  failedCleanupQueueCount: number;
  safePolicyNote: string;
}

const ASYNC_JOB_THRESHOLD = 200;

const CATEGORY_META: Record<
  DataManagementCategory,
  Omit<DataCategorySummaryDto, 'activeCount' | 'archivedCount' | 'deletedCount' | 'storageBytes'>
> = {
  customers: {
    key: 'customers',
    title: 'Customer Profiles',
    description: 'Active and soft-deleted customer accounts in your workspace.',
    plainLanguageNote:
      'Deleting a customer moves them to Trash and revokes their portal link and push devices immediately. Customers with purchase records are protected from permanent deletion.',
    supportsSoftDelete: true,
    supportsArchive: false,
    supportsRestore: true,
    supportsClearHistory: false,
    isHistoryCategory: false,
    legalProtectionNote: 'Customers with financial purchase records cannot be permanently destroyed.',
  },
  customer_documents: {
    key: 'customer_documents',
    title: 'Shared Customer Documents',
    description: 'Private PDF, Office, and image files shared with customers.',
    plainLanguageNote:
      'Deleting a document revokes customer download access and moves it to Trash. Permanent deletion removes the stored file safely and never hides storage errors.',
    supportsSoftDelete: true,
    supportsArchive: false,
    supportsRestore: true,
    supportsClearHistory: false,
    isHistoryCategory: false,
    legalProtectionNote: 'Private documents are stored per customer and deleted fail-closed from object storage.',
  },
  campaigns_updates: {
    key: 'campaigns_updates',
    title: 'Campaigns & Customer Updates',
    description: 'Completed, draft, scheduled, archived, and deleted updates.',
    plainLanguageNote:
      'Clearing campaign history only removes completed, draft, cancelled, or archived items. Running or scheduled campaigns are protected automatically.',
    supportsSoftDelete: true,
    supportsArchive: true,
    supportsRestore: true,
    supportsClearHistory: true,
    isHistoryCategory: true,
    legalProtectionNote: 'Active or scheduled campaigns are excluded from history clearing.',
  },
  templates: {
    key: 'templates',
    title: 'Message Templates',
    description: 'Reusable update and WhatsApp message templates.',
    plainLanguageNote:
      'Archiving or deleting a template removes it from new campaigns without altering any messages already sent to customers.',
    supportsSoftDelete: true,
    supportsArchive: true,
    supportsRestore: true,
    supportsClearHistory: false,
    isHistoryCategory: false,
    legalProtectionNote: 'Historical sent messages keep their own rendered text intact.',
  },
  notification_history: {
    key: 'notification_history',
    title: 'Notification History',
    description: 'Past in-app alerts and notification feed entries.',
    plainLanguageNote:
      'Clearing notification history removes old notification entries without revoking customer portal access or disabling browser push.',
    supportsSoftDelete: false,
    supportsArchive: false,
    supportsRestore: false,
    supportsClearHistory: true,
    isHistoryCategory: true,
    legalProtectionNote: 'Does not revoke customer tokens or push subscriptions.',
  },
  communication_history: {
    key: 'communication_history',
    title: 'Communication & Delivery History',
    description: 'Finished outbound messages and WhatsApp distribution batches.',
    plainLanguageNote:
      'Clearing communication history removes completed, delivered, failed, or cancelled logs. Your customers, consents, and active queued jobs stay untouched.',
    supportsSoftDelete: false,
    supportsArchive: false,
    supportsRestore: false,
    supportsClearHistory: true,
    isHistoryCategory: true,
    legalProtectionNote: 'Never deletes customer profiles, consents, or in-flight queued messages.',
  },
  activity_history: {
    key: 'activity_history',
    title: 'Customer Activity Timeline History',
    description: 'Logged interactions, portal visits, and general CRM timeline entries.',
    plainLanguageNote:
      'Clearing eligible activity history removes routine timeline notes without affecting bookings, purchases, projects, or legal audit records.',
    supportsSoftDelete: false,
    supportsArchive: false,
    supportsRestore: false,
    supportsClearHistory: true,
    isHistoryCategory: true,
    legalProtectionNote: 'Bookings, purchases, projects, and security audit logs remain untouched.',
  },
  search_ai_history: {
    key: 'search_ai_history',
    title: 'AI & Search Conversation History',
    description: 'Past AI assistant chats and customer Relationship Space search/chat logs.',
    plainLanguageNote:
      'Clearing AI and search history deletes saved chat transcripts without modifying company records or reference documents.',
    supportsSoftDelete: false,
    supportsArchive: false,
    supportsRestore: false,
    supportsClearHistory: true,
    isHistoryCategory: true,
    legalProtectionNote: 'Underlying CRM records and knowledge documents remain untouched.',
  },
  import_history: {
    key: 'import_history',
    title: 'Import History & Source Files',
    description: 'Past spreadsheet/CSV upload runs and staged import files.',
    plainLanguageNote:
      'Clearing completed or failed import history cleans up staged upload rows and source files while keeping verified CRM records.',
    supportsSoftDelete: false,
    supportsArchive: false,
    supportsRestore: false,
    supportsClearHistory: true,
    isHistoryCategory: true,
    legalProtectionNote: 'Running imports are skipped; cleaned files are tracked in storage cleanup logs.',
  },
  temporary_records: {
    key: 'temporary_records',
    title: 'Temporary & Expired Records',
    description: 'Inactive push endpoints, revoked tokens/sessions, and completed recall jobs.',
    plainLanguageNote:
      'Safely clears expired device sessions, inactive push subscriptions, and completed recall tasks to keep your workspace fast.',
    supportsSoftDelete: false,
    supportsArchive: false,
    supportsRestore: false,
    supportsClearHistory: true,
    isHistoryCategory: true,
    legalProtectionNote: 'Active device sessions and active subscriptions are never removed.',
  },
  properties: {
    key: 'properties',
    title: 'Properties & Units',
    description: 'Active and archived property/plot inventory items.',
    plainLanguageNote:
      'Properties can be archived out of daily views and restored later without breaking customer purchase links.',
    supportsSoftDelete: false,
    supportsArchive: true,
    supportsRestore: true,
    supportsClearHistory: false,
    isHistoryCategory: false,
    legalProtectionNote: 'Properties linked to purchases preserve referential integrity.',
  },
};

function isAdminContext(ctx: ScopeContext): boolean {
  if (ctx.source === 'system') return true;
  if (ctx.source !== 'staff') return false;
  return (
    ctx.roleKeys.includes('OWNER') ||
    ctx.roleKeys.includes('ADMIN') ||
    ctx.permissions.includes('org:manage')
  );
}

function assertAdmin(ctx: ScopeContext, actionLabel: string): void {
  if (!isAdminContext(ctx)) {
    throw new TenantDomainError(
      403,
      'ADMIN_PERMISSION_REQUIRED',
      `Only workspace Owners or Administrators can perform '${actionLabel}'.`
    );
  }
}

function getActorId(ctx: ScopeContext): string {
  return ctx.source === 'staff' ? ctx.userId : 'system';
}

function getActorLabel(ctx: ScopeContext): string {
  if (ctx.source !== 'staff') return 'System';
  const roles = ctx.roleKeys.length > 0 ? ctx.roleKeys.join(', ') : 'Staff';
  return `${ctx.userId.slice(0, 8)} (${roles})`;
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

function computeRecoveryExpiry(deletedAtIso: string | null, recoveryWindowDays: number): {
  expiresAt: string | null;
  daysRemaining: number | null;
  expired: boolean;
} {
  if (!deletedAtIso) return { expiresAt: null, daysRemaining: null, expired: false };
  const deletedMs = Date.parse(deletedAtIso);
  if (Number.isNaN(deletedMs)) return { expiresAt: null, daysRemaining: null, expired: false };
  const expMs = deletedMs + recoveryWindowDays * 86_400_000;
  const remMs = expMs - Date.now();
  return {
    expiresAt: new Date(expMs).toISOString(),
    daysRemaining: Math.max(0, Math.ceil(remMs / 86_400_000)),
    expired: remMs <= 0,
  };
}

function expectedConfirmationPhrase(category: DataManagementCategory, operationType: DataOperationType): string | null {
  if (operationType === 'CLEAR_ALL_ELIGIBLE') {
    if (category === 'customers') return 'DELETE ALL CUSTOMERS';
    return `CLEAR ${category.toUpperCase()}`;
  }
  if (operationType === 'PERMANENT_DELETE') {
    return 'PERMANENTLY DELETE';
  }
  if (operationType === 'PURGE_EXPIRED_TRASH') {
    return 'PURGE EXPIRED TRASH';
  }
  return null;
}

function isAcceptedConfirmationPhrase(
  category: DataManagementCategory,
  operationType: DataOperationType,
  providedRaw: string | undefined
): boolean {
  const required = expectedConfirmationPhrase(category, operationType);
  if (!required) return true;
  const provided = String(providedRaw || '').trim().toUpperCase();
  if (provided === required) return true;
  // Backwards-compatible alias for earlier Phase 7 tests/clients
  if (category === 'customers' && operationType === 'CLEAR_ALL_ELIGIBLE' && provided === 'CLEAR CUSTOMERS') {
    return true;
  }
  return false;
}

async function pgSafeCount(db: any, sp: string, sql: string, params: unknown[]): Promise<number> {
  try {
    await db.query(`SAVEPOINT ${sp}`);
    const r = await db.query(sql, params);
    await db.query(`RELEASE SAVEPOINT ${sp}`);
    return Number(r.rows[0]?.c || 0);
  } catch {
    try {
      await db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    } catch {}
    return 0;
  }
}

function sqliteSafeCount(sql: string, ...args: unknown[]): number {
  try {
    return Number((getDb().prepare(sql).get(...args) as any)?.c || 0);
  } catch {
    return 0;
  }
}

function mapJobRow(r: any): DataManagementJobDto {
  const total = Number(r.total_items || 0);
  const processed = Number(r.processed_items || 0);
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    operationType: String(r.operation_type) as DataOperationType,
    category: String(r.category),
    status: String(r.status) as DataManagementJobDto['status'],
    totalItems: total,
    processedItems: processed,
    failedItems: Number(r.failed_items || 0),
    progressPercent: total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : r.status === 'COMPLETED' ? 100 : 0,
    summary: parseJsonSafe<Record<string, unknown>>(r.summary_json, {}),
    errorMessage: r.error_message ? String(r.error_message) : null,
    requestedBy: String(r.requested_by || 'system'),
    startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function mapAuditRow(r: any): DeletionAuditLogDto {
  return {
    id: String(r.id),
    jobId: r.job_id ? String(r.job_id) : null,
    operationType: String(r.operation_type),
    category: String(r.category),
    actionMode: String(r.action_mode),
    affectedCount: Number(r.affected_count || 0),
    relatedAffectedCount: Number(r.related_affected_count || 0),
    filesAffectedCount: Number(r.files_affected_count || 0),
    restorable: Boolean(r.restorable === true || r.restorable === 1),
    recoveryExpiresAt: r.recovery_expires_at ? new Date(r.recovery_expires_at).toISOString() : null,
    actorUserId: String(r.actor_user_id || 'system'),
    actorLabel: r.actor_label ? String(r.actor_label) : null,
    reason: r.reason ? String(r.reason) : null,
    filterSummary: r.filter_summary ? String(r.filter_summary) : null,
    metadata: parseJsonSafe<Record<string, unknown>>(r.metadata_json, {}),
    createdAt: new Date(r.created_at).toISOString(),
  };
}

async function insertDeletionAuditLog(
  ctx: ScopeContext,
  entry: {
    jobId?: string | null;
    operationType: DataOperationType;
    category: string;
    actionMode: 'SOFT_DELETE' | 'ARCHIVE' | 'RESTORE' | 'CLEAR_HISTORY' | 'PERMANENT_DELETE' | 'STORAGE_CLEANUP';
    affectedCount: number;
    relatedAffectedCount?: number;
    filesAffectedCount?: number;
    restorable?: boolean;
    recoveryExpiresAt?: string | null;
    reason?: string | null;
    filterSummary?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<string> {
  const id = `dmaud_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const actorId = getActorId(ctx);
  const actorLabel = getActorLabel(ctx);

  if (isPostgresEnabled()) {
    await runScopedWrite(ctx, async db => {
      try {
        await db.query(`SAVEPOINT sp_dm_aud`);
        await db.query(
          `INSERT INTO data_deletion_audit_logs (
             id, organization_id, job_id, operation_type, category, action_mode,
             affected_count, related_affected_count, files_affected_count,
             restorable, recovery_expires_at, actor_user_id, actor_label,
             reason, filter_summary, metadata_json, created_at
           ) VALUES (
             $1, $2::uuid, $3, $4, $5, $6,
             $7, $8, $9,
             $10, $11::timestamptz, $12, $13,
             $14, $15, $16::jsonb, $17::timestamptz
           )`,
          [
            id,
            ctx.organizationId,
            entry.jobId || null,
            entry.operationType,
            entry.category,
            entry.actionMode,
            entry.affectedCount,
            entry.relatedAffectedCount || 0,
            entry.filesAffectedCount || 0,
            Boolean(entry.restorable),
            entry.recoveryExpiresAt || null,
            actorId,
            actorLabel,
            entry.reason || null,
            entry.filterSummary || null,
            JSON.stringify(entry.metadata || {}),
            now,
          ]
        );
        await db.query(`RELEASE SAVEPOINT sp_dm_aud`);
      } catch {
        try {
          await db.query(`ROLLBACK TO SAVEPOINT sp_dm_aud`);
        } catch {}
      }

      // Mirror into immutable platform audit_logs as well
      try {
        await db.query(`SAVEPOINT sp_dm_plat_aud`);
        await db.query(
          `INSERT INTO audit_logs (
             id, organization_id, project_id, entity_type, entity_id, action, performed_by, old_values, new_values, created_at
           ) VALUES ($1, $2::uuid, NULL, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::timestamptz)`,
          [
            `aud_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            `data_management:${entry.category}`,
            entry.jobId || id,
            `${entry.operationType}:${entry.actionMode}`,
            actorId,
            JSON.stringify({ filterSummary: entry.filterSummary || null }),
            JSON.stringify({
              affectedCount: entry.affectedCount,
              relatedAffectedCount: entry.relatedAffectedCount || 0,
              filesAffectedCount: entry.filesAffectedCount || 0,
              restorable: Boolean(entry.restorable),
              reason: entry.reason || null,
            }),
            now,
          ]
        );
        await db.query(`RELEASE SAVEPOINT sp_dm_plat_aud`);
      } catch {
        try {
          await db.query(`ROLLBACK TO SAVEPOINT sp_dm_plat_aud`);
        } catch {}
      }
    });
    return id;
  }

  const db = getDb();
  try {
    db.prepare(
      `INSERT INTO data_deletion_audit_logs (
         id, organization_id, job_id, operation_type, category, action_mode,
         affected_count, related_affected_count, files_affected_count,
         restorable, recovery_expires_at, actor_user_id, actor_label,
         reason, filter_summary, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      ctx.organizationId,
      entry.jobId || null,
      entry.operationType,
      entry.category,
      entry.actionMode,
      entry.affectedCount,
      entry.relatedAffectedCount || 0,
      entry.filesAffectedCount || 0,
      entry.restorable ? 1 : 0,
      entry.recoveryExpiresAt || null,
      actorId,
      actorLabel,
      entry.reason || null,
      entry.filterSummary || null,
      JSON.stringify(entry.metadata || {}),
      now
    );
  } catch {}
  try {
    db.prepare(
      `INSERT INTO audit_logs (
         id, organization_id, project_id, entity_type, entity_id, action, performed_by, old_values, new_values, created_at
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      `aud_${crypto.randomUUID().slice(0, 12)}`,
      ctx.organizationId,
      `data_management:${entry.category}`,
      entry.jobId || id,
      `${entry.operationType}:${entry.actionMode}`,
      actorId,
      JSON.stringify({ filterSummary: entry.filterSummary || null }),
      JSON.stringify({
        affectedCount: entry.affectedCount,
        relatedAffectedCount: entry.relatedAffectedCount || 0,
        filesAffectedCount: entry.filesAffectedCount || 0,
        restorable: Boolean(entry.restorable),
        reason: entry.reason || null,
      }),
      now
    );
  } catch {}
  return id;
}

async function enqueueStorageCleanup(
  ctx: ScopeContext,
  item: {
    assetKind: 'CUSTOMER_DOCUMENT' | 'IMPORT_SOURCE' | 'BRANDING_ASSET' | 'ORPHAN_OBJECT';
    bucketName: string;
    storageKey: string;
    entityId?: string | null;
    customerId?: string | null;
    lastError?: string | null;
    status?: 'PENDING' | 'FAILED';
  }
): Promise<string> {
  const id = `scq_${crypto.randomUUID().slice(0, 12)}`;
  const now = new Date().toISOString();
  const actor = getActorId(ctx);
  const st = item.status || 'PENDING';

  if (isPostgresEnabled()) {
    await runScopedWrite(ctx, async db => {
      await db.query(
        `INSERT INTO storage_cleanup_queue (
           id, organization_id, asset_kind, bucket_name, storage_key,
           entity_id, customer_id, status, attempt_count, last_error, requested_by, created_at, updated_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $12::timestamptz)`,
        [
          id,
          ctx.organizationId,
          item.assetKind,
          item.bucketName,
          item.storageKey,
          item.entityId || null,
          item.customerId || null,
          st,
          st === 'FAILED' ? 1 : 0,
          item.lastError || null,
          actor,
          now,
        ]
      );
    });
    return id;
  }

  getDb()
    .prepare(
      `INSERT INTO storage_cleanup_queue (
         id, organization_id, asset_kind, bucket_name, storage_key,
         entity_id, customer_id, status, attempt_count, last_error, requested_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      ctx.organizationId,
      item.assetKind,
      item.bucketName,
      item.storageKey,
      item.entityId || null,
      item.customerId || null,
      st,
      st === 'FAILED' ? 1 : 0,
      item.lastError || null,
      actor,
      now,
      now
    );
  return id;
}

export const dataManagementService = {
  async getRetentionPolicy(ctx: ScopeContext): Promise<DataRetentionPolicyDto> {
    assertStaffContext(ctx);
    const defaults: DataRetentionPolicyDto = {
      organizationId: ctx.organizationId,
      recoveryWindowDays: 30,
      notificationHistoryDays: 90,
      communicationHistoryDays: 180,
      temporaryRecordsDays: 14,
      protectFinancialRecords: true,
      protectAuditLogs: true,
      updatedBy: null,
      updatedAt: null,
    };

    if (isPostgresEnabled()) {
      const row = await runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_ret_pol`);
          const r = await db.query<any>(
            `SELECT * FROM organization_data_retention_policies WHERE organization_id = $1::uuid LIMIT 1`,
            [ctx.organizationId]
          );
          await db.query(`RELEASE SAVEPOINT sp_ret_pol`);
          return r.rows[0] || null;
        } catch {
          try {
            await db.query(`ROLLBACK TO SAVEPOINT sp_ret_pol`);
          } catch {}
          return null;
        }
      });
      if (!row) return defaults;
      return {
        organizationId: ctx.organizationId,
        recoveryWindowDays: Number(row.recovery_window_days || 30),
        notificationHistoryDays: Number(row.notification_history_days || 90),
        communicationHistoryDays: Number(row.communication_history_days || 180),
        temporaryRecordsDays: Number(row.temporary_records_days || 14),
        protectFinancialRecords: row.protect_financial_records !== false,
        protectAuditLogs: row.protect_audit_logs !== false,
        updatedBy: row.updated_by ? String(row.updated_by) : null,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      };
    }

    try {
      const row = getDb()
        .prepare(`SELECT * FROM organization_data_retention_policies WHERE organization_id = ? LIMIT 1`)
        .get(ctx.organizationId) as any;
      if (!row) return defaults;
      return {
        organizationId: ctx.organizationId,
        recoveryWindowDays: Number(row.recovery_window_days || 30),
        notificationHistoryDays: Number(row.notification_history_days || 90),
        communicationHistoryDays: Number(row.communication_history_days || 180),
        temporaryRecordsDays: Number(row.temporary_records_days || 14),
        protectFinancialRecords: row.protect_financial_records !== 0,
        protectAuditLogs: row.protect_audit_logs !== 0,
        updatedBy: row.updated_by ? String(row.updated_by) : null,
        updatedAt: row.updated_at ? String(row.updated_at) : null,
      };
    } catch {
      return defaults;
    }
  },

  async updateRetentionPolicy(
    ctx: ScopeContext,
    patch: Partial<{
      recoveryWindowDays: number;
      notificationHistoryDays: number;
      communicationHistoryDays: number;
      temporaryRecordsDays: number;
      protectFinancialRecords: boolean;
      protectAuditLogs: boolean;
    }>
  ): Promise<DataRetentionPolicyDto> {
    assertStaffContext(ctx);
    assertAdmin(ctx, 'Update Data Retention Policy');

    const current = await this.getRetentionPolicy(ctx);
    const next: DataRetentionPolicyDto = {
      organizationId: ctx.organizationId,
      recoveryWindowDays: Math.max(1, Math.min(365, Math.round(patch.recoveryWindowDays ?? current.recoveryWindowDays))),
      notificationHistoryDays: Math.max(7, Math.min(3650, Math.round(patch.notificationHistoryDays ?? current.notificationHistoryDays))),
      communicationHistoryDays: Math.max(7, Math.min(3650, Math.round(patch.communicationHistoryDays ?? current.communicationHistoryDays))),
      temporaryRecordsDays: Math.max(1, Math.min(365, Math.round(patch.temporaryRecordsDays ?? current.temporaryRecordsDays))),
      protectFinancialRecords: patch.protectFinancialRecords ?? current.protectFinancialRecords,
      // Security & legal audit logs are always protected from automated destruction
      protectAuditLogs: true,
      updatedBy: getActorId(ctx),
      updatedAt: new Date().toISOString(),
    };

    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO organization_data_retention_policies (
             organization_id, recovery_window_days, notification_history_days,
             communication_history_days, temporary_records_days,
             protect_financial_records, protect_audit_logs, updated_by, created_at, updated_at
           ) VALUES ($1::uuid, $2, $3, $4, $5, $6, true, $7, $8::timestamptz, $8::timestamptz)
           ON CONFLICT (organization_id) DO UPDATE SET
             recovery_window_days = EXCLUDED.recovery_window_days,
             notification_history_days = EXCLUDED.notification_history_days,
             communication_history_days = EXCLUDED.communication_history_days,
             temporary_records_days = EXCLUDED.temporary_records_days,
             protect_financial_records = EXCLUDED.protect_financial_records,
             protect_audit_logs = true,
             updated_by = EXCLUDED.updated_by,
             updated_at = EXCLUDED.updated_at`,
          [
            ctx.organizationId,
            next.recoveryWindowDays,
            next.notificationHistoryDays,
            next.communicationHistoryDays,
            next.temporaryRecordsDays,
            next.protectFinancialRecords,
            next.updatedBy,
            next.updatedAt,
          ]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO organization_data_retention_policies (
             organization_id, recovery_window_days, notification_history_days,
             communication_history_days, temporary_records_days,
             protect_financial_records, protect_audit_logs, updated_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(organization_id) DO UPDATE SET
             recovery_window_days = excluded.recovery_window_days,
             notification_history_days = excluded.notification_history_days,
             communication_history_days = excluded.communication_history_days,
             temporary_records_days = excluded.temporary_records_days,
             protect_financial_records = excluded.protect_financial_records,
             protect_audit_logs = 1,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
        .run(
          ctx.organizationId,
          next.recoveryWindowDays,
          next.notificationHistoryDays,
          next.communicationHistoryDays,
          next.temporaryRecordsDays,
          next.protectFinancialRecords ? 1 : 0,
          next.updatedBy,
          next.updatedAt,
          next.updatedAt
        );
    }

    return next;
  },

  async getOverview(ctx: ScopeContext): Promise<{
    organizationId: string;
    isAdmin: boolean;
    retentionPolicy: DataRetentionPolicyDto;
    categories: DataCategorySummaryDto[];
    totals: {
      activeRecords: number;
      archivedRecords: number;
      deletedInTrash: number;
      measurableStorageBytes: number;
      pendingStorageCleanup: number;
    };
  }> {
    assertStaffContext(ctx);
    const retentionPolicy = await this.getRetentionPolicy(ctx);
    const orgId = ctx.organizationId;

    let counts: Record<DataManagementCategory, { active: number; archived: number; deleted: number; bytes: number | null }> = {
      customers: { active: 0, archived: 0, deleted: 0, bytes: null },
      customer_documents: { active: 0, archived: 0, deleted: 0, bytes: 0 },
      campaigns_updates: { active: 0, archived: 0, deleted: 0, bytes: null },
      templates: { active: 0, archived: 0, deleted: 0, bytes: null },
      notification_history: { active: 0, archived: 0, deleted: 0, bytes: null },
      communication_history: { active: 0, archived: 0, deleted: 0, bytes: null },
      activity_history: { active: 0, archived: 0, deleted: 0, bytes: null },
      search_ai_history: { active: 0, archived: 0, deleted: 0, bytes: null },
      import_history: { active: 0, archived: 0, deleted: 0, bytes: 0 },
      temporary_records: { active: 0, archived: 0, deleted: 0, bytes: null },
      properties: { active: 0, archived: 0, deleted: 0, bytes: null },
    };
    let pendingStorageCleanup = 0;

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        counts.customers.active = await pgSafeCount(db, 'sp_ov_c1', `SELECT COUNT(*)::int AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL AND COALESCE(customer_status,'ACTIVE') <> 'DELETED'`, [orgId]);
        counts.customers.deleted = await pgSafeCount(db, 'sp_ov_c2', `SELECT COUNT(*)::int AS c FROM customers WHERE organization_id = $1::uuid AND (deleted_at IS NOT NULL OR customer_status = 'DELETED')`, [orgId]);

        counts.customer_documents.active = await pgSafeCount(db, 'sp_ov_d1', `SELECT COUNT(*)::int AS c FROM customer_documents WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status = 'ACTIVE'`, [orgId]);
        counts.customer_documents.deleted = await pgSafeCount(db, 'sp_ov_d2', `SELECT COUNT(*)::int AS c FROM customer_documents WHERE organization_id = $1::uuid AND (deleted_at IS NOT NULL OR status = 'REVOKED')`, [orgId]);
        counts.customer_documents.bytes = await pgSafeCount(db, 'sp_ov_d3', `SELECT COALESCE(SUM(file_size_bytes),0)::bigint AS c FROM customer_documents WHERE organization_id = $1::uuid`, [orgId]);

        counts.campaigns_updates.active = await pgSafeCount(db, 'sp_ov_u1', `SELECT COUNT(*)::int AS c FROM business_updates WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status NOT IN ('ARCHIVED')`, [orgId]);
        counts.campaigns_updates.archived = await pgSafeCount(db, 'sp_ov_u2', `SELECT COUNT(*)::int AS c FROM business_updates WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status = 'ARCHIVED'`, [orgId]);
        counts.campaigns_updates.deleted = await pgSafeCount(db, 'sp_ov_u3', `SELECT COUNT(*)::int AS c FROM business_updates WHERE organization_id = $1::uuid AND deleted_at IS NOT NULL`, [orgId]);

        counts.templates.active = await pgSafeCount(db, 'sp_ov_t1', `SELECT COUNT(*)::int AS c FROM comm_templates WHERE organization_id = $1::uuid AND deleted_at IS NULL AND COALESCE(is_archived, false) = false`, [orgId]);
        counts.templates.archived = await pgSafeCount(db, 'sp_ov_t2', `SELECT COUNT(*)::int AS c FROM comm_templates WHERE organization_id = $1::uuid AND deleted_at IS NULL AND COALESCE(is_archived, false) = true`, [orgId]);
        counts.templates.deleted = await pgSafeCount(db, 'sp_ov_t3', `SELECT COUNT(*)::int AS c FROM comm_templates WHERE organization_id = $1::uuid AND deleted_at IS NOT NULL`, [orgId]);

        counts.notification_history.active = await pgSafeCount(db, 'sp_ov_n1', `SELECT COUNT(*)::int AS c FROM viyaan_notifications WHERE organization_id = $1::uuid`, [orgId]);
        counts.communication_history.active =
          (await pgSafeCount(db, 'sp_ov_m1', `SELECT COUNT(*)::int AS c FROM comm_outbox_messages WHERE organization_id = $1::uuid AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')`, [orgId])) +
          (await pgSafeCount(db, 'sp_ov_m2', `SELECT COUNT(*)::int AS c FROM comm_distribution_batches WHERE organization_id = $1::uuid AND status IN ('COMPLETED','CANCELLED','READY','DRAFT')`, [orgId]));
        counts.activity_history.active = await pgSafeCount(db, 'sp_ov_a1', `SELECT COUNT(*)::int AS c FROM customer_activities WHERE organization_id = $1::uuid`, [orgId]);
        counts.search_ai_history.active =
          (await pgSafeCount(db, 'sp_ov_s1', `SELECT COUNT(*)::int AS c FROM ai_bi_conversations WHERE organization_id = $1::uuid`, [orgId])) +
          (await pgSafeCount(db, 'sp_ov_s2', `SELECT COUNT(*)::int AS c FROM customer_ai_conversations WHERE organization_id = $1::uuid`, [orgId]));
        counts.import_history.active = await pgSafeCount(db, 'sp_ov_i1', `SELECT COUNT(*)::int AS c FROM imports WHERE organization_id = $1::uuid`, [orgId]);
        counts.temporary_records.active =
          (await pgSafeCount(db, 'sp_ov_tmp1', `SELECT COUNT(*)::int AS c FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND status <> 'ACTIVE'`, [orgId])) +
          (await pgSafeCount(db, 'sp_ov_tmp2', `SELECT COUNT(*)::int AS c FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND status <> 'ACTIVE'`, [orgId])) +
          (await pgSafeCount(db, 'sp_ov_tmp3', `SELECT COUNT(*)::int AS c FROM relationship_space_device_sessions WHERE organization_id = $1::uuid AND (status <> 'ACTIVE' OR expires_at < NOW())`, [orgId])) +
          (await pgSafeCount(db, 'sp_ov_tmp4', `SELECT COUNT(*)::int AS c FROM update_recall_jobs WHERE organization_id = $1::uuid AND status IN ('QUEUED','SUPPRESSED','CANCELLED','FAILED')`, [orgId]));
        counts.properties.active = await pgSafeCount(db, 'sp_ov_p1', `SELECT COUNT(*)::int AS c FROM properties WHERE organization_id = $1::uuid AND COALESCE(is_archived,false) = false`, [orgId]);
        counts.properties.archived = await pgSafeCount(db, 'sp_ov_p2', `SELECT COUNT(*)::int AS c FROM properties WHERE organization_id = $1::uuid AND COALESCE(is_archived,false) = true`, [orgId]);
        pendingStorageCleanup = await pgSafeCount(db, 'sp_ov_scq', `SELECT COUNT(*)::int AS c FROM storage_cleanup_queue WHERE organization_id = $1::uuid AND status IN ('PENDING','FAILED')`, [orgId]);
      });
    } else {
      counts.customers.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND deleted_at IS NULL AND COALESCE(customer_status,'ACTIVE') <> 'DELETED'`, orgId);
      counts.customers.deleted = sqliteSafeCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND (deleted_at IS NOT NULL OR customer_status = 'DELETED')`, orgId);

      counts.customer_documents.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM customer_documents WHERE organization_id = ? AND deleted_at IS NULL AND status = 'ACTIVE'`, orgId);
      counts.customer_documents.deleted = sqliteSafeCount(`SELECT COUNT(*) AS c FROM customer_documents WHERE organization_id = ? AND (deleted_at IS NOT NULL OR status = 'REVOKED')`, orgId);
      counts.customer_documents.bytes = sqliteSafeCount(`SELECT COALESCE(SUM(file_size_bytes),0) AS c FROM customer_documents WHERE organization_id = ?`, orgId);

      counts.campaigns_updates.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM business_updates WHERE organization_id = ? AND deleted_at IS NULL AND status <> 'ARCHIVED'`, orgId);
      counts.campaigns_updates.archived = sqliteSafeCount(`SELECT COUNT(*) AS c FROM business_updates WHERE organization_id = ? AND deleted_at IS NULL AND status = 'ARCHIVED'`, orgId);
      counts.campaigns_updates.deleted = sqliteSafeCount(`SELECT COUNT(*) AS c FROM business_updates WHERE organization_id = ? AND deleted_at IS NOT NULL`, orgId);

      counts.templates.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM comm_templates WHERE organization_id = ? AND deleted_at IS NULL AND COALESCE(is_archived, 0) = 0`, orgId);
      counts.templates.archived = sqliteSafeCount(`SELECT COUNT(*) AS c FROM comm_templates WHERE organization_id = ? AND deleted_at IS NULL AND COALESCE(is_archived, 0) = 1`, orgId);
      counts.templates.deleted = sqliteSafeCount(`SELECT COUNT(*) AS c FROM comm_templates WHERE organization_id = ? AND deleted_at IS NOT NULL`, orgId);

      counts.notification_history.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM viyaan_notifications WHERE organization_id = ?`, orgId);
      counts.communication_history.active =
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')`, orgId) +
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM comm_distribution_batches WHERE organization_id = ? AND status IN ('COMPLETED','CANCELLED','READY','DRAFT')`, orgId);
      counts.activity_history.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM customer_activities WHERE organization_id = ?`, orgId);
      counts.search_ai_history.active =
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM ai_bi_conversations WHERE organization_id = ?`, orgId) +
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM customer_ai_conversations WHERE organization_id = ?`, orgId);
      counts.import_history.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM imports WHERE organization_id = ?`, orgId);
      counts.temporary_records.active =
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM customer_web_push_subscriptions WHERE organization_id = ? AND status <> 'ACTIVE'`, orgId) +
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM customer_fcm_tokens WHERE organization_id = ? AND status <> 'ACTIVE'`, orgId) +
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM relationship_space_device_sessions WHERE organization_id = ? AND (status <> 'ACTIVE' OR expires_at < ?)`, orgId, new Date().toISOString()) +
        sqliteSafeCount(`SELECT COUNT(*) AS c FROM update_recall_jobs WHERE organization_id = ? AND status IN ('QUEUED','SUPPRESSED','CANCELLED','FAILED')`, orgId);
      counts.properties.active = sqliteSafeCount(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND COALESCE(is_archived,0) = 0`, orgId);
      counts.properties.archived = sqliteSafeCount(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND COALESCE(is_archived,0) = 1`, orgId);
      pendingStorageCleanup = sqliteSafeCount(`SELECT COUNT(*) AS c FROM storage_cleanup_queue WHERE organization_id = ? AND status IN ('PENDING','FAILED')`, orgId);
    }

    // Measure actual object storage footprint for imports & branding safely
    let measurableStorageBytes = counts.customer_documents.bytes || 0;
    try {
      const storedObjects = await listTenantStoredObjects(orgId);
      let importBytes = 0;
      let totalObjBytes = 0;
      for (const obj of storedObjects) {
        totalObjBytes += obj.sizeBytes;
        if (obj.assetKind === 'IMPORT_SOURCE') importBytes += obj.sizeBytes;
      }
      counts.import_history.bytes = importBytes;
      measurableStorageBytes = Math.max(measurableStorageBytes, totalObjBytes);
    } catch {}

    const categories: DataCategorySummaryDto[] = (Object.keys(CATEGORY_META) as DataManagementCategory[]).map(key => ({
      ...CATEGORY_META[key],
      activeCount: counts[key].active,
      archivedCount: counts[key].archived,
      deletedCount: counts[key].deleted,
      storageBytes: counts[key].bytes,
    }));

    return {
      organizationId: orgId,
      isAdmin: isAdminContext(ctx),
      retentionPolicy,
      categories,
      totals: {
        activeRecords: categories.reduce((s, c) => s + c.activeCount, 0),
        archivedRecords: categories.reduce((s, c) => s + c.archivedCount, 0),
        deletedInTrash: categories.reduce((s, c) => s + c.deletedCount, 0),
        measurableStorageBytes,
        pendingStorageCleanup,
      },
    };
  },

  async listCategoryRecords(
    ctx: ScopeContext,
    category: DataManagementCategory,
    opts: { search?: string; status?: string; includeDeleted?: boolean; limit?: number; offset?: number } = {}
  ): Promise<{ items: DataCategoryRecordItem[]; total: number; category: DataManagementCategory }> {
    assertStaffContext(ctx);
    const policy = await this.getRetentionPolicy(ctx);
    const orgId = ctx.organizationId;
    const search = String(opts.search || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, Number(opts.limit || 50)));
    const offset = Math.max(0, Number(opts.offset || 0));
    const statusFilter = String(opts.status || '').trim().toUpperCase();
    const includeDeleted = Boolean(opts.includeDeleted);
    const admin = isAdminContext(ctx);
    const items: DataCategoryRecordItem[] = [];

    const matchesSearch = (...parts: Array<string | null | undefined>) =>
      !search || parts.some(p => String(p || '').toLowerCase().includes(search));

    const queryRows = async (pgSql: string, pgParams: unknown[], sqSql: string, sqParams: unknown[]): Promise<any[]> => {
      if (isPostgresEnabled()) {
        return runScopedRead(ctx, async db => {
          try {
            await db.query(`SAVEPOINT sp_dm_list`);
            const r = await db.query<any>(pgSql, pgParams);
            await db.query(`RELEASE SAVEPOINT sp_dm_list`);
            return r.rows;
          } catch {
            try {
              await db.query(`ROLLBACK TO SAVEPOINT sp_dm_list`);
            } catch {}
            return [];
          }
        });
      }
      try {
        return getDb().prepare(sqSql).all(...sqParams) as any[];
      } catch {
        return [];
      }
    };

    if (category === 'customers') {
      const rows = await queryRows(
        `SELECT c.id, c.customer_name, c.city, c.customer_status, c.deleted_at, c.created_at,
                (SELECT COUNT(*)::int FROM customer_purchases p WHERE p.organization_id = c.organization_id AND p.customer_id = c.id) AS purchase_count
         FROM customers c WHERE c.organization_id = $1::uuid ORDER BY c.created_at DESC LIMIT 1000`,
        [orgId],
        `SELECT c.id, c.customer_name, c.city, c.customer_status, c.deleted_at, c.created_at,
                (SELECT COUNT(*) FROM customer_purchases p WHERE p.organization_id = c.organization_id AND p.customer_id = c.id) AS purchase_count
         FROM customers c WHERE c.organization_id = ? ORDER BY c.created_at DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        const isDel = Boolean(r.deleted_at) || String(r.customer_status || '').toUpperCase() === 'DELETED';
        if (!includeDeleted && isDel) continue;
        if (statusFilter === 'DELETED' && !isDel) continue;
        if (statusFilter === 'ACTIVE' && isDel) continue;
        if (!matchesSearch(r.customer_name, r.city, r.id)) continue;
        const exp = computeRecoveryExpiry(r.deleted_at ? String(r.deleted_at) : null, policy.recoveryWindowDays);
        const purchaseCount = Number(r.purchase_count || 0);
        items.push({
          id: String(r.id),
          category,
          title: String(r.customer_name || 'Unnamed Customer'),
          subtitle: `${r.city ? `${r.city} · ` : ''}${purchaseCount} purchase(s)`,
          status: isDel ? 'DELETED' : String(r.customer_status || 'ACTIVE'),
          isDeleted: isDel,
          isArchived: String(r.customer_status || '').toUpperCase() === 'ARCHIVED',
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
          recoveryExpiresAt: exp.expiresAt,
          daysRemaining: exp.daysRemaining,
          canRestore: isDel,
          canPermanentlyDelete: admin && purchaseCount === 0,
          protectedReason: purchaseCount > 0 ? `Protected by financial retention (${purchaseCount} purchase record(s)).` : null,
        });
      }
    } else if (category === 'customer_documents') {
      const rows = await queryRows(
        `SELECT d.*, c.customer_name FROM customer_documents d
         LEFT JOIN customers c ON c.organization_id = d.organization_id AND c.id = d.customer_id
         WHERE d.organization_id = $1::uuid ORDER BY d.created_at DESC LIMIT 1000`,
        [orgId],
        `SELECT d.*, c.customer_name FROM customer_documents d
         LEFT JOIN customers c ON c.organization_id = d.organization_id AND c.id = d.customer_id
         WHERE d.organization_id = ? ORDER BY d.created_at DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        const isDel = Boolean(r.deleted_at) || String(r.status || '').toUpperCase() === 'REVOKED';
        if (!includeDeleted && isDel) continue;
        if (statusFilter && String(r.status || '').toUpperCase() !== statusFilter && !(statusFilter === 'DELETED' && isDel)) continue;
        if (!matchesSearch(r.title, r.original_filename, r.customer_name, r.category)) continue;
        const delTs = r.deleted_at || r.revoked_at || null;
        const exp = computeRecoveryExpiry(delTs ? String(delTs) : null, policy.recoveryWindowDays);
        items.push({
          id: String(r.id),
          category,
          title: String(r.title || r.original_filename),
          subtitle: `${r.customer_name || r.customer_id} · ${r.original_filename} · ${r.category}`,
          status: r.deleted_at ? 'DELETED' : String(r.status || 'ACTIVE'),
          isDeleted: isDel,
          isArchived: false,
          sizeBytes: Number(r.file_size_bytes || 0),
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: delTs ? new Date(delTs).toISOString() : null,
          recoveryExpiresAt: exp.expiresAt,
          daysRemaining: exp.daysRemaining,
          canRestore: isDel && String(r.storage_delete_status || 'ACTIVE') === 'ACTIVE',
          canPermanentlyDelete: admin,
          protectedReason: null,
          metadata: { customerId: r.customer_id, storageKey: r.storage_key, storageDeleteStatus: r.storage_delete_status || 'ACTIVE' },
        });
      }
    } else if (category === 'campaigns_updates') {
      const rows = await queryRows(
        `SELECT id, COALESCE(campaign_name, title) AS display_title, title, category, status, materialization_status, deleted_at, archived_at, created_at
         FROM business_updates WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT 1000`,
        [orgId],
        `SELECT id, COALESCE(campaign_name, title) AS display_title, title, category, status, materialization_status, deleted_at, archived_at, created_at
         FROM business_updates WHERE organization_id = ? ORDER BY created_at DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        const st = String(r.status || 'DRAFT').toUpperCase();
        const isDel = Boolean(r.deleted_at);
        const isArch = st === 'ARCHIVED' && !isDel;
        if (!includeDeleted && isDel) continue;
        if (statusFilter && st !== statusFilter && !(statusFilter === 'DELETED' && isDel)) continue;
        if (!matchesSearch(r.display_title, r.title, r.category, st)) continue;
        const isActiveRunning = (st === 'SCHEDULED' || String(r.materialization_status || '').toUpperCase() === 'IN_PROGRESS') && !isDel;
        const exp = computeRecoveryExpiry(r.deleted_at ? String(r.deleted_at) : null, policy.recoveryWindowDays);
        items.push({
          id: String(r.id),
          category,
          title: String(r.display_title || r.title),
          subtitle: `${r.category || 'UPDATE'} · ${st}`,
          status: isDel ? 'DELETED' : st,
          isDeleted: isDel,
          isArchived: isArch,
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
          recoveryExpiresAt: exp.expiresAt,
          daysRemaining: exp.daysRemaining,
          canRestore: isDel || isArch,
          canPermanentlyDelete: admin && !isActiveRunning,
          protectedReason: isActiveRunning ? 'Active or scheduled campaign — pause or cancel before removing.' : null,
        });
      }
    } else if (category === 'templates') {
      const rows = await queryRows(
        `SELECT id, name, channel_type, template_scope, approval_status, is_archived, archived_at, deleted_at, created_at
         FROM comm_templates WHERE organization_id = $1::uuid ORDER BY updated_at DESC LIMIT 1000`,
        [orgId],
        `SELECT id, name, channel_type, template_scope, approval_status, is_archived, archived_at, deleted_at, created_at
         FROM comm_templates WHERE organization_id = ? ORDER BY updated_at DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        const isDel = Boolean(r.deleted_at);
        const isArch = Boolean(r.is_archived === true || r.is_archived === 1) && !isDel;
        if (!includeDeleted && isDel) continue;
        if (statusFilter === 'ARCHIVED' && !isArch) continue;
        if (statusFilter === 'DELETED' && !isDel) continue;
        if (!matchesSearch(r.name, r.channel_type, r.template_scope)) continue;
        const exp = computeRecoveryExpiry(r.deleted_at ? String(r.deleted_at) : null, policy.recoveryWindowDays);
        items.push({
          id: String(r.id),
          category,
          title: String(r.name),
          subtitle: `${r.channel_type} · ${r.template_scope || 'INTERNAL_CRM'} · ${r.approval_status || 'DRAFT'}`,
          status: isDel ? 'DELETED' : isArch ? 'ARCHIVED' : String(r.approval_status || 'ACTIVE'),
          isDeleted: isDel,
          isArchived: isArch,
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
          recoveryExpiresAt: exp.expiresAt,
          daysRemaining: exp.daysRemaining,
          canRestore: isDel || isArch,
          canPermanentlyDelete: admin,
          protectedReason: null,
        });
      }
    } else if (category === 'notification_history') {
      const rows = await queryRows(
        `SELECT id, title, body, audience_type, event_type, is_read, created_at
         FROM viyaan_notifications WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT 1000`,
        [orgId],
        `SELECT id, title, body, audience_type, event_type, is_read, created_at
         FROM viyaan_notifications WHERE organization_id = ? ORDER BY created_at DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        if (!matchesSearch(r.title, r.body, r.event_type, r.audience_type)) continue;
        const st = r.is_read ? 'READ' : 'UNREAD';
        if (statusFilter && st !== statusFilter) continue;
        items.push({
          id: String(r.id),
          category,
          title: String(r.title || 'Notification'),
          subtitle: `${r.audience_type || 'STAFF'} · ${r.event_type || 'GENERAL'} · ${st}`,
          status: st,
          isDeleted: false,
          isArchived: false,
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: null,
          recoveryExpiresAt: null,
          daysRemaining: null,
          canRestore: false,
          canPermanentlyDelete: true,
          protectedReason: null,
        });
      }
    } else if (category === 'communication_history') {
      const rows = await queryRows(
        `SELECT id, channel, status, subject, body_text, customer_id, created_at
         FROM comm_outbox_messages
         WHERE organization_id = $1::uuid AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')
         ORDER BY created_at DESC LIMIT 1000`,
        [orgId],
        `SELECT id, channel, status, subject, body_text, customer_id, created_at
         FROM comm_outbox_messages
         WHERE organization_id = ? AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')
         ORDER BY created_at DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        const st = String(r.status || 'SENT').toUpperCase();
        if (statusFilter && st !== statusFilter) continue;
        if (!matchesSearch(r.subject, r.body_text, r.channel, st)) continue;
        items.push({
          id: String(r.id),
          category,
          title: String(r.subject || `${r.channel} message`),
          subtitle: `${r.channel} · ${st} · ${String(r.body_text || '').slice(0, 80)}`,
          status: st,
          isDeleted: false,
          isArchived: false,
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: null,
          recoveryExpiresAt: null,
          daysRemaining: null,
          canRestore: false,
          canPermanentlyDelete: true,
          protectedReason: null,
        });
      }
    } else if (category === 'activity_history') {
      const rows = await queryRows(
        `SELECT a.id, a.title, a.activity_type, a.source, a.occurred_at, a.created_at, c.customer_name
         FROM customer_activities a
         LEFT JOIN customers c ON c.organization_id = a.organization_id AND c.id = a.customer_id
         WHERE a.organization_id = $1::uuid ORDER BY COALESCE(a.occurred_at, a.created_at) DESC LIMIT 1000`,
        [orgId],
        `SELECT a.id, a.title, a.activity_type, a.source, a.occurred_at, a.created_at, c.customer_name
         FROM customer_activities a
         LEFT JOIN customers c ON c.organization_id = a.organization_id AND c.id = a.customer_id
         WHERE a.organization_id = ? ORDER BY COALESCE(a.occurred_at, a.created_at) DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        if (!matchesSearch(r.title, r.activity_type, r.customer_name, r.source)) continue;
        items.push({
          id: String(r.id),
          category,
          title: String(r.title || r.activity_type),
          subtitle: `${r.customer_name || 'Customer'} · ${r.activity_type} · ${r.source || 'CRM'}`,
          status: 'LOGGED',
          isDeleted: false,
          isArchived: false,
          sizeBytes: null,
          createdAt: new Date(r.occurred_at || r.created_at).toISOString(),
          deletedAt: null,
          recoveryExpiresAt: null,
          daysRemaining: null,
          canRestore: false,
          canPermanentlyDelete: true,
          protectedReason: null,
        });
      }
    } else if (category === 'search_ai_history') {
      const rows = await queryRows(
        `SELECT id, title, created_at FROM ai_bi_conversations WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT 500`,
        [orgId],
        `SELECT id, title, created_at FROM ai_bi_conversations WHERE organization_id = ? ORDER BY created_at DESC LIMIT 500`,
        [orgId]
      );
      for (const r of rows) {
        if (!matchesSearch(r.title, r.id)) continue;
        items.push({
          id: String(r.id),
          category,
          title: String(r.title || 'AI Assistant Conversation'),
          subtitle: 'Workspace AI conversation history',
          status: 'SAVED',
          isDeleted: false,
          isArchived: false,
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: null,
          recoveryExpiresAt: null,
          daysRemaining: null,
          canRestore: false,
          canPermanentlyDelete: true,
          protectedReason: null,
        });
      }
    } else if (category === 'import_history') {
      const rows = await queryRows(
        `SELECT id, filename, status, rows_processed, created_at FROM imports WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT 500`,
        [orgId],
        `SELECT id, filename, status, rows_processed, created_at FROM imports WHERE organization_id = ? ORDER BY created_at DESC LIMIT 500`,
        [orgId]
      );
      for (const r of rows) {
        const st = String(r.status || 'COMPLETED').toUpperCase();
        if (statusFilter && st !== statusFilter) continue;
        if (!matchesSearch(r.filename, st, r.id)) continue;
        const active = st === 'PROCESSING' || st === 'RUNNING';
        items.push({
          id: String(r.id),
          category,
          title: String(r.filename || r.id),
          subtitle: `${st} · ${Number(r.rows_processed || 0)} rows processed`,
          status: st,
          isDeleted: false,
          isArchived: false,
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: null,
          recoveryExpiresAt: null,
          daysRemaining: null,
          canRestore: false,
          canPermanentlyDelete: !active,
          protectedReason: active ? 'Import is currently running.' : null,
        });
      }
    } else if (category === 'temporary_records') {
      const subRows = await queryRows(
        `SELECT id, customer_id, device_label, updated_at FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND status <> 'ACTIVE' ORDER BY updated_at DESC LIMIT 300`,
        [orgId],
        `SELECT id, customer_id, device_label, updated_at FROM customer_web_push_subscriptions WHERE organization_id = ? AND status <> 'ACTIVE' ORDER BY updated_at DESC LIMIT 300`,
        [orgId]
      );
      for (const r of subRows) {
        if (!matchesSearch(r.device_label, r.customer_id, 'push')) continue;
        items.push({
          id: `sub:${r.id}`,
          category,
          title: `Inactive Push Device (${r.device_label || 'Browser'})`,
          subtitle: `Customer ${r.customer_id}`,
          status: 'EXPIRED',
          isDeleted: false,
          isArchived: false,
          sizeBytes: null,
          createdAt: new Date(r.updated_at).toISOString(),
          deletedAt: null,
          recoveryExpiresAt: null,
          daysRemaining: null,
          canRestore: false,
          canPermanentlyDelete: true,
          protectedReason: null,
        });
      }
    } else if (category === 'properties') {
      const rows = await queryRows(
        `SELECT id, unit_number, status, is_archived, created_at FROM properties WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT 1000`,
        [orgId],
        `SELECT id, unit_number, status, is_archived, created_at FROM properties WHERE organization_id = ? ORDER BY created_at DESC LIMIT 1000`,
        [orgId]
      );
      for (const r of rows) {
        const isArch = Boolean(r.is_archived === true || r.is_archived === 1);
        if (!includeDeleted && isArch && statusFilter !== 'ARCHIVED') continue;
        if (statusFilter === 'ARCHIVED' && !isArch) continue;
        if (!matchesSearch(r.unit_number, r.status, r.id)) continue;
        items.push({
          id: String(r.id),
          category,
          title: String(r.unit_number || r.id),
          subtitle: `Status: ${r.status || 'AVAILABLE'}`,
          status: isArch ? 'ARCHIVED' : String(r.status || 'AVAILABLE'),
          isDeleted: false,
          isArchived: isArch,
          sizeBytes: null,
          createdAt: new Date(r.created_at).toISOString(),
          deletedAt: null,
          recoveryExpiresAt: null,
          daysRemaining: null,
          canRestore: isArch,
          canPermanentlyDelete: false,
          protectedReason: 'Properties use safe Archive/Restore to protect customer purchase references.',
        });
      }
    }

    const total = items.length;
    return {
      category,
      total,
      items: items.slice(offset, offset + limit),
    };
  },

  async listTrashItems(ctx: ScopeContext, opts: { search?: string; limit?: number } = {}): Promise<{
    recoveryWindowDays: number;
    items: DataCategoryRecordItem[];
    expiredCount: number;
  }> {
    assertStaffContext(ctx);
    const policy = await this.getRetentionPolicy(ctx);
    const limit = Math.max(1, Math.min(300, Number(opts.limit || 100)));
    const [cust, docs, camps, tpls, props] = await Promise.all([
      this.listCategoryRecords(ctx, 'customers', { search: opts.search, status: 'DELETED', includeDeleted: true, limit: 150 }),
      this.listCategoryRecords(ctx, 'customer_documents', { search: opts.search, status: 'DELETED', includeDeleted: true, limit: 150 }),
      this.listCategoryRecords(ctx, 'campaigns_updates', { search: opts.search, status: 'DELETED', includeDeleted: true, limit: 150 }),
      this.listCategoryRecords(ctx, 'templates', { search: opts.search, status: 'DELETED', includeDeleted: true, limit: 150 }),
      this.listCategoryRecords(ctx, 'properties', { search: opts.search, status: 'ARCHIVED', includeDeleted: true, limit: 100 }),
    ]);

    const combined = [...cust.items, ...docs.items, ...camps.items, ...tpls.items, ...props.items].sort((a, b) =>
      String(b.deletedAt || b.createdAt).localeCompare(String(a.deletedAt || a.createdAt))
    );
    const expiredCount = combined.filter(it => it.isDeleted && it.daysRemaining === 0 && it.canPermanentlyDelete).length;
    return {
      recoveryWindowDays: policy.recoveryWindowDays,
      items: combined.slice(0, limit),
      expiredCount,
    };
  },

  async exportCategoryRecords(
    ctx: ScopeContext,
    category: DataManagementCategory,
    opts: { ids?: string[]; search?: string; includeDeleted?: boolean } = {}
  ): Promise<{ filename: string; csv: string; rowCount: number }> {
    assertStaffContext(ctx);
    const listed = await this.listCategoryRecords(ctx, category, {
      search: opts.search,
      includeDeleted: opts.includeDeleted ?? true,
      limit: 200,
    });
    const idSet = Array.isArray(opts.ids) && opts.ids.length > 0 ? new Set(opts.ids) : null;
    const rows = idSet ? listed.items.filter(it => idSet.has(it.id)) : listed.items;

    const header = ['ID', 'Category', 'Title', 'Details', 'Status', 'Deleted', 'Archived', 'Size Bytes', 'Created At', 'Deleted At', 'Recovery Expires At']
      .map(escapeCsvFormulaCell)
      .join(',');
    const lines = [header];
    for (const r of rows) {
      lines.push(
        [
          r.id,
          r.category,
          r.title,
          r.subtitle,
          r.status,
          r.isDeleted ? 'YES' : 'NO',
          r.isArchived ? 'YES' : 'NO',
          r.sizeBytes ?? '',
          r.createdAt,
          r.deletedAt ?? '',
          r.recoveryExpiresAt ?? '',
        ]
          .map(escapeCsvFormulaCell)
          .join(',')
      );
    }
    return {
      filename: `viyaan-backup-${category}-${new Date().toISOString().slice(0, 10)}.csv`,
      csv: lines.join('\r\n'),
      rowCount: rows.length,
    };
  },

  async previewOperation(ctx: ScopeContext, req: DataOperationRequest): Promise<OperationImpactPreviewDto> {
    assertStaffContext(ctx);
    const policy = await this.getRetentionPolicy(ctx);
    const meta = CATEGORY_META[req.category];
    if (!meta) {
      throw new TenantDomainError(400, 'INVALID_DATA_CATEGORY', `Unknown data category '${req.category}'.`);
    }

    const includeDeleted =
      req.operationType === 'RESTORE' ||
      req.operationType === 'PERMANENT_DELETE' ||
      req.operationType === 'PURGE_EXPIRED_TRASH';
    const listed = await this.listCategoryRecords(ctx, req.category, {
      search: req.operationType === 'CLEAR_FILTERED' ? req.search : undefined,
      status: req.operationType === 'CLEAR_FILTERED' ? req.statusFilter : includeDeleted ? undefined : undefined,
      includeDeleted,
      limit: 200,
    });

    let candidates = listed.items;
    if (req.operationType === 'DELETE_ONE' || req.operationType === 'DELETE_SELECTED' || req.operationType === 'ARCHIVE' || req.operationType === 'RESTORE' || req.operationType === 'PERMANENT_DELETE') {
      const idSet = new Set((req.ids || []).map(x => String(x).trim()).filter(Boolean));
      if (idSet.size > 0) {
        candidates = candidates.filter(c => idSet.has(c.id));
      } else if (req.operationType !== 'PERMANENT_DELETE') {
        candidates = [];
      }
    }
    if (req.operationType === 'RESTORE') {
      candidates = candidates.filter(c => c.canRestore);
    }
    if (req.operationType === 'PURGE_EXPIRED_TRASH') {
      candidates = candidates.filter(c => c.isDeleted && c.daysRemaining === 0);
    }

    let protectedBlockedCount = 0;
    let eligibleCount = 0;
    let filesAffectedCount = 0;
    let relatedAffectedCount = 0;

    for (const c of candidates) {
      if (req.operationType === 'PERMANENT_DELETE' || req.operationType === 'PURGE_EXPIRED_TRASH') {
        if (!c.canPermanentlyDelete) {
          protectedBlockedCount++;
          continue;
        }
      } else if (c.protectedReason && (req.operationType === 'CLEAR_SECTION' || req.operationType === 'CLEAR_ALL_ELIGIBLE')) {
        protectedBlockedCount++;
        continue;
      }
      eligibleCount++;
      if (req.category === 'customer_documents' || req.category === 'import_history') {
        filesAffectedCount++;
      }
      if (req.category === 'customers' || req.category === 'campaigns_updates') {
        relatedAffectedCount++;
      }
    }

    const isPermanent =
      req.operationType === 'PERMANENT_DELETE' ||
      req.operationType === 'PURGE_EXPIRED_TRASH' ||
      meta.isHistoryCategory && !meta.supportsSoftDelete;
    const restorable = !isPermanent && (meta.supportsSoftDelete || meta.supportsArchive) && req.operationType !== 'RESTORE';
    const recoveryExpiresAt = restorable
      ? new Date(Date.now() + policy.recoveryWindowDays * 86_400_000).toISOString()
      : null;
    const confirmationPhrase = expectedConfirmationPhrase(req.category, req.operationType);
    const requiresExtraConfirmation = Boolean(confirmationPhrase);
    const warnings: string[] = [];

    if (protectedBlockedCount > 0) {
      warnings.push(`${protectedBlockedCount} record(s) are protected by retention or active-campaign rules and will be skipped.`);
    }
    if (isPermanent) {
      warnings.push('This action permanently removes the selected records and cannot be undone.');
    } else if (restorable) {
      warnings.push(`Deleted items can be restored from Trash for ${policy.recoveryWindowDays} day(s).`);
    }
    if (filesAffectedCount > 0) {
      warnings.push(`${filesAffectedCount} stored file attachment(s) will also be affected.`);
    }
    if (req.category === 'customers' && eligibleCount > 0 && req.operationType !== 'RESTORE') {
      warnings.push('Customer Relationship Space links and browser push devices will be revoked immediately.');
    }

    const plainLanguageSummary =
      req.operationType === 'RESTORE'
        ? `Restore ${eligibleCount} ${meta.title.toLowerCase()} record(s) back into active workspace views.`
        : req.operationType === 'ARCHIVE'
        ? `Archive ${eligibleCount} ${meta.title.toLowerCase()} record(s) out of daily lists (restorable anytime).`
        : isPermanent
        ? `Permanently clear ${eligibleCount} ${meta.title.toLowerCase()} record(s). ${meta.plainLanguageNote}`
        : `Move ${eligibleCount} ${meta.title.toLowerCase()} record(s) to Trash (${policy.recoveryWindowDays}-day recovery window). ${meta.plainLanguageNote}`;

    return {
      category: req.category,
      operationType: req.operationType,
      affectedCount: eligibleCount,
      relatedAffectedCount,
      filesAffectedCount,
      protectedBlockedCount,
      restorable,
      recoveryWindowDays: policy.recoveryWindowDays,
      recoveryExpiresAt,
      isPermanent,
      requiresExtraConfirmation,
      confirmationPhrase,
      willRunAsync: eligibleCount > ASYNC_JOB_THRESHOLD,
      plainLanguageSummary,
      warnings,
    };
  },

  async executeOperation(
    ctx: ScopeContext,
    req: DataOperationRequest
  ): Promise<{
    job: DataManagementJobDto;
    auditLogId: string;
    affectedCount: number;
    skippedProtectedCount: number;
    failedCount: number;
    filesRemovedCount: number;
    restorable: boolean;
    recoveryExpiresAt: string | null;
    idempotentReplay: boolean;
  }> {
    assertStaffContext(ctx);
    const meta = CATEGORY_META[req.category];
    if (!meta) {
      throw new TenantDomainError(400, 'INVALID_DATA_CATEGORY', `Unknown data category '${req.category}'.`);
    }

    const isAdminOnlyOp =
      req.operationType === 'PERMANENT_DELETE' ||
      req.operationType === 'CLEAR_ALL_ELIGIBLE' ||
      req.operationType === 'PURGE_EXPIRED_TRASH';
    if (isAdminOnlyOp) {
      assertAdmin(ctx, req.operationType);
    }

    const requiredPhrase = expectedConfirmationPhrase(req.category, req.operationType);
    if (requiredPhrase) {
      if (!req.confirmPermanent && req.operationType !== 'CLEAR_ALL_ELIGIBLE') {
        throw new TenantDomainError(
          400,
          'EXPLICIT_CONFIRMATION_REQUIRED',
          'Explicit permanent deletion confirmation is required.'
        );
      }
      if (!isAcceptedConfirmationPhrase(req.category, req.operationType, req.confirmationPhrase)) {
        throw new TenantDomainError(
          400,
          'CONFIRMATION_PHRASE_MISMATCH',
          `Please type "${requiredPhrase}" to confirm this destructive operation.`
        );
      }
    }

    // Idempotency deduplication
    const idemKey = req.idempotencyKey ? String(req.idempotencyKey).trim().slice(0, 120) : null;
    if (idemKey) {
      const existingJob = await this.findJobByIdempotencyKey(ctx, idemKey);
      if (existingJob) {
        return {
          job: existingJob,
          auditLogId: String(existingJob.summary?.auditLogId || ''),
          affectedCount: existingJob.processedItems,
          skippedProtectedCount: Number(existingJob.summary?.skippedProtectedCount || 0),
          failedCount: existingJob.failedItems,
          filesRemovedCount: Number(existingJob.summary?.filesRemovedCount || 0),
          restorable: Boolean(existingJob.summary?.restorable),
          recoveryExpiresAt: (existingJob.summary?.recoveryExpiresAt as string) || null,
          idempotentReplay: true,
        };
      }
    }

    const policy = await this.getRetentionPolicy(ctx);
    const now = new Date().toISOString();
    const actor = getActorId(ctx);
    const jobId = `dmjob_${crypto.randomUUID().slice(0, 12)}`;
    const filterSummary = [
      req.search ? `search="${req.search}"` : null,
      req.statusFilter ? `status=${req.statusFilter}` : null,
      req.olderThanDays ? `olderThanDays=${req.olderThanDays}` : null,
      Array.isArray(req.ids) && req.ids.length > 0 ? `selected=${req.ids.length}` : null,
    ]
      .filter(Boolean)
      .join(', ') || 'all eligible';

    // Persist initial job record
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO data_management_jobs (
             id, organization_id, operation_type, category, status,
             total_items, processed_items, failed_items, idempotency_key,
             filter_json, summary_json, requested_by, started_at, created_at, updated_at
           ) VALUES ($1, $2::uuid, $3, $4, 'RUNNING', 0, 0, 0, $5, $6::jsonb, '{}'::jsonb, $7, $8::timestamptz, $8::timestamptz, $8::timestamptz)`,
          [jobId, ctx.organizationId, req.operationType, req.category, idemKey, JSON.stringify({ search: req.search || null, statusFilter: req.statusFilter || null, count: req.ids?.length || 0 }), actor, now]
        );
      });
    } else {
      getDb()
        .prepare(
          `INSERT INTO data_management_jobs (
             id, organization_id, operation_type, category, status,
             total_items, processed_items, failed_items, idempotency_key,
             filter_json, summary_json, requested_by, started_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'RUNNING', 0, 0, 0, ?, ?, '{}', ?, ?, ?, ?)`
        )
        .run(jobId, ctx.organizationId, req.operationType, req.category, idemKey, JSON.stringify({ search: req.search || null, statusFilter: req.statusFilter || null, count: req.ids?.length || 0 }), actor, now, now, now);
    }

    let affectedCount = 0;
    let relatedAffectedCount = 0;
    let skippedProtectedCount = 0;
    let failedCount = 0;
    let filesRemovedCount = 0;
    let errorMessage: string | null = null;
    let actionMode: 'SOFT_DELETE' | 'ARCHIVE' | 'RESTORE' | 'CLEAR_HISTORY' | 'PERMANENT_DELETE' | 'STORAGE_CLEANUP' = 'CLEAR_HISTORY';
    let restorable = false;
    let recoveryExpiresAt: string | null = null;

    const cleanIds = Array.isArray(req.ids) ? Array.from(new Set(req.ids.map(x => String(x).trim()).filter(Boolean))) : [];
    const purgeAfterIso = new Date(Date.now() + policy.recoveryWindowDays * 86_400_000).toISOString();
    const expiredCutoffIso = new Date(Date.now() - policy.recoveryWindowDays * 86_400_000).toISOString();
    const searchPattern = req.search ? `%${req.search.trim().toLowerCase()}%` : null;

    try {
      // ===== CUSTOMERS =====
      if (req.category === 'customers') {
        if (req.operationType === 'RESTORE') {
          actionMode = 'RESTORE';
          for (const cid of cleanIds) {
            try {
              await customerRepository.restoreDeletedCustomer(ctx, cid);
              affectedCount++;
            } catch {
              failedCount++;
            }
          }
        } else if (req.operationType === 'PERMANENT_DELETE' || req.operationType === 'PURGE_EXPIRED_TRASH') {
          actionMode = 'PERMANENT_DELETE';
          let targetIds = cleanIds;
          if (req.operationType === 'PURGE_EXPIRED_TRASH') {
            if (isPostgresEnabled()) {
              targetIds = await runScopedRead(ctx, async db => {
                const r = await db.query<{ id: string }>(
                  `SELECT id FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NOT NULL AND deleted_at <= $2::timestamptz`,
                  [ctx.organizationId, expiredCutoffIso]
                );
                return r.rows.map(x => x.id);
              });
            } else {
              targetIds = (
                getDb()
                  .prepare(`SELECT id FROM customers WHERE organization_id = ? AND deleted_at IS NOT NULL AND deleted_at <= ?`)
                  .all(ctx.organizationId, expiredCutoffIso) as Array<{ id: string }>
              ).map(x => x.id);
            }
          }
          for (const cid of targetIds) {
            try {
              await customerRepository.permanentlyDeleteCustomer(ctx, cid, {
                skipConfirmCheck: true,
                reason: req.reason || `Data Management ${req.operationType}`,
              });
              affectedCount++;
              relatedAffectedCount++;
            } catch (e: any) {
              if (e instanceof TenantDomainError && e.code === 'LEGAL_RETENTION_BLOCKED') {
                skippedProtectedCount++;
              } else {
                failedCount++;
              }
            }
          }
        } else {
          // Soft delete (DELETE_ONE / DELETE_SELECTED / CLEAR_FILTERED / CLEAR_ALL_ELIGIBLE)
          actionMode = 'SOFT_DELETE';
          restorable = true;
          recoveryExpiresAt = purgeAfterIso;
          let targetIds = cleanIds;
          if (req.operationType === 'CLEAR_FILTERED' || req.operationType === 'CLEAR_SECTION' || req.operationType === 'CLEAR_ALL_ELIGIBLE') {
            // Resolve ALL matching active customer IDs in the organization (never silently capped at 200)
            if (isPostgresEnabled()) {
              targetIds = await runScopedRead(ctx, async db => {
                const clauses = [
                  `organization_id = $1::uuid`,
                  `COALESCE(customer_status, 'ACTIVE') NOT IN ('DELETED', 'MERGED')`,
                  `deleted_at IS NULL`,
                ];
                const params: unknown[] = [ctx.organizationId];
                if (req.operationType === 'CLEAR_FILTERED' && searchPattern) {
                  params.push(searchPattern);
                  clauses.push(`(LOWER(customer_name) LIKE $${params.length} OR LOWER(COALESCE(city,'')) LIKE $${params.length} OR LOWER(COALESCE(external_customer_code,'')) LIKE $${params.length})`);
                }
                const r = await db.query<{ id: string }>(
                  `SELECT id FROM customers WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT 50000`,
                  params
                );
                return r.rows.map(x => x.id);
              });
            } else {
              const clauses = [
                `organization_id = ?`,
                `COALESCE(customer_status, 'ACTIVE') NOT IN ('DELETED', 'MERGED')`,
                `deleted_at IS NULL`,
              ];
              const params: unknown[] = [ctx.organizationId];
              if (req.operationType === 'CLEAR_FILTERED' && searchPattern) {
                clauses.push(`(LOWER(customer_name) LIKE ? OR LOWER(COALESCE(city,'')) LIKE ? OR LOWER(COALESCE(external_customer_code,'')) LIKE ?)`);
                params.push(searchPattern, searchPattern, searchPattern);
              }
              targetIds = (
                getDb()
                  .prepare(`SELECT id FROM customers WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT 50000`)
                  .all(...params) as Array<{ id: string }>
              ).map(x => x.id);
            }
          }

          // Update job total_items upfront for accurate live progress tracking
          const totalTargets = targetIds.length;
          if (totalTargets > 0) {
            if (isPostgresEnabled()) {
              await runScopedWrite(ctx, async db => {
                await db.query(
                  `UPDATE data_management_jobs SET total_items = $1, updated_at = $2::timestamptz WHERE organization_id = $3::uuid AND id = $4`,
                  [totalTargets, new Date().toISOString(), ctx.organizationId, jobId]
                );
              });
            } else {
              getDb()
                .prepare(`UPDATE data_management_jobs SET total_items = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
                .run(totalTargets, new Date().toISOString(), ctx.organizationId, jobId);
            }
          }

          const processCustomerTargets = async (idsToProcess: string[]) => {
            let localAffected = 0;
            let localFailed = 0;
            const CHUNK = 50;
            for (let i = 0; i < idsToProcess.length; i += CHUNK) {
              const slice = idsToProcess.slice(i, i + CHUNK);
              for (const cid of slice) {
                try {
                  await customerRepository.softDeleteCustomer(ctx, cid, {
                    skipConfirmCheck: true,
                    reason: req.reason || `Data Management ${req.operationType}`,
                  });
                  localAffected++;
                } catch {
                  localFailed++;
                }
              }
              if (idsToProcess.length > CHUNK) {
                const tick = new Date().toISOString();
                if (isPostgresEnabled()) {
                  await runScopedWrite(ctx, async db => {
                    await db.query(
                      `UPDATE data_management_jobs SET processed_items = $1, failed_items = $2, updated_at = $3::timestamptz WHERE organization_id = $4::uuid AND id = $5`,
                      [localAffected, localFailed, tick, ctx.organizationId, jobId]
                    );
                  }).catch(() => {});
                } else {
                  try {
                    getDb()
                      .prepare(`UPDATE data_management_jobs SET processed_items = ?, failed_items = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
                      .run(localAffected, localFailed, tick, ctx.organizationId, jobId);
                  } catch {}
                }
              }
            }
            return { localAffected, localFailed };
          };

          // For large HTTP-initiated datasets (> ASYNC_JOB_THRESHOLD), run bounded chunked background processing and return job immediately
          if (req.asyncIfLarge && totalTargets > ASYNC_JOB_THRESHOLD) {
            const bgIds = [...targetIds];
            setImmediate(async () => {
              try {
                const res = await processCustomerTargets(bgIds);
                invalidateBusinessPulseCache(ctx.organizationId);
                const auditId = await insertDeletionAuditLog(ctx, {
                  jobId,
                  operationType: req.operationType,
                  category: req.category,
                  actionMode,
                  affectedCount: res.localAffected,
                  relatedAffectedCount: res.localAffected,
                  filesAffectedCount: 0,
                  restorable,
                  recoveryExpiresAt,
                  reason: req.reason || null,
                  filterSummary,
                  metadata: { skippedProtectedCount: 0, failedCount: res.localFailed, asyncExecuted: true },
                });
                const finalSt = res.localFailed > 0 && res.localAffected > 0 ? 'PARTIAL' : res.localFailed > 0 ? 'FAILED' : 'COMPLETED';
                await this.finishJob(ctx, jobId, finalSt, res.localAffected, res.localFailed, {
                  auditLogId: auditId,
                  skippedProtectedCount: 0,
                  filesRemovedCount: 0,
                  restorable,
                  recoveryExpiresAt,
                }, null);
              } catch (bgErr: any) {
                await this.finishJob(ctx, jobId, 'FAILED', 0, bgIds.length, { restorable }, bgErr?.message || 'Async customer delete failed').catch(() => {});
              }
            });
            const runningJob: DataManagementJobDto = (await this.getJobById(ctx, jobId)) || {
              id: jobId,
              organizationId: ctx.organizationId,
              operationType: req.operationType,
              category: req.category,
              status: 'RUNNING',
              totalItems: totalTargets,
              processedItems: 0,
              failedItems: 0,
              progressPercent: 0,
              summary: { restorable, recoveryExpiresAt },
              errorMessage: null,
              requestedBy: actor,
              startedAt: now,
              completedAt: null,
              createdAt: now,
              updatedAt: now,
            };
            return {
              job: runningJob,
              auditLogId: '',
              affectedCount: 0,
              skippedProtectedCount: 0,
              failedCount: 0,
              filesRemovedCount: 0,
              restorable,
              recoveryExpiresAt,
              idempotentReplay: false,
            };
          }

          const syncRes = await processCustomerTargets(targetIds);
          affectedCount += syncRes.localAffected;
          relatedAffectedCount += syncRes.localAffected;
          failedCount += syncRes.localFailed;
          invalidateBusinessPulseCache(ctx.organizationId);
        }
      }

      // ===== CUSTOMER DOCUMENTS (FAIL-CLOSED STORAGE CONSISTENCY) =====
      else if (req.category === 'customer_documents') {
        if (req.operationType === 'RESTORE') {
          actionMode = 'RESTORE';
          for (const docId of cleanIds) {
            if (isPostgresEnabled()) {
              const changed = await runScopedWrite(ctx, async db => {
                const r = await db.query(
                  `UPDATE customer_documents
                   SET status = 'ACTIVE', deleted_at = NULL, deleted_by = NULL, purge_after_at = NULL,
                       revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, updated_at = $1::timestamptz
                   WHERE organization_id = $2::uuid AND id = $3 AND COALESCE(storage_delete_status,'ACTIVE') = 'ACTIVE'`,
                  [now, ctx.organizationId, docId]
                );
                return r.rowCount || 0;
              });
              if (changed > 0) affectedCount++;
              else failedCount++;
            } else {
              const info = getDb()
                .prepare(
                  `UPDATE customer_documents
                   SET status = 'ACTIVE', deleted_at = NULL, deleted_by = NULL, purge_after_at = NULL,
                       revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, updated_at = ?
                   WHERE organization_id = ? AND id = ? AND COALESCE(storage_delete_status,'ACTIVE') = 'ACTIVE'`
                )
                .run(now, ctx.organizationId, docId);
              if (info.changes > 0) affectedCount++;
              else failedCount++;
            }
          }
        } else if (req.operationType === 'PERMANENT_DELETE' || req.operationType === 'PURGE_EXPIRED_TRASH') {
          actionMode = 'PERMANENT_DELETE';
          let docs: Array<{ id: string; customer_id: string; storage_key: string; storage_bucket: string }> = [];
          if (isPostgresEnabled()) {
            docs = await runScopedRead(ctx, async db => {
              if (req.operationType === 'PURGE_EXPIRED_TRASH') {
                const r = await db.query<any>(
                  `SELECT id, customer_id, storage_key, storage_bucket FROM customer_documents
                   WHERE organization_id = $1::uuid AND deleted_at IS NOT NULL AND deleted_at <= $2::timestamptz`,
                  [ctx.organizationId, expiredCutoffIso]
                );
                return r.rows;
              }
              if (cleanIds.length === 0) return [];
              const r = await db.query<any>(
                `SELECT id, customer_id, storage_key, storage_bucket FROM customer_documents
                 WHERE organization_id = $1::uuid AND id = ANY($2::text[])`,
                [ctx.organizationId, cleanIds]
              );
              return r.rows;
            });
          } else {
            if (req.operationType === 'PURGE_EXPIRED_TRASH') {
              docs = getDb()
                .prepare(
                  `SELECT id, customer_id, storage_key, storage_bucket FROM customer_documents
                   WHERE organization_id = ? AND deleted_at IS NOT NULL AND deleted_at <= ?`
                )
                .all(ctx.organizationId, expiredCutoffIso) as any[];
            } else if (cleanIds.length > 0) {
              const ph = cleanIds.map(() => '?').join(',');
              docs = getDb()
                .prepare(
                  `SELECT id, customer_id, storage_key, storage_bucket FROM customer_documents
                   WHERE organization_id = ? AND id IN (${ph})`
                )
                .all(ctx.organizationId, ...cleanIds) as any[];
            }
          }

          for (const d of docs) {
            try {
              // FAIL-CLOSED: Remove the object from Supabase/local private storage FIRST.
              // If storage deletion throws, DO NOT delete the DB row — mark PENDING_RETRY and queue cleanup!
              await deletePrivateCustomerDocumentStrict({
                organizationId: ctx.organizationId,
                customerId: String(d.customer_id),
                storageKey: String(d.storage_key),
                simulateStorageError: req.simulateStorageError || null,
              });
              filesRemovedCount++;
              if (isPostgresEnabled()) {
                await runScopedWrite(ctx, async db => {
                  await db.query(`DELETE FROM customer_documents WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, d.id]);
                });
              } else {
                getDb().prepare(`DELETE FROM customer_documents WHERE organization_id = ? AND id = ?`).run(ctx.organizationId, d.id);
              }
              affectedCount++;
            } catch (storErr: any) {
              failedCount++;
              errorMessage = storErr?.message || 'Storage deletion failed; document kept pending retry.';
              // Keep DB row safely revoked and record pending storage cleanup retry
              if (isPostgresEnabled()) {
                await runScopedWrite(ctx, async db => {
                  await db.query(
                    `UPDATE customer_documents
                     SET status = 'REVOKED', deleted_at = COALESCE(deleted_at, $1::timestamptz),
                         storage_delete_status = 'PENDING_RETRY', updated_at = $1::timestamptz
                     WHERE organization_id = $2::uuid AND id = $3`,
                    [now, ctx.organizationId, d.id]
                  );
                });
              } else {
                getDb()
                  .prepare(
                    `UPDATE customer_documents
                     SET status = 'REVOKED', deleted_at = COALESCE(deleted_at, ?),
                         storage_delete_status = 'PENDING_RETRY', updated_at = ?
                     WHERE organization_id = ? AND id = ?`
                  )
                  .run(now, now, ctx.organizationId, d.id);
              }
              await enqueueStorageCleanup(ctx, {
                assetKind: 'CUSTOMER_DOCUMENT',
                bucketName: String(d.storage_bucket || PRIVATE_CUSTOMER_DOCUMENTS_BUCKET),
                storageKey: String(d.storage_key),
                entityId: String(d.id),
                customerId: String(d.customer_id),
                status: 'FAILED',
                lastError: errorMessage,
              });
            }
          }
        } else {
          // Soft delete document -> immediately revokes customer signed URL access, keeps file for recovery window
          actionMode = 'SOFT_DELETE';
          restorable = true;
          recoveryExpiresAt = purgeAfterIso;
          for (const docId of cleanIds) {
            if (isPostgresEnabled()) {
              const changed = await runScopedWrite(ctx, async db => {
                const r = await db.query(
                  `UPDATE customer_documents
                   SET status = 'REVOKED', deleted_at = $1::timestamptz, deleted_by = $2,
                       purge_after_at = $3::timestamptz, revoked_at = $1::timestamptz, revoked_by = $2,
                       revoke_reason = $4, updated_at = $1::timestamptz
                   WHERE organization_id = $5::uuid AND id = $6 AND deleted_at IS NULL`,
                  [now, actor, purgeAfterIso, req.reason || 'Moved to Trash', ctx.organizationId, docId]
                );
                return r.rowCount || 0;
              });
              if (changed > 0) affectedCount++;
            } else {
              const info = getDb()
                .prepare(
                  `UPDATE customer_documents
                   SET status = 'REVOKED', deleted_at = ?, deleted_by = ?,
                       purge_after_at = ?, revoked_at = ?, revoked_by = ?,
                       revoke_reason = ?, updated_at = ?
                   WHERE organization_id = ? AND id = ? AND deleted_at IS NULL`
                )
                .run(now, actor, purgeAfterIso, now, actor, req.reason || 'Moved to Trash', now, ctx.organizationId, docId);
              if (info.changes > 0) affectedCount++;
            }
          }
        }
      }

      // ===== CAMPAIGNS & UPDATES (NEVER DELETES ACTIVE / SCHEDULED CAMPAIGNS ON CLEAR) =====
      else if (req.category === 'campaigns_updates') {
        if (req.operationType === 'ARCHIVE') {
          actionMode = 'ARCHIVE';
          restorable = true;
          for (const id of cleanIds) {
            if (isPostgresEnabled()) {
              const c = await runScopedWrite(ctx, async db => {
                const r = await db.query(
                  `UPDATE business_updates SET status = 'ARCHIVED', archived_at = $1::timestamptz, updated_at = $1::timestamptz
                   WHERE organization_id = $2::uuid AND id = $3 AND deleted_at IS NULL`,
                  [now, ctx.organizationId, id]
                );
                return r.rowCount || 0;
              });
              affectedCount += c;
            } else {
              affectedCount += getDb()
                .prepare(`UPDATE business_updates SET status = 'ARCHIVED', archived_at = ?, updated_at = ? WHERE organization_id = ? AND id = ? AND deleted_at IS NULL`)
                .run(now, now, ctx.organizationId, id).changes;
            }
          }
        } else if (req.operationType === 'RESTORE') {
          actionMode = 'RESTORE';
          for (const id of cleanIds) {
            if (isPostgresEnabled()) {
              const c = await runScopedWrite(ctx, async db => {
                const r = await db.query(
                  `UPDATE business_updates
                   SET status = CASE WHEN status = 'ARCHIVED' THEN 'DRAFT' ELSE status END,
                       deleted_at = NULL, deleted_by = NULL, archived_at = NULL, updated_at = $1::timestamptz
                   WHERE organization_id = $2::uuid AND id = $3`,
                  [now, ctx.organizationId, id]
                );
                return r.rowCount || 0;
              });
              affectedCount += c;
            } else {
              affectedCount += getDb()
                .prepare(
                  `UPDATE business_updates
                   SET status = CASE WHEN status = 'ARCHIVED' THEN 'DRAFT' ELSE status END,
                       deleted_at = NULL, deleted_by = NULL, archived_at = NULL, updated_at = ?
                   WHERE organization_id = ? AND id = ?`
                )
                .run(now, ctx.organizationId, id).changes;
            }
          }
        } else if (req.operationType === 'PERMANENT_DELETE' || req.operationType === 'PURGE_EXPIRED_TRASH') {
          actionMode = 'PERMANENT_DELETE';
          if (isPostgresEnabled()) {
            affectedCount = await runScopedWrite(ctx, async db => {
              if (req.operationType === 'PURGE_EXPIRED_TRASH') {
                const r = await db.query(
                  `DELETE FROM business_updates
                   WHERE organization_id = $1::uuid AND deleted_at IS NOT NULL AND deleted_at <= $2::timestamptz`,
                  [ctx.organizationId, expiredCutoffIso]
                );
                return r.rowCount || 0;
              }
              if (cleanIds.length === 0) return 0;
              const r = await db.query(
                `DELETE FROM business_updates
                 WHERE organization_id = $1::uuid AND id = ANY($2::text[])
                   AND status NOT IN ('SCHEDULED') AND COALESCE(materialization_status,'IDLE') <> 'IN_PROGRESS'`,
                [ctx.organizationId, cleanIds]
              );
              return r.rowCount || 0;
            });
          } else {
            if (req.operationType === 'PURGE_EXPIRED_TRASH') {
              affectedCount = getDb()
                .prepare(`DELETE FROM business_updates WHERE organization_id = ? AND deleted_at IS NOT NULL AND deleted_at <= ?`)
                .run(ctx.organizationId, expiredCutoffIso).changes;
            } else if (cleanIds.length > 0) {
              const ph = cleanIds.map(() => '?').join(',');
              affectedCount = getDb()
                .prepare(
                  `DELETE FROM business_updates
                   WHERE organization_id = ? AND id IN (${ph})
                     AND status <> 'SCHEDULED' AND COALESCE(materialization_status,'IDLE') <> 'IN_PROGRESS'`
                )
                .run(ctx.organizationId, ...cleanIds).changes;
            }
          }
        } else {
          // Soft delete or Clear inactive campaign history (never deletes SCHEDULED or IN_PROGRESS!)
          actionMode = req.operationType.startsWith('CLEAR_') ? 'CLEAR_HISTORY' : 'SOFT_DELETE';
          restorable = true;
          recoveryExpiresAt = purgeAfterIso;
          if (isPostgresEnabled()) {
            affectedCount = await runScopedWrite(ctx, async db => {
              if (cleanIds.length > 0) {
                const r = await db.query(
                  `UPDATE business_updates
                   SET deleted_at = $1::timestamptz, deleted_by = $2, updated_at = $1::timestamptz
                   WHERE organization_id = $3::uuid AND id = ANY($4::text[]) AND deleted_at IS NULL
                     AND status <> 'SCHEDULED' AND COALESCE(materialization_status,'IDLE') <> 'IN_PROGRESS'`,
                  [now, actor, ctx.organizationId, cleanIds]
                );
                return r.rowCount || 0;
              }
              const r = await db.query(
                `UPDATE business_updates
                 SET deleted_at = $1::timestamptz, deleted_by = $2, updated_at = $1::timestamptz
                 WHERE organization_id = $3::uuid AND deleted_at IS NULL
                   AND status IN ('DRAFT','PUBLISHED','CANCELLED','ARCHIVED','PAUSED')
                   AND COALESCE(materialization_status,'IDLE') <> 'IN_PROGRESS'
                   AND ($4::text IS NULL OR LOWER(COALESCE(campaign_name, title)) LIKE $4)`,
                [now, actor, ctx.organizationId, searchPattern]
              );
              return r.rowCount || 0;
            });
          } else {
            if (cleanIds.length > 0) {
              const ph = cleanIds.map(() => '?').join(',');
              affectedCount = getDb()
                .prepare(
                  `UPDATE business_updates SET deleted_at = ?, deleted_by = ?, updated_at = ?
                   WHERE organization_id = ? AND id IN (${ph}) AND deleted_at IS NULL
                     AND status <> 'SCHEDULED' AND COALESCE(materialization_status,'IDLE') <> 'IN_PROGRESS'`
                )
                .run(now, actor, now, ctx.organizationId, ...cleanIds).changes;
            } else {
              affectedCount = getDb()
                .prepare(
                  `UPDATE business_updates SET deleted_at = ?, deleted_by = ?, updated_at = ?
                   WHERE organization_id = ? AND deleted_at IS NULL
                     AND status IN ('DRAFT','PUBLISHED','CANCELLED','ARCHIVED','PAUSED')
                     AND COALESCE(materialization_status,'IDLE') <> 'IN_PROGRESS'
                     AND (? IS NULL OR LOWER(COALESCE(campaign_name, title)) LIKE ?)`
                )
                .run(now, actor, now, ctx.organizationId, searchPattern, searchPattern).changes;
            }
          }
        }
      }

      // ===== TEMPLATES (NEVER BREAKS HISTORICAL CAMPAIGNS) =====
      else if (req.category === 'templates') {
        if (req.operationType === 'ARCHIVE') {
          actionMode = 'ARCHIVE';
          restorable = true;
          for (const id of cleanIds) {
            if (isPostgresEnabled()) {
              affectedCount += await runScopedWrite(ctx, async db => (await db.query(`UPDATE comm_templates SET is_archived = true, archived_at = $1::timestamptz, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`, [now, ctx.organizationId, id])).rowCount || 0);
            } else {
              affectedCount += getDb().prepare(`UPDATE comm_templates SET is_archived = 1, archived_at = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, now, ctx.organizationId, id).changes;
            }
          }
        } else if (req.operationType === 'RESTORE') {
          actionMode = 'RESTORE';
          for (const id of cleanIds) {
            if (isPostgresEnabled()) {
              affectedCount += await runScopedWrite(ctx, async db => (await db.query(`UPDATE comm_templates SET is_archived = false, archived_at = NULL, deleted_at = NULL, deleted_by = NULL, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`, [now, ctx.organizationId, id])).rowCount || 0);
            } else {
              affectedCount += getDb().prepare(`UPDATE comm_templates SET is_archived = 0, archived_at = NULL, deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, id).changes;
            }
          }
        } else if (req.operationType === 'PERMANENT_DELETE' || req.operationType === 'PURGE_EXPIRED_TRASH') {
          actionMode = 'PERMANENT_DELETE';
          if (isPostgresEnabled()) {
            affectedCount = await runScopedWrite(ctx, async db => {
              if (req.operationType === 'PURGE_EXPIRED_TRASH') {
                return (await db.query(`DELETE FROM comm_templates WHERE organization_id = $1::uuid AND deleted_at IS NOT NULL AND deleted_at <= $2::timestamptz`, [ctx.organizationId, expiredCutoffIso])).rowCount || 0;
              }
              if (cleanIds.length === 0) return 0;
              return (await db.query(`DELETE FROM comm_templates WHERE organization_id = $1::uuid AND id = ANY($2::text[])`, [ctx.organizationId, cleanIds])).rowCount || 0;
            });
          } else {
            if (req.operationType === 'PURGE_EXPIRED_TRASH') {
              affectedCount = getDb().prepare(`DELETE FROM comm_templates WHERE organization_id = ? AND deleted_at IS NOT NULL AND deleted_at <= ?`).run(ctx.organizationId, expiredCutoffIso).changes;
            } else if (cleanIds.length > 0) {
              const ph = cleanIds.map(() => '?').join(',');
              affectedCount = getDb().prepare(`DELETE FROM comm_templates WHERE organization_id = ? AND id IN (${ph})`).run(ctx.organizationId, ...cleanIds).changes;
            }
          }
        } else {
          actionMode = 'SOFT_DELETE';
          restorable = true;
          recoveryExpiresAt = purgeAfterIso;
          for (const id of cleanIds) {
            if (isPostgresEnabled()) {
              affectedCount += await runScopedWrite(ctx, async db => (await db.query(`UPDATE comm_templates SET deleted_at = $1::timestamptz, deleted_by = $2, is_archived = true, updated_at = $1::timestamptz WHERE organization_id = $3::uuid AND id = $4 AND deleted_at IS NULL`, [now, actor, ctx.organizationId, id])).rowCount || 0);
            } else {
              affectedCount += getDb().prepare(`UPDATE comm_templates SET deleted_at = ?, deleted_by = ?, is_archived = 1, updated_at = ? WHERE organization_id = ? AND id = ? AND deleted_at IS NULL`).run(now, actor, now, ctx.organizationId, id).changes;
            }
          }
        }
      }

      // ===== NOTIFICATION HISTORY (NEVER REVOKES ACCESS OR PUSH SUBSCRIPTIONS) =====
      else if (req.category === 'notification_history') {
        actionMode = 'CLEAR_HISTORY';
        if (isPostgresEnabled()) {
          affectedCount = await runScopedWrite(ctx, async db => {
            if (cleanIds.length > 0) {
              return (await db.query(`DELETE FROM viyaan_notifications WHERE organization_id = $1::uuid AND id = ANY($2::text[])`, [ctx.organizationId, cleanIds])).rowCount || 0;
            }
            return (
              await db.query(
                `DELETE FROM viyaan_notifications
                 WHERE organization_id = $1::uuid
                   AND ($2::text IS NULL OR LOWER(title) LIKE $2 OR LOWER(COALESCE(body,'')) LIKE $2)`,
                [ctx.organizationId, searchPattern]
              )
            ).rowCount || 0;
          });
        } else {
          if (cleanIds.length > 0) {
            const ph = cleanIds.map(() => '?').join(',');
            affectedCount = getDb().prepare(`DELETE FROM viyaan_notifications WHERE organization_id = ? AND id IN (${ph})`).run(ctx.organizationId, ...cleanIds).changes;
          } else {
            affectedCount = getDb()
              .prepare(`DELETE FROM viyaan_notifications WHERE organization_id = ? AND (? IS NULL OR LOWER(title) LIKE ? OR LOWER(COALESCE(body,'')) LIKE ?)`)
              .run(ctx.organizationId, searchPattern, searchPattern, searchPattern).changes;
          }
        }
      }

      // ===== COMMUNICATION HISTORY (NEVER DELETES CUSTOMERS OR ACTIVE QUEUED MESSAGES) =====
      else if (req.category === 'communication_history') {
        actionMode = 'CLEAR_HISTORY';
        if (isPostgresEnabled()) {
          affectedCount = await runScopedWrite(ctx, async db => {
            if (cleanIds.length > 0) {
              return (
                await db.query(
                  `DELETE FROM comm_outbox_messages
                   WHERE organization_id = $1::uuid AND id = ANY($2::text[])
                     AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')`,
                  [ctx.organizationId, cleanIds]
                )
              ).rowCount || 0;
            }
            const r1 = await db.query(
              `DELETE FROM comm_outbox_messages
               WHERE organization_id = $1::uuid
                 AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')
                 AND ($2::text IS NULL OR LOWER(COALESCE(subject,'')) LIKE $2 OR LOWER(COALESCE(body_text,'')) LIKE $2)`,
              [ctx.organizationId, searchPattern]
            );
            const r2 = await db.query(
              `DELETE FROM comm_distribution_batches
               WHERE organization_id = $1::uuid AND status IN ('COMPLETED','CANCELLED','READY','DRAFT')
                 AND ($2::text IS NULL OR LOWER(COALESCE(name,'')) LIKE $2)`,
              [ctx.organizationId, searchPattern]
            );
            return (r1.rowCount || 0) + (r2.rowCount || 0);
          });
        } else {
          if (cleanIds.length > 0) {
            const ph = cleanIds.map(() => '?').join(',');
            affectedCount = getDb()
              .prepare(`DELETE FROM comm_outbox_messages WHERE organization_id = ? AND id IN (${ph}) AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')`)
              .run(ctx.organizationId, ...cleanIds).changes;
          } else {
            const c1 = getDb()
              .prepare(
                `DELETE FROM comm_outbox_messages
                 WHERE organization_id = ? AND status IN ('SENT','DELIVERED','FAILED','CANCELLED','SUPPRESSED')
                   AND (? IS NULL OR LOWER(COALESCE(subject,'')) LIKE ? OR LOWER(COALESCE(body_text,'')) LIKE ?)`
              )
              .run(ctx.organizationId, searchPattern, searchPattern, searchPattern).changes;
            const c2 = getDb()
              .prepare(
                `DELETE FROM comm_distribution_batches
                 WHERE organization_id = ? AND status IN ('COMPLETED','CANCELLED','READY','DRAFT')
                   AND (? IS NULL OR LOWER(COALESCE(name,'')) LIKE ?)`
              )
              .run(ctx.organizationId, searchPattern, searchPattern).changes;
            affectedCount = c1 + c2;
          }
        }
      }

      // ===== ACTIVITY HISTORY (NEVER REMOVES BOOKINGS, PURCHASES, PROJECTS OR AUDIT LOGS) =====
      else if (req.category === 'activity_history') {
        actionMode = 'CLEAR_HISTORY';
        if (isPostgresEnabled()) {
          affectedCount = await runScopedWrite(ctx, async db => {
            if (cleanIds.length > 0) {
              return (await db.query(`DELETE FROM customer_activities WHERE organization_id = $1::uuid AND id = ANY($2::text[])`, [ctx.organizationId, cleanIds])).rowCount || 0;
            }
            return (
              await db.query(
                `DELETE FROM customer_activities
                 WHERE organization_id = $1::uuid AND ($2::text IS NULL OR LOWER(title) LIKE $2 OR LOWER(activity_type) LIKE $2)`,
                [ctx.organizationId, searchPattern]
              )
            ).rowCount || 0;
          });
        } else {
          if (cleanIds.length > 0) {
            const ph = cleanIds.map(() => '?').join(',');
            affectedCount = getDb().prepare(`DELETE FROM customer_activities WHERE organization_id = ? AND id IN (${ph})`).run(ctx.organizationId, ...cleanIds).changes;
          } else {
            affectedCount = getDb()
              .prepare(`DELETE FROM customer_activities WHERE organization_id = ? AND (? IS NULL OR LOWER(title) LIKE ? OR LOWER(activity_type) LIKE ?)`)
              .run(ctx.organizationId, searchPattern, searchPattern, searchPattern).changes;
          }
        }
      }

      // ===== SEARCH & AI CONVERSATION HISTORY =====
      else if (req.category === 'search_ai_history') {
        actionMode = 'CLEAR_HISTORY';
        if (isPostgresEnabled()) {
          affectedCount = await runScopedWrite(ctx, async db => {
            if (cleanIds.length > 0) {
              return (await db.query(`DELETE FROM ai_bi_conversations WHERE organization_id = $1::uuid AND id = ANY($2::text[])`, [ctx.organizationId, cleanIds])).rowCount || 0;
            }
            const c1 = (await db.query(`DELETE FROM ai_bi_conversations WHERE organization_id = $1::uuid`, [ctx.organizationId])).rowCount || 0;
            let c2 = 0;
            try {
              await db.query(`SAVEPOINT sp_clr_cai`);
              c2 = (await db.query(`DELETE FROM customer_ai_conversations WHERE organization_id = $1::uuid`, [ctx.organizationId])).rowCount || 0;
              await db.query(`RELEASE SAVEPOINT sp_clr_cai`);
            } catch {
              try { await db.query(`ROLLBACK TO SAVEPOINT sp_clr_cai`); } catch {}
            }
            return c1 + c2;
          });
        } else {
          if (cleanIds.length > 0) {
            const ph = cleanIds.map(() => '?').join(',');
            affectedCount = getDb().prepare(`DELETE FROM ai_bi_conversations WHERE organization_id = ? AND id IN (${ph})`).run(ctx.organizationId, ...cleanIds).changes;
          } else {
            let total = 0;
            try { total += getDb().prepare(`DELETE FROM ai_bi_conversations WHERE organization_id = ?`).run(ctx.organizationId).changes; } catch {}
            try { total += getDb().prepare(`DELETE FROM customer_ai_conversations WHERE organization_id = ?`).run(ctx.organizationId).changes; } catch {}
            affectedCount = total;
          }
        }
      }

      // ===== IMPORT HISTORY (WITH PRIVATE STORAGE CLEANUP) =====
      else if (req.category === 'import_history') {
        actionMode = 'CLEAR_HISTORY';
        let rows: Array<{ id: string; storage_key?: string | null }> = [];
        if (isPostgresEnabled()) {
          rows = await runScopedRead(ctx, async db => {
            if (cleanIds.length > 0) {
              return (await db.query<any>(`SELECT id, storage_key FROM imports WHERE organization_id = $1::uuid AND id = ANY($2::text[]) AND UPPER(COALESCE(status,'')) NOT IN ('PROCESSING','RUNNING')`, [ctx.organizationId, cleanIds])).rows;
            }
            return (await db.query<any>(`SELECT id, storage_key FROM imports WHERE organization_id = $1::uuid AND UPPER(COALESCE(status,'')) NOT IN ('PROCESSING','RUNNING')`, [ctx.organizationId])).rows;
          });
        } else {
          try {
            if (cleanIds.length > 0) {
              const ph = cleanIds.map(() => '?').join(',');
              rows = getDb().prepare(`SELECT id, storage_key FROM imports WHERE organization_id = ? AND id IN (${ph}) AND UPPER(COALESCE(status,'')) NOT IN ('PROCESSING','RUNNING')`).all(ctx.organizationId, ...cleanIds) as any[];
            } else {
              rows = getDb().prepare(`SELECT id, storage_key FROM imports WHERE organization_id = ? AND UPPER(COALESCE(status,'')) NOT IN ('PROCESSING','RUNNING')`).all(ctx.organizationId) as any[];
            }
          } catch {
            // Fallback when storage_key column does not exist on older imports schema
            rows = getDb().prepare(`SELECT id FROM imports WHERE organization_id = ? AND UPPER(COALESCE(status,'')) NOT IN ('PROCESSING','RUNNING')`).all(ctx.organizationId) as any[];
          }
        }
        for (const imp of rows) {
          if (imp.storage_key) {
            try {
              await deleteTenantManagedObjectStrict({
                organizationId: ctx.organizationId,
                bucket: PRIVATE_IMPORTS_BUCKET,
                storageKey: String(imp.storage_key),
              });
              filesRemovedCount++;
            } catch (err: any) {
              await enqueueStorageCleanup(ctx, {
                assetKind: 'IMPORT_SOURCE',
                bucketName: PRIVATE_IMPORTS_BUCKET,
                storageKey: String(imp.storage_key),
                entityId: String(imp.id),
                status: 'FAILED',
                lastError: err?.message || 'Import object deletion failed',
              });
            }
          }
          if (isPostgresEnabled()) {
            affectedCount += await runScopedWrite(ctx, async db => (await db.query(`DELETE FROM imports WHERE organization_id = $1::uuid AND id = $2`, [ctx.organizationId, imp.id])).rowCount || 0);
          } else {
            affectedCount += getDb().prepare(`DELETE FROM imports WHERE organization_id = ? AND id = ?`).run(ctx.organizationId, imp.id).changes;
          }
        }
      }

      // ===== TEMPORARY & EXPIRED RECORDS =====
      else if (req.category === 'temporary_records') {
        actionMode = 'CLEAR_HISTORY';
        if (isPostgresEnabled()) {
          affectedCount = await runScopedWrite(ctx, async db => {
            let total = 0;
            const runDel = async (sp: string, sql: string, params: unknown[]) => {
              try {
                await db.query(`SAVEPOINT ${sp}`);
                const r = await db.query(sql, params);
                await db.query(`RELEASE SAVEPOINT ${sp}`);
                total += r.rowCount || 0;
              } catch {
                try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
              }
            };
            await runDel('sp_tmp_1', `DELETE FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND status <> 'ACTIVE'`, [ctx.organizationId]);
            await runDel('sp_tmp_2', `DELETE FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND status <> 'ACTIVE'`, [ctx.organizationId]);
            await runDel('sp_tmp_3', `DELETE FROM relationship_space_device_sessions WHERE organization_id = $1::uuid AND (status <> 'ACTIVE' OR expires_at < NOW())`, [ctx.organizationId]);
            await runDel('sp_tmp_4', `DELETE FROM update_recall_jobs WHERE organization_id = $1::uuid AND status IN ('QUEUED','SUPPRESSED','CANCELLED','FAILED')`, [ctx.organizationId]);
            return total;
          });
        } else {
          const db = getDb();
          const runSafe = (sql: string, ...args: unknown[]) => {
            try { return db.prepare(sql).run(...args).changes; } catch { return 0; }
          };
          affectedCount =
            runSafe(`DELETE FROM customer_web_push_subscriptions WHERE organization_id = ? AND status <> 'ACTIVE'`, ctx.organizationId) +
            runSafe(`DELETE FROM customer_fcm_tokens WHERE organization_id = ? AND status <> 'ACTIVE'`, ctx.organizationId) +
            runSafe(`DELETE FROM relationship_space_device_sessions WHERE organization_id = ? AND (status <> 'ACTIVE' OR expires_at < ?)`, ctx.organizationId, now) +
            runSafe(`DELETE FROM update_recall_jobs WHERE organization_id = ? AND status IN ('QUEUED','SUPPRESSED','CANCELLED','FAILED')`, ctx.organizationId);
        }
      }

      // ===== PROPERTIES (ARCHIVE / RESTORE ONLY) =====
      else if (req.category === 'properties') {
        if (req.operationType === 'ARCHIVE') {
          actionMode = 'ARCHIVE';
          restorable = true;
          for (const id of cleanIds) {
            if (isPostgresEnabled()) {
              affectedCount += await runScopedWrite(ctx, async db => (await db.query(`UPDATE properties SET is_archived = true, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`, [now, ctx.organizationId, id])).rowCount || 0);
            } else {
              affectedCount += getDb().prepare(`UPDATE properties SET is_archived = 1, updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, id).changes;
            }
          }
        } else if (req.operationType === 'RESTORE') {
          actionMode = 'RESTORE';
          for (const id of cleanIds) {
            if (isPostgresEnabled()) {
              affectedCount += await runScopedWrite(ctx, async db => (await db.query(`UPDATE properties SET is_archived = false, updated_at = $1::timestamptz WHERE organization_id = $2::uuid AND id = $3`, [now, ctx.organizationId, id])).rowCount || 0);
            } else {
              affectedCount += getDb().prepare(`UPDATE properties SET is_archived = 0, updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, id).changes;
            }
          }
        } else {
          throw new TenantDomainError(400, 'ARCHIVE_REQUIRED', 'Properties support Archive and Restore to protect purchase references.');
        }
      }
    } catch (err: any) {
      errorMessage = err?.message || 'Data management operation encountered an error.';
      failedCount = Math.max(1, failedCount);
      if (err instanceof TenantDomainError) {
        await this.finishJob(ctx, jobId, 'FAILED', affectedCount, failedCount, { errorMessage }, errorMessage);
        throw err;
      }
    }

    const auditLogId = await insertDeletionAuditLog(ctx, {
      jobId,
      operationType: req.operationType,
      category: req.category,
      actionMode,
      affectedCount,
      relatedAffectedCount,
      filesAffectedCount: filesRemovedCount,
      restorable,
      recoveryExpiresAt,
      reason: req.reason || null,
      filterSummary,
      metadata: {
        skippedProtectedCount,
        failedCount,
        errorMessage,
      },
    });

    const finalStatus: DataManagementJobDto['status'] =
      failedCount > 0 && affectedCount === 0
        ? 'FAILED'
        : failedCount > 0
        ? 'PARTIAL'
        : 'COMPLETED';
    const summary = {
      auditLogId,
      affectedCount,
      relatedAffectedCount,
      skippedProtectedCount,
      failedCount,
      filesRemovedCount,
      restorable,
      recoveryExpiresAt,
    };
    const job = await this.finishJob(ctx, jobId, finalStatus, affectedCount, failedCount, summary, errorMessage);

    return {
      job,
      auditLogId,
      affectedCount,
      skippedProtectedCount,
      failedCount,
      filesRemovedCount,
      restorable,
      recoveryExpiresAt,
      idempotentReplay: false,
    };
  },

  async findJobByIdempotencyKey(ctx: ScopeContext, idempotencyKey: string): Promise<DataManagementJobDto | null> {
    if (isPostgresEnabled()) {
      const row = await runScopedRead(ctx, async db => {
        const r = await db.query<any>(
          `SELECT * FROM data_management_jobs WHERE organization_id = $1::uuid AND idempotency_key = $2 LIMIT 1`,
          [ctx.organizationId, idempotencyKey]
        );
        return r.rows[0] || null;
      });
      return row ? mapJobRow(row) : null;
    }
    const row = getDb()
      .prepare(`SELECT * FROM data_management_jobs WHERE organization_id = ? AND idempotency_key = ? LIMIT 1`)
      .get(ctx.organizationId, idempotencyKey) as any;
    return row ? mapJobRow(row) : null;
  },

  async finishJob(
    ctx: ScopeContext,
    jobId: string,
    status: DataManagementJobDto['status'],
    processedItems: number,
    failedItems: number,
    summary: Record<string, unknown>,
    errorMessage: string | null
  ): Promise<DataManagementJobDto> {
    const now = new Date().toISOString();
    const total = processedItems + failedItems;
    if (isPostgresEnabled()) {
      const row = await runScopedWrite(ctx, async db => {
        const r = await db.query<any>(
          `UPDATE data_management_jobs
           SET status = $1, total_items = $2, processed_items = $3, failed_items = $4,
               summary_json = $5::jsonb, error_message = $6, completed_at = $7::timestamptz, updated_at = $7::timestamptz
           WHERE organization_id = $8::uuid AND id = $9
           RETURNING *`,
          [status, total, processedItems, failedItems, JSON.stringify(summary), errorMessage, now, ctx.organizationId, jobId]
        );
        return r.rows[0];
      });
      return mapJobRow(row);
    }
    getDb()
      .prepare(
        `UPDATE data_management_jobs
         SET status = ?, total_items = ?, processed_items = ?, failed_items = ?,
             summary_json = ?, error_message = ?, completed_at = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      )
      .run(status, total, processedItems, failedItems, JSON.stringify(summary), errorMessage, now, now, ctx.organizationId, jobId);
    const row = getDb().prepare(`SELECT * FROM data_management_jobs WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, jobId);
    return mapJobRow(row);
  },

  async getJobById(ctx: ScopeContext, jobId: string): Promise<DataManagementJobDto | null> {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      const row = await runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_dm_job_one`);
          const r = await db.query<any>(
            `SELECT * FROM data_management_jobs WHERE organization_id = $1::uuid AND id = $2 LIMIT 1`,
            [ctx.organizationId, jobId]
          );
          await db.query(`RELEASE SAVEPOINT sp_dm_job_one`);
          return r.rows[0] || null;
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_dm_job_one`); } catch {}
          return null;
        }
      });
      return row ? mapJobRow(row) : null;
    }
    try {
      const row = getDb()
        .prepare(`SELECT * FROM data_management_jobs WHERE organization_id = ? AND id = ? LIMIT 1`)
        .get(ctx.organizationId, jobId);
      return row ? mapJobRow(row) : null;
    } catch {
      return null;
    }
  },

  async listJobs(ctx: ScopeContext, limit = 30): Promise<DataManagementJobDto[]> {
    assertStaffContext(ctx);
    const bounded = Math.max(1, Math.min(100, limit));
    if (isPostgresEnabled()) {
      const rows = await runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_dm_jobs`);
          const r = await db.query<any>(
            `SELECT * FROM data_management_jobs WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT $2`,
            [ctx.organizationId, bounded]
          );
          await db.query(`RELEASE SAVEPOINT sp_dm_jobs`);
          return r.rows;
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_dm_jobs`); } catch {}
          return [];
        }
      });
      return rows.map(mapJobRow);
    }
    try {
      const rows = getDb()
        .prepare(`SELECT * FROM data_management_jobs WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?`)
        .all(ctx.organizationId, bounded) as any[];
      return rows.map(mapJobRow);
    } catch {
      return [];
    }
  },

  async listDeletionAuditLogs(ctx: ScopeContext, limit = 50): Promise<DeletionAuditLogDto[]> {
    assertStaffContext(ctx);
    const bounded = Math.max(1, Math.min(200, limit));
    if (isPostgresEnabled()) {
      const rows = await runScopedRead(ctx, async db => {
        try {
          await db.query(`SAVEPOINT sp_dm_aud_list`);
          const r = await db.query<any>(
            `SELECT * FROM data_deletion_audit_logs WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT $2`,
            [ctx.organizationId, bounded]
          );
          await db.query(`RELEASE SAVEPOINT sp_dm_aud_list`);
          return r.rows;
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_dm_aud_list`); } catch {}
          return [];
        }
      });
      return rows.map(mapAuditRow);
    }
    try {
      const rows = getDb()
        .prepare(`SELECT * FROM data_deletion_audit_logs WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?`)
        .all(ctx.organizationId, bounded) as any[];
      return rows.map(mapAuditRow);
    } catch {
      return [];
    }
  },

  /**
   * Reconciles stored objects (private customer documents, private imports, public branding assets)
   * against authoritative tenant database references.
   * NEVER deletes objects automatically on a failed DB lookup; optionally cleans explicitly verified orphans.
   */
  async reconcileStorage(
    ctx: ScopeContext,
    opts: { removeVerifiedOrphans?: boolean } = {}
  ): Promise<StorageReconciliationReportDto & { removedOrphansCount: number }> {
    assertStaffContext(ctx);
    if (opts.removeVerifiedOrphans) {
      assertAdmin(ctx, 'Remove Orphaned Storage Objects');
    }

    const orgId = ctx.organizationId;
    const storedObjects = await listTenantStoredObjects(orgId);

    // Load authoritative tenant DB keys (fail closed if DB lookup fails — never delete files on DB error!)
    const docKeys = new Map<string, string>(); // storageKey -> id
    const importKeys = new Map<string, string>();
    const brandKeys = new Set<string>();
    let pendingCleanupQueueCount = 0;
    let failedCleanupQueueCount = 0;

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async db => {
        const dRes = await db.query<{ id: string; storage_key: string }>(
          `SELECT id, storage_key FROM customer_documents WHERE organization_id = $1::uuid`,
          [orgId]
        );
        for (const r of dRes.rows) {
          if (r.storage_key) docKeys.set(String(r.storage_key), String(r.id));
        }
        try {
          await db.query(`SAVEPOINT sp_rec_imp`);
          const iRes = await db.query<{ id: string; storage_key: string }>(
            `SELECT id, storage_key FROM imports WHERE organization_id = $1::uuid AND storage_key IS NOT NULL`,
            [orgId]
          );
          await db.query(`RELEASE SAVEPOINT sp_rec_imp`);
          for (const r of iRes.rows) {
            if (r.storage_key) importKeys.set(String(r.storage_key), String(r.id));
          }
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_rec_imp`); } catch {}
        }
        const sRes = await db.query<{ branding: any }>(
          `SELECT branding FROM organization_settings WHERE organization_id = $1::uuid LIMIT 1`,
          [orgId]
        );
        const br = parseJsonSafe<Record<string, any>>(sRes.rows[0]?.branding, {});
        for (const k of ['logoStorageKey', 'icon192StorageKey', 'icon512StorageKey', 'badgeStorageKey']) {
          if (typeof br[k] === 'string' && br[k]) brandKeys.add(br[k]);
        }
        pendingCleanupQueueCount = await pgSafeCount(db, 'sp_rec_q1', `SELECT COUNT(*)::int AS c FROM storage_cleanup_queue WHERE organization_id = $1::uuid AND status = 'PENDING'`, [orgId]);
        failedCleanupQueueCount = await pgSafeCount(db, 'sp_rec_q2', `SELECT COUNT(*)::int AS c FROM storage_cleanup_queue WHERE organization_id = $1::uuid AND status = 'FAILED'`, [orgId]);
      });
    } else {
      const db = getDb();
      try {
        const dRows = db.prepare(`SELECT id, storage_key FROM customer_documents WHERE organization_id = ?`).all(orgId) as any[];
        for (const r of dRows) {
          if (r.storage_key) docKeys.set(String(r.storage_key), String(r.id));
        }
      } catch {}
      try {
        const iRows = db.prepare(`SELECT id, storage_key FROM imports WHERE organization_id = ? AND storage_key IS NOT NULL`).all(orgId) as any[];
        for (const r of iRows) {
          if (r.storage_key) importKeys.set(String(r.storage_key), String(r.id));
        }
      } catch {}
      try {
        const sRow = db.prepare(`SELECT branding FROM saas_organization_settings WHERE organization_id = ? LIMIT 1`).get(orgId) as any;
        const br = parseJsonSafe<Record<string, any>>(sRow?.branding, {});
        for (const k of ['logoStorageKey', 'icon192StorageKey', 'icon512StorageKey', 'badgeStorageKey']) {
          if (typeof br[k] === 'string' && br[k]) brandKeys.add(br[k]);
        }
      } catch {}
      pendingCleanupQueueCount = sqliteSafeCount(`SELECT COUNT(*) AS c FROM storage_cleanup_queue WHERE organization_id = ? AND status = 'PENDING'`, orgId);
      failedCleanupQueueCount = sqliteSafeCount(`SELECT COUNT(*) AS c FROM storage_cleanup_queue WHERE organization_id = ? AND status = 'FAILED'`, orgId);
    }

    const buckets: Record<string, { objectCount: number; totalBytes: number }> = {};
    const storedKeySet = new Set<string>();
    const orphanObjects: StorageReconciliationReportDto['orphanObjects'] = [];
    let totalStoredBytes = 0;

    for (const obj of storedObjects) {
      totalStoredBytes += obj.sizeBytes;
      storedKeySet.add(`${obj.bucket}:${obj.storageKey}`);
      if (!buckets[obj.bucket]) buckets[obj.bucket] = { objectCount: 0, totalBytes: 0 };
      buckets[obj.bucket].objectCount++;
      buckets[obj.bucket].totalBytes += obj.sizeBytes;

      const isReferenced =
        (obj.assetKind === 'CUSTOMER_DOCUMENT' && docKeys.has(obj.storageKey)) ||
        (obj.assetKind === 'IMPORT_SOURCE' && importKeys.has(obj.storageKey)) ||
        (obj.assetKind === 'BRANDING_ASSET' && brandKeys.has(obj.storageKey));

      if (!isReferenced) {
        orphanObjects.push({
          bucket: obj.bucket,
          assetKind: obj.assetKind,
          storageKey: obj.storageKey,
          sizeBytes: obj.sizeBytes,
        });
      }
    }

    const missingObjectReferences: StorageReconciliationReportDto['missingObjectReferences'] = [];
    for (const [k, id] of docKeys.entries()) {
      if (!storedKeySet.has(`${PRIVATE_CUSTOMER_DOCUMENTS_BUCKET}:${k}`)) {
        missingObjectReferences.push({ entityType: 'customer_document', entityId: id, bucket: PRIVATE_CUSTOMER_DOCUMENTS_BUCKET, storageKey: k });
      }
    }
    for (const [k, id] of importKeys.entries()) {
      if (!storedKeySet.has(`${PRIVATE_IMPORTS_BUCKET}:${k}`)) {
        missingObjectReferences.push({ entityType: 'import', entityId: id, bucket: PRIVATE_IMPORTS_BUCKET, storageKey: k });
      }
    }

    let removedOrphansCount = 0;
    if (opts.removeVerifiedOrphans && orphanObjects.length > 0) {
      for (const orph of orphanObjects) {
        // Public branding assets are preserved unless explicitly removed from branding settings; only clean unreferenced private objects
        if (orph.assetKind === 'BRANDING_ASSET') continue;
        try {
          await deleteTenantManagedObjectStrict({
            organizationId: orgId,
            bucket: orph.bucket,
            storageKey: orph.storageKey,
          });
          removedOrphansCount++;
        } catch (err: any) {
          await enqueueStorageCleanup(ctx, {
            assetKind: 'ORPHAN_OBJECT',
            bucketName: orph.bucket,
            storageKey: orph.storageKey,
            status: 'FAILED',
            lastError: err?.message || 'Orphan removal failed',
          });
        }
      }
      if (removedOrphansCount > 0) {
        await insertDeletionAuditLog(ctx, {
          operationType: 'STORAGE_RECONCILE',
          category: 'customer_documents',
          actionMode: 'STORAGE_CLEANUP',
          affectedCount: removedOrphansCount,
          filesAffectedCount: removedOrphansCount,
          restorable: false,
          reason: 'Reconciled and removed verified unreferenced private storage objects',
        });
      }
    }

    return {
      organizationId: orgId,
      scannedAt: new Date().toISOString(),
      totalObjectsFound: storedObjects.length,
      totalStoredBytes,
      buckets,
      orphanObjects,
      missingObjectReferences,
      pendingCleanupQueueCount,
      failedCleanupQueueCount,
      removedOrphansCount,
      safePolicyNote:
        'Public branding assets and private customer documents follow separate policies. Orphan cleanup only removes private unreferenced files after verifying database records.',
    };
  },

  /**
   * Retries pending or failed storage cleanup queue items safely and finalizes associated document rows
   * only after the storage object is genuinely removed.
   */
  async retryStorageCleanupQueue(ctx: ScopeContext): Promise<{ attempted: number; succeeded: number; failed: number }> {
    assertStaffContext(ctx);
    assertAdmin(ctx, 'Retry Storage Cleanup Queue');

    const now = new Date().toISOString();
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await runScopedRead(ctx, async db => {
        const r = await db.query<any>(
          `SELECT * FROM storage_cleanup_queue
           WHERE organization_id = $1::uuid AND status IN ('PENDING','FAILED')
           ORDER BY updated_at ASC LIMIT 100`,
          [ctx.organizationId]
        );
        return r.rows;
      });
    } else {
      rows = getDb()
        .prepare(
          `SELECT * FROM storage_cleanup_queue
           WHERE organization_id = ? AND status IN ('PENDING','FAILED')
           ORDER BY updated_at ASC LIMIT 100`
        )
        .all(ctx.organizationId) as any[];
    }

    let succeeded = 0;
    let failed = 0;
    for (const q of rows) {
      try {
        await deleteTenantManagedObjectStrict({
          organizationId: ctx.organizationId,
          bucket: String(q.bucket_name),
          storageKey: String(q.storage_key),
          customerId: q.customer_id ? String(q.customer_id) : null,
        });
        succeeded++;
        if (isPostgresEnabled()) {
          await runScopedWrite(ctx, async db => {
            await db.query(
              `UPDATE storage_cleanup_queue
               SET status = 'COMPLETED', attempt_count = attempt_count + 1, last_error = NULL, completed_at = $1::timestamptz, updated_at = $1::timestamptz
               WHERE organization_id = $2::uuid AND id = $3`,
              [now, ctx.organizationId, q.id]
            );
            if (q.asset_kind === 'CUSTOMER_DOCUMENT' && q.entity_id) {
              await db.query(
                `DELETE FROM customer_documents WHERE organization_id = $1::uuid AND id = $2 AND storage_delete_status = 'PENDING_RETRY'`,
                [ctx.organizationId, q.entity_id]
              );
            }
          });
        } else {
          const db = getDb();
          db.prepare(
            `UPDATE storage_cleanup_queue SET status = 'COMPLETED', attempt_count = attempt_count + 1, last_error = NULL, completed_at = ?, updated_at = ?
             WHERE organization_id = ? AND id = ?`
          ).run(now, now, ctx.organizationId, q.id);
          if (q.asset_kind === 'CUSTOMER_DOCUMENT' && q.entity_id) {
            db.prepare(
              `DELETE FROM customer_documents WHERE organization_id = ? AND id = ? AND storage_delete_status = 'PENDING_RETRY'`
            ).run(ctx.organizationId, q.entity_id);
          }
        }
      } catch (err: any) {
        failed++;
        const msg = err?.message || 'Storage retry failed';
        if (isPostgresEnabled()) {
          await runScopedWrite(ctx, async db => {
            await db.query(
              `UPDATE storage_cleanup_queue SET status = 'FAILED', attempt_count = attempt_count + 1, last_error = $1, updated_at = $2::timestamptz
               WHERE organization_id = $3::uuid AND id = $4`,
              [msg, now, ctx.organizationId, q.id]
            );
          });
        } else {
          getDb()
            .prepare(`UPDATE storage_cleanup_queue SET status = 'FAILED', attempt_count = attempt_count + 1, last_error = ?, updated_at = ? WHERE organization_id = ? AND id = ?`)
            .run(msg, now, ctx.organizationId, q.id);
        }
      }
    }

    if (succeeded > 0) {
      await insertDeletionAuditLog(ctx, {
        operationType: 'STORAGE_RECONCILE',
        category: 'customer_documents',
        actionMode: 'STORAGE_CLEANUP',
        affectedCount: succeeded,
        filesAffectedCount: succeeded,
        restorable: false,
        reason: 'Retried pending object storage cleanup queue',
      });
    }

    return { attempted: rows.length, succeeded, failed };
  },
};
