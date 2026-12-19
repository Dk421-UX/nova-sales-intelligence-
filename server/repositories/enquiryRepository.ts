import crypto from 'crypto';
import type { DbExecutor } from '../db/postgres/types.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

export const enquiryRepository = {
  async createEnquiry(
    ctx: ScopeContext,
    input: {
      projectId: string;
      propertyId?: string | null;
      customerName: string;
      customerPhone: string;
      customerEmail?: string | null;
      message?: string | null;
    },
    tx?: DbExecutor
  ) {
    return runScopedWrite(ctx, async db => {
      const projCheck = await db.query(
        `SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2 AND is_published = true`,
        [ctx.organizationId, input.projectId]
      );
      if (!projCheck.rows[0]) {
        throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', 'Published project not found in this organization.');
      }

      const id = `enq_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      try {
        await db.query(
          `INSERT INTO enquiries (
             id, organization_id, project_id, property_id,
             customer_name, customer_phone, customer_email, message, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'NEW')`,
          [
            id,
            ctx.organizationId,
            input.projectId,
            input.propertyId || null,
            input.customerName.trim(),
            input.customerPhone.trim(),
            input.customerEmail?.trim() || null,
            input.message?.trim() || '',
          ]
        );
      } catch (error: any) {
        if (error?.code === '23503') {
          throw new TenantDomainError(400, 'INVALID_PROPERTY_REFERENCE', 'Referenced property does not belong to this organization.');
        }
        throw error;
      }

      return { enquiryId: id };
    }, tx);
  },

  async listEnquiries(ctx: ScopeContext, projectId?: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedRead(ctx, async db => {
      const params: unknown[] = [ctx.organizationId];
      let where = 'WHERE organization_id = $1';
      if (projectId) {
        params.push(projectId);
        where += ` AND project_id = $${params.length}`;
      }
      const res = await db.query<any>(`SELECT * FROM enquiries ${where} ORDER BY created_at DESC`, params);
      return res.rows.map(r => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
    }, tx);
  },
};
