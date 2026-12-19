import { readXlsxStreamAsync } from './ingestion/spreadsheetAdapter.ts';
import {
  auditRepository,
  contentCacheRepository,
  enquiryRepository,
  importRepository,
  ImportRowInput,
  projectRepository,
  propertyRepository,
  publishRepository,
  ScopeContext,
} from '../repositories/index.ts';
import type { PropertyFilter } from './propertyService.ts';
import {
  CustomColumnMapping,
  detectColumnMappings,
  detectHeaderRowIndex,
  DuplicateImportPolicy,
  ImportPreviewRow,
  mapAndValidateStatus,
  normalizePropertyIdentifier,
  parseNumericCell,
  readSpreadsheetRows,
  sanitizeCellValue,
} from './excelService.ts';
import { OFFICIAL_BRANDING, OFFICIAL_PROJECT_PROFILES } from './officialWebsiteService.ts';
import { TenantDomainError } from './tenant/types.ts';

interface TenantCacheEntry {
  data: { properties: any[]; total: number };
  timestamp: number;
}
const tenantPropertyCache = new Map<string, TenantCacheEntry>();
const CACHE_TTL_MS = 60_000;

export function invalidateTenantPropertyCache(organizationId?: string): void {
  if (!organizationId) {
    tenantPropertyCache.clear();
    return;
  }
  const prefix = `${organizationId}:`;
  for (const key of tenantPropertyCache.keys()) {
    if (key.startsWith(prefix)) tenantPropertyCache.delete(key);
  }
}

