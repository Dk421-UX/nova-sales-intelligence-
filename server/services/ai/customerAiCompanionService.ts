/**
 * Phase 6 — Verified Customer AI Companion (Integrated into Customer Relationship Spaces)
 * Security boundary:
 * - Requires a verified PORTAL_CUSTOMER JWT bound to the exact (organizationId, customerId) of the Relationship Space.
 * - Uses ONLY strict allowlisted VerifiedRelationshipSpaceDto + public company knowledge + customer-scoped memory.
 * - NEVER exposes internal staff notes, internal margins, staff emails, or other customers' data.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { relationshipSpaceService } from '../relationship/relationshipSpaceService.ts';
import { VerifiedRelationshipSpaceDto } from '../relationship/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { retrieveTenantKnowledgeEvidenceAsync } from './businessContextEngine.ts';
import { conversationalMemoryService } from './conversationalMemoryService.ts';
import { executeUniversalAiCompletion, sanitizeUntrustedContext } from './universalAiGateway.ts';
import { DEFAULT_AI_SETTINGS } from '../aiBi/providerLayer.ts';

function buildDeterministicCustomerReply(
  question: string,
  ws: VerifiedRelationshipSpaceDto,
  knowledgeTitles: string[]
): { reply: string; evidence: Array<{ source: string; detail: string }> } {
  const q = question.toLowerCase();
  const evidence: Array<{ source: string; detail: string }> = [];

  if (/(human|agent|representative|call me|talk to someone|support)/i.test(q)) {
    const contactBits = [ws.supportOptions.supportPhone, ws.supportOptions.supportEmail].filter(Boolean).join(' / ');
    evidence.push({ source: 'support_options', detail: 'Verified organization support options' });
    return {
      reply: `I can connect you with a ${ws.organization.displayName} representative. Use "Request Human Representative" below${contactBits ? ` or reach us directly at ${contactBits}` : ''}.`,
      evidence,
    };
  }

  if (/(purchase|booking|plot|unit|property|status|order)/i.test(q)) {
    if (ws.purchasesAndBookings.length === 0) {
      return {
        reply: `I checked your verified ${ws.organization.displayName} relationship record and do not see any recorded purchases or bookings yet. If you recently booked, please ask our team to link it to your profile.`,
        evidence: [{ source: 'verified_relationship', detail: '0 purchases/bookings recorded' }],
      };
    }
    const summary = ws.purchasesAndBookings
      .slice(0, 5)
      .map(p => `${p.projectOrGroupName} (${p.referenceLabel}) — ${p.status}${p.purchaseDate ? `, ${p.purchaseDate}` : ''}`)
      .join('; ');
    evidence.push({ source: 'purchases_and_bookings', detail: `${ws.purchasesAndBookings.length} verified record(s)` });
    return {
      reply: `Here is your current verified booking and purchase summary with ${ws.organization.displayName}: ${summary}.`,
      evidence,
    };
  }

  if (/(document|layout|brochure|plan|file)/i.test(q)) {
    if (ws.authorizedDocuments.length === 0) {
      return {
        reply: `There are currently no published documents linked to your projects. You can request a copy from the ${ws.organization.displayName} team in your Messages tab.`,
        evidence: [{ source: 'authorized_documents', detail: '0 published documents' }],
      };
    }
    const docs = ws.authorizedDocuments.slice(0, 4).map(d => `${d.title}${d.projectOrGroupName ? ` (${d.projectOrGroupName})` : ''}`).join(', ');
    evidence.push({ source: 'authorized_documents', detail: `${ws.authorizedDocuments.length} published document(s)` });
    return {
      reply: `You have ${ws.authorizedDocuments.length} authorized document(s) available in your Documents & Updates tab: ${docs}.`,
      evidence,
    };
  }

  if (/(project|location|recommend|explore)/i.test(q)) {
    if (ws.relevantItems.length === 0) {
      return {
        reply: `I don't have project details linked to your profile yet. Let our team know your preferred location or requirements and we can share suitable options.`,
        evidence: [{ source: 'relevant_items', detail: '0 linked projects' }],
      };
    }
    const items = ws.relevantItems.slice(0, 4).map(i => `${i.title}${i.city ? ` (${i.city})` : ''}`).join(', ');
    evidence.push({ source: 'relevant_items', detail: `${ws.relevantItems.length} linked project(s)` });
    return {
      reply: `Your linked ${ws.organization.displayName} project(s): ${items}.`,
      evidence,
    };
  }

  const kbNote = knowledgeTitles.length > 0 ? ` Relevant company guidance found: ${knowledgeTitles.join(', ')}.` : '';
  evidence.push({ source: 'verified_relationship', detail: `Profile + ${ws.purchasesAndBookings.length} booking(s)` });
  return {
    reply: `Hi ${ws.profile.displayName}, you currently have ${ws.purchasesAndBookings.length} recorded booking/purchase item(s) and ${ws.authorizedDocuments.length} authorized document(s) with ${ws.organization.displayName}.${kbNote} Ask me about your bookings, documents, project updates, or request a human representative anytime.`,
    evidence,
  };
}

export const customerAiCompanionService = {
  async askCompanion(input: {
    rawRelationshipToken: string;
    portalAccessToken: string;
    question: string;
    conversationId?: string | null;
    fetchImpl?: typeof fetch;
  }) {
    const cleanQuestion = sanitizeUntrustedContext(input.question).trim();
    if (cleanQuestion.length < 2) {
      throw new TenantDomainError(400, 'INVALID_QUESTION', 'Please enter a question.');
    }

    // 1. Verify customer authentication strictly against the resolved Relationship Space
    const ws = await relationshipSpaceService.resolveVerifiedSpaceByToken(
      input.rawRelationshipToken,
      input.portalAccessToken
    );

    const tokenHash = crypto.createHash('sha256').update(input.rawRelationshipToken).digest('hex');
    const now = new Date().toISOString();

    let tokRow: { organization_id: string; relationship_space_id: string; customer_id: string };
    if (isPostgresEnabled()) {
      const resolved = await withPostgresTransaction({ readOnly: true }, async db => {
        const r = await db.query<any>(`SELECT organization_id, relationship_space_id, customer_id FROM public.resolve_relationship_token($1)`, [tokenHash]);
        return r.rows[0] || null;
      });
      if (!resolved) throw new TenantDomainError(404, 'RELATIONSHIP_SPACE_NOT_FOUND', 'Relationship space link is invalid or inactive.');
      tokRow = {
        organization_id: String(resolved.organization_id),
        relationship_space_id: String(resolved.relationship_space_id),
        customer_id: String(resolved.customer_id),
      };
    } else {
      tokRow = getDb()
        .prepare(
          `SELECT t.organization_id, t.relationship_space_id, s.customer_id
           FROM relationship_space_tokens t
           JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
           WHERE t.token_hash = ? AND t.status = 'ACTIVE'`
        )
        .get(tokenHash) as { organization_id: string; relationship_space_id: string; customer_id: string };
    }

    const orgId = tokRow.organization_id;
    const customerId = tokRow.customer_id;

    // 2. Get or create customer conversation + recent turns + AI settings
    let conversationId = input.conversationId || '';
    let recentTurns: Array<{ role: string; content: string }> = [];
    let aiCfgRow: any = null;

    if (isPostgresEnabled()) {
      const state = await withPostgresTransaction(
        { tenantContext: { source: 'system', organizationId: orgId } },
        async db => {
          let convId = conversationId;
          if (convId) {
            const check = await db.query(
              `SELECT id FROM customer_ai_conversations WHERE id = $1 AND organization_id = $2::uuid AND customer_id = $3`,
              [convId, orgId, customerId]
            );
            if (!check.rows[0]) convId = '';
          }
          if (!convId) {
            convId = `caic_${crypto.randomUUID().slice(0, 12)}`;
            await db.query(
              `INSERT INTO customer_ai_conversations (id, organization_id, customer_id, relationship_space_id, title, status, created_at, updated_at)
               VALUES ($1, $2::uuid, $3, $4, $5, 'ACTIVE', $6::timestamptz, $6::timestamptz)`,
              [convId, orgId, customerId, tokRow.relationship_space_id, cleanQuestion.slice(0, 80), now]
            );
          }
          const turnsRes = await db.query<{ role: string; content: string }>(
            `SELECT role, content FROM customer_ai_messages
             WHERE organization_id = $1::uuid AND conversation_id = $2 AND customer_id = $3
             ORDER BY created_at DESC LIMIT 6`,
            [orgId, convId, customerId]
          );
          let cfgRow: any = null;
          try {
            const cfgRes = await db.query<any>(
              `SELECT * FROM organization_ai_settings WHERE organization_id = $1::uuid`,
              [orgId]
            );
            cfgRow = cfgRes.rows[0] || null;
          } catch {}
          return { convId, turns: turnsRes.rows, cfgRow };
        }
      );
      conversationId = state.convId;
      recentTurns = state.turns;
      aiCfgRow = state.cfgRow;
    } else {
      const db = getDb();
      if (conversationId) {
        const check = db
          .prepare(`SELECT id FROM customer_ai_conversations WHERE id = ? AND organization_id = ? AND customer_id = ?`)
          .get(conversationId, orgId, customerId);
        if (!check) conversationId = '';
      }
      if (!conversationId) {
        conversationId = `caic_${crypto.randomUUID().slice(0, 12)}`;
        db.prepare(
          `INSERT INTO customer_ai_conversations (id, organization_id, customer_id, relationship_space_id, title, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
        ).run(conversationId, orgId, customerId, tokRow.relationship_space_id, cleanQuestion.slice(0, 80), now, now);
      }
      recentTurns = db
        .prepare(
          `SELECT role, content FROM customer_ai_messages
           WHERE organization_id = ? AND conversation_id = ? AND customer_id = ?
           ORDER BY created_at DESC LIMIT 6`
        )
        .all(orgId, conversationId, customerId) as Array<{ role: string; content: string }>;
      try {
        aiCfgRow = db.prepare(`SELECT * FROM ai_organization_configs WHERE organization_id = ?`).get(orgId);
      } catch {}
    }

    // 3. Gather ONLY customer-authorized context (strictly public knowledge + customer-scoped memory)
    const knowledge = await retrieveTenantKnowledgeEvidenceAsync(orgId, cleanQuestion, { publicOnly: true, limit: 3 });
    const memories = await conversationalMemoryService.listActiveMemories(orgId, {
      scopeType: 'CUSTOMER',
      customerId,
      limit: 5,
    });

    const deterministic = buildDeterministicCustomerReply(
      cleanQuestion,
      ws,
      knowledge.map(k => k.title)
    );

    const aiSettings = aiCfgRow
      ? {
          providerType: aiCfgRow.provider_type || 'deterministic_only',
          endpointUrl: aiCfgRow.endpoint_url || null,
          modelName: aiCfgRow.model_name || null,
          externalAiEnabled: Boolean(aiCfgRow.external_ai_enabled),
          timeoutMs: Number(aiCfgRow.timeout_ms || 12000),
        }
      : DEFAULT_AI_SETTINGS;

    const systemPrompt = [
      `You are the verified customer relationship assistant for ${ws.organization.displayName}.`,
      `Be natural, concise, respectful, and honest when information is unavailable.`,
      `NEVER invent bookings, prices, policies, or dates. NEVER mention internal notes or other customers.`,
      `Verified Customer Context: ${JSON.stringify({
        displayName: ws.profile.displayName,
        purchasesAndBookings: ws.purchasesAndBookings.slice(0, 10),
        relevantItems: ws.relevantItems.slice(0, 5),
        authorizedDocuments: ws.authorizedDocuments.slice(0, 5).map(d => d.title),
        memories: memories.map(m => ({ kind: m.memoryKind, content: m.content })),
        companyKnowledge: knowledge.map(k => ({ title: k.title, excerpt: k.excerpt })),
      })}`,
    ].join('\n');

    const historyStr = recentTurns
      .reverse()
      .map(t => `${t.role}: ${t.content}`)
      .join('\n');

    const completion = await executeUniversalAiCompletion({
      organizationId: orgId,
      actorType: 'CUSTOMER',
      actorId: customerId,
      settings: aiSettings,
      systemPrompt,
      userPrompt: historyStr ? `${historyStr}\nCUSTOMER: ${cleanQuestion}` : cleanQuestion,
      deterministicFallback: deterministic.reply,
      fetchImpl: input.fetchImpl,
    });

    // 4. Persist turns
    const userMsgId = `caim_${crypto.randomUUID().slice(0, 12)}`;
    const asstMsgId = `caim_${crypto.randomUUID().slice(0, 12)}`;
    const allEvidence = [
      ...deterministic.evidence,
      ...knowledge.map(k => ({ source: `knowledge:${k.id}`, detail: k.title })),
    ];
    if (isPostgresEnabled()) {
      const doneIso = new Date().toISOString();
      await withPostgresTransaction(
        { tenantContext: { source: 'system', organizationId: orgId } },
        async db => {
          await db.query(
            `INSERT INTO customer_ai_messages (id, organization_id, conversation_id, customer_id, role, content, evidence_json, created_at)
             VALUES ($1, $2::uuid, $3, $4, 'CUSTOMER', $5, '[]'::jsonb, $6::timestamptz)`,
            [userMsgId, orgId, conversationId, customerId, cleanQuestion, now]
          );
          await db.query(
            `INSERT INTO customer_ai_messages (id, organization_id, conversation_id, customer_id, role, content, evidence_json, provider_type, model_name, created_at)
             VALUES ($1, $2::uuid, $3, $4, 'ASSISTANT', $5, $6::jsonb, $7, $8, $9::timestamptz)`,
            [
              asstMsgId,
              orgId,
              conversationId,
              customerId,
              completion.text,
              JSON.stringify(allEvidence),
              completion.providerUsed,
              completion.modelUsed,
              doneIso,
            ]
          );
          await db.query(
            `UPDATE customer_ai_conversations SET updated_at = $1::timestamptz WHERE id = $2 AND organization_id = $3::uuid`,
            [doneIso, conversationId, orgId]
          );
        }
      );
    } else {
      const db = getDb();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO customer_ai_messages (id, organization_id, conversation_id, customer_id, role, content, evidence_json, created_at)
           VALUES (?, ?, ?, ?, 'CUSTOMER', ?, '[]', ?)`
        ).run(userMsgId, orgId, conversationId, customerId, cleanQuestion, now);

        db.prepare(
          `INSERT INTO customer_ai_messages (id, organization_id, conversation_id, customer_id, role, content, evidence_json, provider_type, model_name, created_at)
           VALUES (?, ?, ?, ?, 'ASSISTANT', ?, ?, ?, ?, ?)`
        ).run(
          asstMsgId,
          orgId,
          conversationId,
          customerId,
          completion.text,
          JSON.stringify(allEvidence),
          completion.providerUsed,
          completion.modelUsed,
          new Date().toISOString()
        );
        db.prepare(`UPDATE customer_ai_conversations SET updated_at = ? WHERE id = ?`).run(new Date().toISOString(), conversationId);
      })();
    }

    return {
      conversationId,
      messageId: asstMsgId,
      reply: completion.text,
      evidence: allEvidence,
      providerUsed: completion.providerUsed,
      modelUsed: completion.modelUsed,
      fallbackUsed: completion.fallbackUsed,
    };
  },

  async listConversationMessages(input: { rawRelationshipToken: string; portalAccessToken: string }) {
    // Enforce identical verification check
    await relationshipSpaceService.resolveVerifiedSpaceByToken(input.rawRelationshipToken, input.portalAccessToken);
    const tokenHash = crypto.createHash('sha256').update(input.rawRelationshipToken).digest('hex');

    if (isPostgresEnabled()) {
      const resolved = await withPostgresTransaction({ readOnly: true }, async db => {
        const r = await db.query<any>(`SELECT organization_id, customer_id FROM public.resolve_relationship_token($1)`, [tokenHash]);
        return r.rows[0] || null;
      });
      if (!resolved) return { conversationId: null, messages: [] };
      const orgId = String(resolved.organization_id);
      const custId = String(resolved.customer_id);
      return withPostgresTransaction(
        { readOnly: true, tenantContext: { source: 'system', organizationId: orgId } },
        async db => {
          const convRes = await db.query<any>(
            `SELECT * FROM customer_ai_conversations
             WHERE organization_id = $1::uuid AND customer_id = $2
             ORDER BY updated_at DESC LIMIT 1`,
            [orgId, custId]
          );
          const conv = convRes.rows[0];
          if (!conv) return { conversationId: null, messages: [] };
          const msgsRes = await db.query<any>(
            `SELECT id, role, content, evidence_json, provider_type, model_name, created_at
             FROM customer_ai_messages
             WHERE organization_id = $1::uuid AND conversation_id = $2 AND customer_id = $3
             ORDER BY created_at ASC LIMIT 50`,
            [orgId, conv.id, custId]
          );
          return {
            conversationId: String(conv.id),
            messages: msgsRes.rows.map(m => ({
              id: String(m.id),
              role: m.role,
              content: String(m.content),
              evidence: Array.isArray(m.evidence_json)
                ? m.evidence_json
                : typeof m.evidence_json === 'string'
                  ? JSON.parse(m.evidence_json || '[]')
                  : [],
              createdAt: String(m.created_at),
            })),
          };
        }
      );
    }

    const db = getDb();
    const tokRow = db
      .prepare(
        `SELECT t.organization_id, s.customer_id
         FROM relationship_space_tokens t
         JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
         WHERE t.token_hash = ? AND t.status = 'ACTIVE'`
      )
      .get(tokenHash) as { organization_id: string; customer_id: string };

    const conv = db
      .prepare(
        `SELECT * FROM customer_ai_conversations
         WHERE organization_id = ? AND customer_id = ?
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(tokRow.organization_id, tokRow.customer_id) as any;
    if (!conv) return { conversationId: null, messages: [] };
    const msgs = db
      .prepare(
        `SELECT id, role, content, evidence_json, provider_type, model_name, created_at
         FROM customer_ai_messages
         WHERE organization_id = ? AND conversation_id = ? AND customer_id = ?
         ORDER BY created_at ASC LIMIT 50`
      )
      .all(tokRow.organization_id, conv.id, tokRow.customer_id) as any[];
    return {
      conversationId: String(conv.id),
      messages: msgs.map(m => ({
        id: String(m.id),
        role: m.role,
        content: String(m.content),
        evidence: typeof m.evidence_json === 'string' ? JSON.parse(m.evidence_json || '[]') : [],
        createdAt: String(m.created_at),
      })),
    };
  },
};
