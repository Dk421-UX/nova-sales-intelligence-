/**
 * Phase 6 — Universal Controlled Business Context Retrieval Engine
 * Strictly distinguishes:
 * 1. Verified facts (authoritative DB records)
 * 2. Recorded historical events (bookings, activities, public messages)
 * 3. Customer-provided information (explicit preferences & customer memory)
 * 4. System-generated predictions (Phase 2 lifecycle, Phase 3 match scores)
 * 5. Authorized knowledge documents (permission-filtered BEFORE reaching any AI model)
 * 6. Unknown information (explicitly declared so AI never fabricates answers)
 */
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { customerRepository } from '../../repositories/customerRepository.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { universalMatchingService } from '../matching/universalMatchingService.ts';
import { conversationalMemoryService } from './conversationalMemoryService.ts';

export interface KnowledgeEvidenceChunk {
  id: string;
  title: string;
  sourceType: string;
  excerpt: string;
  updatedAt: string | null;
}

export interface ControlledBusinessContext {
  organizationId: string;
  retrievedAt: string;
  verifiedFacts: Array<{ label: string; value: string; source: string }>;
  recordedEvents: Array<{ occurredAt: string | null; summary: string; source: string }>;
  customerProvided: Array<{ label: string; value: string; provenance: string }>;
  systemPredictions: Array<{ label: string; value: string; confidence?: string }>;
  knowledgeEvidence: KnowledgeEvidenceChunk[];
  unknownInformation: string[];
}

export function retrieveTenantKnowledgeEvidence(
  organizationId: string,
  queryText: string,
  opts: { publicOnly?: boolean; limit?: number } = {}
): KnowledgeEvidenceChunk[] {
  const db = getDb();
  const limit = Math.max(1, Math.min(10, opts.limit || 5));
  const tokens = String(queryText || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3)
    .slice(0, 6);

  try {
    const allowedTypes = opts.publicOnly ? `('POLICY', 'FAQ', 'COMPANY_DOC')` : `('POLICY', 'FAQ', 'COMPANY_DOC', 'PROJECT_NOTE')`;
    const rows = db
      .prepare(
        `SELECT id, title, source_type, content, updated_at
         FROM ai_knowledge_documents
         WHERE organization_id = ? AND source_type IN ${allowedTypes}
         ORDER BY updated_at DESC LIMIT 40`
      )
      .all(organizationId) as any[];

    const scored = rows.map(r => {
      const hay = `${r.title || ''} ${r.content || ''}`.toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) hits++;
      }
      return { row: r, hits };
    });
    scored.sort((a, b) => b.hits - a.hits);

    return scored
      .filter(s => s.hits > 0 || tokens.length === 0)
      .slice(0, limit)
      .map(s => ({
        id: String(s.row.id),
        title: String(s.row.title || 'Company Knowledge'),
        sourceType: String(s.row.source_type || 'COMPANY_DOC'),
        excerpt: String(s.row.content || '').slice(0, 500),
        updatedAt: s.row.updated_at ? String(s.row.updated_at) : null,
      }));
  } catch {
    return [];
  }
}

