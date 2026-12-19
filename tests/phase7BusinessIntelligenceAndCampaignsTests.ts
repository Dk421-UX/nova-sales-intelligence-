/**
 * Test Group 44: Phase 7 — Universal Business Intelligence, Human-Centered Language,
 * Proactive Attention Board & Complete Campaign Management / Safe Deletion.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import {
  humanizeBusinessText,
  formatCertaintyLabel,
  formatNaturalEmptyAnswer,
} from '../server/services/intelligence/humanLanguageFormatter.ts';
import {
  resolveIndustryVocabulary,
  universalBusinessInsightsService,
} from '../server/services/intelligence/universalBusinessInsightsService.ts';
import { campaignLifecycleService } from '../server/services/campaigns/campaignLifecycleService.ts';
import { answerBusinessQuestion } from '../server/services/aiBi/orchestrator.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runPhase7BusinessIntelligenceAndCampaignsTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 44: Phase 7 Universal Business Intelligence, Human Language & Complete Campaign Management ---');
  const db = getDb();
  const now = new Date().toISOString();
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const seventyDaysAgo = new Date(Date.now() - 70 * 24 * 60 * 60 * 1000).toISOString();

  // 1. Universal Core Isolation — Zero tenant-specific hardcoding in Phase 7 core services
  const phase7CoreFiles = [
    'server/services/intelligence/humanLanguageFormatter.ts',
    'server/services/intelligence/universalBusinessInsightsService.ts',
    'server/services/campaigns/campaignLifecycleService.ts',
  ];
  for (const rel of phase7CoreFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert(!/\bnova\b/i.test(content), `Phase 7 universal core file ${rel} contains zero NOVA-specific hardcoding`);
  }

  // 2. Human-Centered Language Formatter — Replaces technical/SQL/developer wording
  const cleaned1 = humanizeBusinessText(
    'Insufficient Records — Verified Deterministic Engine: Queried organization-scoped customer_followups with Status = PENDING.'
  );
  assert(
    cleaned1.includes('Not enough information yet') &&
      cleaned1.includes('Based on your company records') &&
      cleaned1.includes('We checked your customer follow-ups') &&
      cleaned1.includes('Waiting for follow-up'),
    'humanizeBusinessText translates technical jargon into clear business English'
  );
  assert(
    !/customer_followups|Insufficient Records|Verified Deterministic Engine|Status\s*=\s*PENDING/i.test(cleaned1),
    'humanizeBusinessText removes raw table names and internal engine labels'
  );

  const cleaned2 = humanizeBusinessText('No Supporting Records via queryAssessedProperties on Retention snapshots (Confidence score: 0.85)');
  assert(
    cleaned2.includes('No matching records found') &&
      cleaned2.includes('Customer activity history') &&
      cleaned2.includes('How certain we are') &&
      !/queryAssessedProperties/i.test(cleaned2),
    'humanizeBusinessText cleans query function names, retention snapshots, and confidence score labels'
  );

  assert(formatCertaintyLabel('HIGH') === 'How certain we are: High', 'Certainty label formats HIGH cleanly');
  assert(formatCertaintyLabel(0.55) === 'How certain we are: Moderate', 'Certainty label formats numeric score cleanly');
  assert(formatCertaintyLabel('INSUFFICIENT') === 'Not enough information yet', 'Certainty label formats insufficient state cleanly');

  const emptyFollowups = formatNaturalEmptyAnswer('FOLLOWUPS');
  assert(
    emptyFollowups.answer.includes('No customer follow-ups are pending right now') &&
      !emptyFollowups.howWeKnow.includes('customer_followups'),
    'formatNaturalEmptyAnswer provides warm, non-technical empty workspace copy'
  );

  // 3. Industry-Adaptable Terminology
  assert(resolveIndustryVocabulary('Retail Store').offeringPlural === 'products', 'Retail vocabulary adapts to products/collections');
  assert(resolveIndustryVocabulary('Education Academy').offeringPlural === 'programs', 'Education vocabulary adapts to programs/departments');
  assert(resolveIndustryVocabulary('Real Estate').offeringPlural === 'properties', 'Real estate vocabulary adapts to properties/projects');
  assert(resolveIndustryVocabulary('Healthcare Clinic').groupSingular === 'clinic', 'Healthcare vocabulary adapts to care services/clinics');
  assert(resolveIndustryVocabulary('').offeringPlural === 'offerings', 'General industry fallback uses universal offering vocabulary');

  // Setup two isolated organizations for end-to-end verification
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Pulse Org A', 'ACTIVE', ?, ?)`).run(orgA, `p7-a-${orgA.slice(0, 6)}`, now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Pulse Org B', 'ACTIVE', ?, ?)`).run(orgB, `p7-b-${orgB.slice(0, 6)}`, now, now);

  const fullPerms = [
    'org:read',
    'org:manage',
    'projects:read',
    'projects:write',
    'properties:read',
    'properties:write',
    'analytics:read',
  ] as any;

  const ctxA: TenantContext = {
    source: 'staff',
    organizationId: orgA,
    userId: userA,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: fullPerms,
    requestId: crypto.randomUUID(),
  };

  const ctxB: TenantContext = {
    source: 'staff',
    organizationId: orgB,
    userId: userB,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: fullPerms,
    requestId: crypto.randomUUID(),
  };

  // 4. Empty Workspace Honesty — Zero fabricated metrics
  const emptyPulse = await universalBusinessInsightsService.getBusinessPulse(ctxA, { industryOverride: 'retail' });
  assert(emptyPulse.hasCustomerData === false, 'Empty workspace honestly reports hasCustomerData = false');
  assert(emptyPulse.measurements.customers.total === 0, 'Empty workspace reports 0 customers without fabrication');
  assert(emptyPulse.missingDataNotes.length > 0, 'Empty workspace clearly states what information is missing');
  assert(emptyPulse.attentionBoard.today.some(c => c.id === 'setup-customers'), 'Empty workspace guides user to add customers in Today board');
  assert(emptyPulse.vocabulary.industryKey === 'retail', 'Business pulse respects industry vocabulary override');

  // 5. Business Assistant Empty-Workspace Plain-English Check
  const aiAnswer = await answerBusinessQuestion({
    ctx: ctxA,
    question: 'Show me available properties under 50 lakhs',
    settings: {
      providerType: 'deterministic_only',
      endpointUrl: null,
      modelName: null,
      externalAiEnabled: false,
      maxContextChars: 4000,
      timeoutMs: 5000,
    },
    knowledgeDocs: [],
  });
  assert(
    !/Queried organization-scoped|queryAssessedProperties|Insufficient Records|Verified Deterministic Engine/i.test(
      `${aiAnswer.answer} ${aiAnswer.calculationExplanation} ${aiAnswer.evidenceStrengthReason}`
    ),
    'Business Assistant answer, explanation, and certainty reason contain zero developer/SQL jargon'
  );

  // 6. Populate Org A with real customers, purchases, overdue follow-up, match feedback & messages
  const cust1 = `cust_p7_1_${crypto.randomUUID().slice(0, 6)}`;
  const cust2 = `cust_p7_2_${crypto.randomUUID().slice(0, 6)}`;
  db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, normalized_name, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, 'Ananya Rao', 'ananya rao', 'ACTIVE', 'VERIFIED', ?, ?), (?, ?, 'Vikram Menon', 'vikram menon', 'ACTIVE', 'VERIFIED', ?, ?)`
  ).run(cust1, orgA, now, now, cust2, orgA, seventyDaysAgo, seventyDaysAgo);

  // Returning buyer (2 purchases for cust1)
  db.prepare(
    `INSERT INTO customer_purchases (id, organization_id, customer_id, project_name_raw, property_number_raw, transaction_status, amount, created_at, updated_at)
     VALUES (?, ?, ?, 'Collection Alpha', 'SKU-01', 'RECORDED', 15000, ?, ?),
            (?, ?, ?, 'Collection Alpha', 'SKU-02', 'RECORDED', 22000, ?, ?)`
  ).run(
    `pur_${crypto.randomUUID().slice(0, 8)}`, orgA, cust1, now, now,
    `pur_${crypto.randomUUID().slice(0, 8)}`, orgA, cust1, now, now
  );

  // Overdue follow-up for cust1 (due_at = yesterday)
  db.prepare(
    `INSERT INTO customer_followups (id, organization_id, customer_id, title, due_at, status, created_at, updated_at)
     VALUES (?, ?, ?, 'Confirm delivery preferences', ?, 'PENDING', ?, ?)`
  ).run(`fup_${crypto.randomUUID().slice(0, 8)}`, orgA, cust1, yesterday, yesterday, yesterday);

  // Interested match feedback
  db.prepare(
    `INSERT INTO matching_recommendation_feedback (id, organization_id, customer_id, catalog_item_id, industry, feedback_status, outcome_status, recorded_by, created_at, updated_at)
     VALUES (?, ?, ?, 'item_01', 'retail', 'INTERESTED', 'OPEN', ?, ?, ?)`
  ).run(`mfb_${crypto.randomUUID().slice(0, 8)}`, orgA, cust1, userA, now, now);

  // Consent record for cust1 (must NEVER be deleted when a campaign is deleted)
  const consentId = `cns_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
     VALUES (?, ?, ?, 'EMAIL', 'OPTED_IN', 'ADMIN_RECORD', ?, ?)`
  ).run(consentId, orgA, cust1, now, now);

  // 7. Create a Campaign in Org A + attach 1 PENDING (future) + 1 SENT + 1 DELIVERED outbox messages
  const campId = `cmp_p7_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO campaign_studio_campaigns (
       id, organization_id, name, objective, campaign_type, description,
       selected_channels, primary_channel, status, created_by, created_at, updated_at
     ) VALUES (?, ?, 'Festive Loyalty Check-in', 'Re-engage returning buyers', 'RETENTION', 'Seasonal appreciation message',
       '["EMAIL"]', 'EMAIL', 'ACTIVE', ?, ?, ?)`
  ).run(campId, orgA, userA, now, now);

  const pendingMsgId = `out_p7_pend_${crypto.randomUUID().slice(0, 6)}`;
  const sentMsgId = `out_p7_sent_${crypto.randomUUID().slice(0, 6)}`;
  const deliveredMsgId = `out_p7_deliv_${crypto.randomUUID().slice(0, 6)}`;
  const payload = JSON.stringify({ campaignId: campId });

  db.prepare(
    `INSERT INTO comm_outbox_messages (
       id, organization_id, customer_id, channel, provider_name, recipient_address,
       body_text, payload_json, idempotency_key, status, created_by, created_at, updated_at
     ) VALUES
       (?, ?, ?, 'EMAIL', 'smtp', 'ananya@example.com', 'Scheduled reminder', ?, ?, 'PENDING', ?, ?, ?),
       (?, ?, ?, 'EMAIL', 'smtp', 'ananya@example.com', 'Submitted message', ?, ?, 'SENT', ?, ?, ?),
       (?, ?, ?, 'EMAIL', 'smtp', 'vikram@example.com', 'Delivered message', ?, ?, 'DELIVERED', ?, ?, ?)`
  ).run(
    pendingMsgId, orgA, cust1, payload, `idem_${pendingMsgId}`, userA, now, now,
    sentMsgId, orgA, cust1, payload, `idem_${sentMsgId}`, userA, now, now,
    deliveredMsgId, orgA, cust2, payload, `idem_${deliveredMsgId}`, userA, now, now
  );

  // 8. Verify Populated Universal Business Pulse & Attention Board
  const populatedPulse = await universalBusinessInsightsService.getBusinessPulse(ctxA, { industryOverride: 'retail' });
  assert(populatedPulse.hasCustomerData === true, 'Populated workspace reports hasCustomerData = true');
  assert(populatedPulse.measurements.customers.total === 2, 'Pulse counts exact total customers (2)');
  assert(populatedPulse.measurements.customers.returningBuyers === 1, 'Pulse accurately detects returning buyers (1)');
  assert(populatedPulse.measurements.customers.inactiveEstimate === 1, 'Pulse detects inactive customer (>60d) accurately (1)');
  assert(populatedPulse.measurements.customers.overdueFollowups === 1, 'Pulse accurately detects overdue follow-ups using due_at (1)');
  assert(populatedPulse.measurements.campaigns.messagesSent === 2 && populatedPulse.measurements.campaigns.messagesDelivered === 1,
    'Pulse strictly separates messagesSent (2: SENT+DELIVERED) from messagesDelivered (1: DELIVERED only)');
  assert(populatedPulse.attentionBoard.today.some(c => c.id === 'today-followups'), 'Today board surfaces overdue follow-ups');
  assert(populatedPulse.attentionBoard.needsAttention.some(c => c.id === 'attn-inactive'), 'Needs Attention board surfaces inactive customers');
  assert(populatedPulse.attentionBoard.opportunities.some(c => c.id === 'opp-interested-matches'), 'Opportunities board surfaces interested matches');

  // Verify Date-Range Filtering (future window returns 0 new customers in period)
  const futureDate = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const filteredPulse = await universalBusinessInsightsService.getBusinessPulse(ctxA, { from: futureDate });
  assert(filteredPulse.measurements.customers.newInPeriod === 0, 'Date-range filter accurately scopes newInPeriod');

  // Verify Strict Cross-Tenant Isolation on Business Pulse
  const pulseOrgB = await universalBusinessInsightsService.getBusinessPulse(ctxB);
  assert(
    pulseOrgB.measurements.customers.total === 0 &&
      pulseOrgB.measurements.campaigns.messagesAttempted === 0 &&
      pulseOrgB.measurements.productsAndOpportunities.interestedMatches === 0,
    'Cross-tenant isolation: Organization B sees zero Business Pulse data from Organization A'
  );

  // 9. Campaign Management Lifecycle, Search, Performance, Duplicate, Pause/Resume & Guardrails
  const listed = await campaignLifecycleService.listManagedCampaigns(ctxA, { search: 'Festive' });
  assert(listed.length === 1 && listed[0].id === campId, 'Managed campaign search locates matching campaign');

  const perf = await campaignLifecycleService.getCampaignPerformance(ctxA, campId);
  assert(
    perf.metrics.attempted === 3 &&
      perf.metrics.sent === 2 &&
      perf.metrics.delivered === 1 &&
      perf.metrics.measurableConversions === null,
    'Campaign performance distinguishes attempted (3), sent (2), delivered (1), and never fabricates conversions (null)'
  );

  // Duplicate creates fresh DRAFT copy
  const dup = (await campaignLifecycleService.duplicateCampaign(ctxA, campId, 'Festive Loyalty Q2')) as any;
  assert(Boolean(dup?.id && dup.id !== campId && dup.status === 'DRAFT' && dup.name === 'Festive Loyalty Q2'),
    'Duplicate campaign creates a clean DRAFT copy with custom name');

  // Pause cancels future PENDING sends while preserving SENT/DELIVERED
  const pauseRes = await campaignLifecycleService.pauseCampaign(ctxA, campId);
  assert(pauseRes.cancelledScheduledMessages === 1, 'Pausing campaign cancels 1 pending future message');
  const pendingRowAfterPause = db.prepare(`SELECT status FROM comm_outbox_messages WHERE id = ?`).get(pendingMsgId) as any;
  const sentRowAfterPause = db.prepare(`SELECT status FROM comm_outbox_messages WHERE id = ?`).get(sentMsgId) as any;
  assert(pendingRowAfterPause?.status === 'CANCELLED' && sentRowAfterPause?.status === 'SENT',
    'Pausing cancels PENDING outbox item while preserving SENT history');

  // Resume restores paused campaign back to ACTIVE
  const resumed = (await campaignLifecycleService.resumeCampaign(ctxA, campId)) as any;
  assert(resumed?.status === 'ACTIVE', 'Resuming paused campaign restores ACTIVE status');

  // Invalid transition guardrail: COMPLETED campaign cannot be resumed
  db.prepare(`UPDATE campaign_studio_campaigns SET status = 'COMPLETED' WHERE id = ?`).run(dup.id);
  let completedResumeBlocked = false;
  try {
    await campaignLifecycleService.resumeCampaign(ctxA, dup.id);
  } catch (err: any) {
    completedResumeBlocked = err?.code === 'INVALID_CAMPAIGN_TRANSITION';
  }
  assert(completedResumeBlocked, 'Guardrail: COMPLETED campaign cannot be resumed (INVALID_CAMPAIGN_TRANSITION)');

  // Archive & Restore (restores safely to DRAFT)
  await campaignLifecycleService.archiveCampaign(ctxA, campId);
  const afterArchiveDefault = await campaignLifecycleService.listManagedCampaigns(ctxA);
  assert(!afterArchiveDefault.some(c => c.id === campId), 'Archived campaign is hidden from default active list');
  const afterArchiveIncluded = await campaignLifecycleService.listManagedCampaigns(ctxA, { includeArchived: true });
  assert(afterArchiveIncluded.some(c => c.id === campId && c.status === 'ARCHIVED'), 'Archived campaign appears when includeArchived = true');
  const restoredFromArchive = (await campaignLifecycleService.restoreCampaign(ctxA, campId)) as any;
  assert(restoredFromArchive?.status === 'DRAFT', 'Restoring archived campaign safely returns it to DRAFT');

  // 10. Safe Campaign Deletion — Cancels future scheduled sends, preserves sent messages, customers, consents & audit log
  const pendingMsgId2 = `out_p7_pend2_${crypto.randomUUID().slice(0, 6)}`;
  db.prepare(
    `INSERT INTO comm_outbox_messages (
       id, organization_id, customer_id, channel, provider_name, recipient_address,
       body_text, payload_json, idempotency_key, status, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, 'EMAIL', 'smtp', 'ananya@example.com', 'Future scheduled send', ?, ?, 'PENDING', ?, ?, ?)`
  ).run(pendingMsgId2, orgA, cust1, payload, `idem_${pendingMsgId2}`, userA, now, now);

  const delRes = await campaignLifecycleService.safeDeleteCampaign(ctxA, campId, 'No longer needed');
  assert(delRes.deleted === true && delRes.cancelledScheduledMessages === 1 && delRes.preservedHistory === true,
    'Safe campaign deletion cancels future scheduled sends and flags preserved history');

  const afterDelDefault = await campaignLifecycleService.listManagedCampaigns(ctxA);
  assert(!afterDelDefault.some(c => c.id === campId), 'Deleted campaign disappears immediately from default campaign list');
  const afterDelIncluded = await campaignLifecycleService.listManagedCampaigns(ctxA, { includeDeleted: true });
  assert(afterDelIncluded.some(c => c.id === campId && c.status === 'DELETED'), 'Deleted campaign remains inspectable for recovery when includeDeleted = true');

  const p2AfterDel = db.prepare(`SELECT status FROM comm_outbox_messages WHERE id = ?`).get(pendingMsgId2) as any;
  const sentAfterDel = db.prepare(`SELECT status FROM comm_outbox_messages WHERE id = ?`).get(sentMsgId) as any;
  const delivAfterDel = db.prepare(`SELECT status FROM comm_outbox_messages WHERE id = ?`).get(deliveredMsgId) as any;
  const custStillThere = db.prepare(`SELECT id FROM customers WHERE id = ?`).get(cust1) as any;
  const consentStillThere = db.prepare(`SELECT id FROM customer_comm_consents WHERE id = ?`).get(consentId) as any;
  const deleteAudit = db
    .prepare(`SELECT action FROM audit_logs WHERE entity_id = ? AND action = 'CAMPAIGN_SAFE_DELETED'`)
    .get(campId) as any;

  assert(p2AfterDel?.status === 'CANCELLED', 'Safe delete cancelled the future PENDING message');
  assert(sentAfterDel?.status === 'SENT' && delivAfterDel?.status === 'DELIVERED', 'Safe delete preserved already SENT and DELIVERED message history');
  assert(Boolean(custStillThere?.id), 'Safe delete preserved customer records');
  assert(Boolean(consentStillThere?.id), 'Safe delete preserved customer consent records');
  assert(deleteAudit?.action === 'CAMPAIGN_SAFE_DELETED', 'Safe delete recorded an immutable audit log entry');

  // Recover soft-deleted campaign safely back to DRAFT
  const recovered = (await campaignLifecycleService.restoreCampaign(ctxA, campId)) as any;
  assert(recovered?.status === 'DRAFT' && !recovered.deleted_at, 'Soft-deleted campaign can be safely restored to DRAFT');

  // 11. Cross-Tenant Campaign Isolation — Org B cannot view, duplicate, pause, archive, or delete Org A's campaign
  const orgBList = await campaignLifecycleService.listManagedCampaigns(ctxB, { includeArchived: true, includeDeleted: true });
  assert(!orgBList.some(c => c.id === campId), 'Org B cannot list Org A campaigns');

  let crossDeleteBlocked = false;
  try {
    await campaignLifecycleService.safeDeleteCampaign(ctxB, campId);
  } catch (err: any) {
    crossDeleteBlocked = err?.statusCode === 404;
  }
  assert(crossDeleteBlocked, 'Org B is blocked (404) from deleting Org A campaign');

  let crossPerfBlocked = false;
  try {
    await campaignLifecycleService.getCampaignPerformance(ctxB, campId);
  } catch (err: any) {
    crossPerfBlocked = err?.statusCode === 404;
  }
  assert(crossPerfBlocked, 'Org B is blocked (404) from viewing Org A campaign performance');
}
