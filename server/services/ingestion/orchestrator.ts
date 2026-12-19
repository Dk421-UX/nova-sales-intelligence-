import crypto from 'crypto';
import path from 'path';
import { invalidateTenantPropertyCache } from '../tenantDomainService.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { ingestionRepository } from '../../repositories/ingestionRepository.ts';
import type { ScopeContext } from '../../repositories/types.ts';
import {
  assertStorageKeyBelongsToOrganization,
  createSignedImportDownloadUrl,
  getTenantImportObject,
  putTenantImportObject,
  sanitizeImportFilename,
} from '../storage/objectStorage.ts';
import { classifyDataset } from './classifier.ts';
import { parseTabularBufferAsync } from './fileParser.ts';
import { detectColumnMappings } from './mapper.ts';
import { escapeCsvCell } from './normalizer.ts';
import { profileAndValidateDataset } from './profilerAndValidator.ts';
import {
  adviseSemanticMappings,
  discoverWorkspaceDatasetRelationships,
  inferDynamicDatasetSchema,
} from './crossDatasetAnalyzer.ts';
import { DatasetCategory, IngestionAnalysisResult, IngestionLifecycleStatus } from './types.ts';

export async function analyzeAndStageIngestion(
  ctx: ScopeContext,
  input: {
    buffer: Buffer;
    filename: string;
    mimeType: string;
    projectId?: string | null;
    sheetName?: string;
    explicitCategory?: DatasetCategory;
    manualMappings?: Record<string, string>;
    templateId?: string | null;
    headerRowIndex?: number;
    rejectDuplicateFile?: boolean;
  }
): Promise<IngestionAnalysisResult & { duplicateUploadWarning?: { existingImportId: string; lifecycleStatus: string; createdAt: string } }> {
  const startMs = Date.now();
  const importId = `imp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const safeFilename = sanitizeImportFilename(input.filename);

  // 1. Safe parsing & binary/content validation before touching object storage
  const parsed = await parseTabularBufferAsync(input.buffer, input.filename, {
    sheetName: input.sheetName,
    headerRowIndex: input.headerRowIndex,
  });

  // 2. Check repeated upload of identical file content in same organization
  const prevUpload = await ingestionRepository.findPreviousByChecksum(ctx, parsed.sha256);
  if (prevUpload && prevUpload.lifecycleStatus === 'PROCESSING') {
    throw new TenantDomainError(
      409,
      'DUPLICATE_IMPORT_IN_PROGRESS',
      `An identical file ('${prevUpload.filename}', ID ${prevUpload.id}) is already being processed.`
    );
  }
  if (
    input.rejectDuplicateFile &&
    prevUpload &&
    prevUpload.lifecycleStatus !== 'CANCELLED' &&
    prevUpload.lifecycleStatus !== 'FAILED'
  ) {
    throw new TenantDomainError(
      409,
      'DUPLICATE_FILE_ALREADY_IMPORTED',
      `Identical file already exists as '${prevUpload.filename}' (${prevUpload.id}, status ${prevUpload.lifecycleStatus}). Delete the earlier import or disable strict duplicate rejection to re-import.`
    );
  }

  // 3. Persist immutable original source privately in tenant-scoped object storage
  const stored = await putTenantImportObject({
    organizationId: ctx.organizationId,
    importId,
    filename: safeFilename,
    buffer: input.buffer,
    mimeType: input.mimeType || 'application/octet-stream',
  });

  // 4. Optional template mappings
  const templateMappings = input.templateId
    ? await ingestionRepository.getTemplateMappings(ctx, input.templateId)
    : null;

  // 5. Dataset classification + intelligent column mapping
  const classification = classifyDataset(parsed, input.explicitCategory);
  const mapping = detectColumnMappings(parsed, classification.category, {
    manualMappings: input.manualMappings,
    templateMappings: templateMappings || undefined,
  });

  // 6. Existing organization DB signal lookup for deterministic duplicate candidates
  const dupLookup = await ingestionRepository.loadDuplicateLookup(ctx, input.projectId || undefined);

  // 7. Data profiling + normalization + schema validation + duplicate candidate detection
  const { rows, profile } = profileAndValidateDataset(
    parsed,
    classification.category,
    mapping.mappings,
    dupLookup
  );

  // 7b. Dynamic schema inference & optional advisory AI semantic hints for unmapped headers
  const inferredSchema = inferDynamicDatasetSchema(parsed, profile);
  const aiHints = mapping.unmappedColumns.length > 0
    ? await adviseSemanticMappings(mapping.unmappedColumns)
    : {};

  const needsAttention =
    classification.uncertain ||
    !mapping.isValidMapping ||
    profile.invalidRows === profile.totalRows;
  const lifecycleStatus: IngestionLifecycleStatus = needsAttention ? 'NEEDS_ATTENTION' : 'READY_FOR_REVIEW';
  const durationMs = Date.now() - startMs;

  // 8. Persist import metadata, staged rows & duplicate candidates transactionally
  await ingestionRepository.saveImportAnalysis(ctx, {
    importId,
    isReanalysis: false,
    filename: safeFilename,
    detectedProjectId: input.projectId || null,
    detectedSheetName: parsed.selectedSheet,
    classification,
    mapping,
    profile,
    rows,
    sourceStorageKey: stored.storageKey,
    sourceMimeType: stored.mimeType,
    sourceSizeBytes: stored.sizeBytes,
    sourceSha256: stored.sha256,
    sourceEncoding: parsed.encoding,
    mappingTemplateId: input.templateId || null,
    lifecycleStatus,
    durationMs,
  });

  return {
    importId,
    organizationId: ctx.organizationId,
    filename: safeFilename,
    format: parsed.format,
    encoding: parsed.encoding,
    delimiter: parsed.delimiter,
    sha256: stored.sha256,
    sizeBytes: stored.sizeBytes,
    storageKey: stored.storageKey,
    sheets: parsed.sheets,
    selectedSheet: parsed.selectedSheet,
    headerRowIndex: parsed.headerRowIndex,
    classification,
    mapping,
    profile,
    inferredSchema,
    aiHints,
    rows: rows.slice(0, 200),
    lifecycleStatus,
    duplicateUploadWarning: prevUpload
      ? {
          existingImportId: prevUpload.id,
          lifecycleStatus: prevUpload.lifecycleStatus,
          createdAt: prevUpload.createdAt,
        }
      : undefined,
  };
}

export async function reanalyzeStoredIngestion(
  ctx: ScopeContext,
  importId: string,
  options: {
    projectId?: string | null;
    sheetName?: string;
    explicitCategory?: DatasetCategory;
    manualMappings?: Record<string, string>;
    templateId?: string | null;
    headerRowIndex?: number;
  }
): Promise<IngestionAnalysisResult> {
  const startMs = Date.now();
  const detail = await ingestionRepository.getImportDetail(ctx, importId, { limit: 1 });
  if (!detail) {
    throw new Error(`Import '${importId}' not found in organization.`);
  }
  const imp = detail.importRecord;
  if (!imp.source_storage_key) {
    throw new Error('This import does not have a durable source object attached for reanalysis.');
  }

  assertStorageKeyBelongsToOrganization(ctx.organizationId, imp.source_storage_key);
  const buffer = await getTenantImportObject(ctx.organizationId, imp.source_storage_key);

  const parsed = await parseTabularBufferAsync(buffer, imp.filename, {
    sheetName: options.sheetName || imp.detected_sheet_name,
    headerRowIndex: options.headerRowIndex,
  });

  const templateMappings = options.templateId
    ? await ingestionRepository.getTemplateMappings(ctx, options.templateId)
    : null;

  const classification = classifyDataset(parsed, options.explicitCategory);
  const mapping = detectColumnMappings(parsed, classification.category, {
    manualMappings: options.manualMappings,
    templateMappings: templateMappings || undefined,
  });
  const dupLookup = await ingestionRepository.loadDuplicateLookup(ctx, options.projectId || imp.detected_project_id || undefined);
  const { rows, profile } = profileAndValidateDataset(
    parsed,
    classification.category,
    mapping.mappings,
    dupLookup
  );

  const needsAttention =
    classification.uncertain ||
    !mapping.isValidMapping ||
    profile.invalidRows === profile.totalRows;
  const lifecycleStatus: IngestionLifecycleStatus = needsAttention ? 'NEEDS_ATTENTION' : 'READY_FOR_REVIEW';
  const durationMs = Date.now() - startMs;

  await ingestionRepository.saveImportAnalysis(ctx, {
    importId,
    isReanalysis: true,
    filename: imp.filename,
    detectedProjectId: options.projectId !== undefined ? options.projectId : imp.detected_project_id,
    detectedSheetName: parsed.selectedSheet,
    classification,
    mapping,
    profile,
    rows,
    sourceStorageKey: imp.source_storage_key,
    sourceMimeType: imp.source_mime_type || 'application/octet-stream',
    sourceSizeBytes: Number(imp.source_size_bytes || buffer.length),
    sourceSha256: imp.source_sha256 || parsed.sha256,
    sourceEncoding: parsed.encoding,
    mappingTemplateId: options.templateId || null,
    lifecycleStatus,
    durationMs,
  });

  return {
    importId,
    organizationId: ctx.organizationId,
    filename: imp.filename,
    format: parsed.format,
    encoding: parsed.encoding,
    delimiter: parsed.delimiter,
    sha256: parsed.sha256,
    sizeBytes: buffer.length,
    storageKey: imp.source_storage_key,
    sheets: parsed.sheets,
    selectedSheet: parsed.selectedSheet,
    headerRowIndex: parsed.headerRowIndex,
    classification,
    mapping,
    profile,
    rows: rows.slice(0, 200),
    lifecycleStatus,
  };
}

const MULTI_SHEET_ORDER: Record<string, number> = {
  PROJECTS: 1,
  CUSTOMERS: 2,
  CUSTOMER_CONTACTS: 3,
  PROPERTIES: 4,
  INVENTORY: 5,
  BUILDINGS: 6,
  FLOORS: 7,
  PURCHASE_RECORDS: 8,
  CUSTOMER_INTERACTIONS: 9,
  FOLLOW_UPS: 10,
  ENQUIRIES: 11,
  OTHER_UNKNOWN: 99,
};

/**
 * Phase 9 Universal Multi-Sheet Workbook ETL:
 * Inspects every sheet of an uploaded workbook, orders sheets by dependency
 * (Projects -> Customers -> Properties -> Purchases -> Interactions -> Follow-ups),
 * stages, validates, and imports each recognized sheet safely.
 */
export async function importMultiSheetWorkbook(
  ctx: ScopeContext,
  input: {
    buffer: Buffer;
    filename: string;
    mimeType: string;
    skipInvalid?: boolean;
    allowWarnings?: boolean;
  }
) {
  const probe = await parseTabularBufferAsync(input.buffer, input.filename);
  const sheetNames = probe.sheets && probe.sheets.length > 0 ? probe.sheets : [probe.selectedSheet];

  const inspected: Array<{ sheetName: string; category: DatasetCategory; rowCount: number }> = [];
  for (const sheetName of sheetNames) {
    try {
      const parsed = await parseTabularBufferAsync(input.buffer, input.filename, { sheetName });
      if (!parsed.rows || parsed.rows.length === 0) continue;
      const cls = classifyDataset(parsed);
      inspected.push({ sheetName, category: cls.category, rowCount: parsed.rows.length });
    } catch {
      // Skip empty or unreadable auxiliary sheet without aborting valid sheets
    }
  }

  inspected.sort((a, b) => (MULTI_SHEET_ORDER[a.category] || 50) - (MULTI_SHEET_ORDER[b.category] || 50));

  const sheetResults: Array<{
    sheetName: string;
    category: DatasetCategory;
    importId: string;
    appliedCount: number;
    skippedCount: number;
    failedCount: number;
    lifecycleStatus: string;
  }> = [];

  for (const item of inspected) {
    const analysis = await analyzeAndStageIngestion(ctx, {
      buffer: input.buffer,
      filename: `${path.parse(input.filename).name}__${item.sheetName}${path.extname(input.filename) || '.xlsx'}`,
      mimeType: input.mimeType,
      sheetName: item.sheetName,
      explicitCategory: item.category,
    });
    const exec = await approveAndExecuteIngestion(ctx, analysis.importId, {
      skipInvalid: input.skipInvalid ?? true,
      allowWarnings: input.allowWarnings ?? true,
    });
    sheetResults.push({
      sheetName: item.sheetName,
      category: item.category,
      importId: analysis.importId,
      appliedCount: exec.appliedCount,
      skippedCount: exec.skippedCount,
      failedCount: exec.failedCount,
      lifecycleStatus: exec.lifecycleStatus,
    });
  }

  return {
    filename: sanitizeImportFilename(input.filename),
    sheetsProcessed: sheetResults.length,
    totalApplied: sheetResults.reduce((s, r) => s + r.appliedCount, 0),
    totalSkipped: sheetResults.reduce((s, r) => s + r.skippedCount, 0),
    totalFailed: sheetResults.reduce((s, r) => s + r.failedCount, 0),
    sheetResults,
  };
}

export async function approveAndExecuteIngestion(
  ctx: ScopeContext,
  importId: string,
  options: { skipInvalid?: boolean; allowWarnings?: boolean; retryOnly?: boolean; batchSize?: number; timeoutMs?: number } = {}
) {
  const result = await ingestionRepository.executeApprovedImport(ctx, importId, options);
  invalidateTenantPropertyCache(ctx.organizationId);
  return result;
}

export async function downloadAuthorizedSourceFile(ctx: ScopeContext, importId: string): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const detail = await ingestionRepository.getImportDetail(ctx, importId, { limit: 1 });
  if (!detail) {
    throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found in organization.`);
  }
  const imp = detail.importRecord;
  if (!imp.source_storage_key) {
    throw new TenantDomainError(404, 'SOURCE_FILE_UNAVAILABLE', 'No original uploaded file is stored for this import.');
  }
  assertStorageKeyBelongsToOrganization(ctx.organizationId, imp.source_storage_key);
  const buffer = await getTenantImportObject(ctx.organizationId, imp.source_storage_key);
  return {
    filename: sanitizeImportFilename(imp.filename || 'dataset.xlsx'),
    mimeType: imp.source_mime_type || 'application/octet-stream',
    buffer,
  };
}

