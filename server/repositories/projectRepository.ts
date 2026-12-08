import crypto from 'crypto';
import type { DbExecutor } from '../db/postgres/types.ts';
import { calculateFreshness, FreshnessInfo } from '../services/freshnessService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, isStaffTenantContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

export interface TenantProjectDto {
  id: string;
  organization_id: string;
  slug: string;
  name: string;
  project_type: 'PLOT' | 'APARTMENT' | 'COMMERCIAL';
  location: string;
  city: string;
  description: string | null;
  highlights: string[];
  amenities: string[];
  total_area_reference: string | null;
  total_units_reference: number | null;
  brochure_reference: string | null;
  cover_image: string | null;
  status: string;
  current_version: number;
  is_published: number;
  last_verified_at: string;
  created_at: string;
  updated_at: string;
  official_url?: string | null;
  freshness?: FreshnessInfo;
  stats: {
    total_inventory: number;
    available: number;
    booked: number;
    registered: number;
    sold: number;
    reserved: number;
  };
}

function mapProjectRow(row: any, statsRow?: any): TenantProjectDto {
  const totalInventory = Number(statsRow?.total_inventory || 0);
  const available = Number(statsRow?.available || 0);
  const booked = Number(statsRow?.booked || 0);
  const registered = Number(statsRow?.registered || 0);
  const sold = Number(statsRow?.sold || 0);
  const reserved = Number(statsRow?.reserved || 0);

  const lastVerified = row.last_verified_at ? new Date(row.last_verified_at).toISOString() : new Date().toISOString();
  const effectiveStatus = row.status === 'INVENTORY_PENDING' && totalInventory > 0 ? 'ACTIVE' : row.status;

  return {
    id: row.id,
    organization_id: row.organization_id,
    slug: row.slug,
    name: row.name,
    project_type: row.project_type,
    location: row.location,
    city: row.city || '',
    description: row.description ?? null,
    highlights: Array.isArray(row.highlights) ? row.highlights : [],
    amenities: Array.isArray(row.amenities) ? row.amenities : [],
    total_area_reference: row.total_area_reference ?? null,
    total_units_reference: row.total_units_reference ?? null,
    brochure_reference: row.brochure_reference ?? null,
    cover_image: row.cover_image ?? null,
    status: effectiveStatus,
    current_version: row.current_version ?? 1,
    is_published: row.is_published ? 1 : 0,
    last_verified_at: lastVerified,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    official_url: row.official_url ?? null,
    freshness: calculateFreshness(lastVerified),
    stats: {
      total_inventory: totalInventory,
      available,
      booked,
      registered,
      sold,
      reserved,
    },
  };
}

