import crypto from 'crypto';
import type { DbExecutor } from '../db/postgres/types.ts';
import type { PropertyDto, PropertyFilter } from '../services/propertyService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { auditRepository } from './auditRepository.ts';
import { assertStaffContext, isStaffTenantContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function mapPropertyRow(row: any, includeDrafts: boolean): PropertyDto {
  const geom = row.geom_id
    ? {
        geometry_type: row.geometry_type,
        svg_path: row.svg_path ?? null,
        polygon_points: Array.isArray(row.polygon_points) ? row.polygon_points : null,
        center_x: Number(row.center_x),
        center_y: Number(row.center_y),
      }
    : null;

  return {
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name,
    project_slug: row.project_slug,
    property_type: row.property_type,
    property_number: row.property_number,
    status: row.status,
    draft_status: includeDrafts ? (row.draft_status ?? null) : null,
    effective_status: includeDrafts ? (row.draft_status || row.status) : row.status,
    section_or_phase: row.section_or_phase ?? null,
    facing: row.facing ?? null,
    area_sqft: toNullableNumber(row.area_sqft),
    price: toNullableNumber(row.price),
    price_display: row.price_display ?? null,
    building_id: row.building_id ?? null,
    building_name: row.building_name ?? null,
    floor_id: row.floor_id ?? null,
    floor_name: row.floor_name ?? null,
    unit_type: row.unit_type ?? null,
    plinth_area_sqft: toNullableNumber(row.plinth_area_sqft),
    common_area_sqft: toNullableNumber(row.common_area_sqft),
    saleable_area_sqft: toNullableNumber(row.saleable_area_sqft),
    carpet_area_sqft: toNullableNumber(row.carpet_area_sqft),
    uds_sqft: toNullableNumber(row.uds_sqft),
    share_type: row.share_type ?? null,
    is_published: row.is_published ? 1 : 0,
    is_archived: row.is_archived ? 1 : 0,
    is_superseded: row.is_superseded ? 1 : 0,
    superseded_reason: row.superseded_reason ?? null,
    has_pending_changes: includeDrafts && row.has_pending_changes ? 1 : 0,
    source_document: row.source_document ?? null,
    source_sheet: row.source_sheet ?? null,
    source_row: row.source_row ?? null,
    last_verified_at: new Date(row.last_verified_at).toISOString(),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    published_at: new Date(row.published_at).toISOString(),
    geometry: geom,
  };
}

export const propertyRepository = {
  async listProperties(
    ctx: ScopeContext,
    filter: PropertyFilter,
    tx?: DbExecutor
  ): Promise<{ properties: PropertyDto[]; total: number }> {
    const allowDrafts = Boolean(filter.includeDrafts) && isStaffTenantContext(ctx);
    const allowArchived = Boolean(filter.includeArchived) && isStaffTenantContext(ctx);
    const allowSuperseded = Boolean(filter.includeSuperseded) && isStaffTenantContext(ctx);

    return runScopedRead(ctx, async db => {
      const conditions: string[] = ['p.organization_id = $1'];
      const params: unknown[] = [ctx.organizationId];

      if (!allowSuperseded) conditions.push('p.is_superseded = false');
      if (!allowArchived) conditions.push('p.is_archived = false');
      if (!allowDrafts) conditions.push('p.is_published = true');

      if (filter.projectSlug && !filter.projectId) {
        params.push(filter.projectSlug);
        conditions.push(`pr.slug = $${params.length}`);
      }
      if (filter.projectId) {
        params.push(filter.projectId);
        conditions.push(`p.project_id = $${params.length}`);
      }
      if (filter.status) {
        params.push(filter.status.toUpperCase());
        conditions.push(allowDrafts ? `COALESCE(p.draft_status, p.status) = $${params.length}` : `p.status = $${params.length}`);
      }
      if (filter.facing) {
        params.push(`%${filter.facing}%`);
        conditions.push(`p.facing ILIKE $${params.length}`);
      }
      if (filter.minArea !== undefined && Number.isFinite(filter.minArea)) {
        params.push(filter.minArea);
        conditions.push(`p.area_sqft >= $${params.length}`);
      }
      if (filter.maxArea !== undefined && Number.isFinite(filter.maxArea)) {
        params.push(filter.maxArea);
        conditions.push(`p.area_sqft <= $${params.length}`);
      }
      if (filter.propertyType) {
        params.push(filter.propertyType);
        conditions.push(`p.property_type = $${params.length}`);
      }
      if (filter.buildingId) {
        params.push(filter.buildingId);
        conditions.push(`p.building_id = $${params.length}`);
      }
      if (filter.floorId) {
        params.push(filter.floorId);
        conditions.push(`p.floor_id = $${params.length}`);
      }
      if (filter.unitType) {
        params.push(`%${filter.unitType}%`);
        conditions.push(`p.unit_type ILIKE $${params.length}`);
      }
      if (filter.search) {
        params.push(`%${filter.search}%`);
        conditions.push(`(p.property_number ILIKE $${params.length} OR p.section_or_phase ILIKE $${params.length})`);
      }

      const whereSql = conditions.join(' AND ');
      const countRes = await db.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total
         FROM properties p
         JOIN projects pr ON pr.organization_id = p.organization_id AND pr.id = p.project_id
         WHERE ${whereSql}`,
        params
      );
      const total = countRes.rows[0]?.total || 0;

      const limit = Math.min(Math.max(filter.limit || 500, 1), 1000);
      const offset = Math.max(filter.offset || 0, 0);
      const queryParams = [...params, limit, offset];

      const rowsRes = await db.query<any>(
        `SELECT p.*,
                pr.name AS project_name,
                pr.slug AS project_slug,
                b.name AS building_name,
                f.floor_name AS floor_name,
                pg.id AS geom_id,
                pg.geometry_type,
                pg.svg_path,
                pg.polygon_points,
                pg.center_x,
                pg.center_y
         FROM properties p
         JOIN projects pr ON pr.organization_id = p.organization_id AND pr.id = p.project_id
         LEFT JOIN buildings b ON b.organization_id = p.organization_id AND b.id = p.building_id
         LEFT JOIN floors f ON f.organization_id = p.organization_id AND f.id = p.floor_id
         LEFT JOIN layouts l ON l.organization_id = p.organization_id AND l.project_id = p.project_id AND l.is_active = true
         LEFT JOIN property_geometry pg ON pg.organization_id = p.organization_id AND pg.property_id = p.id AND pg.layout_id = l.id
         WHERE ${whereSql}
         ORDER BY p.property_number ASC
         LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
        queryParams
      );

      return {
        properties: rowsRes.rows.map(row => mapPropertyRow(row, allowDrafts)),
        total,
      };
    }, tx);
  },

  async getPropertyById(
    ctx: ScopeContext,
    propertyId: string,
    includeDrafts = false,
    tx?: DbExecutor
  ): Promise<PropertyDto | null> {
    const allowDrafts = includeDrafts && isStaffTenantContext(ctx);
    return runScopedRead(ctx, async db => {
      const pubClause = allowDrafts ? '' : 'AND p.is_published = true AND p.is_archived = false AND p.is_superseded = false';
      const res = await db.query<any>(
        `SELECT p.*,
                pr.name AS project_name,
                pr.slug AS project_slug,
                b.name AS building_name,
                f.floor_name AS floor_name,
                pg.id AS geom_id,
                pg.geometry_type,
                pg.svg_path,
                pg.polygon_points,
                pg.center_x,
                pg.center_y
         FROM properties p
         JOIN projects pr ON pr.organization_id = p.organization_id AND pr.id = p.project_id
         LEFT JOIN buildings b ON b.organization_id = p.organization_id AND b.id = p.building_id
         LEFT JOIN floors f ON f.organization_id = p.organization_id AND f.id = p.floor_id
         LEFT JOIN layouts l ON l.organization_id = p.organization_id AND l.project_id = p.project_id AND l.is_active = true
         LEFT JOIN property_geometry pg ON pg.organization_id = p.organization_id AND pg.property_id = p.id AND pg.layout_id = l.id
         WHERE p.organization_id = $1 AND p.id = $2 ${pubClause}`,
        [ctx.organizationId, propertyId]
      );
      return res.rows[0] ? mapPropertyRow(res.rows[0], allowDrafts) : null;
    }, tx);
  },

  async compareProperties(ctx: ScopeContext, propertyIds: string[], tx?: DbExecutor): Promise<PropertyDto[]> {
    if (!propertyIds.length) return [];
    const allowDrafts = isStaffTenantContext(ctx);
    return runScopedRead(ctx, async db => {
      const pubClause = allowDrafts ? '' : 'AND p.is_published = true AND p.is_archived = false AND p.is_superseded = false';
      const res = await db.query<any>(
        `SELECT p.*, pr.name AS project_name, pr.slug AS project_slug
         FROM properties p
         JOIN projects pr ON pr.organization_id = p.organization_id AND pr.id = p.project_id
         WHERE p.organization_id = $1 AND p.id = ANY($2::text[]) ${pubClause}`,
        [ctx.organizationId, propertyIds]
      );
      return res.rows.map(row => mapPropertyRow(row, allowDrafts));
    }, tx);
  },

  async createProperty(
    ctx: ScopeContext,
    input: {
      project_id: string;
      property_type: 'PLOT' | 'APARTMENT' | 'COMMERCIAL_SHOP';
      property_number: string;
      status?: string;
      section_or_phase?: string | null;
      facing?: string | null;
      area_sqft?: number | null;
      price?: number | null;
      building_id?: string | null;
      floor_id?: string | null;
      unit_type?: string | null;
      plinth_area_sqft?: number | null;
      common_area_sqft?: number | null;
      saleable_area_sqft?: number | null;
      carpet_area_sqft?: number | null;
      uds_sqft?: number | null;
      share_type?: string | null;
    },
    tx?: DbExecutor
  ): Promise<PropertyDto> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const projCheck = await db.query(
        `SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, input.project_id]
      );
      if (!projCheck.rows[0]) {
        throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', `Project '${input.project_id}' not found in organization.`);
      }

      const id = `prop_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      try {
        const res = await db.query<any>(
          `INSERT INTO properties (
             id, organization_id, project_id, property_type, property_number, status,
             section_or_phase, facing, area_sqft, price, building_id, floor_id,
             unit_type, plinth_area_sqft, common_area_sqft, saleable_area_sqft,
             carpet_area_sqft, uds_sqft, share_type, source_document
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'CRM_MANUAL')
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            input.project_id,
            input.property_type,
            input.property_number.trim(),
            input.status || 'AVAILABLE',
            input.section_or_phase ?? null,
            input.facing ?? null,
            input.area_sqft ?? null,
            input.price ?? null,
            input.building_id ?? null,
            input.floor_id ?? null,
            input.unit_type ?? null,
            input.plinth_area_sqft ?? null,
            input.common_area_sqft ?? null,
            input.saleable_area_sqft ?? null,
            input.carpet_area_sqft ?? null,
            input.uds_sqft ?? null,
            input.share_type ?? null,
          ]
        );

        await auditRepository.recordAuditLog(ctx, {
          entityType: 'PROPERTY',
          entityId: id,
          projectId: input.project_id,
          action: 'CREATE',
          newValues: { property_number: input.property_number, status: input.status || 'AVAILABLE' },
        }, db);

        return mapPropertyRow(res.rows[0], true);
      } catch (error: any) {
        if (error?.code === '23505') {
          throw new TenantDomainError(409, 'DUPLICATE_PROPERTY', 'Property number already exists in this project/phase.');
        }
        if (error?.code === '23503') {
          throw new TenantDomainError(400, 'INVALID_REFERENCE', 'Referenced project, building, or floor does not belong to this organization.');
        }
        throw error;
      }
    }, tx);
  },

  async stageStatusUpdate(ctx: ScopeContext, propertyId: string, newStatus: string, tx?: DbExecutor): Promise<PropertyDto> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const existing = await this.getPropertyById(ctx, propertyId, true, db);
      if (!existing) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', 'Property not found in organization.');

      const res = await db.query<any>(
        `UPDATE properties
         SET draft_status = $3, has_pending_changes = true, updated_at = now()
         WHERE organization_id = $1 AND id = $2
         RETURNING *`,
        [ctx.organizationId, propertyId, newStatus]
      );

      await db.query(
        `INSERT INTO draft_changes (id, organization_id, project_id, property_id, change_type, old_data, new_data, staged_by)
         VALUES ($1, $2, $3, $4, 'STATUS_UPDATE', $5::jsonb, $6::jsonb, $7)`,
        [
          `drf_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          ctx.organizationId,
          existing.project_id,
          propertyId,
          JSON.stringify({ status: existing.status }),
          JSON.stringify({ status: newStatus }),
          ctx.userId,
        ]
      );

      return mapPropertyRow(res.rows[0], true);
    }, tx);
  },

  async updateProperty(
    ctx: ScopeContext,
    propertyId: string,
    updates: Record<string, unknown>,
    isDraft = false,
    tx?: DbExecutor
  ): Promise<PropertyDto> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const existing = await this.getPropertyById(ctx, propertyId, true, db);
      if (!existing) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', 'Property not found in organization.');

      if (isDraft && typeof updates.status === 'string') {
        return this.stageStatusUpdate(ctx, propertyId, updates.status, db);
      }

      const res = await db.query<any>(
        `UPDATE properties
         SET status = COALESCE($3, status),
             facing = COALESCE($4, facing),
             area_sqft = COALESCE($5, area_sqft),
             price = COALESCE($6, price),
             section_or_phase = COALESCE($7, section_or_phase),
             unit_type = COALESCE($8, unit_type),
             updated_at = now()
         WHERE organization_id = $1 AND id = $2
         RETURNING *`,
        [
          ctx.organizationId,
          propertyId,
          typeof updates.status === 'string' ? updates.status : null,
          updates.facing !== undefined ? updates.facing : null,
          updates.area_sqft !== undefined ? updates.area_sqft : null,
          updates.price !== undefined ? updates.price : null,
          updates.section_or_phase !== undefined ? updates.section_or_phase : null,
          updates.unit_type !== undefined ? updates.unit_type : null,
        ]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PROPERTY',
        entityId: propertyId,
        projectId: existing.project_id,
        action: 'UPDATE',
        oldValues: { status: existing.status, price: existing.price },
        newValues: updates,
      }, db);

      return mapPropertyRow(res.rows[0], true);
    }, tx);
  },

  async archiveProperty(ctx: ScopeContext, propertyId: string, reason: string, tx?: DbExecutor): Promise<void> {
    assertStaffContext(ctx);
    await runScopedWrite(ctx, async db => {
      const existing = await this.getPropertyById(ctx, propertyId, true, db);
      if (!existing) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', 'Property not found in organization.');

      await db.query(
        `UPDATE properties SET is_archived = true, superseded_reason = $3, updated_at = now()
         WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, propertyId, reason]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PROPERTY',
        entityId: propertyId,
        projectId: existing.project_id,
        action: 'ARCHIVE',
        newValues: { reason },
      }, db);
    }, tx);
  },

  async savePropertyGeometry(
    ctx: ScopeContext,
    propertyId: string,
    layoutId: string,
    geometryData: {
      geometryType?: 'POLYGON' | 'RECT' | 'PATH' | 'PIN';
      svgPath?: string | null;
      polygonPoints?: number[][] | null;
      centerX: number;
      centerY: number;
      labelX?: number | null;
      labelY?: number | null;
    },
    tx?: DbExecutor
  ) {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const prop = await this.getPropertyById(ctx, propertyId, true, db);
      if (!prop) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', 'Property not found in organization.');

      const id = `geom_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      try {
        const res = await db.query<any>(
          `INSERT INTO property_geometry (
             id, organization_id, property_id, layout_id, geometry_type,
             svg_path, polygon_points, center_x, center_y, label_x, label_y
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
           ON CONFLICT (organization_id, property_id, layout_id) DO UPDATE
             SET geometry_type = EXCLUDED.geometry_type,
                 svg_path = EXCLUDED.svg_path,
                 polygon_points = EXCLUDED.polygon_points,
                 center_x = EXCLUDED.center_x,
                 center_y = EXCLUDED.center_y,
                 label_x = EXCLUDED.label_x,
                 label_y = EXCLUDED.label_y,
                 updated_at = now()
           RETURNING *`,
          [
            id,
            ctx.organizationId,
            propertyId,
            layoutId,
            geometryData.geometryType || 'POLYGON',
            geometryData.svgPath ?? null,
            geometryData.polygonPoints ? JSON.stringify(geometryData.polygonPoints) : null,
            geometryData.centerX,
            geometryData.centerY,
            geometryData.labelX ?? null,
            geometryData.labelY ?? null,
          ]
        );
        return res.rows[0];
      } catch (error: any) {
        if (error?.code === '23503') {
          throw new TenantDomainError(400, 'INVALID_LAYOUT_REFERENCE', 'Layout does not belong to this organization.');
        }
        throw error;
      }
    }, tx);
  },

  async clearProjectInventory(ctx: ScopeContext, projectId: string, tx?: DbExecutor): Promise<number> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const projCheck = await db.query(
        `SELECT 1 FROM projects WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, projectId]
      );
      if (!projCheck.rows[0]) throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', 'Project not found in organization.');

      const delRes = await db.query(
        `DELETE FROM properties WHERE organization_id = $1 AND project_id = $2`,
        [ctx.organizationId, projectId]
      );
      const deletedCount = delRes.rowCount || 0;

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PROPERTY',
        entityId: projectId,
        projectId,
        action: 'CLEAR_INVENTORY',
        newValues: { deletedCount },
      }, db);

      return deletedCount;
    }, tx);
  },

  async restoreProperty(ctx: ScopeContext, propertyId: string, reason: string, tx?: DbExecutor) {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const existing = await this.getPropertyById(ctx, propertyId, true, db);
      if (!existing) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', `Property ${propertyId} not found.`);

      const now = new Date().toISOString();
      await db.query(
        `UPDATE properties
         SET is_archived = false, superseded_reason = NULL, updated_at = $3::timestamptz
         WHERE organization_id = $1 AND id = $2`,
        [ctx.organizationId, propertyId, now]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PROPERTY',
        entityId: propertyId,
        projectId: existing.project_id,
        action: 'RESTORE',
        oldValues: { is_archived: 1 },
        newValues: { is_archived: 0, reason },
      }, db);

      return (await this.getPropertyById(ctx, propertyId, true, db))!;
    }, tx);
  },

  async safeDeleteProperty(
    ctx: ScopeContext,
    propertyId: string,
    input: { confirmation: string; reason: string },
    tx?: DbExecutor
  ): Promise<{ deleted: boolean; propertyId: string; propertyNumber: string }> {
    assertStaffContext(ctx);
    return runScopedWrite(ctx, async db => {
      const existing = await this.getPropertyById(ctx, propertyId, true, db);
      if (!existing) throw new TenantDomainError(404, 'PROPERTY_NOT_FOUND', `Property ${propertyId} not found.`);

      const expectedConf = `DELETE ${String(existing.property_number).trim().toUpperCase()}`;
      if (String(input.confirmation || '').trim().toUpperCase() !== expectedConf) {
        throw new TenantDomainError(
          400,
          'CONFIRMATION_MISMATCH',
          `Explicit confirmation required. Provide confirmation: '${expectedConf}'.`
        );
      }

      const dependents: string[] = [];
      const purchaseRes = await db.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM customer_purchases WHERE organization_id = $1::uuid AND property_id = $2`,
        [ctx.organizationId, propertyId]
      );
      const purchaseCnt = Number(purchaseRes.rows[0]?.c || 0);
      if (purchaseCnt > 0) dependents.push(`${purchaseCnt} customer purchase record(s)`);

      const histRes = await db.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM inventory_status_history WHERE organization_id = $1::uuid AND property_id = $2`,
        [ctx.organizationId, propertyId]
      );
      const statusHistCnt = Number(histRes.rows[0]?.c || 0);
      if (statusHistCnt > 0) dependents.push(`${statusHistCnt} inventory status history entry/entries`);

      const matchRes = await db.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM property_matching_runs WHERE organization_id = $1::uuid AND results_snapshot::text LIKE $2`,
        [ctx.organizationId, `%${propertyId}%`]
      );
      const matchCnt = Number(matchRes.rows[0]?.c || 0);
      if (matchCnt > 0) dependents.push(`${matchCnt} property matching history run(s)`);

      if (['BOOKED', 'REGISTERED', 'SOLD'].includes(String(existing.status || '').toUpperCase())) {
        dependents.push(`current non-available business status '${existing.status}'`);
      }

      if (dependents.length > 0) {
        throw new TenantDomainError(
          409,
          'DEPENDENT_RECORDS_EXIST',
          `Cannot physically delete property '${existing.property_number}' because dependent business history exists (${dependents.join('; ')}). Archive this property instead to preserve audit & customer history.`
        );
      }

      await db.query(
        `DELETE FROM property_geometry WHERE organization_id = $1::uuid AND property_id = $2`,
        [ctx.organizationId, propertyId]
      );
      await db.query(
        `DELETE FROM properties WHERE organization_id = $1::uuid AND id = $2`,
        [ctx.organizationId, propertyId]
      );

      await auditRepository.recordAuditLog(ctx, {
        entityType: 'PROPERTY',
        entityId: propertyId,
        projectId: existing.project_id,
        action: 'SAFE_DELETE',
        oldValues: { property_number: existing.property_number, status: existing.status, is_archived: existing.is_archived },
        newValues: { deleted: true, reason: input.reason || 'Confirmed permanent deletion of unreferenced property' },
      }, db);

      return { deleted: true, propertyId, propertyNumber: existing.property_number };
    }, tx);
  },
};
