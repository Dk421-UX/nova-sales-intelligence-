import crypto from 'crypto';
import type { DbExecutor } from '../db/postgres/types.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

export interface TenantAuditEntry {
  entityType: 'PROPERTY' | 'PROJECT' | 'LAYOUT' | 'IMPORT' | 'PUBLISH' | 'CONFIG';
  entityId: string;
  projectId?: string | null;
  action: string;
  oldValues?: unknown;
  newValues?: unknown;
  performedBy?: string;
  userRole?: string;
  ipAddress?: string | null;
}

export interface AuditLogRecord {
  id: string;
  organization_id: string;
  membership_id: string | null;
  actor_user_id: string | null;
  entity_type: string;
  entity_id: string;
  project_id: string | null;
  action: string;
  old_values: any;
  new_values: any;
  performed_by: string;
  user_role: string;
  ip_address: string | null;
  created_at: string;
}

export const auditRepository = {
  async recordAuditLog(ctx: ScopeContext, entry: TenantAuditEntry, tx?: DbExecutor): Promise<AuditLogRecord> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const id = `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      let targetProjectId: string | null = entry.projectId || null;
      if (targetProjectId) {
        const projExists = await db.query(
          `SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, targetProjectId]
        );
        if (projExists.rows.length === 0) targetProjectId = null;
      }

      const performedBy = entry.performedBy || ctx.userId;
      const userRole = entry.userRole || ctx.roleKeys[0] || 'STAFF';

      const res = await db.query<any>(
        `INSERT INTO audit_logs (
           id, organization_id, membership_id, actor_user_id,
           entity_type, entity_id, project_id, action,
           old_values, new_values, performed_by, user_role, ip_address
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13)
         RETURNING *`,
        [
          id,
          ctx.organizationId,
          ctx.membershipId,
          ctx.userId,
          entry.entityType,
          entry.entityId,
          targetProjectId,
          entry.action,
          entry.oldValues !== undefined ? JSON.stringify(entry.oldValues) : null,
          entry.newValues !== undefined ? JSON.stringify(entry.newValues) : null,
          performedBy,
          userRole,
          entry.ipAddress || null,
        ]
      );
      const row = res.rows[0];
      return {
        ...row,
        created_at: new Date(row.created_at).toISOString(),
      };
    }, tx);
  },

  async listAuditLogs(
    ctx: ScopeContext,
    options: { projectId?: string; limit?: number; offset?: number } = {},
    tx?: DbExecutor
  ): Promise<AuditLogRecord[]> {
    assertStaffContext(ctx);
    const limit = Math.min(Math.max(options.limit || 50, 1), 200);
    const offset = Math.max(options.offset || 0, 0);

    return runScopedRead(ctx, async db => {
      const params: unknown[] = [ctx.organizationId];
      let where = 'WHERE organization_id = $1';
      if (options.projectId) {
        params.push(options.projectId);
        where += ` AND project_id = $${params.length}`;
      }
      params.push(limit, offset);
      const res = await db.query<any>(
        `SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      return res.rows.map(r => ({
        ...r,
        created_at: new Date(r.created_at).toISOString(),
      }));
    }, tx);
  },
};