function mapLayoutRow(row: any) {
  if (!row) return null;
  return {
    ...row,
    is_active: row.is_active ? 1 : 0,
    reference_stats: row.reference_stats && typeof row.reference_stats === 'object' ? JSON.stringify(row.reference_stats) : row.reference_stats,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

async function fetchStatsMap(db: DbExecutor, organizationId: string, projectId?: string) {
  const params: unknown[] = [organizationId];
  let projectFilter = '';
  if (projectId) {
    params.push(projectId);
    projectFilter = 'AND project_id = $2';
  }
  const statsRes = await db.query<any>(
    `SELECT
       project_id,
       COUNT(*)::int AS total_inventory,
       COALESCE(SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END), 0)::int AS available,
       COALESCE(SUM(CASE WHEN status = 'BOOKED' THEN 1 ELSE 0 END), 0)::int AS booked,
       COALESCE(SUM(CASE WHEN status = 'REGISTERED' THEN 1 ELSE 0 END), 0)::int AS registered,
       COALESCE(SUM(CASE WHEN status = 'SOLD' THEN 1 ELSE 0 END), 0)::int AS sold,
       COALESCE(SUM(CASE WHEN status = 'RESERVED' THEN 1 ELSE 0 END), 0)::int AS reserved
     FROM properties
     WHERE organization_id = $1
       AND is_archived = false
       AND is_superseded = false
       AND is_published = true
       ${projectFilter}
     GROUP BY project_id`,
    params
  );
  const map = new Map<string, any>();
  for (const row of statsRes.rows) map.set(row.project_id, row);
  return map;
}

export const projectRepository = {
  async listProjects(ctx: ScopeContext, includeUnpublished = false, tx?: DbExecutor): Promise<TenantProjectDto[]> {
    const allowUnpublished = includeUnpublished && isStaffTenantContext(ctx);
    return runScopedRead(ctx, async db => {
      const pubClause = allowUnpublished ? '' : 'AND is_published = true';
      const res = await db.query<any>(
        `SELECT * FROM projects WHERE organization_id = $1 ${pubClause} ORDER BY name ASC`,
        [ctx.organizationId]
      );
      const statsMap = await fetchStatsMap(db, ctx.organizationId);
      return res.rows.map(row => mapProjectRow(row, statsMap.get(row.id)));
    }, tx);
  },

  async getProjectById(
    ctx: ScopeContext,
    projectId: string,
    includeUnpublished = false,
    tx?: DbExecutor
  ): Promise<TenantProjectDto | null> {
    const allowUnpublished = includeUnpublished && isStaffTenantContext(ctx);
    return runScopedRead(ctx, async db => {
      const pubClause = allowUnpublished ? '' : 'AND is_published = true';
      const res = await db.query<any>(
        `SELECT * FROM projects WHERE organization_id = $1 AND id = $2 ${pubClause}`,
        [ctx.organizationId, projectId]
      );
      if (!res.rows[0]) return null;
      const statsMap = await fetchStatsMap(db, ctx.organizationId, projectId);
      return mapProjectRow(res.rows[0], statsMap.get(projectId));
    }, tx);
  },

  async getProjectBySlug(
    ctx: ScopeContext,
    slug: string,
    includeUnpublished = false,
    tx?: DbExecutor
  ): Promise<TenantProjectDto | null> {
    const allowUnpublished = includeUnpublished && isStaffTenantContext(ctx);
    return runScopedRead(ctx, async db => {
      const pubClause = allowUnpublished ? '' : 'AND is_published = true';
      const res = await db.query<any>(
        `SELECT * FROM projects WHERE organization_id = $1 AND slug = $2 ${pubClause}`,
        [ctx.organizationId, slug]
      );
      if (!res.rows[0]) return null;
      const statsMap = await fetchStatsMap(db, ctx.organizationId, res.rows[0].id);
      return mapProjectRow(res.rows[0], statsMap.get(res.rows[0].id));
    }, tx);
  },

  async createProject(
    ctx: ScopeContext,
    input: {
      name: string;
      project_type: 'PLOT' | 'APARTMENT' | 'COMMERCIAL';
      location: string;
      city?: string;
      description?: string | null;
      highlights?: string[];
      amenities?: string[];
      status?: string;
      is_published?: boolean;
      total_area_reference?: string | null;
      total_units_reference?: number | null;
      cover_image?: string | null;
    },
    tx?: DbExecutor
  ): Promise<TenantProjectDto> {
    assertStaffContext(ctx);
    const cleanName = input.name.trim();
    const baseSlug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
    const slug = `${baseSlug}-${crypto.randomBytes(2).toString('hex')}`;
    const id = `proj_${baseSlug.replace(/-/g, '_')}_${Date.now()}`;

    return runScopedWrite(ctx, async db => {
      try {
        const res = await db.query<any>(
          `INSERT INTO projects (
             id, organization_id, slug, name, project_type, location, city,
             description, highlights, amenities, total_area_reference, total_units_reference,
             cover_image, status, is_published
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15)
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            slug,
            cleanName,
            input.project_type,
            input.location.trim(),
            input.city?.trim() || input.location.trim(),
            input.description ?? null,
            JSON.stringify(input.highlights || []),
            JSON.stringify(input.amenities || []),
            input.total_area_reference ?? null,
            input.total_units_reference ?? null,
            input.cover_image ?? null,
            input.status || 'ACTIVE',
            input.is_published !== undefined ? Boolean(input.is_published) : true,
          ]
        );

        await db.query(
          `INSERT INTO project_versions (id, organization_id, project_id, version_number, project_type, change_summary, performed_by)
           VALUES ($1, $2, $3, 1, $4, $5, $6)`,
          [`ver_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`, ctx.organizationId, id, input.project_type, 'Initial project registration', ctx.userId]
        );

        await auditRepository.recordAuditLog(ctx, {
          entityType: 'PROJECT',
          entityId: id,
          projectId: id,
          action: 'CREATE',
          newValues: { name: cleanName, project_type: input.project_type, location: input.location },
        }, db);

        return mapProjectRow(res.rows[0]);
      } catch (error: any) {
        if (error?.code === '23505') {
          throw new TenantDomainError(409, 'DUPLICATE_PROJECT_SLUG', 'A project with this slug already exists in this organization.');
        }
        throw error;
      }
    }, tx);
  },

  async updateProject(
    ctx: ScopeContext,
    projectId: string,
    updates: Partial<{
      name: string;
      location: string;
      city: string;
      description: string | null;
      highlights: string[];
      amenities: string[];
      status: string;
      is_published: boolean | number;
      total_area_reference: string | null;
      total_units_reference: number | null;
      cover_image: string | null;
    }>,
    tx?: DbExecutor
  ): Promise<TenantProjectDto> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const existing = await this.getProjectById(ctx, projectId, true, db);
      if (!existing) {
        throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', `Project '${projectId}' not found in organization.`);
      }

      const res = await db.query<any>(
        `UPDATE projects
         SET name = $3,
             location = $4,
             city = $5,
             description = $6,
             highlights = $7::jsonb,
             amenities = $8::jsonb,
             status = $9,
             is_published = $10,
             total_area_reference = $11,
             total_units_reference = $12,
             cover_image = $13,
             updated_at = now()
         WHERE organization_id = $1 AND id = $2
         RETURNING *`,
        [
          ctx.organizationId,
          projectId,
          updates.name !== undefined ? updates.name.trim() : existing.name,
          updates.location !== undefined ? updates.location.trim() : existing.location,
          updates.city !== undefined ? updates.city.trim() : existing.city,
          updates.description !== undefined ? updates.description : existing.description,
          JSON.stringify(updates.highlights !== undefined ? updates.highlights : existing.highlights),
          JSON.stringify(updates.amenities !== undefined ? updates.amenities : existing.amenities),
          updates.status !== undefined ? updates.status : existing.status,
          updates.is_published !== undefined ? Boolean(updates.is_published) : Boolean(existing.is_published),
          updates.total_area_reference !== undefined ? updates.total_area_reference : existing.total_area_reference,
          updates.total_units_reference !== undefined ? updates.total_units_reference : existing.total_units_reference,
          updates.cover_image !== undefined ? updates.cover_image : existing.cover_image,
        ]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PROJECT',
        entityId: projectId,
        projectId,
        action: 'UPDATE',
        oldValues: { name: existing.name, status: existing.status, is_published: existing.is_published },
        newValues: updates,
      }, db);

      const statsMap = await fetchStatsMap(db, ctx.organizationId, projectId);
      return mapProjectRow(res.rows[0], statsMap.get(projectId));
    }, tx);
  },

  async deleteProject(ctx: ScopeContext, projectId: string, tx?: DbExecutor): Promise<{ success: boolean; message: string }> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const existing = await this.getProjectById(ctx, projectId, true, db);
      if (!existing) {
        throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', `Project '${projectId}' not found in organization.`);
      }

      await db.query(`DELETE FROM property_geometry WHERE organization_id = $1 AND property_id IN (SELECT id FROM properties WHERE organization_id = $1 AND project_id = $2)`, [ctx.organizationId, projectId]);
      await db.query(`DELETE FROM draft_changes WHERE organization_id = $1 AND project_id = $2`, [ctx.organizationId, projectId]);
      await db.query(`DELETE FROM data_conflicts WHERE organization_id = $1 AND project_id = $2`, [ctx.organizationId, projectId]);
      await db.query(`DELETE FROM enquiries WHERE organization_id = $1 AND project_id = $2`, [ctx.organizationId, projectId]);
      await db.query(`DELETE FROM properties WHERE organization_id = $1 AND project_id = $2`, [ctx.organizationId, projectId]);
      await db.query(`DELETE FROM layouts WHERE organization_id = $1 AND project_id = $2`, [ctx.organizationId, projectId]);
      await db.query(`DELETE FROM projects WHERE organization_id = $1 AND id = $2`, [ctx.organizationId, projectId]);

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PROJECT',
        entityId: projectId,
        projectId: null,
        action: 'DELETE',
        oldValues: { name: existing.name, slug: existing.slug },
      }, db);

      return { success: true, message: `Project '${existing.name}' deleted successfully.` };
    }, tx);
  },

  async getProjectVersions(ctx: ScopeContext, projectId: string, tx?: DbExecutor) {
    return runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT * FROM project_versions WHERE organization_id = $1 AND project_id = $2 ORDER BY version_number DESC`,
        [ctx.organizationId, projectId]
      );
      return res.rows.map(r => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
    }, tx);
  },

  async getProjectLayouts(ctx: ScopeContext, projectId: string, tx?: DbExecutor) {
    return runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT * FROM layouts WHERE organization_id = $1 AND project_id = $2 ORDER BY is_active DESC, created_at DESC`,
        [ctx.organizationId, projectId]
      );
      return res.rows.map(mapLayoutRow);
    }, tx);
  },

  async getActiveLayout(ctx: ScopeContext, projectId: string, tx?: DbExecutor) {
    return runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT * FROM layouts WHERE organization_id = $1 AND project_id = $2 AND is_active = true AND status = 'PUBLISHED' ORDER BY updated_at DESC LIMIT 1`,
        [ctx.organizationId, projectId]
      );
      return mapLayoutRow(res.rows[0]);
    }, tx);
  },

  async uploadLayout(
    ctx: ScopeContext,
    projectId: string,
    layoutData: {
      name: string;
      layoutType: 'MASTER_PLAN' | 'SUBDIVISION_PLAN' | 'FLOOR_PLAN' | 'SCHEME_PLAN';
      svgContent?: string;
      imageUrl?: string;
      width?: number;
      height?: number;
      status?: 'DRAFT' | 'PUBLISHED';
      referenceStats?: any;
    },
    tx?: DbExecutor
  ) {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const project = await this.getProjectById(ctx, projectId, true, db);
      if (!project) throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', `Project '${projectId}' not found.`);

      const status = layoutData.status === 'DRAFT' ? 'DRAFT' : 'PUBLISHED';
      const isActive = status === 'PUBLISHED';
      if (isActive) {
        await db.query(
          `UPDATE layouts SET is_active = false, updated_at = now() WHERE organization_id = $1 AND project_id = $2`,
          [ctx.organizationId, projectId]
        );
      }

      const id = `lay_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      const width = layoutData.width || 1000;
      const height = layoutData.height || 800;
      const res = await db.query<any>(
        `INSERT INTO layouts (
           id, organization_id, project_id, name, layout_type, version,
           svg_content, image_url, width, height, viewbox, reference_stats, status, is_active
         ) VALUES ($1, $2, $3, $4, $5, '1.0', $6, $7, $8, $9, $10, $11::jsonb, $12, $13)
         RETURNING *`,
        [
          id,
          ctx.organizationId,
          projectId,
          layoutData.name,
          layoutData.layoutType,
          layoutData.svgContent ?? null,
          layoutData.imageUrl ?? null,
          width,
          height,
          `0 0 ${width} ${height}`,
          JSON.stringify(layoutData.referenceStats || {}),
          status,
          isActive,
        ]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'LAYOUT',
        entityId: id,
        projectId,
        action: 'CREATE',
        newValues: { name: layoutData.name, status, isActive },
      }, db);

      return mapLayoutRow(res.rows[0]);
    }, tx);
  },

  async publishLayout(ctx: ScopeContext, projectId: string, layoutId: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const check = await db.query<any>(
        `SELECT * FROM layouts WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
        [ctx.organizationId, projectId, layoutId]
      );
      if (!check.rows[0]) throw new TenantDomainError(404, 'LAYOUT_NOT_FOUND', 'Layout not found in this organization.');

      await db.query(
        `UPDATE layouts SET is_active = false, updated_at = now() WHERE organization_id = $1 AND project_id = $2`,
        [ctx.organizationId, projectId]
      );
      const res = await db.query<any>(
        `UPDATE layouts SET status = 'PUBLISHED', is_active = true, updated_at = now()
         WHERE organization_id = $1 AND project_id = $2 AND id = $3
         RETURNING *`,
        [ctx.organizationId, projectId, layoutId]
      );
      return mapLayoutRow(res.rows[0]);
    }, tx);
  },

  async deleteLayout(ctx: ScopeContext, projectId: string, layoutId: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const del = await db.query(
        `DELETE FROM layouts WHERE organization_id = $1 AND project_id = $2 AND id = $3 RETURNING id`,
        [ctx.organizationId, projectId, layoutId]
      );
      if (!del.rows[0]) throw new TenantDomainError(404, 'LAYOUT_NOT_FOUND', 'Layout not found in this organization.');
      return { success: true };
    }, tx);
  },

  async getProjectBuildings(ctx: ScopeContext, projectId: string, tx?: DbExecutor) {
    return runScopedRead(ctx, async db => {
      const buildingsRes = await db.query<any>(
        `SELECT * FROM buildings WHERE organization_id = $1 AND project_id = $2 ORDER BY name ASC`,
        [ctx.organizationId, projectId]
      );
      if (buildingsRes.rows.length === 0) return [];
      const floorsRes = await db.query<any>(
        `SELECT * FROM floors WHERE organization_id = $1 AND building_id = ANY($2::text[]) ORDER BY floor_number ASC`,
        [ctx.organizationId, buildingsRes.rows.map(b => b.id)]
      );
      const floorsByBuilding = new Map<string, any[]>();
      for (const f of floorsRes.rows) {
        const list = floorsByBuilding.get(f.building_id) || [];
        list.push({ ...f, created_at: new Date(f.created_at).toISOString() });
        floorsByBuilding.set(f.building_id, list);
      }
      return buildingsRes.rows.map(b => ({
        ...b,
        created_at: new Date(b.created_at).toISOString(),
        floors: floorsByBuilding.get(b.id) || [],
      }));
    }, tx);
  },
};
