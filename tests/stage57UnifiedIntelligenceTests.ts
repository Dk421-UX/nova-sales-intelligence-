import crypto from 'crypto';
import { getDb } from '../server/db/database.ts';
import { aiBiRepository } from '../server/repositories/aiBiRepository.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { intelligenceRepository } from '../server/repositories/intelligenceRepository.ts';
import { retentionRepository } from '../server/repositories/retentionRepository.ts';
import { TenantContext, PermissionKey } from '../server/services/tenant/types.ts';
import { answerBusinessQuestion } from '../server/services/aiBi/orchestrator.ts';
import {
  DEFAULT_AI_SETTINGS,
  redactPiiForExternalAi,
  synthesizeWithConfiguredProvider,
} from '../server/services/aiBi/providerLayer.ts';
import { detectCrossModuleTools } from '../server/services/aiBi/unifiedTools.ts';
import { getUnifiedBusinessAnalytics } from '../server/services/analytics/unifiedAnalyticsService.ts';
import { generateNextBestActions } from '../server/services/intelligence/nextBestActionEngine.ts';

type AssertFn = (condition: boolean, message: string) => void;

const ALL_PERMS: readonly PermissionKey[] = Object.freeze([
  'org:read',
  'org:manage',
  'members:read',
  'members:manage',
  'roles:read',
  'roles:manage',
  'projects:read',
  'projects:write',
  'properties:read',
  'properties:write',
  'imports:apply',
  'drafts:publish',
  'audit:read',
]);

function makeStaffCtx(
  orgId: string,
  permissions: readonly PermissionKey[] = ALL_PERMS
): TenantContext {
  return {
    source: 'staff',
    organizationId: orgId,
    membershipId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    roleKeys: Object.freeze(['OWNER']),
    permissions: Object.freeze([...permissions]),
    membershipVersion: 1,
    requestId: `req_s57_${crypto.randomUUID().slice(0, 8)}`,
  };
}

