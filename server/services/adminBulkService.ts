import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { auditRepository } from '../repositories/auditRepository.ts';
import { ScopeContext, assertStaffContext, runScopedRead, runScopedWrite } from '../repositories/types.ts';
import { TenantDomainError } from './tenant/types.ts';

export type BulkEntityType = 'PROPERTIES' | 'CUSTOMERS';
export type BulkOperationType = 'ARCHIVE' | 'RESTORE' | 'STATUS_UPDATE';

export interface AdminBulkPreviewInput {
  entityType: BulkEntityType;
  operation: BulkOperationType;
  recordIds: string[];
  targetStatus?: string | null;
}

export interface AdminBulkExecuteInput extends AdminBulkPreviewInput {
  reason: string;
  confirmed: boolean;
}

const VALID_PROP_STATUSES = new Set(['AVAILABLE', 'BOOKED', 'REGISTERED', 'SOLD', 'RESERVED', 'BLOCKED']);
const VALID_CUST_STATUSES = new Set(['ACTIVE', 'PROSPECT', 'INACTIVE', 'ARCHIVED']);

export async function previewAdminBulkOperation(ctx: ScopeContext, input: AdminBulkPreviewInput) {
  assertStaffContext(ctx);
  const ids = Array.from(new Set((input.recordIds || []).map(s => String(s || '').trim()).filter(Boolean)));
  if (ids.length === 0) {
    throw new TenantDomainError(400, 'EMPTY_SELECTION', 'Select at least one record before previewing bulk action.');
  }
  if (ids.length > 200) {
    throw new TenantDomainError(400, 'BULK_LIMIT_EXCEEDED', 'Bulk operations are capped at 200 records per batch for safety.');
  }
  if (input.operation === 'STATUS_UPDATE') {
    const validSet = input.entityType === 'PROPERTIES' ? VALID_PROP_STATUSES : VALID_CUST_STATUSES;
    if (!input.targetStatus || !validSet.has(input.targetStatus)) {
      throw new TenantDomainError(400, 'INVALID_TARGET_STATUS', `Invalid target status '${input.targetStatus || ''}' for ${input.entityType}.`);
    }
  }

  const found: any[] = [];
  const conflicts: Array<{ recordId: string; reason: string }> = [];

  if (!isPostgresEnabled()) {
    const db = getDb();
    const placeholders = ids.map(() => '?').join(',');
    if (input.entityType === 'PROPERTIES') {
      const rows = db
        .prepare(`SELECT id, project_id, property_number, status, is_archived FROM properties WHERE organization_id = ? AND id IN (${placeholders})`)
        .all(ctx.organizationId, ...ids) as any[];
      const byId = new Map(rows.map(r => [r.id, r]));
      for (const id of ids) {
        const row = byId.get(id);
        if (!row) {
          conflicts.push({ recordId: id, reason: 'Record not found in this organization.' });
          continue;
        }
        if (input.operation === 'ARCHIVE' && row.is_archived === 1) {
          conflicts.push({ recordId: id, reason: `Property ${row.property_number} is already archived.` });
          continue;
        }
        if (input.operation === 'RESTORE' && row.is_archived === 0) {
          conflicts.push({ recordId: id, reason: `Property ${row.property_number} is already active.` });
          continue;
        }
        found.push(row);
      }
    } else {
      const rows = db
        .prepare(`SELECT id, customer_name, customer_status FROM customers WHERE organization_id = ? AND id IN (${placeholders})`)
        .all(ctx.organizationId, ...ids) as any[];
      const byId = new Map(rows.map(r => [r.id, r]));
      for (const id of ids) {
        const row = byId.get(id);
        if (!row) {
          conflicts.push({ recordId: id, reason: 'Customer not found in this organization.' });
          continue;
        }
        if (row.customer_status === 'MERGED') {
          conflicts.push({ recordId: id, reason: `Customer '${row.customer_name}' is merged and cannot be bulk modified.` });
          continue;
        }
        found.push(row);
      }
    }
  } else {
    await runScopedRead(ctx, async pg => {
      if (input.entityType === 'PROPERTIES') {
        const res = await pg.query<any>(
          `SELECT id, project_id, property_number, status, is_archived FROM properties WHERE organization_id = $1 AND id = ANY($2::text[])`,
          [ctx.organizationId, ids]
        );
        const byId = new Map(res.rows.map(r => [r.id, r]));
        for (const id of ids) {
          const row = byId.get(id);
          if (!row) conflicts.push({ recordId: id, reason: 'Record not found in this organization.' });
          else found.push(row);
        }
      } else {
        const res = await pg.query<any>(
          `SELECT id, customer_name, customer_status FROM customers WHERE organization_id = $1 AND id = ANY($2::text[])`,
          [ctx.organizationId, ids]
        );
        const byId = new Map(res.rows.map(r => [r.id, r]));
        for (const id of ids) {
          const row = byId.get(id);
          if (!row) conflicts.push({ recordId: id, reason: 'Customer not found in this organization.' });
          else if (row.customer_status === 'MERGED') conflicts.push({ recordId: id, reason: 'Merged customer cannot be bulk modified.' });
          else found.push(row);
        }
      }
    });
  }

  return {
    entityType: input.entityType,
    operation: input.operation,
    targetStatus: input.targetStatus || null,
    requestedCount: ids.length,
    eligibleCount: found.length,
    conflictCount: conflicts.length,
    eligibleRecords: found,
    conflicts,
    recoveryPolicy:
      'Executing this bulk operation records a pre-change recovery snapshot in admin_bulk_checkpoints and writes an immutable audit log entry. Archival and status updates are reversible; destructive deletion is disallowed in bulk mode.',
  };
}

