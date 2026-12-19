import crypto from 'crypto';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { CANONICAL_FIELDS, CATEGORY_SCHEMAS } from '../services/ingestion/canonicalSchema.ts';
import {
  computeMultiDimensionQuality,
  detectSchemaDrift,
  reconcileIncomingRecords,
} from '../services/ingestion/dataQualityAndReconciliation.ts';
import { analyzeWorkbookIntelligence } from '../services/ingestion/workbookIntelligence.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

function parseJson<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return fallback;
}

function getActor(ctx: ScopeContext): string {
  return ctx.source === 'staff' ? ctx.userId : 'system';
}

export const dataIntelligenceRepository = {
  async listSources(ctx: ScopeContext) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM data_sources WHERE organization_id = $1 ORDER BY updated_at DESC LIMIT 100`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    }
    return getDb()
      .prepare(`SELECT * FROM data_sources WHERE organization_id = ? ORDER BY updated_at DESC LIMIT 100`)
      .all(ctx.organizationId)
      .map((r: any) => ({ ...r, last_schema_snapshot: parseJson(r.last_schema_snapshot, null) }));
  },

  async createSource(
    ctx: ScopeContext,
    input: {
      name: string;
      sourceType?: string;
      description?: string | null;
      retentionDays?: number;
      dataClassification?: string;
    }
  ) {
    assertStaffContext(ctx);
    const id = `dsrc_${crypto.randomBytes(6).toString('hex')}`;
    const actor = getActor(ctx);
    const now = new Date().toISOString();
    const sourceType = input.sourceType || 'FILE_UPLOAD';
    const retentionDays = input.retentionDays ?? 365;
    const classification = input.dataClassification || 'INTERNAL';

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `INSERT INTO data_sources (
             id, organization_id, name, source_type, description, retention_days, data_classification, owner_user_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [id, ctx.organizationId, input.name.trim(), sourceType, input.description || null, retentionDays, classification, actor]
        );
        return res.rows[0];
      });
    }

    getDb()
      .prepare(
        `INSERT INTO data_sources (
           id, organization_id, name, source_type, description, connection_status, retention_days, data_classification, owner_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
      )
      .run(id, ctx.organizationId, input.name.trim(), sourceType, input.description || null, retentionDays, classification, actor, now, now);

    return getDb().prepare(`SELECT * FROM data_sources WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, id);
  },

  async listSchemas(ctx: ScopeContext) {
    assertStaffContext(ctx);
    let customSchemas: any[] = [];
    if (isPostgresEnabled()) {
      customSchemas = await runScopedRead(ctx, async db => {
        const res = await db.query<any>(
          `SELECT * FROM organization_custom_schemas WHERE organization_id = $1 ORDER BY entity_key ASC, version DESC`,
          [ctx.organizationId]
        );
        return res.rows;
      });
    } else {
      customSchemas = getDb()
        .prepare(`SELECT * FROM organization_custom_schemas WHERE organization_id = ? ORDER BY entity_key ASC, version DESC`)
        .all(ctx.organizationId)
        .map((r: any) => ({ ...r, fields_json: parseJson(r.fields_json, []) }));
    }

    return {
      builtInProfiles: [
        { key: 'universal', name: 'Universal Business Core', status: 'ACTIVE', categories: ['CUSTOMERS', 'CUSTOMER_CONTACTS', 'PURCHASE_RECORDS', 'ENQUIRIES', 'INVENTORY'] },
        { key: 'real_estate', name: 'Real Estate Domain Package', status: 'ACTIVE', categories: ['PROJECTS', 'PROPERTIES', 'BUILDINGS', 'FLOORS', 'INVENTORY', 'CUSTOMERS', 'PURCHASE_RECORDS', 'ENQUIRIES'] },
      ],
      canonicalFields: Object.values(CANONICAL_FIELDS),
      categorySchemas: Object.values(CATEGORY_SCHEMAS),
      customSchemas,
    };
  },

  async createCustomSchemaVersion(
    ctx: ScopeContext,
    input: {
      entityKey: string;
      displayName: string;
      industryProfile?: string;
      fields: Array<{ key: string; label: string; dataType: string; required?: boolean; sensitivity?: string; description?: string }>;
    }
  ) {
    assertStaffContext(ctx);
    const id = `csch_${crypto.randomBytes(6).toString('hex')}`;
    const entityKey = input.entityKey.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
    const actor = getActor(ctx);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const prev = await db.query<{ max_ver: number | null }>(
          `SELECT MAX(version) AS max_ver FROM organization_custom_schemas WHERE organization_id = $1 AND entity_key = $2`,
          [ctx.organizationId, entityKey]
        );
        const nextVersion = Number(prev.rows[0]?.max_ver || 0) + 1;
        const res = await db.query<any>(
          `INSERT INTO organization_custom_schemas (
             id, organization_id, entity_key, display_name, industry_profile, version, fields_json, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
           RETURNING *`,
          [id, ctx.organizationId, entityKey, input.displayName.trim(), input.industryProfile || 'universal', nextVersion, JSON.stringify(input.fields), actor]
        );
        return res.rows[0];
      });
    }

    const db = getDb();
    const prev = db
      .prepare(`SELECT MAX(version) AS max_ver FROM organization_custom_schemas WHERE organization_id = ? AND entity_key = ?`)
      .get(ctx.organizationId, entityKey) as any;
    const nextVersion = Number(prev?.max_ver || 0) + 1;
    db.prepare(
      `INSERT INTO organization_custom_schemas (
         id, organization_id, entity_key, display_name, industry_profile, version, fields_json, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
    ).run(id, ctx.organizationId, entityKey, input.displayName.trim(), input.industryProfile || 'universal', nextVersion, JSON.stringify(input.fields), actor, now, now);

    const row = db.prepare(`SELECT * FROM organization_custom_schemas WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, id) as any;
    return { ...row, fields_json: parseJson(row.fields_json, []) };
  },

  async listCatalogAssets(ctx: ScopeContext, filters: { q?: string; assetType?: string } = {}) {
    assertStaffContext(ctx);
    const q = filters.q?.trim().toLowerCase() || '';

    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (filters.assetType) {
          params.push(filters.assetType);
          clauses.push(`asset_type = $${params.length}`);
        }
        if (q) {
          params.push(`%${q}%`);
          clauses.push(`(LOWER(name) LIKE $${params.length} OR LOWER(COALESCE(description, '')) LIKE $${params.length})`);
        }
        const res = await db.query<any>(
          `SELECT * FROM data_catalog_assets WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT 100`,
          params
        );
        return res.rows;
      });
    }

    const db = getDb();
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (filters.assetType) {
      clauses.push('asset_type = ?');
      params.push(filters.assetType);
    }
    if (q) {
      clauses.push(`(LOWER(name) LIKE ? OR LOWER(COALESCE(description, '')) LIKE ?)`);
      params.push(`%${q}%`, `%${q}%`);
    }
    return db
      .prepare(`SELECT * FROM data_catalog_assets WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT 100`)
      .all(...params)
      .map((r: any) => ({
        ...r,
        schema_snapshot: parseJson(r.schema_snapshot, {}),
        quality_summary: parseJson(r.quality_summary, {}),
        lineage_metadata: parseJson(r.lineage_metadata, {}),
      }));
  },

  async listDriftEvents(ctx: ScopeContext, reviewStatus?: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const clauses = ['organization_id = $1'];
        const params: unknown[] = [ctx.organizationId];
        if (reviewStatus) {
          params.push(reviewStatus);
          clauses.push(`review_status = $${params.length}`);
        }
        const res = await db.query<any>(
          `SELECT * FROM schema_drift_events WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT 100`,
          params
        );
        return res.rows;
      });
    }
    const db = getDb();
    const clauses = ['organization_id = ?'];
    const params: unknown[] = [ctx.organizationId];
    if (reviewStatus) {
      clauses.push('review_status = ?');
      params.push(reviewStatus);
    }
    return db
      .prepare(`SELECT * FROM schema_drift_events WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT 100`)
      .all(...params)
      .map((r: any) => ({ ...r, drift_details: parseJson(r.drift_details, {}) }));
  },

  async reviewDriftEvent(ctx: ScopeContext, eventId: string, reviewStatus: 'ACKNOWLEDGED' | 'ACCEPTED' | 'REJECTED') {
    assertStaffContext(ctx);
    const actor = getActor(ctx);
    const now = new Date().toISOString();

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const res = await db.query<any>(
          `UPDATE schema_drift_events
           SET review_status = $3, reviewed_by = $4, reviewed_at = now()
           WHERE organization_id = $1 AND id = $2
           RETURNING *`,
          [ctx.organizationId, eventId, reviewStatus, actor]
        );
        if (!res.rows[0]) throw new TenantDomainError(404, 'DRIFT_EVENT_NOT_FOUND', 'Schema drift event not found.');
        return res.rows[0];
      });
    }

    const db = getDb();
    const r = db
      .prepare(`UPDATE schema_drift_events SET review_status = ?, reviewed_by = ?, reviewed_at = ? WHERE organization_id = ? AND id = ?`)
      .run(reviewStatus, actor, now, ctx.organizationId, eventId);
    if (!r.changes) throw new TenantDomainError(404, 'DRIFT_EVENT_NOT_FOUND', 'Schema drift event not found.');
    const row = db.prepare(`SELECT * FROM schema_drift_events WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, eventId) as any;
    return { ...row, drift_details: parseJson(row.drift_details, {}) };
  },

  /**
   * Deep Workbook Intelligence Analysis + Duplicate Source Detection + Multi-Dimension Quality
   * + Schema Drift Detection + Non-Destructive Reconciliation Preview + Catalog Registration.
   */
  async inspectAndCatalogWorkbook(
    ctx: ScopeContext,
    input: {
      buffer: Buffer;
      fileName: string;
      sourceId?: string | null;
      dataClassification?: string;
    }
  ) {
    assertStaffContext(ctx);
    const report = analyzeWorkbookIntelligence(input.buffer, input.fileName);
    const primarySheet = report.worksheets.find(w => !w.isPotentiallyIrrelevant) || report.worksheets[0];

    const refRatio =
      report.crossSheetRelationships.length > 0
        ? report.crossSheetRelationships.reduce((s, r) => s + r.overlapRatio, 0) / report.crossSheetRelationships.length
        : 1;
    const quality = primarySheet
      ? computeMultiDimensionQuality(primarySheet, refRatio)
      : computeMultiDimensionQuality(
          {
            sheetName: 'empty',
            visibility: 'visible',
            populatedRows: 0,
            populatedColumns: 0,
            mergedCellCount: 0,
            formulaCellCount: 0,
            formulaInjectionWarnings: 0,
            blankRowCount: 0,
            isPotentiallyIrrelevant: true,
            irrelevantReason: 'Empty workbook',
            tableRegions: [],
            columns: [],
          },
          1
        );

    const currentSnapshot = {
      sheets: report.worksheets.map(w => w.sheetName),
      columns: (primarySheet?.columns || []).map(c => ({ name: c.originalHeader, type: c.inferredType })),
    };

    // Check duplicate source upload & prior schema snapshot for drift detection
    const priorAssets = await this.listCatalogAssets(ctx);
    const exactChecksumMatch = priorAssets.find((a: any) => a.file_checksum === report.fileChecksumSha256);
    const sameNameMatch = priorAssets.find((a: any) => String(a.name).toLowerCase() === input.fileName.toLowerCase());

    let duplicateSourceStatus: 'NEW_SOURCE' | 'IDENTICAL_REUPLOAD' | 'SAME_CONTENT_NEW_NAME' | 'UPDATED_VERSION' = 'NEW_SOURCE';
    if (exactChecksumMatch && String(exactChecksumMatch.name).toLowerCase() === input.fileName.toLowerCase()) {
      duplicateSourceStatus = 'IDENTICAL_REUPLOAD';
    } else if (exactChecksumMatch) {
      duplicateSourceStatus = 'SAME_CONTENT_NEW_NAME';
    } else if (sameNameMatch) {
      duplicateSourceStatus = 'UPDATED_VERSION';
    }

    const previousSnapshot = sameNameMatch?.schema_snapshot?.sheets
      ? (sameNameMatch.schema_snapshot as { sheets: string[]; columns: Array<{ name: string; type: string }> })
      : null;
    const drift = detectSchemaDrift(previousSnapshot, currentSnapshot);

    // Non-destructive reconciliation simulation against existing tenant customer/property keys
    let existingKeys = new Set<string>();
    if (isPostgresEnabled()) {
      existingKeys = await runScopedRead(ctx, async db => {
        const s = new Set<string>();
        const cRes = await db.query<{ customer_name: string }>(`SELECT customer_name FROM customers WHERE organization_id = $1 LIMIT 2000`, [ctx.organizationId]);
        for (const r of cRes.rows) if (r.customer_name) s.add(r.customer_name.trim().toLowerCase());
        const pRes = await db.query<{ property_number: string }>(`SELECT property_number FROM properties WHERE organization_id = $1 LIMIT 5000`, [ctx.organizationId]);
        for (const r of pRes.rows) if (r.property_number) s.add(r.property_number.trim().toLowerCase());
        return s;
      });
    } else {
      const db = getDb();
      try {
        for (const r of db.prepare(`SELECT customer_name FROM customers WHERE organization_id = ? LIMIT 2000`).all(ctx.organizationId) as any[]) {
          if (r.customer_name) existingKeys.add(String(r.customer_name).trim().toLowerCase());
        }
        for (const r of db.prepare(`SELECT property_number FROM properties WHERE organization_id = ? LIMIT 5000`).all(ctx.organizationId) as any[]) {
          if (r.property_number) existingKeys.add(String(r.property_number).trim().toLowerCase());
        }
      } catch {}
    }

    const idCol = primarySheet?.columns.find(c => c.isCandidateIdentifier) || primarySheet?.columns[0];
    const reconciliation = reconcileIncomingRecords({
      incomingKeys: idCol ? idCol.sampleValues : [],
      existingKeys,
    });

    // Persist catalog asset & any detected schema drift event
    const assetId = `cat_${crypto.randomBytes(6).toString('hex')}`;
    const actor = getActor(ctx);
    const now = new Date().toISOString();
    const assetType = report.fileFormat === 'csv' ? 'CSV_DATASET' : 'WORKBOOK';
    const classification = input.dataClassification || 'INTERNAL';
    const lineageMetadata = {
      sourceFileName: input.fileName,
      fileChecksumSha256: report.fileChecksumSha256,
      duplicateSourceStatus,
      sheetCount: report.sheetCount,
      crossSheetRelationshipsCount: report.crossSheetRelationships.length,
    };

    let driftEventId: string | null = null;
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        await db.query(
          `INSERT INTO data_catalog_assets (
             id, organization_id, source_id, asset_type, name, description, file_checksum, data_classification,
             row_count, column_count, schema_snapshot, quality_summary, lineage_metadata, owner_user_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14)`,
          [
            assetId,
            ctx.organizationId,
            input.sourceId || null,
            assetType,
            input.fileName,
            `${report.sheetCount} worksheet(s), ${report.totalPopulatedRows} populated row(s)`,
            report.fileChecksumSha256,
            classification,
            report.totalPopulatedRows,
            primarySheet?.populatedColumns || 0,
            JSON.stringify(currentSnapshot),
            JSON.stringify(quality),
            JSON.stringify(lineageMetadata),
            actor,
          ]
        );
        if (drift.driftDetected) {
          driftEventId = `drf_${crypto.randomBytes(6).toString('hex')}`;
          await db.query(
            `INSERT INTO schema_drift_events (
               id, organization_id, source_id, asset_id, severity, summary, drift_details
             ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
            [driftEventId, ctx.organizationId, input.sourceId || null, assetId, drift.severity, drift.summary, JSON.stringify(drift)]
          );
        }
      });
    } else {
      const db = getDb();
      db.prepare(
        `INSERT INTO data_catalog_assets (
           id, organization_id, source_id, asset_type, name, description, file_checksum, data_classification,
           row_count, column_count, schema_snapshot, quality_summary, lineage_metadata, owner_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        assetId,
        ctx.organizationId,
        input.sourceId || null,
        assetType,
        input.fileName,
        `${report.sheetCount} worksheet(s), ${report.totalPopulatedRows} populated row(s)`,
        report.fileChecksumSha256,
        classification,
        report.totalPopulatedRows,
        primarySheet?.populatedColumns || 0,
        JSON.stringify(currentSnapshot),
        JSON.stringify(quality),
        JSON.stringify(lineageMetadata),
        actor,
        now,
        now
      );
      if (drift.driftDetected) {
        driftEventId = `drf_${crypto.randomBytes(6).toString('hex')}`;
        db.prepare(
          `INSERT INTO schema_drift_events (
             id, organization_id, source_id, asset_id, severity, summary, drift_details, review_status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`
        ).run(driftEventId, ctx.organizationId, input.sourceId || null, assetId, drift.severity, drift.summary, JSON.stringify(drift), now);
      }
    }

    return {
      assetId,
      driftEventId,
      duplicateSourceStatus,
      report,
      quality,
      drift,
      reconciliation,
    };
  },

  async getObservabilitySummary(ctx: ScopeContext) {
    assertStaffContext(ctx);
    const [sources, assets, drifts] = await Promise.all([
      this.listSources(ctx),
      this.listCatalogAssets(ctx),
      this.listDriftEvents(ctx),
    ]);
    const pendingDrifts = drifts.filter((d: any) => d.review_status === 'PENDING');
    const avgCompleteness =
      assets.length > 0
        ? Math.round(assets.reduce((s: number, a: any) => s + Number(a.quality_summary?.completenessScore ?? 100), 0) / assets.length)
        : null;
    return {
      registeredSourcesCount: sources.length,
      catalogAssetsCount: assets.length,
      totalRowsCataloged: assets.reduce((s: number, a: any) => s + Number(a.row_count || 0), 0),
      pendingDriftAlertsCount: pendingDrifts.length,
      totalDriftEventsCount: drifts.length,
      averageCompletenessScore: avgCompleteness,
      recentDrifts: drifts.slice(0, 10),
    };
  },
};