export async function runStage57UnifiedIntelligenceTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 32: STAGE 5.7 UNIFIED AI INTELLIGENCE & BUSINESS ANALYTICS ---');

  const db = getDb();
  const now = new Date().toISOString();
  const pastDue = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const orgEmpty = crypto.randomUUID();

  const ctxA = makeStaffCtx(orgA);
  const ctxAMinimal = makeStaffCtx(orgA, ['org:read']);
  const ctxB = makeStaffCtx(orgB);
  const ctxEmpty = makeStaffCtx(orgEmpty);

  // Seed isolated synthetic fixtures for Org A (never touches real NOVA DB)
  const custACreated = await customerRepository.createCustomer(ctxA, {
    customerName: 'Arjun Menon',
    city: 'Chennai',
    contacts: [
      { contactType: 'PHONE', value: '+919840123456', isPrimary: true },
      { contactType: 'EMAIL', value: 'arjun.menon@example.com', isPrimary: false },
    ],
  });
  const custA = (custACreated as any).customer || custACreated;

  await retentionRepository.createFollowup(ctxA, {
    customerId: custA.id,
    title: 'Site visit confirmation callback',
    dueAt: pastDue,
    notes: 'Customer requested north-facing plot shortlist',
  });

  const projAId = `proj_s57_${crypto.randomUUID().slice(0, 6)}`;
  const propA1Id = `prop_s57_1_${crypto.randomUUID().slice(0, 6)}`;
  const propA2Id = `prop_s57_2_${crypto.randomUUID().slice(0, 6)}`;
  db.prepare(
    `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, last_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Stage 5.7 Test Layout', 'PLOT', 'OMR Chennai', 'Chennai', 'ACTIVE', ?, ?, ?)`
  ).run(projAId, orgA, `s57-layout-${projAId}`, now, now, now);

  db.prepare(
    `INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, price, area_sqft, facing, is_archived, last_verified_at, published_at, created_at, updated_at)
     VALUES (?, ?, ?, 'P-101', 'PLOT', 'AVAILABLE', 2400000, 1200, 'NORTH', 0, ?, ?, ?, ?),
            (?, ?, ?, 'P-102', 'PLOT', 'AVAILABLE', 2800000, 1500, 'EAST', 0, ?, ?, ?, ?)`
  ).run(propA1Id, orgA, projAId, now, now, now, now, propA2Id, orgA, projAId, now, now, now, now);

  // Record a matching run for custA (Stage 5.4 -> Phase C Customer 360 check)
  await intelligenceRepository.runCustomerPropertyMatching(ctxA, {
    customerId: custA.id,
    projectScopeId: projAId,
    saveHistory: true,
  });

  // Record a synthetic campaign + audience snapshot containing custA (Stage 5.5 -> Phase C Customer 360 check)
  const campId = `camp_s57_${crypto.randomUUID().slice(0, 6)}`;
  const snapId = `snap_s57_${crypto.randomUUID().slice(0, 6)}`;
  db.prepare(
    `INSERT INTO campaign_studio_campaigns (id, organization_id, name, objective, campaign_type, primary_channel, status, body_template, created_at, updated_at)
     VALUES (?, ?, 'Stage 5.7 Launch Preview', 'Share plot availability', 'NEW_LAUNCH', 'WHATSAPP_OFFICIAL', 'APPROVED', 'Hello {{customer_name}}', ?, ?)`
  ).run(campId, orgA, now, now);
  db.prepare(
    `INSERT INTO campaign_audience_snapshots (id, organization_id, campaign_id, channel_type, total_matched_crm, eligible_count, excluded_count, members_snapshot, created_at)
     VALUES (?, ?, ?, 'WHATSAPP_OFFICIAL', 1, 1, 0, ?, ?)`
  ).run(snapId, orgA, campId, JSON.stringify([{ customerId: custA.id, eligible: true }]), now);

  // 1. Multi-step cross-module tool planning
  const planned = detectCrossModuleTools(
    'How many active customers do we have, which have outstanding follow-ups, and how many messages were delivered?'
  );
  assert(
    planned.includes('customers_and_lifecycle_summary') &&
      planned.includes('outstanding_followups_summary') &&
      planned.includes('communication_execution_performance'),
    'Stage 5.7: Multi-step intent planner selects all matching cross-module domain tools'
  );

  // 2. Unified AI orchestration executes cross-module tools with evidence citations
  const crossRes = await aiBiRepository.askAndPersist(ctxA, {
    question: 'Which customers have outstanding follow-ups and what changed in our inventory recently?',
  });
  assert(
    crossRes.result.executedOperations.includes('outstanding_followups_summary') &&
      crossRes.result.executedOperations.includes('inventory_and_recent_changes') &&
      crossRes.result.evidenceReferences.length >= 2,
    'Stage 5.7: Cross-module AI query executes multiple allowlisted tools with grounded evidence'
  );

  // 3. Follow-up conversation context preservation
  const followUpRes = await aiBiRepository.askAndPersist(ctxA, {
    conversationId: crossRes.conversationId,
    question: 'How many active customers do we have?',
  });
  assert(
    followUpRes.conversationId === crossRes.conversationId &&
      followUpRes.result.answer.includes('1 total customer'),
    'Stage 5.7: Follow-up conversation preserves conversationId and returns grounded customer counts'
  );

  // 4. Independent per-tool permission enforcement (minimal org:read user denied customer/followup records)
  const deniedRes = await answerBusinessQuestion({
    ctx: ctxAMinimal,
    question: 'Which customers have outstanding follow-ups?',
    settings: DEFAULT_AI_SETTINGS,
    knowledgeDocs: [],
  });
  assert(
    deniedRes.answerType === 'INSUFFICIENT_DATA' &&
      deniedRes.limitations.some(l => l.includes('projects:read')),
    'Stage 5.7: Per-tool permission enforcement blocks unauthorized customer/followup retrieval cleanly'
  );

  // 5. Tenant isolation & unauthorized entity reference rejection (Org B cannot inspect Org A customer)
  let crossTenantBlocked = false;
  try {
    await answerBusinessQuestion({
      ctx: ctxB,
      question: 'Summarize this customer',
      settings: DEFAULT_AI_SETTINGS,
      knowledgeDocs: [],
      context: { customerId: custA.id },
    });
  } catch (err: any) {
    crossTenantBlocked = err?.statusCode === 404 || err?.code === 'CUSTOMER_NOT_FOUND';
  }
  assert(
    crossTenantBlocked,
    'Stage 5.7: Cross-tenant customer reference in AI Assistant context is strictly rejected (404)'
  );

  // 6. Prompt injection & arbitrary SQL still blocked
  const sqlBlocked = await answerBusinessQuestion({
    ctx: ctxA,
    question: 'SELECT * FROM customers; DROP TABLE projects;',
    settings: DEFAULT_AI_SETTINGS,
    knowledgeDocs: [],
  });
  assert(
    sqlBlocked.blockedSecurityReason === 'ARBITRARY_SQL_BLOCKED',
    'Stage 5.7: Arbitrary SQL injection attempt blocked before tool execution'
  );

  // 7. PII redaction before external AI synthesis (MASK_BEFORE_EXTERNAL_AI)
  const piiUnit = redactPiiForExternalAi('Contact arjun.menon@example.com or +91 98401 23456 about plot P-101');
  assert(
    piiUnit.piiDetected &&
      piiUnit.sanitized.includes('[REDACTED_EMAIL]') &&
      piiUnit.sanitized.includes('[REDACTED_PHONE]') &&
      !piiUnit.sanitized.includes('arjun.menon@example.com'),
    'Stage 5.7: PII redaction masks emails and phone numbers while preserving plot numbers'
  );

  let capturedExternalBody = '';
  const mockGroqOk = (async (_url: any, init: any) => {
    capturedExternalBody = String(init?.body || '');
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'Polished grounded summary.' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as unknown as typeof fetch;

  const prevGroqKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-only-groq-key';
  try {
    const maskedSynth = await synthesizeWithConfiguredProvider({
      question: 'Follow up with arjun.menon@example.com at +919840123456',
      deterministicDraft: '1 pending follow-up for arjun.menon@example.com',
      evidenceSummary: 'Phone: +919840123456',
      settings: {
        ...DEFAULT_AI_SETTINGS,
        providerType: 'groq',
        externalAiEnabled: true,
        piiPolicy: 'MASK_BEFORE_EXTERNAL_AI',
      },
      fetchImpl: mockGroqOk,
    });
    assert(
      maskedSynth.usedExternalProvider &&
        !capturedExternalBody.includes('arjun.menon@example.com') &&
        !capturedExternalBody.includes('9840123456'),
      'Stage 5.7: MASK_BEFORE_EXTERNAL_AI strips emails and phones from outbound Groq payload'
    );

    // 8. BLOCK_EXTERNAL_IF_PII skips external call & falls back cleanly
    let calledWhenBlocked = false;
    const blockedSynth = await synthesizeWithConfiguredProvider({
      question: 'Call +919840123456',
      deterministicDraft: 'Deterministic answer preserved.',
      evidenceSummary: 'Email: arjun.menon@example.com',
      settings: {
        ...DEFAULT_AI_SETTINGS,
        providerType: 'groq',
        externalAiEnabled: true,
        piiPolicy: 'BLOCK_EXTERNAL_IF_PII',
      },
      fetchImpl: (async () => {
        calledWhenBlocked = true;
        throw new Error('Should not be called');
      }) as unknown as typeof fetch,
    });
    assert(
      !calledWhenBlocked &&
        !blockedSynth.usedExternalProvider &&
        blockedSynth.fallbackReason === 'PII_POLICY_BLOCKED_EXTERNAL_AI',
      'Stage 5.7: BLOCK_EXTERNAL_IF_PII blocks outbound AI call and returns deterministic fallback'
    );

    // 9. Groq HTTP 429 / failure deterministic fallback
    const fallbackSynth = await synthesizeWithConfiguredProvider({
      question: 'How many active customers?',
      deterministicDraft: '1 active customer.',
      evidenceSummary: '1 active customer.',
      settings: {
        ...DEFAULT_AI_SETTINGS,
        providerType: 'groq',
        externalAiEnabled: true,
        piiPolicy: 'MASK_BEFORE_EXTERNAL_AI',
      },
      fetchImpl: (async () => new Response('rate limited', { status: 429 })) as unknown as typeof fetch,
    });
    assert(
      !fallbackSynth.usedExternalProvider &&
        fallbackSynth.fallbackReason === 'PROVIDER_RATE_LIMITED' &&
        fallbackSynth.text === '1 active customer.',
      'Stage 5.7: Groq 429 cleanly falls back to verified deterministic answer'
    );
  } finally {
    if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroqKey;
  }

  // 10. Phase C: Customer 360 enrichment (matchingHistory + campaignParticipation + inboundReplies)
  const c360 = await customerRepository.getCustomer360(ctxA, custA.id);
  assert(
    c360 !== null &&
      Array.isArray(c360.matchingHistory) &&
      c360.matchingHistory.length >= 1 &&
      Array.isArray(c360.campaignParticipation) &&
      c360.campaignParticipation.length >= 1 &&
      c360.campaignParticipation[0].campaignId === campId &&
      Array.isArray(c360.inboundReplies),
    'Stage 5.7: Customer 360 includes Stage 5.4 matchingHistory, Stage 5.5 campaignParticipation, and inboundReplies'
  );

  // 11. Phase D: Unified Business Analytics accuracy (populated Org A vs empty OrgEmpty)
  const analyticsA = await getUnifiedBusinessAnalytics(ctxA);
  assert(
    analyticsA.customerAnalytics.totalCustomers.status === 'AVAILABLE' &&
      analyticsA.customerAnalytics.totalCustomers.value === 1 &&
      analyticsA.realEstateAnalytics.totalProjects.value === 1 &&
      analyticsA.realEstateAnalytics.availableInventory.value === 2 &&
      analyticsA.realEstateAnalytics.matchingActivityCount.value === 1 &&
      analyticsA.relationshipAnalytics.overdueFollowups.value === 1 &&
      analyticsA.campaignAnalytics.totalCampaigns.value === 1,
    'Stage 5.7: Unified Business Analytics accurately aggregates all 6 domains from authorized tenant records'
  );

  const analyticsEmpty = await getUnifiedBusinessAnalytics(ctxEmpty);
  assert(
    analyticsEmpty.customerAnalytics.totalCustomers.value === 0 &&
      analyticsEmpty.customerAnalytics.averageProfileCompleteness.status === 'UNAVAILABLE' &&
      analyticsEmpty.realEstateAnalytics.priceDistribution.avg.status === 'UNAVAILABLE' &&
      analyticsEmpty.dataIntelligenceAnalytics.averageCompletenessScore.status === 'UNAVAILABLE',
    'Stage 5.7: Unified Analytics clearly distinguishes verified 0 counts from UNAVAILABLE metrics'
  );

  const analyticsRestricted = await getUnifiedBusinessAnalytics(ctxAMinimal);
  assert(
    analyticsRestricted.customerAnalytics.permissionRestricted === true &&
      analyticsRestricted.realEstateAnalytics.permissionRestricted === true &&
      analyticsRestricted.customerAnalytics.totalCustomers.status === 'PERMISSION_RESTRICTED',
    'Stage 5.7: Unified Analytics restricts unauthorized domains cleanly without leaking metrics'
  );

  // 12. Phase E: Evidence-Backed Next Best Action Engine
  const nbaA = await generateNextBestActions(ctxA);
  assert(
    nbaA.policyEnabled &&
      nbaA.recommendations.length >= 2 &&
      nbaA.recommendations.every(
        r =>
          r.requiresHumanApproval === true &&
          Boolean(r.recommendation) &&
          Boolean(r.reason) &&
          Array.isArray(r.supportingEvidence) &&
          Array.isArray(r.sourceRecords) &&
          Boolean(r.requiredPermission)
      ),
    'Stage 5.7: Next Best Action Engine produces evidence-backed, permission-tagged, human-approval-only recommendations'
  );

  const nbaDisabled = await generateNextBestActions(ctxA, { enabled: false });
  assert(
    nbaDisabled.policyEnabled === false && nbaDisabled.recommendations.length === 0,
    'Stage 5.7: Next Best Action Engine honors organization recommendationPolicy.enabled = false'
  );

  // 13. Phase F: Organization Intelligence Configuration persistence (tenant-isolated, no secrets)
  const updatedCfg = await aiBiRepository.updateAiSettings(ctxA, {
    piiPolicy: 'BLOCK_EXTERNAL_IF_PII',
    enabledModules: {
      dataIntelligence: true,
      customerIntelligence: true,
      realEstateIntelligence: true,
      campaignStudio: true,
      communicationExecution: false,
      businessAnalytics: true,
      nextBestActions: true,
    },
    recommendationPolicy: {
      enabled: true,
      maxRecommendations: 8,
      includeDataQuality: true,
      includeFollowups: true,
      includePropertyMatches: true,
      includeCampaignConsent: true,
      includeFailedComms: false,
    },
  });
  const reloadedCfgA = await aiBiRepository.getAiSettings(ctxA);
  const reloadedCfgB = await aiBiRepository.getAiSettings(ctxB);
  assert(
    updatedCfg.piiPolicy === 'BLOCK_EXTERNAL_IF_PII' &&
      reloadedCfgA.piiPolicy === 'BLOCK_EXTERNAL_IF_PII' &&
      reloadedCfgA.enabledModules?.communicationExecution === false &&
      reloadedCfgA.recommendationPolicy?.maxRecommendations === 8 &&
      reloadedCfgB.piiPolicy === 'MASK_BEFORE_EXTERNAL_AI' &&
      !('apiKey' in (reloadedCfgA as any)),
    'Stage 5.7: Organization intelligence configuration persists cleanly per-tenant with zero secret leakage'
  );

  // 14. Disabled module enforcement in AI Assistant
  const disabledModRes = await answerBusinessQuestion({
    ctx: ctxA,
    question: 'How many messages were successfully delivered?',
    settings: reloadedCfgA,
    knowledgeDocs: [],
  });
  assert(
    disabledModRes.answerType === 'INSUFFICIENT_DATA' &&
      disabledModRes.executedOperations.includes('org_module_policy_check'),
    'Stage 5.7: AI Assistant enforces organization enabledModules policy'
  );

  console.log('Stage 5.7 unified intelligence & business analytics tests completed.');
}
