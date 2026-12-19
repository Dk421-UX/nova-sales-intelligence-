import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import { syncEntityToSupabase } from '../db/supabaseSync.ts';
import { isValidUuid } from './tenant/types.ts';

export interface AuditLogEntry {
  organization_id?: string | null;
  entity_type: 'PROPERTY' | 'PROJECT' | 'LAYOUT' | 'IMPORT' | 'PUBLISH' | 'CONFIG';
  entity_id: string;
  project_id?: string | null;
  action: string;
  old_values?: any;
  new_values?: any;
  performed_by: string;
  user_role: string;
  ip_address?: string | null;
}

export function recordAuditLog(entry: AuditLogEntry) {
  if (isPostgresEnabled()) {
    const orgId = entry.organization_id && isValidUuid(entry.organization_id) ? entry.organization_id : null;
    if (!orgId) return;
    const id = `aud_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const actor = isValidUuid(entry.performed_by) ? entry.performed_by : null;
    void withPostgresTransaction({ tenantContext: { organizationId: orgId, source: 'system' } }, async pg => {
      await pg.query(
        `INSERT INTO audit_logs (
           id, organization_id, entity_type, entity_id, project_id, action,
           old_values, new_values, performed_by, user_role, ip_address, created_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::uuid, $10, $11, NOW())`,
        [
          id,
          orgId,
          entry.entity_type,
          entry.entity_id,
          entry.project_id || null,
          entry.action,
          entry.old_values ? JSON.stringify(entry.old_values) : null,
          entry.new_values ? JSON.stringify(entry.new_values) : null,
          actor,
          entry.user_role,
          entry.ip_address || null,
        ]
      );
    }).catch(err => {
      console.error('[AuditService] PostgreSQL audit insert failed:', err?.message || 'unknown error');
    });
    return;
  }

  try {
    const db = getDb();
    const id = `aud_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();

    // Verify project_id exists if provided, otherwise safely store null to prevent FK violations
    let targetProjectId = entry.project_id || null;
    let targetOrgId = entry.organization_id || null;
    if (targetProjectId) {
      const projRow = db.prepare('SELECT id, organization_id FROM projects WHERE id = ?').get(targetProjectId) as any;
      if (!projRow) {
        targetProjectId = null;
      } else if (!targetOrgId && projRow.organization_id) {
        targetOrgId = projRow.organization_id;
      }
    }

    const auditPayload = {
      id,
      organization_id: targetOrgId,
      entity_type: entry.entity_type,
      entity_id: entry.entity_id,
      project_id: targetProjectId,
      action: entry.action,
      old_values: entry.old_values ? JSON.stringify(entry.old_values) : null,
      new_values: entry.new_values ? JSON.stringify(entry.new_values) : null,
      performed_by: entry.performed_by,
      user_role: entry.user_role,
      ip_address: entry.ip_address || null,
      created_at: now
    };

    const auditCols = db.prepare('PRAGMA table_info(audit_logs)').all() as Array<{ name: string }>;
    if (auditCols.some(c => c.name === 'organization_id')) {
      db.prepare(`
        INSERT INTO audit_logs (
          id, organization_id, entity_type, entity_id, project_id, action, old_values, new_values, performed_by, user_role, ip_address, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        auditPayload.id,
        auditPayload.organization_id,
        auditPayload.entity_type,
        auditPayload.entity_id,
        auditPayload.project_id,
        auditPayload.action,
        auditPayload.old_values,
        auditPayload.new_values,
        auditPayload.performed_by,
        auditPayload.user_role,
        auditPayload.ip_address,
        auditPayload.created_at
      );
    } else {
      db.prepare(`
        INSERT INTO audit_logs (
          id, entity_type, entity_id, project_id, action, old_values, new_values, performed_by, user_role, ip_address, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        auditPayload.id,
        auditPayload.entity_type,
        auditPayload.entity_id,
        auditPayload.project_id,
        auditPayload.action,
        auditPayload.old_values,
        auditPayload.new_values,
        auditPayload.performed_by,
        auditPayload.user_role,
        auditPayload.ip_address,
        auditPayload.created_at
      );
    }

    // Asynchronously sync audit entry to Supabase PostgreSQL
    syncEntityToSupabase('audit_logs', auditPayload).catch(() => {});

  } catch (err: any) {
    console.error('[AuditService] Failed to record audit log:', err?.message || 'unknown error');
    throw err;
  }
}

export function getAuditLogs(projectId?: string, limit = 50, offset = 0, organizationId?: string) {
  const db = getDb();
  const conditions: string[] = [];
  const params: any[] = [];

  if (organizationId) {
    conditions.push('(organization_id = ? OR project_id IN (SELECT id FROM projects WHERE organization_id = ?))');
    params.push(organizationId, organizationId);
  }
  if (projectId) {
    conditions.push('project_id = ?');
    params.push(projectId);
  }

  const whereClause = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  const query = `SELECT * FROM audit_logs${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  const rows = db.prepare(query).all(...params) as any[];

  return rows.map(r => ({
    ...r,
    old_values: r.old_values ? JSON.parse(r.old_values) : null,
    new_values: r.new_values ? JSON.parse(r.new_values) : null,
  }));
}
