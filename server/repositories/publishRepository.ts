import type { DbExecutor } from '../db/postgres/types.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

export const publishRepository = {
  async getPendingDrafts(ctx: ScopeContext, projectId?: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedRead(ctx, async db => {
      const params: unknown[] = [ctx.organizationId];
      let projectFilter = '';
      if (projectId) {
        params.push(projectId);
        projectFilter = 'AND p.project_id = $2';
      }
      const res = await db.query<any>(
        `SELECT p.*, pr.name AS project_name
         FROM properties p
         JOIN projects pr ON pr.organization_id = p.organization_id AND pr.id = p.project_id
         WHERE p.organization_id = $1
           AND (p.has_pending_changes = true OR p.draft_status IS NOT NULL)
           AND p.is_archived = false
           ${projectFilter}
         ORDER BY p.updated_at DESC`,
        params
      );
      return res.rows;
    }, tx);
  },

  async publishProjectDrafts(ctx: ScopeContext, projectId: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const projCheck = await db.query(
        `SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, projectId]
      );
      if (!projCheck.rows[0]) {
        throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', 'Project not found in organization.');
      }

      const pendingRes = await db.query<any>(
        `SELECT * FROM properties
         WHERE organization_id = $1
           AND project_id = $2
           AND (has_pending_changes = true OR draft_status IS NOT NULL)
           AND is_archived = false`,
        [ctx.organizationId, projectId]
      );
      const pendingProps = pendingRes.rows;
      if (pendingProps.length === 0) {
        return { publishedCount: 0, message: 'No pending draft changes found.' };
      }

      for (const prop of pendingProps) {
        const finalStatus = prop.draft_status || prop.status;
        await db.query(
          `UPDATE properties
           SET status = $3,
               draft_status = NULL,
               has_pending_changes = false,
               is_published = true,
               last_verified_at = now(),
               published_at = now(),
               updated_at = now()
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, prop.id, finalStatus]
        );

        await auditRepository.recordAuditLog(ctx, {
          entityType: 'PROPERTY',
          entityId: prop.id,
          projectId,
          action: 'PUBLISH',
          oldValues: { status: prop.status },
          newValues: { status: finalStatus },
        }, db);
      }

      await db.query(
        `UPDATE projects SET last_verified_at = now(), updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, projectId]
      );

      await db.query(
        `DELETE FROM draft_changes WHERE organization_id = $1 AND project_id = $2`,
        [ctx.organizationId, projectId]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PUBLISH',
        entityId: projectId,
        projectId,
        action: 'PUBLISH_BATCH',
        newValues: { count: pendingProps.length },
      }, db);

      return {
        publishedCount: pendingProps.length,
        message: `Successfully published ${pendingProps.length} inventory updates to live site.`,
      };
    }, tx);
  },

  async discardDraftChanges(ctx: ScopeContext, projectId: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const updateRes = await db.query(
        `UPDATE properties
         SET draft_status = NULL, has_pending_changes = false, updated_at = now()
         WHERE organization_id = $1 AND project_id = $2 AND (has_pending_changes = true OR draft_status IS NOT NULL)`,
        [ctx.organizationId, projectId]
      );
      await db.query(
        `DELETE FROM draft_changes WHERE organization_id = $1 AND project_id = $2`,
        [ctx.organizationId, projectId]
      );

      const discardedCount = updateRes.rowCount || 0;
      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PUBLISH',
        entityId: projectId,
        projectId,
        action: 'DISCARD_DRAFTS',
        newValues: { discarded_count: discardedCount },
      }, db);

      return { discardedCount };
    }, tx);
  },
};
