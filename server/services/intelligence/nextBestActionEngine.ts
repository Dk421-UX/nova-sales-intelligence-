import { campaignStudioRepository } from '../../repositories/campaignStudioRepository.ts';
import { executionRepository } from '../../repositories/executionRepository.ts';
import { intelligenceRepository } from '../../repositories/intelligenceRepository.ts';
import { qualityRepository } from '../../repositories/qualityRepository.ts';
import { retentionRepository } from '../../repositories/retentionRepository.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { OrganizationRecommendationPolicy, DEFAULT_RECOMMENDATION_POLICY } from '../aiBi/providerLayer.ts';
import { hasRequiredPermissions } from '../aiBi/unifiedTools.ts';
import { PermissionKey } from '../tenant/types.ts';

export type NextBestActionCategory =
  | 'FOLLOW_UP'
  | 'RECORD_CONFLICT'
  | 'INCOMPLETE_PROFILE'
  | 'PROPERTY_MATCH'
  | 'CAMPAIGN_CONSENT'
  | 'FAILED_COMMUNICATION';

export interface NextBestActionSourceRecord {
  sourceType: 'CUSTOMER' | 'FOLLOWUP' | 'CONFLICT' | 'QUALITY' | 'PROPERTY' | 'MATCH_RUN' | 'CAMPAIGN' | 'EXECUTION';
  sourceId: string;
  label: string;
}

export interface NextBestActionRecommendation {
  id: string;
  category: NextBestActionCategory;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  recommendation: string;
  reason: string;
  supportingEvidence: string[];
  sourceRecords: NextBestActionSourceRecord[];
  evidenceQuality: 'HIGH_VERIFIED' | 'MODERATE_PARTIAL' | 'LOW_LIMITED';
  requiredPermission: PermissionKey;
  suggestedNextStep: string;
  requiresHumanApproval: true;
  generatedAt: string;
}

/**
 * Evidence-backed, deterministic Next Best Action Engine.
 * Strictly read-only: recommendations never trigger consequential actions automatically.
 * Never claims purchase prediction; every item is grounded in verified tenant records.
 */
