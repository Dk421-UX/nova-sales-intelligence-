import crypto from 'crypto';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { CANONICAL_FIELDS } from './canonicalSchema.ts';
import {
  normalizeEmailField,
  normalizePhoneField,
  normalizeWhitespace,
} from './normalizer.ts';
import { DatasetCategory, DatasetProfileSummary, ParsedTabularFile } from './types.ts';

export type SemanticColumnRole =
  | 'identifier'
  | 'contact'
  | 'date'
  | 'measure'
  | 'category'
  | 'free_text'
  | 'empty';

export interface InferredColumnSchema {
  sourceHeader: string;
  normalizedHeader: string;
  canonicalField: string;
  semanticRole: SemanticColumnRole;
  inferredDataType: string;
  completenessPct: number;
  uniqueCount: number;
  isUnknownToTemplate: boolean;
  aiSuggestedField?: string;
}

export interface CrossDatasetRelationshipSuggestion {
  id: string;
  organizationId: string;
  sourceImportId: string;
  targetImportId: string | null;
  sourceFilename?: string;
  targetFilename?: string;
  sourceCategory: string;
  targetCategory: string;
  relationshipType: string;
  sourceColumn: string;
  targetColumn: string;
  confidence: number;
  evidence: {
    overlapCount: number;
    sampleMatchExamples: string[];
    explanation: string;
  };
  status: 'SUGGESTED' | 'CONFIRMED' | 'DISMISSED';
  createdAt: string;
}

export function inferDynamicDatasetSchema(
  parsed: ParsedTabularFile,
  profile: DatasetProfileSummary
): InferredColumnSchema[] {
  const rowCount = Math.max(1, profile.totalRows);
  return profile.columns.map((col, idx) => {
    const uniquenessRatio = col.nonEmptyCount > 0 ? col.uniqueCount / col.nonEmptyCount : 0;
    const normHeader = parsed.normalizedHeaders[idx] || col.sourceHeader.toLowerCase();
    let semanticRole: SemanticColumnRole = 'free_text';

    if (col.inferredType === 'empty' || col.nonEmptyCount === 0) {
      semanticRole = 'empty';
    } else if (
      col.inferredType === 'phone' ||
      col.inferredType === 'email' ||
      col.canonicalField === 'phone' ||
      col.canonicalField === 'alternate_phone' ||
      col.canonicalField === 'email'
    ) {
      semanticRole = 'contact';
    } else if (col.inferredType === 'date' || col.canonicalField === 'purchase_date') {
      semanticRole = 'date';
    } else if (
      col.canonicalField.includes('code') ||
      col.canonicalField === 'property_number' ||
      /\b(id|code|no|number|ref|folio|survey)\b/.test(normHeader) ||
      (uniquenessRatio >= 0.85 && col.inferredType === 'string' && rowCount >= 3)
    ) {
      semanticRole = 'identifier';
    } else if (col.inferredType === 'number' || col.inferredType === 'currency') {
      semanticRole = 'measure';
    } else if (
      col.inferredType === 'boolean' ||
      col.canonicalField === 'status' ||
      col.canonicalField === 'facing' ||
      col.canonicalField === 'city' ||
      col.canonicalField === 'project_type' ||
      (col.uniqueCount > 0 && col.uniqueCount <= Math.max(12, Math.floor(col.nonEmptyCount * 0.35)))
    ) {
      semanticRole = 'category';
    }

    return {
      sourceHeader: col.sourceHeader,
      normalizedHeader: normHeader,
      canonicalField: col.canonicalField,
      semanticRole,
      inferredDataType: col.inferredType,
      completenessPct: col.completenessPct,
      uniqueCount: col.uniqueCount,
      isUnknownToTemplate: col.canonicalField === 'unmapped',
    };
  });
}