export async function retrieveTenantKnowledgeEvidenceAsync(
  organizationId: string,
  queryText: string,
  opts: { publicOnly?: boolean; limit?: number } = {}
): Promise<KnowledgeEvidenceChunk[]> {
  if (!isPostgresEnabled()) {
    return retrieveTenantKnowledgeEvidence(organizationId, queryText, opts);
  }
  const limit = Math.max(1, Math.min(10, opts.limit || 5));
  const tokens = String(queryText || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3)
    .slice(0, 6);

  try {
    const allowedTypes = opts.publicOnly ? ['POLICY', 'FAQ', 'COMPANY_DOC'] : ['POLICY', 'FAQ', 'COMPANY_DOC', 'PROJECT_NOTE'];
    const rows = await withPostgresTransaction(
      { readOnly: true, tenantContext: { source: 'system', organizationId } },
      async db => {
        const res = await db.query<any>(
          `SELECT id, title, source_type, content_text AS content, updated_at
           FROM ai_knowledge_documents
           WHERE organization_id = $1::uuid AND source_type = ANY($2::text[])
           ORDER BY updated_at DESC LIMIT 40`,
          [organizationId, allowedTypes]
        );
        return res.rows;
      }
    );

    const scored = rows.map(r => {
      const hay = `${r.title || ''} ${r.content || ''}`.toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) hits++;
      }
      return { row: r, hits };
    });
    scored.sort((a, b) => b.hits - a.hits);

    return scored
      .filter(s => s.hits > 0 || tokens.length === 0)
      .slice(0, limit)
      .map(s => ({
        id: String(s.row.id),
        title: String(s.row.title || 'Company Knowledge'),
        sourceType: String(s.row.source_type || 'COMPANY_DOC'),
        excerpt: String(s.row.content || '').slice(0, 500),
        updatedAt: s.row.updated_at ? String(s.row.updated_at) : null,
      }));
  } catch {
    return [];
  }
}