export async function executeAdminBulkOperation(ctx: ScopeContext, input: AdminBulkExecuteInput) {
  assertStaffContext(ctx);
  if (!input.confirmed) {
    throw new TenantDomainError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirmed: true) is required before executing bulk changes.');
  }
  if (!input.reason || input.reason.trim().length < 5) {
    throw new TenantDomainError(400, 'REASON_REQUIRED', 'Provide an operational reason (at least 5 characters) for the audit log.');
  }

  const preview = await previewAdminBulkOperation(ctx, input);
  if (preview.eligibleCount === 0) {
    throw new TenantDomainError(409, 'NO_ELIGIBLE_RECORDS', 'No eligible records remained after validation checks.');
  }

  const checkpointId = `bckpt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const actor = ctx.userId || 'system';
  const now = new Date().toISOString();
  const eligibleIds = preview.eligibleRecords.map(r => r.id);
  const snapshotBefore = preview.eligibleRecords;

  if (!isPostgresEnabled()) {
    const db = getDb();
    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO admin_bulk_checkpoints (
           id, organization_id, entity_type, operation, affected_count, reason, snapshot_json, result_json, executed_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        checkpointId,
        ctx.organizationId,
        input.entityType,
        input.operation,
        eligibleIds.length,
        input.reason.trim(),
        JSON.stringify(snapshotBefore),
        JSON.stringify({ status: 'APPLIED', eligibleIds }),
        actor,
        now
      );

      for (const id of eligibleIds) {
        if (input.entityType === 'PROPERTIES') {
          if (input.operation === 'ARCHIVE') {
            db.prepare(`UPDATE properties SET is_archived = 1, superseded_reason = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(input.reason.trim(), now, ctx.organizationId, id);
          } else if (input.operation === 'RESTORE') {
            db.prepare(`UPDATE properties SET is_archived = 0, superseded_reason = NULL, updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, id);
          } else if (input.operation === 'STATUS_UPDATE' && input.targetStatus) {
            db.prepare(`UPDATE properties SET status = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(input.targetStatus, now, ctx.organizationId, id);
          }
        } else {
          if (input.operation === 'ARCHIVE') {
            db.prepare(`UPDATE customers SET customer_status = 'ARCHIVED', updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, id);
          } else if (input.operation === 'RESTORE') {
            db.prepare(`UPDATE customers SET customer_status = 'ACTIVE', updated_at = ? WHERE organization_id = ? AND id = ?`).run(now, ctx.organizationId, id);
          } else if (input.operation === 'STATUS_UPDATE' && input.targetStatus) {
            db.prepare(`UPDATE customers SET customer_status = ?, updated_at = ? WHERE organization_id = ? AND id = ?`).run(input.targetStatus, now, ctx.organizationId, id);
          }
        }
      }
    });
    tx();
  } else {
    await runScopedWrite(ctx, async pg => {
      await pg.query(
        `INSERT INTO admin_bulk_checkpoints (
           id, organization_id, entity_type, operation, affected_count, reason, snapshot_json, result_json, executed_by, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,NOW())`,
        [
          checkpointId, ctx.organizationId, input.entityType, input.operation,
          eligibleIds.length, input.reason.trim(), JSON.stringify(snapshotBefore),
          JSON.stringify({ status: 'APPLIED', eligibleIds }), actor,
        ]
      );
      if (input.entityType === 'PROPERTIES') {
        if (input.operation === 'ARCHIVE') {
          await pg.query(`UPDATE properties SET is_archived = TRUE, superseded_reason = $1, updated_at = NOW() WHERE organization_id = $2 AND id = ANY($3::text[])`, [input.reason.trim(), ctx.organizationId, eligibleIds]);
        } else if (input.operation === 'RESTORE') {
          await pg.query(`UPDATE properties SET is_archived = FALSE, superseded_reason = NULL, updated_at = NOW() WHERE organization_id = $1 AND id = ANY($2::text[])`, [ctx.organizationId, eligibleIds]);
        } else if (input.operation === 'STATUS_UPDATE' && input.targetStatus) {
          await pg.query(`UPDATE properties SET status = $1, updated_at = NOW() WHERE organization_id = $2 AND id = ANY($3::text[])`, [input.targetStatus, ctx.organizationId, eligibleIds]);
        }
      } else {
        if (input.operation === 'ARCHIVE') {
          await pg.query(`UPDATE customers SET customer_status = 'ARCHIVED', updated_at = NOW() WHERE organization_id = $1 AND id = ANY($2::text[])`, [ctx.organizationId, eligibleIds]);
        } else if (input.operation === 'RESTORE') {
          await pg.query(`UPDATE customers SET customer_status = 'ACTIVE', updated_at = NOW() WHERE organization_id = $1 AND id = ANY($2::text[])`, [ctx.organizationId, eligibleIds]);
        } else if (input.operation === 'STATUS_UPDATE' && input.targetStatus) {
          await pg.query(`UPDATE customers SET customer_status = $1, updated_at = NOW() WHERE organization_id = $2 AND id = ANY($3::text[])`, [input.targetStatus, ctx.organizationId, eligibleIds]);
        }
      }
    });
  }

  await auditRepository.recordAuditLog(ctx, {
    entityType: input.entityType === 'PROPERTIES' ? 'PROPERTY' : 'CONFIG',
    entityId: checkpointId,
    action: `BULK_${input.operation}`,
    newValues: { affectedCount: eligibleIds.length, targetStatus: input.targetStatus || null, reason: input.reason.trim(), checkpointId },
  }).catch(() => {});

  return {
    checkpointId,
    entityType: input.entityType,
    operation: input.operation,
    appliedCount: eligibleIds.length,
    skippedConflictCount: preview.conflictCount,
    conflicts: preview.conflicts,
    executedAt: now,
  };
}

export async function listAdminBulkCheckpoints(ctx: ScopeContext) {
  assertStaffContext(ctx);
  if (isPostgresEnabled()) {
    return runScopedRead(ctx, async pg => {
      const res = await pg.query<any>(
        `SELECT id, entity_type, operation, affected_count, reason, executed_by, created_at
         FROM admin_bulk_checkpoints WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [ctx.organizationId]
      );
      return res.rows;
    });
  }
  const db = getDb();
  return db
    .prepare(
      `SELECT id, entity_type, operation, affected_count, reason, executed_by, created_at
       FROM admin_bulk_checkpoints WHERE organization_id = ? ORDER BY created_at DESC LIMIT 50`
    )
    .all(ctx.organizationId);
}