// Optional advisory AI interpretation for unfamiliar column headers (disabled unless GROQ_API_KEY active and requested)
export async function adviseSemanticMappings(
  unmappedHeaders: string[]
): Promise<Record<string, { suggestedField: string; rationale: string }>> {
  if (!config.aiApiKey || config.nodeEnv === 'test' || unmappedHeaders.length === 0) {
    return {};
  }
  try {
    const fieldKeys = Object.keys(CANONICAL_FIELDS).join(', ');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(config.aiApiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.aiApiKey}`,
      },
      body: JSON.stringify({
        model: config.aiModel,
        temperature: 0,
        max_tokens: 300,
        messages: [
          {
            role: 'system',
            content: `Map unfamiliar column headers ONLY to one of [${fieldKeys}] or "unmapped". Reply strict JSON: {"header":"field"}. Never invent fields.`,
          },
          { role: 'user', content: JSON.stringify(unmappedHeaders.slice(0, 15)) },
        ],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return {};
    const payload = await res.json() as any;
    const text = payload?.choices?.[0]?.message?.content || '';
    const jsonMatch = /\{[\s\S]*\}/.exec(text);
    if (!jsonMatch) return {};
    const parsedMap = JSON.parse(jsonMatch[0]) as Record<string, string>;
    const out: Record<string, { suggestedField: string; rationale: string }> = {};
    for (const [hdr, target] of Object.entries(parsedMap)) {
      if (target && target !== 'unmapped' && CANONICAL_FIELDS[target]) {
        out[hdr] = { suggestedField: target, rationale: 'AI semantic header hint (requires human review)' };
      }
    }
    return out;
  } catch {
    return {};
  }
}

interface DatasetSignalSummary {
  importId: string;
  filename: string;
  category: DatasetCategory;
  phones: Set<string>;
  emails: Set<string>;
  propertyNumbers: Set<string>;
  projectNames: Set<string>;
}

function extractImportSignals(
  importRec: any,
  rows: Array<{ normalized_data: any }>
): DatasetSignalSummary {
  const phones = new Set<string>();
  const emails = new Set<string>();
  const propertyNumbers = new Set<string>();
  const projectNames = new Set<string>();

  for (const r of rows) {
    const norm = typeof r.normalized_data === 'string'
      ? (() => { try { return JSON.parse(r.normalized_data); } catch { return {}; } })()
      : (r.normalized_data || {});

    if (typeof norm.phone === 'string' && norm.phone) {
      const p = normalizePhoneField(norm.phone);
      if (p.normalized) phones.add(p.normalized);
    }
    if (typeof norm.email === 'string' && norm.email) {
      const e = normalizeEmailField(norm.email);
      if (e.normalized) emails.add(e.normalized);
    }
    if (typeof norm.property_number === 'string' && norm.property_number) {
      propertyNumbers.add(normalizeWhitespace(norm.property_number).toLowerCase().replace(/[^a-z0-9]/g, ''));
    }
    if (typeof norm.project_name === 'string' && norm.project_name) {
      projectNames.add(normalizeWhitespace(norm.project_name).toLowerCase());
    }
  }

  return {
    importId: importRec.id,
    filename: importRec.filename,
    category: (importRec.dataset_category || 'OTHER_UNKNOWN') as DatasetCategory,
    phones,
    emails,
    propertyNumbers,
    projectNames,
  };
}

function intersectionCount(a: Set<string>, b: Set<string>): { count: number; samples: string[] } {
  let count = 0;
  const samples: string[] = [];
  for (const val of a) {
    if (!val) continue;
    if (b.has(val)) {
      count++;
      if (samples.length < 3) samples.push(val.startsWith('+') ? `***${val.slice(-4)}` : val.includes('@') ? `***@${val.split('@')[1]}` : val);
    }
  }
  return { count, samples };
}

export async function discoverWorkspaceDatasetRelationships(
  ctx: ScopeContext,
  focusImportId?: string
): Promise<CrossDatasetRelationshipSuggestion[]> {
  const loadRecentDatasets = async (): Promise<DatasetSignalSummary[]> => {
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const imps = await db.query<any>(
          `SELECT id, filename, dataset_category FROM imports
           WHERE organization_id = $1 AND lifecycle_status <> 'CANCELLED'
           ORDER BY created_at DESC LIMIT 12`,
          [ctx.organizationId]
        );
        const list: DatasetSignalSummary[] = [];
        for (const imp of imps.rows) {
          const rRes = await db.query<{ normalized_data: any }>(
            `SELECT normalized_data FROM import_rows
             WHERE organization_id = $1 AND import_id = $2
             LIMIT 1000`,
            [ctx.organizationId, imp.id]
          );
          list.push(extractImportSignals(imp, rRes.rows));
        }
        return list;
      });
    }

    const db = getDb();
    const imps = db
      .prepare(`SELECT id, filename, dataset_category FROM imports WHERE lifecycle_status <> 'CANCELLED' ORDER BY created_at DESC LIMIT 12`)
      .all() as any[];
    return imps.map(imp => {
      const rRows = db.prepare(`SELECT normalized_data FROM import_rows WHERE import_id = ? LIMIT 1000`).all(imp.id) as any[];
      return extractImportSignals(imp, rRows);
    });
  };

  const datasets = await loadRecentDatasets();
  const suggestions: CrossDatasetRelationshipSuggestion[] = [];
  const now = new Date().toISOString();

  for (let i = 0; i < datasets.length; i++) {
    for (let j = i + 1; j < datasets.length; j++) {
      const a = datasets[i];
      const b = datasets[j];
      if (focusImportId && a.importId !== focusImportId && b.importId !== focusImportId) continue;

      const phoneOverlap = intersectionCount(a.phones, b.phones);
      const emailOverlap = intersectionCount(a.emails, b.emails);
      const propOverlap = intersectionCount(a.propertyNumbers, b.propertyNumbers);
      const projOverlap = intersectionCount(a.projectNames, b.projectNames);

      const pairCheck = (
        signalType: string,
        srcCol: string,
        tgtCol: string,
        overlap: { count: number; samples: string[] },
        baseDenom: number,
        relType: string
      ) => {
        if (overlap.count <= 0) return;
        const conf = Number(Math.min(0.98, Math.max(0.35, overlap.count / Math.max(1, baseDenom))).toFixed(2));
        suggestions.push({
          id: `rel_${crypto.createHash('sha256').update(`${ctx.organizationId}:${a.importId}:${b.importId}:${relType}:${srcCol}`).digest('hex').slice(0, 16)}`,
          organizationId: ctx.organizationId,
          sourceImportId: a.importId,
          targetImportId: b.importId,
          sourceFilename: a.filename,
          targetFilename: b.filename,
          sourceCategory: a.category,
          targetCategory: b.category,
          relationshipType: relType,
          sourceColumn: srcCol,
          targetColumn: tgtCol,
          confidence: conf,
          evidence: {
            overlapCount: overlap.count,
            sampleMatchExamples: overlap.samples,
            explanation: `${overlap.count} shared ${signalType} values detected between '${a.filename}' (${a.category}) and '${b.filename}' (${b.category}).`,
          },
          status: 'SUGGESTED',
          createdAt: now,
        });
      };

      const isCustPurchase =
        (a.category.includes('CUSTOMER') && b.category === 'PURCHASE_RECORDS') ||
        (b.category.includes('CUSTOMER') && a.category === 'PURCHASE_RECORDS');
      const isCustEnq =
        (a.category.includes('CUSTOMER') && b.category === 'ENQUIRIES') ||
        (b.category.includes('CUSTOMER') && a.category === 'ENQUIRIES');

      if (phoneOverlap.count > 0) {
        pairCheck(
          'normalized phone',
          'phone',
          'phone',
          phoneOverlap,
          Math.min(a.phones.size, b.phones.size),
          isCustPurchase ? 'CUSTOMER_TO_PURCHASE' : isCustEnq ? 'CUSTOMER_TO_ENQUIRY' : 'SHARED_CONTACT_PHONE'
        );
      }
      if (emailOverlap.count > 0) {
        pairCheck(
          'normalized email',
          'email',
          'email',
          emailOverlap,
          Math.min(a.emails.size, b.emails.size),
          isCustPurchase ? 'CUSTOMER_TO_PURCHASE' : isCustEnq ? 'CUSTOMER_TO_ENQUIRY' : 'SHARED_CONTACT_EMAIL'
        );
      }
      if (propOverlap.count > 0) {
        pairCheck(
          'property unit number',
          'property_number',
          'property_number',
          propOverlap,
          Math.min(a.propertyNumbers.size, b.propertyNumbers.size),
          a.category === 'PURCHASE_RECORDS' || b.category === 'PURCHASE_RECORDS'
            ? 'PURCHASE_TO_PROPERTY'
            : 'SHARED_PROPERTY_UNIT'
        );
      }
      if (projOverlap.count > 0 && (a.category === 'PROJECTS' || b.category === 'PROJECTS')) {
        pairCheck(
          'project name',
          'project_name',
          'project_name',
          projOverlap,
          Math.min(a.projectNames.size, b.projectNames.size),
          'PROJECT_TO_INVENTORY'
        );
      }
    }
  }

  // Persist suggested relationships idempotently
  if (suggestions.length > 0) {
    if (isPostgresEnabled()) {
      await runScopedWrite(ctx, async db => {
        for (const s of suggestions) {
          await db.query(
            `INSERT INTO dataset_relationships (
               id, organization_id, source_import_id, target_import_id, source_category,
               target_category, relationship_type, source_column, target_column, confidence, evidence, status
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'SUGGESTED')
             ON CONFLICT (id) DO UPDATE SET
               confidence = EXCLUDED.confidence,
               evidence = EXCLUDED.evidence`,
            [
              s.id,
              ctx.organizationId,
              s.sourceImportId,
              s.targetImportId,
              s.sourceCategory,
              s.targetCategory,
              s.relationshipType,
              s.sourceColumn,
              s.targetColumn,
              s.confidence,
              JSON.stringify(s.evidence),
            ]
          );
        }
      });
    } else {
      const db = getDb();
      const stmt = db.prepare(
        `INSERT INTO dataset_relationships (
           id, organization_id, source_import_id, target_import_id, source_category,
           target_category, relationship_type, source_column, target_column, confidence, evidence, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUGGESTED', ?)
         ON CONFLICT(id) DO UPDATE SET confidence = excluded.confidence, evidence = excluded.evidence`
      );
      for (const s of suggestions) {
        stmt.run(
          s.id,
          ctx.organizationId,
          s.sourceImportId,
          s.targetImportId,
          s.sourceCategory,
          s.targetCategory,
          s.relationshipType,
          s.sourceColumn,
          s.targetColumn,
          s.confidence,
          JSON.stringify(s.evidence),
          s.createdAt
        );
      }
    }
  }

  return suggestions;
}

export async function listWorkspaceRelationships(ctx: ScopeContext): Promise<CrossDatasetRelationshipSuggestion[]> {
  if (isPostgresEnabled()) {
    return runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT r.*, s.filename AS source_filename, t.filename AS target_filename
         FROM dataset_relationships r
         LEFT JOIN imports s ON s.id = r.source_import_id AND s.organization_id = r.organization_id
         LEFT JOIN imports t ON t.id = r.target_import_id AND t.organization_id = r.organization_id
         WHERE r.organization_id = $1
         ORDER BY r.confidence DESC, r.created_at DESC`,
        [ctx.organizationId]
      );
      return res.rows.map(r => ({
        id: r.id,
        organizationId: r.organization_id,
        sourceImportId: r.source_import_id,
        targetImportId: r.target_import_id,
        sourceFilename: r.source_filename || undefined,
        targetFilename: r.target_filename || undefined,
        sourceCategory: r.source_category,
        targetCategory: r.target_category,
        relationshipType: r.relationship_type,
        sourceColumn: r.source_column,
        targetColumn: r.target_column,
        confidence: Number(r.confidence),
        evidence: r.evidence || {},
        status: r.status,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    });
  }

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT r.*, s.filename AS source_filename, t.filename AS target_filename
       FROM dataset_relationships r
       LEFT JOIN imports s ON s.id = r.source_import_id
       LEFT JOIN imports t ON t.id = r.target_import_id
       WHERE r.organization_id = ?
       ORDER BY r.confidence DESC, r.created_at DESC`
    )
    .all(ctx.organizationId) as any[];
  return rows.map(r => ({
    id: r.id,
    organizationId: r.organization_id,
    sourceImportId: r.source_import_id,
    targetImportId: r.target_import_id,
    sourceFilename: r.source_filename || undefined,
    targetFilename: r.target_filename || undefined,
    sourceCategory: r.source_category,
    targetCategory: r.target_category,
    relationshipType: r.relationship_type,
    sourceColumn: r.source_column,
    targetColumn: r.target_column,
    confidence: Number(r.confidence),
    evidence: typeof r.evidence === 'string' ? JSON.parse(r.evidence || '{}') : (r.evidence || {}),
    status: r.status,
    createdAt: r.created_at,
  }));
}

export async function updateRelationshipStatus(
  ctx: ScopeContext,
  relationshipId: string,
  status: 'CONFIRMED' | 'DISMISSED'
): Promise<{ updated: boolean }> {
  if (isPostgresEnabled()) {
    return runScopedWrite(ctx, async db => {
      const res = await db.query<{ id: string }>(
        `UPDATE dataset_relationships SET status = $3 WHERE organization_id = $1 AND id = $2 RETURNING id`,
        [ctx.organizationId, relationshipId, status]
      );
      return { updated: Boolean(res.rows[0]) };
    });
  }
  const db = getDb();
  const res = db
    .prepare(`UPDATE dataset_relationships SET status = ? WHERE organization_id = ? AND id = ?`)
    .run(status, ctx.organizationId, relationshipId);
  return { updated: res.changes > 0 };
}