export const businessContextEngine = {
  /**
   * Builds controlled, permission-filtered business context for Staff Business AI Assistant.
   */
  async buildStaffBusinessContext(
    ctx: ScopeContext,
    input: { question: string; customerId?: string | null }
  ): Promise<ControlledBusinessContext> {
    assertStaffContext(ctx);
    const verifiedFacts: ControlledBusinessContext['verifiedFacts'] = [];
    const recordedEvents: ControlledBusinessContext['recordedEvents'] = [];
    const customerProvided: ControlledBusinessContext['customerProvided'] = [];
    const systemPredictions: ControlledBusinessContext['systemPredictions'] = [];
    const unknownInformation: string[] = [];

    const perms = new Set('permissions' in ctx ? ctx.permissions || [] : []);
    const canReadProps = perms.has('properties:read') && perms.has('projects:read');

    if (isPostgresEnabled()) {
      const pgSummary = await runScopedRead(ctx, async db => {
        const orgRes = await db.query<any>(`SELECT display_name, status FROM organizations WHERE id = $1::uuid`, [ctx.organizationId]);
        const custRes = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM customers WHERE organization_id = $1::uuid`, [ctx.organizationId]);
        let projCount = 0;
        let availCount = 0;
        if (canReadProps) {
          const pRes = await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM projects WHERE organization_id = $1::uuid`, [ctx.organizationId]);
          const aRes = await db.query<{ c: number }>(
            `SELECT COUNT(*)::int AS c FROM properties WHERE organization_id = $1::uuid AND status = 'AVAILABLE' AND is_archived = false`,
            [ctx.organizationId]
          );
          projCount = Number(pRes.rows[0]?.c || 0);
          availCount = Number(aRes.rows[0]?.c || 0);
        }
        return {
          orgRow: orgRes.rows[0] || null,
          custCount: Number(custRes.rows[0]?.c || 0),
          projCount,
          availCount,
        };
      });
      if (pgSummary.orgRow) {
        verifiedFacts.push({ label: 'Organization', value: `${pgSummary.orgRow.display_name} (${pgSummary.orgRow.status})`, source: 'organizations' });
      }
      verifiedFacts.push({ label: 'Total Customers', value: String(pgSummary.custCount), source: 'customers' });
      if (canReadProps) {
        verifiedFacts.push({ label: 'Projects', value: String(pgSummary.projCount), source: 'projects' });
        verifiedFacts.push({ label: 'Confirmed Available Inventory', value: String(pgSummary.availCount), source: 'properties' });
      } else {
        unknownInformation.push('Inventory and project counts omitted (employee lacks properties:read / projects:read permission).');
      }
    } else {
      const db = getDb();
      const orgRow = db.prepare(`SELECT display_name, status FROM saas_organizations WHERE id = ?`).get(ctx.organizationId) as any;
      if (orgRow) {
        verifiedFacts.push({ label: 'Organization', value: `${orgRow.display_name} (${orgRow.status})`, source: 'saas_organizations' });
      }

      const custCount = db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(ctx.organizationId) as { c: number };
      verifiedFacts.push({ label: 'Total Customers', value: String(custCount?.c || 0), source: 'customers' });

      if (canReadProps) {
        const projCount = db.prepare(`SELECT COUNT(*) AS c FROM projects WHERE organization_id = ?`).get(ctx.organizationId) as { c: number };
        const availCount = db
          .prepare(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND status = 'AVAILABLE' AND is_archived = 0`)
          .get(ctx.organizationId) as { c: number };
        verifiedFacts.push({ label: 'Projects', value: String(projCount?.c || 0), source: 'projects' });
        verifiedFacts.push({ label: 'Confirmed Available Inventory', value: String(availCount?.c || 0), source: 'properties' });
      } else {
        unknownInformation.push('Inventory and project counts omitted (employee lacks properties:read / projects:read permission).');
      }
    }

    if (input.customerId) {
      const c360 = await customerRepository.getCustomer360(ctx, input.customerId);
      if (!c360) {
        unknownInformation.push(`Customer '${input.customerId}' not found in this organization.`);
      } else {
        verifiedFacts.push({ label: 'Customer Name', value: String(c360.customer.customer_name), source: `customers:${c360.customer.id}` });
        verifiedFacts.push({ label: 'Recorded Purchases', value: String((c360.purchases || []).length), source: 'customer_purchases' });

        if (c360.preferences) {
          if (c360.preferences.budget_max != null) {
            customerProvided.push({ label: 'Budget Max', value: String(c360.preferences.budget_max), provenance: 'customer_preferences' });
          } else {
            unknownInformation.push('Customer maximum budget is not recorded.');
          }
        } else {
          unknownInformation.push('No explicit customer preferences recorded yet.');
        }

        for (const act of (c360.activities || []).slice(0, 5)) {
          recordedEvents.push({
            occurredAt: act.occurred_at || act.created_at || null,
            summary: String(act.summary || act.activity_type || 'Activity'),
            source: `customer_activities:${act.id}`,
          });
        }

        const memories = await conversationalMemoryService.listActiveMemories(ctx.organizationId, {
          scopeType: 'CUSTOMER',
          customerId: input.customerId,
          limit: 8,
        });
        for (const m of memories) {
          if (m.memoryKind === 'VERIFIED_FACT') {
            verifiedFacts.push({ label: 'Verified Memory', value: m.content, source: `ai_memory:${m.id}` });
          } else if (m.memoryKind === 'AI_INTERPRETATION') {
            systemPredictions.push({ label: 'AI Note', value: m.content, confidence: `${Math.round(m.confidence * 100)}%` });
          } else {
            customerProvided.push({ label: m.memoryKind, value: m.content, provenance: m.provenanceSource });
          }
        }

        if (canReadProps) {
          try {
            const matchRes = await universalMatchingService.runUniversalMatching(ctx, {
              customerId: input.customerId,
              overrides: { limit: 3 },
            });
            if (matchRes.lifecycleContext) {
              systemPredictions.push({
                label: 'Customer Lifecycle',
                value: `${matchRes.lifecycleContext.lifecycleClass} (${matchRes.lifecycleContext.historicalCohort}) — Follow-up worthwhile: ${matchRes.lifecycleContext.followUpWorthwhile ? 'Yes' : 'Hold'}`,
              });
            }
            if (matchRes.recommendations[0]) {
              const top = matchRes.recommendations[0];
              systemPredictions.push({
                label: 'Top Catalog Match',
                value: `${top.catalogItem.title} (Score ${top.matchScore}/100, Confidence ${top.confidence.tier})`,
                confidence: top.confidence.tier,
              });
            }
          } catch {}
        }
      }
    }

    const knowledgeEvidence = await retrieveTenantKnowledgeEvidenceAsync(ctx.organizationId, input.question, { publicOnly: false, limit: 4 });
    return {
      organizationId: ctx.organizationId,
      retrievedAt: new Date().toISOString(),
      verifiedFacts,
      recordedEvents,
      customerProvided,
      systemPredictions,
      knowledgeEvidence,
      unknownInformation,
    };
  },
};