export async function buildSanitizedValidationReportCsv(ctx: ScopeContext, importId: string): Promise<string> {
  const lines: string[] = [
    ['RowIndex', 'ValidationTier', 'DuplicateStatus', 'OutcomeStatus', 'IssuesSummary', 'TargetEntityType', 'TargetEntityId']
      .map(escapeCsvCell)
      .join(','),
  ];

  const pageSize = 500;
  let offset = 0;
  let foundImport = false;
  while (offset < 50_000) {
    const detail = await ingestionRepository.getImportDetail(ctx, importId, { limit: pageSize, offset });
    if (!detail) {
      if (!foundImport) throw new Error(`Import '${importId}' not found.`);
      break;
    }
    foundImport = true;
    const batchRows = detail.rows || [];
    for (const r of batchRows) {
      const issuesText = Array.isArray(r.issues)
        ? r.issues.map((i: any) => `[${i.severity}] ${i.code} (${i.canonicalField}): ${i.message} (val=${i.maskedValue || ''})`).join(' | ')
        : String(r.validation_message || '');

      lines.push(
        [
          r.row_index,
          r.validation_tier || r.validation_status,
          r.duplicate_status || 'NO_MATCH',
          r.outcome_status || 'PENDING',
          issuesText,
          r.target_entity_type || '',
          r.target_entity_id || '',
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    if (batchRows.length < pageSize) break;
    offset += pageSize;
  }

  return lines.join('\r\n');
}

export async function getAuthorizedSourceDownload(ctx: ScopeContext, importId: string) {
  const detail = await ingestionRepository.getImportDetail(ctx, importId, { limit: 1 });
  if (!detail) {
    throw new Error(`Import '${importId}' not found.`);
  }
  const key = detail.importRecord?.source_storage_key;
  if (!key) {
    throw new Error('Source object key is not available for this import.');
  }
  assertStorageKeyBelongsToOrganization(ctx.organizationId, key);
  const signed = await createSignedImportDownloadUrl(ctx.organizationId, key, 60);
  return {
    importId,
    filename: detail.importRecord.filename,
    mimeType: detail.importRecord.source_mime_type || 'application/octet-stream',
    storageKey: key,
    ...signed,
  };
}