export async function generateNextBestActions(
  ctx: ScopeContext,
  policyInput?: Partial<OrganizationRecommendationPolicy>
): Promise<{
  generatedAt: string;
  policyEnabled: boolean;
  totalRecommendations: number;
  recommendations: NextBestActionRecommendation[];
  humanApprovalNotice: string;
}> {
  assertStaffContext(ctx);
  const generatedAt = new Date().toISOString();
  const policy: OrganizationRecommendationPolicy = {
    ...DEFAULT_RECOMMENDATION_POLICY,
    ...(policyInput || {}),
  };

  if (!policy.enabled) {
    return {
      generatedAt,
      policyEnabled: false,
      totalRecommendations: 0,
      recommendations: [],
      humanApprovalNotice: 'Next Best Action recommendations are disabled in Organization Intelligence Configuration.',
    };
  }

  const recommendations: NextBestActionRecommendation[] = [];
  const canProjects = hasRequiredPermissions(ctx, ['org:read', 'projects:read']).allowed;
  const canProperties = hasRequiredPermissions(ctx, ['org:read', 'projects:read', 'properties:read']).allowed;

  // 1. Pending / overdue follow-ups
  if (policy.includeFollowups && canProjects) {
    const pending = await retentionRepository.listFollowups(ctx, { status: 'PENDING', limit: 25 });
    const overdue = pending.filter((f: any) => {
      const due = f.due_at || f.due_date;
      return due && String(due) < generatedAt;
    });
    if (overdue.length > 0) {
      recommendations.push({
        id: `nba_overdue_followups_${overdue.length}`,
        category: 'FOLLOW_UP',
        priority: 'HIGH',
        recommendation: `Follow up with ${overdue.length} customer(s) who have overdue scheduled callbacks.`,
        reason: `${overdue.length} pending follow-up record(s) have passed their scheduled due date without completion.`,
        supportingEvidence: overdue
          .slice(0, 4)
          .map(
            (f: any) =>
              `${f.customer_name || f.customer_id}: "${f.title || f.followup_type || 'Follow-up'}" due ${String(f.due_at || f.due_date).slice(0, 10)}`
          ),
        sourceRecords: overdue.slice(0, 5).map((f: any) => ({
          sourceType: 'FOLLOWUP',
          sourceId: f.id,
          label: `${f.customer_name || f.customer_id} — ${f.title || 'Overdue Follow-up'}`,
        })),
        evidenceQuality: 'HIGH_VERIFIED',
        requiredPermission: 'projects:write',
        suggestedNextStep: 'Open Customer Insights → Follow-ups to review and complete or reschedule overdue callbacks.',
        requiresHumanApproval: true,
        generatedAt,
      });
    } else if (pending.length > 0) {
      recommendations.push({
        id: `nba_pending_followups_${pending.length}`,
        category: 'FOLLOW_UP',
        priority: 'MEDIUM',
        recommendation: `Review ${pending.length} upcoming customer follow-up(s).`,
        reason: `${pending.length} open follow-up task(s) are currently scheduled for active customers.`,
        supportingEvidence: pending
          .slice(0, 3)
          .map((f: any) => `${f.customer_name || f.customer_id}: "${f.title || 'Follow-up'}"`),
        sourceRecords: pending.slice(0, 4).map((f: any) => ({
          sourceType: 'FOLLOWUP',
          sourceId: f.id,
          label: `${f.customer_name || f.customer_id} — Pending Follow-up`,
        })),
        evidenceQuality: 'HIGH_VERIFIED',
        requiredPermission: 'projects:write',
        suggestedNextStep: 'Open Customer Insights → Follow-ups to coordinate scheduled outreach.',
        requiresHumanApproval: true,
        generatedAt,
      });
    }
  }

  // 2. Conflicting & incomplete customer records
  if (policy.includeDataQuality && canProjects) {
    const qOv = await qualityRepository.getQualityOverview(ctx);
    if (qOv.conflictingInformation > 0 || qOv.potentialDuplicates > 0) {
      recommendations.push({
        id: `nba_record_conflicts_${qOv.conflictingInformation}_${qOv.potentialDuplicates}`,
        category: 'RECORD_CONFLICT',
        priority: 'HIGH',
        recommendation: `Review ${qOv.conflictingInformation} open field conflict(s) and ${qOv.potentialDuplicates} potential duplicate pair(s).`,
        reason: 'Unresolved duplicate profiles and conflicting contact/attribute values reduce trust across matching and campaigns.',
        supportingEvidence: [
          `${qOv.conflictingInformation} open field conflict(s) awaiting manual resolution.`,
          `${qOv.potentialDuplicates} candidate duplicate pair(s) flagged by deterministic entity resolution.`,
          `Average record quality score across ${qOv.totalRecordsAssessed} assessed record(s): ${qOv.averageQualityScore}%.`,
        ],
        sourceRecords: [
          {
            sourceType: 'QUALITY',
            sourceId: ctx.organizationId,
            label: `Record Quality Queue (${qOv.pendingReviews} pending review(s))`,
          },
        ],
        evidenceQuality: 'HIGH_VERIFIED',
        requiredPermission: 'properties:write',
        suggestedNextStep: 'Open Record Quality to inspect source evidence and approve or dismiss merges/conflict resolutions.',
        requiresHumanApproval: true,
        generatedAt,
      });
    }

    if (qOv.invalidOrSuspiciousRecords > 0) {
      recommendations.push({
        id: `nba_incomplete_profiles_${qOv.invalidOrSuspiciousRecords}`,
        category: 'INCOMPLETE_PROFILE',
        priority: 'MEDIUM',
        recommendation: `Investigate ${qOv.invalidOrSuspiciousRecords} incomplete or invalid customer record issue(s).`,
        reason: 'Missing or invalid contact/profile attributes prevent reliable outreach and accurate preference matching.',
        supportingEvidence: [
          `${qOv.invalidOrSuspiciousRecords} open data-quality issue(s) recorded in data_quality_issues.`,
          `Assessed records: ${qOv.totalRecordsAssessed}.`,
        ],
        sourceRecords: [
          {
            sourceType: 'QUALITY',
            sourceId: ctx.organizationId,
            label: `Incomplete / Invalid Issues (${qOv.invalidOrSuspiciousRecords})`,
          },
        ],
        evidenceQuality: 'MODERATE_PARTIAL',
        requiredPermission: 'properties:write',
        suggestedNextStep: 'Open Record Quality or Customer Directory to verify and update incomplete customer attributes.',
        requiresHumanApproval: true,
        generatedAt,
      });
    }
  }

  // 3. Property matching opportunities (from verified matching runs & available inventory)
  if (policy.includePropertyMatches && canProperties) {
    const [matchingRuns, intelOv] = await Promise.all([
      intelligenceRepository.listMatchingRuns(ctx, { limit: 15 }),
      intelligenceRepository.getIntelligenceOverview(ctx),
    ]);
    const positiveRuns = matchingRuns.filter((r: any) => Number(r.matched_count || 0) > 0);
    if (positiveRuns.length > 0 && intelOv.inventoryOverview.availableInventory > 0) {
      recommendations.push({
        id: `nba_property_matches_${positiveRuns.length}`,
        category: 'PROPERTY_MATCH',
        priority: 'MEDIUM',
        recommendation: `Review ${positiveRuns.length} recent customer-to-property matching run(s) with available inventory matches.`,
        reason: 'Verified matching runs identified available properties aligning with recorded customer preferences (ranking aid only, not a purchase prediction).',
        supportingEvidence: positiveRuns
          .slice(0, 3)
          .map(
            (r: any) =>
              `Run ${r.id}: ${r.matched_count} available match(es) out of ${r.candidate_count} evaluated (${r.algorithm_version}).`
          ),
        sourceRecords: positiveRuns.slice(0, 4).map((r: any) => ({
          sourceType: 'MATCH_RUN',
          sourceId: r.id,
          label: `Matching Run ${r.id} (${r.matched_count} matches)`,
        })),
        evidenceQuality: 'HIGH_VERIFIED',
        requiredPermission: 'properties:read',
        suggestedNextStep: 'Open Business Intelligence → Plot Matching to inspect score breakdowns and discuss options with customers.',
        requiresHumanApproval: true,
        generatedAt,
      });
    }
  }

  // 4. Campaign audiences with insufficient consent coverage
  if (policy.includeCampaignConsent && canProjects) {
    const campaigns = await campaignStudioRepository.listCampaigns(ctx, { limit: 25 });
    const lowConsentCampaigns = campaigns.filter((c: any) => {
      const vs = c.validation_summary || {};
      const status = String(c.status || '');
      return (
        status !== 'ARCHIVED' &&
        (vs.eligibleCount === 0 ||
          (typeof vs.totalMatchedCrm === 'number' &&
            vs.totalMatchedCrm > 0 &&
            typeof vs.eligibleCount === 'number' &&
            vs.eligibleCount / vs.totalMatchedCrm < 0.5))
      );
    });
    if (lowConsentCampaigns.length > 0) {
      recommendations.push({
        id: `nba_campaign_consent_${lowConsentCampaigns.length}`,
        category: 'CAMPAIGN_CONSENT',
        priority: 'MEDIUM',
        recommendation: `Review ${lowConsentCampaigns.length} campaign(s) with low or zero verified consent coverage.`,
        reason: 'Campaign audiences cannot dispatch to contacts without explicit channel opt-in.',
        supportingEvidence: lowConsentCampaigns
          .slice(0, 3)
          .map((c: any) => `Campaign "${c.name}" (${c.status}) — verify audience snapshot consent coverage before approval.`),
        sourceRecords: lowConsentCampaigns.slice(0, 4).map((c: any) => ({
          sourceType: 'CAMPAIGN',
          sourceId: c.id,
          label: `Campaign: ${c.name} (${c.status})`,
        })),
        evidenceQuality: 'MODERATE_PARTIAL',
        requiredPermission: 'projects:write',
        suggestedNextStep: 'Open Communications → Campaign Studio to inspect excluded contacts and collect documented consent.',
        requiresHumanApproval: true,
        generatedAt,
      });
    }
  }

  // 5. Failed, dead-letter, or UNKNOWN communications
  if (policy.includeFailedComms) {
    const execAnalytics = await executionRepository.getExecutionAnalytics(ctx);
    const em = execAnalytics.metrics;
    const problemCount = em.failedMessages + em.deadLetterMessages + em.unknownReconciliationMessages;
    if (problemCount > 0) {
      recommendations.push({
        id: `nba_failed_comms_${problemCount}`,
        category: 'FAILED_COMMUNICATION',
        priority: em.unknownReconciliationMessages > 0 || em.deadLetterMessages > 0 ? 'HIGH' : 'MEDIUM',
        recommendation: `Investigate ${problemCount} failed, dead-letter, or unknown-outcome communication message(s).`,
        reason: 'Delivery failures and UNKNOWN outcomes require explicit operator inspection or reconciliation to prevent missed or duplicate outreach.',
        supportingEvidence: [
          `Failed permanent: ${em.failedMessages}`,
          `Dead-letter queue: ${em.deadLetterMessages}`,
          `UNKNOWN awaiting reconciliation: ${em.unknownReconciliationMessages}`,
        ],
        sourceRecords: [
          {
            sourceType: 'EXECUTION',
            sourceId: ctx.organizationId,
            label: `Execution Queue Health (${em.deadLetterMessages} DLQ, ${em.unknownReconciliationMessages} UNKNOWN)`,
          },
        ],
        evidenceQuality: 'HIGH_VERIFIED',
        requiredPermission: 'org:manage',
        suggestedNextStep: 'Open Communications → Execution Engine to inspect error codes, retry dead-letter items, or reconcile UNKNOWN messages.',
        requiresHumanApproval: true,
        generatedAt,
      });
    }
  }

  const priorityRank: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  recommendations.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority]);
  const capped = recommendations.slice(0, Math.max(1, Math.min(50, policy.maxRecommendations || 15)));

  return {
    generatedAt,
    policyEnabled: true,
    totalRecommendations: capped.length,
    recommendations: capped,
    humanApprovalNotice:
      'All recommendations are advisory only and grounded in verified organization records. Human review and approval are required before taking any action.',
  };
}