export const tenantDomainService = {
  async listProjects(ctx: ScopeContext, includeUnpublished = false) {
    return projectRepository.listProjects(ctx, includeUnpublished);
  },

  async getProjectById(ctx: ScopeContext, projectId: string, includeUnpublished = false) {
    return projectRepository.getProjectById(ctx, projectId, includeUnpublished);
  },

  async getProjectBySlug(ctx: ScopeContext, slug: string, includeUnpublished = false) {
    return projectRepository.getProjectBySlug(ctx, slug, includeUnpublished);
  },

  async createProject(ctx: ScopeContext, input: Parameters<typeof projectRepository.createProject>[1]) {
    const created = await projectRepository.createProject(ctx, input);
    invalidateTenantPropertyCache(ctx.organizationId);
    return created;
  },

  async updateProject(ctx: ScopeContext, projectId: string, updates: Parameters<typeof projectRepository.updateProject>[2]) {
    const updated = await projectRepository.updateProject(ctx, projectId, updates);
    invalidateTenantPropertyCache(ctx.organizationId);
    return updated;
  },

  async deleteProject(ctx: ScopeContext, projectId: string) {
    const result = await projectRepository.deleteProject(ctx, projectId);
    invalidateTenantPropertyCache(ctx.organizationId);
    return result;
  },

  async getProjectHealth(ctx: ScopeContext, projectId: string) {
    const project = await projectRepository.getProjectById(ctx, projectId, true);
    if (!project) throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', `Project '${projectId}' not found.`);
    const [activeLayout, propsRes] = await Promise.all([
      projectRepository.getActiveLayout(ctx, projectId),
      propertyRepository.listProperties(ctx, { projectId, includeDrafts: true, limit: 1000 }),
    ]);

    const hasProjectInfo = Boolean(project.name && project.location && project.description);
    const hasLayout = Boolean(activeLayout);
    const hasInventory = propsRes.total > 0;
    const score =
      (hasProjectInfo ? 35 : 15) +
      (hasLayout ? 25 : 0) +
      (hasInventory ? 25 : 0) +
      15; // clean data quality

    return {
      projectId: project.id,
      readinessScore: Math.min(100, score),
      layoutStatus: activeLayout ? 'PUBLISHED' : 'MISSING',
      checklist: {
        projectInfo: hasProjectInfo,
        layoutUploaded: hasLayout,
        inventoryLoaded: hasInventory,
        cleanDataQuality: true,
      },
      stats: project.stats,
    };
  },

  async getProjectVersions(ctx: ScopeContext, projectId: string) {
    return projectRepository.getProjectVersions(ctx, projectId);
  },

  async getProjectLayouts(ctx: ScopeContext, projectId: string) {
    return projectRepository.getProjectLayouts(ctx, projectId);
  },

  async getActiveLayout(ctx: ScopeContext, projectId: string) {
    return projectRepository.getActiveLayout(ctx, projectId);
  },

  async uploadProjectLayout(
    ctx: ScopeContext,
    projectId: string,
    layoutData: Parameters<typeof projectRepository.uploadLayout>[2]
  ) {
    const layout = await projectRepository.uploadLayout(ctx, projectId, layoutData);
    invalidateTenantPropertyCache(ctx.organizationId);
    return layout;
  },

  async publishLayout(ctx: ScopeContext, projectId: string, layoutId: string) {
    const layout = await projectRepository.publishLayout(ctx, projectId, layoutId);
    invalidateTenantPropertyCache(ctx.organizationId);
    return layout;
  },

  async deleteLayout(ctx: ScopeContext, projectId: string, layoutId: string) {
    const res = await projectRepository.deleteLayout(ctx, projectId, layoutId);
    invalidateTenantPropertyCache(ctx.organizationId);
    return res;
  },

  async saveLayoutCalibration(
    ctx: ScopeContext,
    layoutId: string,
    calibration: Parameters<typeof projectRepository.saveLayoutCalibration>[2]
  ) {
    const res = await projectRepository.saveLayoutCalibration(ctx, layoutId, calibration);
    invalidateTenantPropertyCache(ctx.organizationId);
    return res;
  },

  async rollbackLayoutVersion(
    ctx: ScopeContext,
    projectId: string,
    layoutId: string,
    reason: string
  ) {
    const res = await projectRepository.rollbackLayoutVersion(ctx, projectId, layoutId, reason);
    invalidateTenantPropertyCache(ctx.organizationId);
    return res;
  },

  async getProjectBuildings(ctx: ScopeContext, projectId: string) {
    return projectRepository.getProjectBuildings(ctx, projectId);
  },

  async listProperties(ctx: ScopeContext, filter: PropertyFilter) {
    const isPublicQuery = !filter.includeDrafts || ctx.source === 'public';
    const cacheKey = isPublicQuery ? `${ctx.organizationId}:${JSON.stringify(filter)}` : null;
    if (cacheKey && tenantPropertyCache.has(cacheKey)) {
      const cached = tenantPropertyCache.get(cacheKey)!;
      if (Date.now() - cached.timestamp < CACHE_TTL_MS) {
        return cached.data;
      }
      tenantPropertyCache.delete(cacheKey);
    }

    const result = await propertyRepository.listProperties(ctx, filter);
    if (cacheKey) {
      tenantPropertyCache.set(cacheKey, { data: result, timestamp: Date.now() });
    }
    return result;
  },

  async getPropertyById(ctx: ScopeContext, propertyId: string, includeDrafts = false) {
    return propertyRepository.getPropertyById(ctx, propertyId, includeDrafts);
  },

  async compareProperties(ctx: ScopeContext, propertyIds: string[]) {
    return propertyRepository.compareProperties(ctx, propertyIds);
  },

  async createProperty(ctx: ScopeContext, input: Parameters<typeof propertyRepository.createProperty>[1]) {
    const created = await propertyRepository.createProperty(ctx, input);
    invalidateTenantPropertyCache(ctx.organizationId);
    return created;
  },

  async updateProperty(
    ctx: ScopeContext,
    propertyId: string,
    updates: Record<string, unknown>,
    isDraft = false
  ) {
    const updated = await propertyRepository.updateProperty(ctx, propertyId, updates, isDraft);
    invalidateTenantPropertyCache(ctx.organizationId);
    return updated;
  },

  async stageStatusUpdate(ctx: ScopeContext, propertyId: string, status: string) {
    const updated = await propertyRepository.stageStatusUpdate(ctx, propertyId, status);
    invalidateTenantPropertyCache(ctx.organizationId);
    return updated;
  },

  async archiveProperty(ctx: ScopeContext, propertyId: string, reason: string) {
    await propertyRepository.archiveProperty(ctx, propertyId, reason);
    invalidateTenantPropertyCache(ctx.organizationId);
  },

  async restoreProperty(ctx: ScopeContext, propertyId: string, reason: string) {
    const restored = await propertyRepository.restoreProperty(ctx, propertyId, reason);
    invalidateTenantPropertyCache(ctx.organizationId);
    return restored;
  },

  async safeDeleteProperty(ctx: ScopeContext, propertyId: string, input: { confirmation: string; reason: string }) {
    const result = await propertyRepository.safeDeleteProperty(ctx, propertyId, input);
    invalidateTenantPropertyCache(ctx.organizationId);
    return result;
  },

  async savePropertyGeometry(
    ctx: ScopeContext,
    propertyId: string,
    layoutId: string,
    geometryData: Parameters<typeof propertyRepository.savePropertyGeometry>[3]
  ) {
    const res = await propertyRepository.savePropertyGeometry(ctx, propertyId, layoutId, geometryData);
    invalidateTenantPropertyCache(ctx.organizationId);
    return res;
  },

  async clearProjectInventory(ctx: ScopeContext, projectId: string, confirmation: string) {
    const project = await projectRepository.getProjectById(ctx, projectId, true);
    if (!project) throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', 'Project not found.');
    const trimmed = (confirmation || '').trim();
    const expectedPhrase = `CLEAR ${project.name.toUpperCase().trim()} INVENTORY`;
    if (!trimmed || (trimmed !== project.name && trimmed.toUpperCase() !== expectedPhrase)) {
      throw new TenantDomainError(400, 'CONFIRMATION_MISMATCH', `Confirmation must match '${expectedPhrase}'.`);
    }
    const deletedCount = await propertyRepository.clearProjectInventory(ctx, projectId);
    invalidateTenantPropertyCache(ctx.organizationId);
    return { success: true, deletedCount };
  },

  async reconfigureProjectType(
    ctx: ScopeContext,
    projectId: string,
    newType: 'PLOT' | 'APARTMENT' | 'COMMERCIAL',
    reason: string
  ) {
    const updated = await projectRepository.reconfigureProjectType(ctx, projectId, newType, reason);
    invalidateTenantPropertyCache(ctx.organizationId);
    return updated;
  },

  async getLayoutAnalysis(ctx: ScopeContext, projectId: string) {
    const project = await projectRepository.getProjectById(ctx, projectId, true);
    if (!project) throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', `Project '${projectId}' not found.`);
    return projectRepository.getLayoutAnalysis(ctx, projectId);
  },

  async approveLayoutAnalysis(ctx: ScopeContext, projectId: string, updates: Record<string, unknown>) {
    const updated = await projectRepository.approveLayoutAnalysis(ctx, projectId, updates);
    invalidateTenantPropertyCache(ctx.organizationId);
    return updated;
  },

  async syncOfficialProjectContent(ctx: ScopeContext, projectSlug: string) {
    const profile = OFFICIAL_PROJECT_PROFILES[projectSlug];
    if (!profile) {
      return { success: false, message: 'No official website feed available for this project.' };
    }
    const result = await projectRepository.syncOfficialContent(ctx, projectSlug, profile);
    invalidateTenantPropertyCache(ctx.organizationId);
    return result;
  },

  async getPendingDrafts(ctx: ScopeContext, projectId?: string) {
    return publishRepository.getPendingDrafts(ctx, projectId);
  },

  async publishProjectDrafts(ctx: ScopeContext, projectId: string) {
    const result = await publishRepository.publishProjectDrafts(ctx, projectId);
    invalidateTenantPropertyCache(ctx.organizationId);
    return result;
  },

  async discardDraftChanges(ctx: ScopeContext, projectId: string) {
    const result = await publishRepository.discardDraftChanges(ctx, projectId);
    invalidateTenantPropertyCache(ctx.organizationId);
    return result;
  },

  async generateImportPreview(
    ctx: ScopeContext,
    buffer: Buffer,
    filename: string,
    projectId: string,
    sheetName: string,
    customMapping?: CustomColumnMapping
  ) {
    if (buffer.length > 15 * 1024 * 1024) {
      throw new TenantDomainError(400, 'FILE_TOO_LARGE', 'File size exceeds the maximum limit of 15MB.');
    }
    const project = await projectRepository.getProjectById(ctx, projectId, true);
    if (!project) throw new TenantDomainError(404, 'PROJECT_NOT_FOUND', `Project '${projectId}' not found.`);

    const { rows: rawRows, activeSheet } = readSpreadsheetRows(buffer, filename, sheetName);
    if (rawRows.length < 2) throw new TenantDomainError(400, 'INSUFFICIENT_ROWS', 'Sheet does not contain sufficient header and data rows.');

    const headerRowIdx = detectHeaderRowIndex(rawRows, project.project_type);
    const headers = (rawRows[headerRowIdx] || []).map(h => String(h || '').trim());
    const { columnMap, candidates, hasMultipleCandidates, detectedMapping } = detectColumnMappings(headers, project.project_type, customMapping);

    if (columnMap.propNumberIdx === -1) {
      throw new TenantDomainError(400, 'MAPPING_REQUIRED', 'Could not identify the property identifier column.');
    }

    const existingPropsRes = await propertyRepository.listProperties(ctx, { projectId, includeDrafts: true, limit: 1000 });
    const existingMap = new Map<string, any>();
    for (const p of existingPropsRes.properties) {
      const clean = normalizePropertyIdentifier(p.property_number);
      const sec = String(p.section_or_phase || '').trim().toLowerCase();
      if (sec) existingMap.set(`${clean}::${sec}`, p);
      if (!existingMap.has(clean)) existingMap.set(clean, p);
    }

    const previewRows: ImportPreviewRow[] = [];
    const dbRows: ImportRowInput[] = [];
    const seen = new Set<string>();

    let newCount = 0;
    let statusChangeCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    let invalidCount = 0;
    let duplicateCount = 0;
    let conflictCount = 0;

    for (let rIdx = headerRowIdx + 1; rIdx < rawRows.length; rIdx++) {
      const row = rawRows[rIdx];
      if (!row || row.every(c => c === null || c === undefined || c === '')) continue;

      const rawPropNum = sanitizeCellValue(row[columnMap.propNumberIdx]);
      const propNum = rawPropNum !== undefined && rawPropNum !== null ? String(rawPropNum).trim() : '';
      if (!propNum || propNum.toLowerCase() === 'total' || propNum.toLowerCase() === 'grand total') continue;

      const statusRaw = columnMap.statusIdx >= 0 ? String(sanitizeCellValue(row[columnMap.statusIdx]) || 'AVAILABLE').trim() : 'AVAILABLE';
      const statusCheck = mapAndValidateStatus(statusRaw);
      const facing = columnMap.facingIdx >= 0 && row[columnMap.facingIdx] ? String(sanitizeCellValue(row[columnMap.facingIdx])).trim() : null;
      const lengthVal = columnMap.lengthIdx >= 0 ? parseNumericCell(row[columnMap.lengthIdx]) : null;
      const widthVal = columnMap.widthIdx >= 0 ? parseNumericCell(row[columnMap.widthIdx]) : null;
      let areaSqft = columnMap.areaIdx >= 0 ? parseNumericCell(row[columnMap.areaIdx]) : null;
      if (areaSqft === null && lengthVal && widthVal) areaSqft = Math.round(lengthVal * widthVal * 100) / 100;
      const pricePerSqftVal = columnMap.pricePerSqftIdx >= 0 ? parseNumericCell(row[columnMap.pricePerSqftIdx]) : null;
      let priceVal = columnMap.priceIdx >= 0 ? parseNumericCell(row[columnMap.priceIdx]) : null;
      if (priceVal === null && pricePerSqftVal && areaSqft) priceVal = Math.round(pricePerSqftVal * areaSqft);
      const effectivePricePerSqft = pricePerSqftVal || (priceVal && areaSqft ? Math.round(priceVal / areaSqft) : null);
      const sectionOrPhase = columnMap.sectionIdx >= 0 && row[columnMap.sectionIdx] ? String(sanitizeCellValue(row[columnMap.sectionIdx])).trim() : null;
      const unitType = columnMap.unitTypeIdx >= 0 && row[columnMap.unitTypeIdx] ? String(sanitizeCellValue(row[columnMap.unitTypeIdx])).trim() : null;
      const plinthArea = columnMap.plinthIdx >= 0 ? parseNumericCell(row[columnMap.plinthIdx]) : null;
      const commonArea = columnMap.commonIdx >= 0 ? parseNumericCell(row[columnMap.commonIdx]) : null;
      const uds = columnMap.udsIdx >= 0 ? parseNumericCell(row[columnMap.udsIdx]) : null;
      const rowProjectName = columnMap.projectNameIdx >= 0 && row[columnMap.projectNameIdx] ? String(sanitizeCellValue(row[columnMap.projectNameIdx])).trim() : null;
      const rowLocation = columnMap.locationIdx >= 0 && row[columnMap.locationIdx] ? String(sanitizeCellValue(row[columnMap.locationIdx])).trim() : null;
      const rowDescription = columnMap.descriptionIdx >= 0 && row[columnMap.descriptionIdx] ? String(sanitizeCellValue(row[columnMap.descriptionIdx])).trim() : null;
      const rowTypeRaw = columnMap.propertyTypeIdx >= 0 && row[columnMap.propertyTypeIdx]
        ? String(sanitizeCellValue(row[columnMap.propertyTypeIdx])).trim().toUpperCase()
        : '';
      const resolvedPropType: ImportPreviewRow['propertyType'] =
        rowTypeRaw.includes('APART') || rowTypeRaw.includes('FLAT')
          ? 'APARTMENT'
          : rowTypeRaw.includes('COMM') || rowTypeRaw.includes('SHOP')
            ? 'COMMERCIAL_SHOP'
            : rowTypeRaw.includes('PLOT') || rowTypeRaw.includes('LAND')
              ? 'PLOT'
              : project.project_type === 'APARTMENT'
                ? 'APARTMENT'
                : project.project_type === 'COMMERCIAL'
                  ? 'COMMERCIAL_SHOP'
                  : 'PLOT';

      const cleanId = normalizePropertyIdentifier(propNum);
      const secKey = (sectionOrPhase || '').toLowerCase();
      const dedupeKey = `${cleanId}::${secKey}`;
      let changeType: ImportPreviewRow['changeType'] = 'NEW';
      let validationStatus: ImportRowInput['validationStatus'] = 'VALID';
      let validationError: string | undefined;
      let existingData: any = undefined;

      if (!statusCheck.isValid) {
        changeType = 'INVALID';
        validationStatus = 'INVALID';
        validationError = statusCheck.error;
        invalidCount++;
      } else if (seen.has(dedupeKey)) {
        changeType = 'DUPLICATE';
        validationStatus = 'DUPLICATE';
        validationError = `Duplicate row in sheet for '${propNum}'`;
        duplicateCount++;
      } else {
        seen.add(dedupeKey);
        const existing = (secKey ? existingMap.get(dedupeKey) : undefined) || existingMap.get(cleanId);
        if (existing) {
          existingData = existing;
          const isStatusChanged = existing.status !== statusCheck.status;
          const isAreaChanged = areaSqft !== null && existing.area_sqft !== areaSqft;
          const isFacingChanged = facing !== null && existing.facing !== facing;
          const isPriceChanged = priceVal !== null && existing.price !== priceVal;
          if (isStatusChanged && (existing.status === 'BOOKED' || existing.status === 'REGISTERED') && statusCheck.status === 'AVAILABLE') {
            changeType = 'CONFLICT';
            validationStatus = 'CONFLICT';
            validationError = `Conflict: Database record is '${existing.status}' but file indicates '${statusCheck.status}'.`;
            conflictCount++;
          } else if (isStatusChanged && !isAreaChanged && !isFacingChanged && !isPriceChanged) {
            changeType = 'STATUS_CHANGE';
            statusChangeCount++;
          } else if (isStatusChanged || isAreaChanged || isFacingChanged || isPriceChanged) {
            changeType = 'UPDATED';
            updatedCount++;
          } else {
            changeType = 'UNCHANGED';
            unchangedCount++;
          }
        } else {
          newCount++;
        }
      }

      const normalized: ImportPreviewRow = {
        rowIndex: rIdx + 1,
        propertyNumber: propNum,
        propertyType: resolvedPropType,
        status: statusCheck.status,
        facing,
        areaSqft,
        length: lengthVal,
        width: widthVal,
        price: priceVal,
        pricePerSqft: effectivePricePerSqft,
        sectionOrPhase,
        projectName: rowProjectName,
        location: rowLocation,
        description: rowDescription,
        unitType,
        plinthArea,
        commonArea,
        uds,
        changeType,
        existingData,
        validationError,
      };

      previewRows.push(normalized);
      dbRows.push({
        rowIndex: rIdx + 1,
        rawData: row,
        normalizedData: normalized,
        validationStatus,
        validationMessage: validationError || null,
      });
    }

    const summary = {
      totalRows: previewRows.length,
      validCount: previewRows.length - invalidCount - duplicateCount,
      newCount,
      statusChangeCount,
      updatedCount,
      unchangedCount,
      invalidCount,
      duplicateCount,
      conflictCount,
      missingCount: 0,
    };

    const importId = await importRepository.createImportPreview(ctx, {
      filename,
      detectedProjectId: projectId,
      detectedSheetName: activeSheet,
      totalRows: previewRows.length,
      validRows: summary.validCount,
      conflictRows: invalidCount + duplicateCount + conflictCount,
      missingRows: 0,
      changeSummary: summary,
      rows: dbRows,
    });

    const unrecognizedColumns = detectedMapping.filter(m => m.targetField === 'unmapped').map(m => m.excelHeader);
    const warnings: string[] = [];
    if (hasMultipleCandidates) warnings.push('Multiple property identifier columns detected — verify identifier mapping.');
    if (unrecognizedColumns.length > 0) warnings.push(`${unrecognizedColumns.length} unmapped column(s): ${unrecognizedColumns.slice(0, 4).join(', ')}`);

    return {
      importId,
      projectId,
      projectName: project.name,
      sheetName: activeSheet,
      headerRowIndex: headerRowIdx + 1,
      availableHeaders: headers.map((h, idx) => ({ header: h || `Column ${idx + 1}`, colIndex: idx })),
      detectedMapping,
      unrecognizedColumns,
      warnings,
      identifierCandidates: candidates,
      isIdentifierConfident: candidates.length > 0 && !hasMultipleCandidates,
      hasMultipleCandidates,
      summary,
      rows: previewRows,
    };
  },

  async applyImport(ctx: ScopeContext, importId: string, options?: { skipInvalid?: boolean; duplicatePolicy?: DuplicateImportPolicy; rowActions?: Record<number, any> }) {
    const result = await importRepository.applyImportBatch(ctx, importId, options);
    invalidateTenantPropertyCache(ctx.organizationId);
    return result;
  },

  async listPropertyImportHistory(ctx: ScopeContext, projectId?: string, limit = 25) {
    return importRepository.listImportHistory(ctx, projectId, limit);
  },

  async getPropertyImportWithRows(ctx: ScopeContext, importId: string) {
    return importRepository.getImportWithRows(ctx, importId);
  },

  async listAuditLogs(ctx: ScopeContext, projectId?: string, limit = 50, offset = 0) {
    return auditRepository.listAuditLogs(ctx, { projectId, limit, offset });
  },

  async submitEnquiry(
    ctx: ScopeContext,
    input: Parameters<typeof enquiryRepository.createEnquiry>[1]
  ) {
    return enquiryRepository.createEnquiry(ctx, input);
  },

  async getOfficialProjectContent(ctx: ScopeContext, slug: string) {
    const project = await projectRepository.getProjectBySlug(ctx, slug, false);
    if (!project) return null;
    const cached = await contentCacheRepository.getCachedOfficialContent(ctx, project.id);
    if (cached) {
      return {
        source_url: cached.source_url,
        source_type: 'OFFICIAL_WEBSITE',
        title: cached.title,
        description: cached.description,
        amenities: cached.amenities || [],
        media_urls: cached.media_urls || [],
        official_logo_url: OFFICIAL_BRANDING.logoUrl,
        retrieved_at: cached.retrieved_at,
        last_verified_at: cached.last_verified_at,
        content_version: '1.0',
      };
    }
    const profile = OFFICIAL_PROJECT_PROFILES[slug];
    return {
      source_url: profile?.source_url || OFFICIAL_BRANDING.officialUrl,
      source_type: 'OFFICIAL_WEBSITE',
      title: profile?.title || project.name,
      description: profile?.description || project.description || '',
      amenities: profile?.amenities || project.amenities || [],
      media_urls: profile?.media_urls || [],
      official_logo_url: OFFICIAL_BRANDING.logoUrl,
      retrieved_at: project.last_verified_at,
      last_verified_at: project.last_verified_at,
      content_version: '1.0',
    };
  },
};
