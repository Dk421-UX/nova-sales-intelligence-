import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { campaignStudioRepository } from '../../repositories/campaignStudioRepository.ts';
import { communicationRepository } from '../../repositories/communicationRepository.ts';
import { customerRepository } from '../../repositories/customerRepository.ts';
import { dataIntelligenceRepository } from '../../repositories/dataIntelligenceRepository.ts';
import { executionRepository } from '../../repositories/executionRepository.ts';
import { intelligenceRepository } from '../../repositories/intelligenceRepository.ts';
import { qualityRepository } from '../../repositories/qualityRepository.ts';
import { retentionRepository } from '../../repositories/retentionRepository.ts';
import { runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { PermissionKey } from '../tenant/types.ts';

export type UnifiedAiToolName =
  | 'customers_and_lifecycle_summary'
  | 'outstanding_followups_summary'
  | 'segments_campaign_eligibility'
  | 'inventory_and_recent_changes'
  | 'communication_execution_performance'
  | 'data_intelligence_and_quality'
  | 'opportunities_summary'
  | 'notification_enabled_customers'
  | 'customer_relationship_activity_summary'
  | 'prepare_business_update_draft';

export interface ToolEvidenceRef {
  sourceType:
    | 'CUSTOMER'
    | 'PROJECT'
    | 'PROPERTY'
    | 'OPPORTUNITY'
    | 'SEGMENT'
    | 'FOLLOWUP'
    | 'DATA_QUALITY'
    | 'DOCUMENT'
    | 'ANALYTICS'
    | 'CAMPAIGN'
    | 'EXECUTION';
  sourceId: string;
  label: string;
  timestamp?: string | null;
  organizationScoped: true;
}

export interface UnifiedToolResult {
  toolName: UnifiedAiToolName;
  executed: boolean;
  permissionDenied?: boolean;
  missingPermission?: PermissionKey;
  hasData: boolean;
  summaryLines: string[];
  calculationNote: string;
  evidenceReferences: ToolEvidenceRef[];
  limitations: string[];
  suggestedNextAction?: string | null;
}

export interface UnifiedToolDefinition {
  name: UnifiedAiToolName;
  moduleKey:
    | 'customerIntelligence'
    | 'realEstateIntelligence'
    | 'campaignStudio'
    | 'communicationExecution'
    | 'dataIntelligence';
  requiredPermissions: readonly PermissionKey[];
  description: string;
}

export const UNIFIED_AI_TOOL_REGISTRY: Record<UnifiedAiToolName, UnifiedToolDefinition> = {
  customers_and_lifecycle_summary: {
    name: 'customers_and_lifecycle_summary',
    moduleKey: 'customerIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Active, repeat, inactive, and no-recent-interaction customer counts and lifecycle distribution.',
  },
  outstanding_followups_summary: {
    name: 'outstanding_followups_summary',
    moduleKey: 'customerIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Pending and overdue customer follow-ups with due dates and priority.',
  },
  segments_campaign_eligibility: {
    name: 'segments_campaign_eligibility',
    moduleKey: 'campaignStudio',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Saved customer segments, consent coverage, and campaign eligibility readiness.',
  },
  inventory_and_recent_changes: {
    name: 'inventory_and_recent_changes',
    moduleKey: 'realEstateIntelligence',
    requiredPermissions: ['org:read', 'projects:read', 'properties:read'],
    description: 'Organization projects, available/booked/sold inventory counts, and recent inventory status/price changes.',
  },
  communication_execution_performance: {
    name: 'communication_execution_performance',
    moduleKey: 'communicationExecution',
    requiredPermissions: ['org:read'],
    description: 'Campaign performance, queued/delivered/failed/unknown message delivery counts, replies, and suppressions.',
  },
  data_intelligence_and_quality: {
    name: 'data_intelligence_and_quality',
    moduleKey: 'dataIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Connected data sources, cataloged rows, schema drift alerts, duplicates, open conflicts, and quality scores.',
  },
  opportunities_summary: {
    name: 'opportunities_summary',
    moduleKey: 'realEstateIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Open business opportunities ranked by priority with supporting explanations.',
  },
  notification_enabled_customers: {
    name: 'notification_enabled_customers',
    moduleKey: 'communicationExecution',
    requiredPermissions: ['org:read'],
    description: 'Customers with active browser push notification subscriptions.',
  },
  customer_relationship_activity_summary: {
    name: 'customer_relationship_activity_summary',
    moduleKey: 'customerIntelligence',
    requiredPermissions: ['org:read'],
    description: 'Specific customer personal space status, latest published update, and recorded interactions.',
  },
  prepare_business_update_draft: {
    name: 'prepare_business_update_draft',
    moduleKey: 'campaignStudio',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Prepares a draft business update and audience review preview without publishing automatically.',
  },
};

export function hasRequiredPermissions(
  ctx: ScopeContext,
  required: readonly PermissionKey[]
): { allowed: boolean; missing?: PermissionKey } {
  if (ctx.source !== 'staff') return { allowed: true };
  const perms = new Set(ctx.permissions || []);
  for (const p of required) {
    if (!perms.has(p)) {
      return { allowed: false, missing: p };
    }
  }
  return { allowed: true };
}

/**
 * Multi-step intent planner selecting up to 4 allowlisted domain tools
 * for cross-module business intelligence questions.
 */
export function detectCrossModuleTools(question: string): UnifiedAiToolName[] {
  const q = question.toLowerCase();
  const selected: UnifiedAiToolName[] = [];
  const pushUnique = (t: UnifiedAiToolName) => {
    if (!selected.includes(t)) selected.push(t);
  };

  if (/\b(enabled\s+(?:browser\s+)?notifications?|push\s+subscriptions?|subscribed\s+to\s+notifications?|who\s+has\s+notifications?\s+on)\b/i.test(q)) {
    pushUnique('notification_enabled_customers');
  }
  if (/\b(prepare|draft|compose|create)\s+(?:an?\s+)?(?:project\s+|customer\s+)?update\b/i.test(q)) {
    pushUnique('prepare_business_update_draft');
  }
  if (/\b(what\s+happened\s+with|status\s+of|latest\s+update\s+for|personal\s+space\s+(?:for|of))\b/i.test(q)) {
    pushUnique('customer_relationship_activity_summary');
  }
  if (/\b(follow-?up\w*|callback\w*|overdue|pending\s+call\w*|outstanding\s+follow)/i.test(q)) {
    pushUnique('outstanding_followups_summary');
  }
  if (
    /\b(segment\w*|eligible\s+for\s+(a\s+)?campaign|campaign\s+eligib\w*|audience\s+eligib\w*|consent\s+coverage)\b/i.test(q)
  ) {
    pushUnique('segments_campaign_eligibility');
  }
  if (
    /\b(message\w*|deliver\w*|execution\w*|campaign\w*\s+perform\w*|best\s+campaign|whatsapp|email\s+deliver|sms|telegram|dead[- ]?letter|suppres\w*|opt-?out\w*|repl(?:y|ies)|communicat\w*)\b/i.test(
      q
    )
  ) {
    pushUnique('communication_execution_performance');
  }
  if (
    /\b(data[- ]?quality|duplicate\w*|conflict\w*|schema\s+drift|missing\s+value\w*|incomplete\s+record\w*|source\w*\s+connected|catalog\w*|import\s+histor\w*|data\s+gap\w*)\b/i.test(
      q
    )
  ) {
    pushUnique('data_intelligence_and_quality');
  }
  if (
    /\b(inventory\s+change\w*|changed\s+in\s+(our\s+)?inventory|status\s+history|recent\w*\s+(inventory|price|property)\s+change|inventory|project\w*|plot\w*|apartment\w*|unit\w*|propert(?:y|ies)|available|booked|sold)\b/i.test(
      q
    )
  ) {
    pushUnique('inventory_and_recent_changes');
  }
  if (
    /\b(active\s+customer\w*|inactive|not\s+interacted|no\s+recent\s+interaction|interested\s+in|customer\w*|buyer\w*|client\w*|lifecycle|repeat|retention|purchase\w*|revenue)\b/i.test(
      q
    )
  ) {
    pushUnique('customers_and_lifecycle_summary');
  }
  if (/\b(opportunit\w*|next\s+best\s+action|next\s+action|upsell|cross-sell|recommend\w*\s+action)\b/i.test(q)) {
    pushUnique('opportunities_summary');
  }

  return selected.slice(0, 4);
}

export async function executeUnifiedAiTool(
  ctx: ScopeContext,
  toolName: UnifiedAiToolName,
  options?: { question?: string; customerId?: string | null; projectId?: string | null }
): Promise<UnifiedToolResult> {
  const def = UNIFIED_AI_TOOL_REGISTRY[toolName];
  const permCheck = hasRequiredPermissions(ctx, def.requiredPermissions);
  if (!permCheck.allowed) {
    return {
      toolName,
      executed: false,
      permissionDenied: true,
      missingPermission: permCheck.missing,
      hasData: false,
      summaryLines: [],
      calculationNote: `Skipped ${toolName}: caller lacks required permission '${permCheck.missing}'.`,
      evidenceReferences: [],
      limitations: [
        `Permission '${permCheck.missing}' is required to inspect ${def.description.toLowerCase()}`,
      ],
    };
  }

  switch (toolName) {
    case 'customers_and_lifecycle_summary': {
      const [analytics, retDash, snapshots, authoritativeCount] = await Promise.all([
        customerRepository.getWorkspaceAnalytics(ctx),
        retentionRepository.getRetentionDashboard(ctx),
        retentionRepository.loadCustomerSnapshots(ctx),
        customerRepository.countCustomers(ctx),
      ]);
      const m = retDash.metrics;
      const totalCust = Math.max(m.totalCustomers, authoritativeCount, Number(analytics.total_customers || 0));
      if (totalCust === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: ['No customer records have been added to your workspace yet.'],
          calculationNote: 'We checked your customer directory and found 0 customers.',
          evidenceReferences: [],
          limitations: ['Add or import customer records in Customers or Data to view customer insights.'],
          suggestedNextAction: 'Import customer data in the Data workspace.',
        };
      }

      const nowMs = Date.now();
      const noRecorded = snapshots.filter(s => !s.lastInteractionAt && s.purchases.length === 0 && s.enquiries.length === 0 && s.activities.length === 0);
      const noRecent = snapshots.filter(s => {
        const ts = s.lastInteractionAt || s.activities[0]?.occurredAt || s.purchases[0]?.purchaseDate || s.enquiries[0]?.createdAt || null;
        if (!ts) return false;
        const days = Math.floor((nowMs - new Date(ts).getTime()) / 86_400_000);
        return Number.isFinite(days) && days >= 30;
      });

      const projectInterestMap = new Map<string, Set<string>>();
      for (const s of snapshots) {
        for (const p of s.purchases) {
          if (p.projectName) {
            const set = projectInterestMap.get(p.projectName) || new Set<string>();
            set.add(s.customerName);
            projectInterestMap.set(p.projectName, set);
          }
        }
        for (const e of s.enquiries) {
          if (e.projectName) {
            const set = projectInterestMap.get(e.projectName) || new Set<string>();
            set.add(s.customerName);
            projectInterestMap.set(e.projectName, set);
          }
        }
      }
      const interestLines = Array.from(projectInterestMap.entries())
        .sort((a, b) => b[1].size - a[1].size)
        .slice(0, 4)
        .map(([proj, names]) => `${proj} (${names.size} customer${names.size === 1 ? '' : 's'}: ${Array.from(names).slice(0, 3).join(', ')})`);

      const summaryLines = [
        `Customer Summary: ${totalCust} total customer(s) — ${m.activeCustomers} active, ${m.repeatCustomers} repeat buyer(s), ${m.inactiveCustomers} inactive. Recorded purchases: ${analytics.total_purchases} (recorded value: ₹${Number(analytics.total_purchase_value || 0).toLocaleString()}).`,
        `Interaction Recency: ${noRecent.length} customer(s) have had no interaction in the past 30 days, and ${noRecorded.length} customer(s) have no recorded interaction history yet.`,
        ...(interestLines.length > 0 ? [`Project & Product Interest: ${interestLines.join('; ')}.`] : []),
      ];
      const refs: ToolEvidenceRef[] = [
        {
          sourceType: 'ANALYTICS',
          sourceId: ctx.organizationId,
          label: `Customer Summary (${totalCust} customers, ${m.activeCustomers} active)`,
          organizationScoped: true,
        },
      ];
      for (const s of noRecent.slice(0, 3)) {
        const ts = s.lastInteractionAt || s.purchases[0]?.purchaseDate || s.enquiries[0]?.createdAt || null;
        refs.push({
          sourceType: 'CUSTOMER',
          sourceId: s.id,
          label: `${s.customerName} (Last interaction: ${ts || 'unknown'})`,
          timestamp: ts,
          organizationScoped: true,
        });
      }
      const limitations: string[] = [];
      if (noRecorded.length > 0) {
        limitations.push(
          `${noRecorded.length} customer(s) have no recorded interactions yet; absence of logs does not prove confirmed inactivity.`
        );
      }
      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines,
        calculationNote: `Aggregated ${m.totalCustomers} customers, ${analytics.total_purchases} purchases, and ${snapshots.length} retention snapshots.`,
        evidenceReferences: refs,
        limitations,
        suggestedNextAction:
          noRecent.length > 0
            ? 'Review customers with no recent interaction in Customer Insights.'
            : 'Explore customer lifecycle stages in Customer Insights.',
      };
    }

    case 'outstanding_followups_summary': {
      const [pending, retDash] = await Promise.all([
        retentionRepository.listFollowups(ctx, { status: 'PENDING', limit: 50 }),
        retentionRepository.getRetentionDashboard(ctx),
      ]);
      const nowIso = new Date().toISOString();
      const overdue = pending.filter((f: any) => {
        const due = f.due_at || f.due_date;
        return due && String(due) < nowIso;
      });

      if (pending.length === 0) {
        return {
          toolName,
          executed: true,
          hasData: retDash.metrics.totalCustomers > 0,
          summaryLines: ['There are currently 0 pending or overdue customer follow-ups recorded in this workspace.'],
          calculationNote: 'Queried organization-scoped customer_followups with status = PENDING (0 rows).',
          evidenceReferences: [
            {
              sourceType: 'FOLLOWUP',
              sourceId: ctx.organizationId,
              label: 'Customer Follow-ups (0 pending)',
              organizationScoped: true,
            },
          ],
          limitations: [],
          suggestedNextAction: 'Schedule follow-ups from Customer Insights or Customer Directory when outreach is needed.',
        };
      }

      const lines = [
        `Outstanding Follow-ups: ${pending.length} pending follow-up(s), of which ${overdue.length} are overdue.`,
      ];
      const refs: ToolEvidenceRef[] = [];
      for (const f of pending.slice(0, 5)) {
        const dueVal = f.due_at || f.due_date || null;
        const isOv = Boolean(dueVal && String(dueVal) < nowIso);
        lines.push(
          `• ${f.customer_name || f.customer_id}: ${f.title || f.followup_type || 'Follow-up'} (${f.category || f.priority || 'General'}, due ${dueVal ? String(dueVal).slice(0, 10) : 'not scheduled'}${isOv ? ' — OVERDUE' : ''})`
        );
        refs.push({
          sourceType: 'FOLLOWUP',
          sourceId: f.id,
          label: `Follow-up for ${f.customer_name || f.customer_id} (${isOv ? 'OVERDUE' : 'WAITING'})`,
          timestamp: dueVal || f.created_at || null,
          organizationScoped: true,
        });
      }
      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `We checked ${pending.length} open customer follow-ups (${overdue.length} overdue as of ${nowIso.slice(0, 10)}).`,
        evidenceReferences: refs,
        limitations: [],
        suggestedNextAction:
          overdue.length > 0
            ? 'Prioritize overdue callbacks in Customer Insights → Follow-ups.'
            : 'Review scheduled follow-ups in Customer Insights.',
      };
    }

    case 'segments_campaign_eligibility': {
      const [segments, commOv, studioOv] = await Promise.all([
        retentionRepository.listSegments(ctx),
        communicationRepository.getOverview(ctx),
        campaignStudioRepository.getStudioOverview(ctx),
      ]);

      if (segments.length === 0 && commOv.stats.opted_in_consents === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: [
            'No saved customer segments or opted-in communication consents exist yet for campaign eligibility evaluation.',
          ],
          calculationNote: 'Queried customer_segments (0) and customer_comm_consents (0 opted-in).',
          evidenceReferences: [],
          limitations: ['CRM segments do not imply marketing consent; create segments and record explicit opt-ins first.'],
          suggestedNextAction: 'Build segments in Customer Insights and record consents in Communications Centre.',
        };
      }

      const pm = studioOv.planningMetrics;
      const lines = [
        `Segment & Campaign Eligibility: ${segments.length} saved CRM segment(s); ${commOv.stats.opted_in_consents} opted-in consent record(s), ${commOv.stats.opted_out_consents} opted-out. Campaign Studio tracks ${pm.totalCampaigns} campaign(s) (${pm.approvedCount} approved, ${pm.pendingApprovalCount} pending approval).`,
      ];
      const refs: ToolEvidenceRef[] = [
        {
          sourceType: 'SEGMENT',
          sourceId: ctx.organizationId,
          label: `Segments & Consent Readiness (${segments.length} segments, ${commOv.stats.opted_in_consents} opted-in)`,
          organizationScoped: true,
        },
      ];
      for (const seg of segments.slice(0, 4)) {
        lines.push(`• Segment "${seg.name}" (${seg.logic_operator || 'AND'}): ${seg.member_count ?? 'dynamic'} matched member(s) — verify channel opt-in before launch.`);
        refs.push({
          sourceType: 'SEGMENT',
          sourceId: seg.id,
          label: `Segment: ${seg.name}`,
          timestamp: seg.updated_at || seg.created_at || null,
          organizationScoped: true,
        });
      }
      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Checked ${segments.length} saved segments, ${commOv.stats.opted_in_consents} opted-in consents, and ${pm.totalCampaigns} campaigns.`,
        evidenceReferences: refs,
        limitations: [
          'CRM segment membership is distinct from marketing eligibility; live per-channel consent and suppression checks apply before dispatch.',
        ],
        suggestedNextAction: 'Preview consent-filtered audience eligibility in Communications → Campaign Studio.',
      };
    }

    case 'inventory_and_recent_changes': {
      const [overview, recentHistory] = await Promise.all([
        intelligenceRepository.getIntelligenceOverview(ctx),
        intelligenceRepository.listRecentStatusHistory(ctx, { limit: 8 }),
      ]);
      const inv = overview.inventoryOverview;
      if (inv.totalProjects === 0 && inv.totalInventory === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: [
            `No ${overview.labels.projectLabel.toLowerCase()}s or ${overview.labels.inventoryLabel.toLowerCase()} records exist in this workspace yet.`,
          ],
          calculationNote: 'Queried active projects, properties, and inventory_status_history (0 active records).',
          evidenceReferences: [],
          limitations: ['Add or import projects and inventory records first.'],
          suggestedNextAction: 'Import inventory via Data Ingestion & Records.',
        };
      }

      const lines = [
        `${overview.labels.inventoryLabel} Summary: Across ${inv.totalProjects} ${overview.labels.projectLabel.toLowerCase()}(s), ${inv.totalInventory} ${overview.labels.unitLabel.toLowerCase()}(s) total — ${inv.availableInventory} available, ${inv.bookedInventory} booked, ${inv.soldOrRegisteredInventory} sold/registered (${inv.completenessPercent}% completeness, ${inv.conflictRecords} conflicts).`,
      ];
      if (recentHistory.length > 0) {
        lines.push(`Recent Inventory Changes (${recentHistory.length} latest recorded transitions):`);
        for (const h of recentHistory.slice(0, 4)) {
          lines.push(
            `• Unit ${h.property_number || h.property_id}: ${h.previous_status || 'N/A'} → ${h.new_status || 'N/A'}${h.new_price && h.previous_price !== h.new_price ? ` (Price ₹${Number(h.previous_price || 0).toLocaleString()} → ₹${Number(h.new_price).toLocaleString()})` : ''}${h.change_reason ? ` — ${h.change_reason}` : ''}`
          );
        }
      } else {
        lines.push('No inventory status or price history transitions have been recorded yet.');
      }

      const refs: ToolEvidenceRef[] = overview.projectSummaries.slice(0, 4).map(ps => ({
        sourceType: 'PROJECT' as const,
        sourceId: ps.projectId,
        label: `${ps.name} (${ps.availableCount}/${ps.totalInventory} available)`,
        organizationScoped: true as const,
      }));
      const limitations: string[] = [];
      if (inv.incompleteRecords > 0) {
        limitations.push(`${inv.incompleteRecords} inventory record(s) have incomplete area, facing, or price fields.`);
      }
      if (inv.conflictRecords > 0) {
        limitations.push(`${inv.conflictRecords} inventory record(s) have active availability/purchase conflicts.`);
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Aggregated ${inv.totalInventory} properties across ${inv.totalProjects} projects and ${recentHistory.length} recent inventory_status_history rows.`,
        evidenceReferences: refs,
        limitations,
        suggestedNextAction: 'Inspect project health and inventory transitions in Business Intelligence.',
      };
    }

    case 'communication_execution_performance': {
      const [execAnalytics, executions, campaigns, commOv] = await Promise.all([
        executionRepository.getExecutionAnalytics(ctx),
        executionRepository.listExecutions(ctx, { limit: 25 }),
        campaignStudioRepository.listCampaigns(ctx, { limit: 25 }),
        communicationRepository.getOverview(ctx),
      ]);
      const em = execAnalytics.metrics;
      const cs = commOv.stats;
      const totalTracked = em.totalExecutions + campaigns.length + cs.total_campaigns;

      if (totalTracked === 0 && em.queuedMessages === 0 && em.deliveredMessages === 0 && cs.total_sent === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: [
            'No campaigns or communication executions have been recorded in this company workspace yet.',
          ],
          calculationNote: 'Queried comm_executions, comm_execution_items, and comm_campaigns (0 records).',
          evidenceReferences: [],
          limitations: ['Create, approve, and execute a campaign to collect real delivery metrics.'],
          suggestedNextAction: 'Configure a provider and launch an approved campaign in Communications Centre.',
        };
      }

      const totalRepliesCombined = em.inboundReplies + cs.total_replies;
      const campaignsWithReplies = (commOv.recentCampaigns || []).filter((c: any) => Number(c.replied_count || 0) > 0);
      const lines = [
        `Communication Execution Summary: ${em.totalExecutions} execution run(s) (${em.activeExecutions} active) — ${em.deliveredMessages + cs.total_delivered} delivered, ${em.readMessages} read, ${em.submittedAcceptedMessages + cs.total_sent} sent/accepted, ${em.queuedMessages} queued/pending, ${em.failedMessages + cs.total_failed} failed, ${em.deadLetterMessages} dead-letter, and ${em.unknownReconciliationMessages} unknown-outcome message(s).`,
        `Inbound & Safety: ${totalRepliesCombined} inbound customer replie(s), ${em.optOutEvents} opt-out event(s), and ${em.activeSuppressions} active suppression(s).`,
      ];
      if (campaignsWithReplies.length > 0) {
        lines.push(
          `Campaigns with recorded replies: ${campaignsWithReplies.map((c: any) => `${c.name} (${c.replied_count} reply/replies)`).join(', ')}.`
        );
      }

      const topExecs = [...executions]
        .sort((a: any, b: any) => Number(b.delivered_count || 0) - Number(a.delivered_count || 0))
        .slice(0, 3);
      const refs: ToolEvidenceRef[] = [
        {
          sourceType: 'EXECUTION',
          sourceId: ctx.organizationId,
          label: `Execution Analytics (${em.totalExecutions} runs, ${em.deliveredMessages + cs.total_delivered} delivered, ${em.failedMessages + em.deadLetterMessages + cs.total_failed} failed/DLQ)`,
          organizationScoped: true,
        },
      ];
      for (const c of campaignsWithReplies.slice(0, 5)) {
        refs.push({
          sourceType: 'CAMPAIGN',
          sourceId: c.id,
          label: `Campaign: ${c.name} (${c.replied_count} replies, ${c.sent_count} sent)`,
          timestamp: c.updated_at || c.created_at || null,
          organizationScoped: true,
        });
      }
      if (topExecs.length > 0) {
        lines.push(
          `Top Executions by Verified Delivery: ${topExecs.map((e: any) => `${e.campaign_name || e.id} (${e.channel_type}: ${e.delivered_count ?? 0} delivered, ${e.failed_count ?? 0} failed)`).join('; ')}.`
        );
        for (const e of topExecs) {
          refs.push({
            sourceType: 'EXECUTION',
            sourceId: e.id,
            label: `Execution ${e.id} (${e.channel_type}, ${e.status})`,
            timestamp: e.updated_at || e.created_at || null,
            organizationScoped: true,
          });
        }
      }

      const limitations = [
        'Provider Accepted ≠ Delivered; Delivered ≠ Read; Read ≠ Converted. No conversion or revenue attribution is fabricated.',
      ];
      if (em.unknownReconciliationMessages > 0) {
        limitations.push(
          `${em.unknownReconciliationMessages} message(s) are in UNKNOWN state and require explicit reconciliation before any retry.`
        );
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Aggregated from comm_executions (${em.totalExecutions}), comm_execution_items, comm_inbound_messages, comm_suppressions, and comm_campaigns (${campaigns.length}).`,
        evidenceReferences: refs,
        limitations,
        suggestedNextAction:
          em.deadLetterMessages > 0 || em.unknownReconciliationMessages > 0
            ? 'Review failed, dead-letter, and UNKNOWN messages in Communications → Execution Engine.'
            : 'Monitor execution performance and inbound replies in Communications → Execution Engine.',
      };
    }

    case 'data_intelligence_and_quality': {
      const [qOv, dataObs] = await Promise.all([
        qualityRepository.getQualityOverview(ctx),
        dataIntelligenceRepository.getObservabilitySummary(ctx),
      ]);

      const hasAny =
        qOv.totalRecordsAssessed > 0 ||
        dataObs.registeredSourcesCount > 0 ||
        dataObs.catalogAssetsCount > 0;

      if (!hasAny) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: [
            'No data sources, cataloged datasets, or assessed customer records exist in this workspace yet.',
          ],
          calculationNote: 'Queried record quality overview and data intelligence catalog (0 sources/records).',
          evidenceReferences: [],
          limitations: ['Connect or upload a dataset via Data Ingestion & Records to begin quality monitoring.'],
          suggestedNextAction: 'Upload a spreadsheet in Data Ingestion & Records.',
        };
      }

      const lines = [
        `Data Quality & Intelligence: ${qOv.totalRecordsAssessed} customer record(s) assessed (avg quality score ${qOv.averageQualityScore}%) — ${qOv.potentialDuplicates} potential duplicate pair(s), ${qOv.conflictingInformation} open field conflict(s), and ${qOv.invalidOrSuspiciousRecords} invalid/incomplete record issue(s).`,
        `Data Catalog & Drift: ${dataObs.registeredSourcesCount} connected source(s), ${dataObs.catalogAssetsCount} cataloged dataset(s) (${dataObs.totalRowsCataloged} total rows), and ${dataObs.pendingDriftAlertsCount} pending schema drift alert(s).`,
      ];
      const refs: ToolEvidenceRef[] = [
        {
          sourceType: 'DATA_QUALITY',
          sourceId: ctx.organizationId,
          label: `Data Quality & Catalog (${qOv.pendingReviews} pending reviews, ${dataObs.pendingDriftAlertsCount} schema drifts)`,
          organizationScoped: true,
        },
      ];
      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Combined Record Quality (${qOv.totalRecordsAssessed} records) and Data Intelligence Hub (${dataObs.registeredSourcesCount} sources, ${dataObs.catalogAssetsCount} assets, ${dataObs.totalDriftEventsCount} drift events).`,
        evidenceReferences: refs,
        limitations:
          dataObs.averageCompletenessScore === null
            ? ['Dataset completeness score is unavailable until at least one dataset is cataloged.']
            : [],
        suggestedNextAction:
          qOv.pendingReviews > 0 || dataObs.pendingDriftAlertsCount > 0
            ? 'Review pending conflicts/duplicates in Record Quality and schema drifts in Data Intelligence.'
            : 'Data quality and catalog schemas currently have no pending alerts.',
      };
    }

    case 'opportunities_summary': {
      const opps = await intelligenceRepository.listOpportunities(ctx, { limit: 30 });
      const openOpps = opps.filter(o => o.status === 'NEW' || o.status === 'REVIEWED');
      const highOpps = openOpps.filter(o => o.priority === 'HIGH');

      if (opps.length === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: ['No business opportunities have been generated for this workspace yet.'],
          calculationNote: 'Queried business_opportunities (0 records).',
          evidenceReferences: [],
          limitations: ['Run opportunity discovery in Business Intelligence after adding customers or inventory.'],
          suggestedNextAction: 'Open Business Intelligence → Opportunity Centre and run Discover Opportunities.',
        };
      }

      const lines = [
        `Business Opportunities: ${openOpps.length} open opportunity item(s) (${highOpps.length} high priority) out of ${opps.length} total tracked.`,
      ];
      const refs: ToolEvidenceRef[] = [];
      for (const o of openOpps.slice(0, 4)) {
        lines.push(`• [${o.priority}] ${o.title}: ${o.explanation}`);
        refs.push({
          sourceType: 'OPPORTUNITY',
          sourceId: o.id,
          label: o.title,
          timestamp: o.updated_at || o.created_at,
          organizationScoped: true,
        });
      }
      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Counted ${opps.length} total opportunities (${openOpps.length} open, ${highOpps.length} high priority).`,
        evidenceReferences: refs,
        limitations: [],
        suggestedNextAction: 'Review and approve next steps in Business Intelligence → Opportunity Centre.',
      };
    }

    case 'notification_enabled_customers': {
      const rows = isPostgresEnabled()
        ? await runScopedRead(ctx, async db => {
            const res = await db.query<any>(
              `SELECT c.id, c.customer_name, c.city, COUNT(s.id)::int AS device_count, MAX(s.updated_at) AS last_updated
               FROM customers c
               JOIN customer_web_push_subscriptions s ON s.organization_id = c.organization_id AND s.customer_id = c.id
               WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED' AND s.status = 'ACTIVE'
               GROUP BY c.id, c.customer_name, c.city
               ORDER BY last_updated DESC`,
              [ctx.organizationId]
            );
            return res.rows.map(r => ({
              id: String(r.id),
              customer_name: String(r.customer_name),
              city: r.city ?? null,
              device_count: Number(r.device_count || 0),
              last_updated: String(r.last_updated),
            }));
          })
        : (getDb()
            .prepare(
              `SELECT c.id, c.customer_name, c.city, COUNT(s.id) AS device_count, MAX(s.updated_at) AS last_updated
               FROM customers c
               JOIN customer_web_push_subscriptions s ON s.organization_id = c.organization_id AND s.customer_id = c.id
               WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED' AND s.status = 'ACTIVE'
               GROUP BY c.id, c.customer_name, c.city
               ORDER BY last_updated DESC`
            )
            .all(ctx.organizationId) as Array<{ id: string; customer_name: string; city: string | null; device_count: number; last_updated: string }>);

      if (rows.length === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: ['No customers have enabled browser notifications on an active device yet.'],
          calculationNote: 'Checked active browser push subscriptions in this organization (0 customers).',
          evidenceReferences: [],
          limitations: ['Share customers’ personal spaces so they can enable browser notifications when ready.'],
          suggestedNextAction: 'Open Customer 360 and share a customer’s personal space link.',
        };
      }

      const lines = [
        `I found ${rows.length} customer(s) with active browser notification subscriptions.`,
        ...rows.slice(0, 8).map(r => `• ${r.customer_name}${r.city ? ` (${r.city})` : ''} — ${r.device_count} active device(s)`),
      ];
      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Counted ${rows.length} distinct customer(s) with ACTIVE browser push subscriptions.`,
        evidenceReferences: rows.slice(0, 8).map(r => ({
          sourceType: 'CUSTOMER',
          sourceId: r.id,
          label: `${r.customer_name} (${r.device_count} active push device)`,
          timestamp: r.last_updated,
          organizationScoped: true,
        })),
        limitations: [],
        suggestedNextAction: 'You can publish a targeted update to customers with enabled notifications from Campaigns → Updates.',
      };
    }

    case 'customer_relationship_activity_summary': {
      const q = String(options?.question || '');
      let customer: any = null;
      let space: any = null;
      let latestUpd: any = null;
      let acts: any[] = [];

      if (isPostgresEnabled()) {
        const pgData = await runScopedRead(ctx, async db => {
          let found: any = null;
          if (options?.customerId) {
            const cRes = await db.query<any>(
              `SELECT id, customer_name, city, customer_status FROM customers WHERE organization_id = $1::uuid AND id = $2`,
              [ctx.organizationId, options.customerId]
            );
            found = cRes.rows[0] || null;
          }
          if (!found && q) {
            const listRes = await db.query<any>(
              `SELECT id, customer_name, city, customer_status FROM customers WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED' LIMIT 200`,
              [ctx.organizationId]
            );
            const qLower = q.toLowerCase();
            found = listRes.rows.find(c => {
              const full = String(c.customer_name || '').toLowerCase();
              const first = full.split(/\s+/)[0];
              return (full.length >= 3 && qLower.includes(full)) || (first.length >= 3 && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(qLower));
            }) || null;
          }
          if (!found) return { found: null, space: null, latestUpd: null, acts: [] };
          const sRes = await db.query<any>(
            `SELECT id, status, last_accessed_at FROM customer_relationship_spaces WHERE organization_id = $1::uuid AND customer_id = $2`,
            [ctx.organizationId, found.id]
          );
          const uRes = await db.query<any>(
            `SELECT rendered_title, created_at, viewed_at FROM business_update_deliveries
             WHERE organization_id = $1::uuid AND customer_id = $2 AND channel = 'PERSONAL_SPACE'
             ORDER BY created_at DESC LIMIT 1`,
            [ctx.organizationId, found.id]
          );
          const aRes = await db.query<any>(
            `SELECT id, activity_type, title, occurred_at FROM customer_activities
             WHERE organization_id = $1::uuid AND customer_id = $2
             ORDER BY occurred_at DESC LIMIT 5`,
            [ctx.organizationId, found.id]
          );
          return { found, space: sRes.rows[0] || null, latestUpd: uRes.rows[0] || null, acts: aRes.rows };
        });
        customer = pgData.found;
        space = pgData.space;
        latestUpd = pgData.latestUpd;
        acts = pgData.acts;
      } else {
        const db = getDb();
        if (options?.customerId) {
          customer = db
            .prepare(`SELECT id, customer_name, city, customer_status FROM customers WHERE organization_id = ? AND id = ?`)
            .get(ctx.organizationId, options.customerId);
        }
        if (!customer && q) {
          const allCusts = db
            .prepare(`SELECT id, customer_name, city, customer_status FROM customers WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') <> 'MERGED' LIMIT 200`)
            .all(ctx.organizationId) as any[];
          const qLower = q.toLowerCase();
          customer = allCusts.find(c => {
            const full = String(c.customer_name || '').toLowerCase();
            const first = full.split(/\s+/)[0];
            return (full.length >= 3 && qLower.includes(full)) || (first.length >= 3 && new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(qLower));
          });
        }
        if (customer) {
          space = db
            .prepare(`SELECT id, status, last_accessed_at FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`)
            .get(ctx.organizationId, customer.id) as any;
          latestUpd = db
            .prepare(
              `SELECT rendered_title, created_at, viewed_at FROM business_update_deliveries
               WHERE organization_id = ? AND customer_id = ? AND channel = 'PERSONAL_SPACE'
               ORDER BY created_at DESC LIMIT 1`
            )
            .get(ctx.organizationId, customer.id) as any;
          acts = db
            .prepare(
              `SELECT id, activity_type, title, occurred_at FROM customer_activities
               WHERE organization_id = ? AND customer_id = ?
               ORDER BY occurred_at DESC LIMIT 5`
            )
            .all(ctx.organizationId, customer.id) as any[];
        }
      }

      if (!customer) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: ['I could not match a specific customer name in your workspace for that question.'],
          calculationNote: 'Searched active workspace customers by name.',
          evidenceReferences: [],
          limitations: ['Specify the customer’s name or select them in the Customer Context picker.'],
          suggestedNextAction: 'Select a customer in Customer Directory to inspect their complete Customer 360 profile.',
        };
      }

      const lines: string[] = [];
      const spaceText = space
        ? `Personal space for ${customer.customer_name} is ${String(space.status).toLowerCase()}${space.last_accessed_at ? ` (last visited ${String(space.last_accessed_at).slice(0, 10)})` : ''}.`
        : `${customer.customer_name} does not have an active personal space link created yet.`;
      lines.push(spaceText);
      if (latestUpd) {
        lines.push(
          `The latest recorded update ("${latestUpd.rendered_title}") was published on ${String(latestUpd.created_at).slice(0, 10)}${latestUpd.viewed_at ? ` and viewed on ${String(latestUpd.viewed_at).slice(0, 10)}` : ''}.`
        );
      } else {
        lines.push('No published updates have been shared to their personal space yet.');
      }
      if (acts.length > 0) {
        lines.push(`Recent recorded activity (${acts.length}): ${acts.slice(0, 3).map(a => `${a.title} (${String(a.occurred_at || '').slice(0, 10)})`).join('; ')}.`);
      } else {
        lines.push('There are no further recorded interactions.');
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Checked personal space, published update history, and customer activities for ${customer.customer_name}.`,
        evidenceReferences: [
          {
            sourceType: 'CUSTOMER',
            sourceId: String(customer.id),
            label: `Customer 360: ${customer.customer_name}`,
            timestamp: acts[0]?.occurred_at || latestUpd?.created_at || null,
            organizationScoped: true,
          },
        ],
        limitations: [],
        suggestedNextAction: `Open ${customer.customer_name}'s Customer 360 profile to send an update or schedule a follow-up.`,
      };
    }

    case 'prepare_business_update_draft': {
      const q = String(options?.question || '');
      let matchedProject: { id: string; name: string } | null = null;
      if (isPostgresEnabled()) {
        matchedProject = await runScopedRead(ctx, async db => {
          if (options?.projectId) {
            const pRes = await db.query<any>(
              `SELECT id, name FROM projects WHERE organization_id = $1::uuid AND id = $2`,
              [ctx.organizationId, options.projectId]
            );
            if (pRes.rows[0]) return { id: String(pRes.rows[0].id), name: String(pRes.rows[0].name) };
          }
          if (q) {
            const pList = await db.query<any>(
              `SELECT id, name FROM projects WHERE organization_id = $1::uuid LIMIT 100`,
              [ctx.organizationId]
            );
            const qLower = q.toLowerCase();
            const found = pList.rows.find(p => String(p.name || '').length >= 3 && qLower.includes(String(p.name).toLowerCase()));
            if (found) return { id: String(found.id), name: String(found.name) };
          }
          return null;
        });
      } else {
        const db = getDb();
        if (options?.projectId) {
          const pr = db.prepare(`SELECT id, name FROM projects WHERE organization_id = ? AND id = ?`).get(ctx.organizationId, options.projectId) as any;
          if (pr) matchedProject = { id: String(pr.id), name: String(pr.name) };
        }
        if (!matchedProject && q) {
          const projs = db.prepare(`SELECT id, name FROM projects WHERE organization_id = ? LIMIT 100`).all(ctx.organizationId) as any[];
          const qLower = q.toLowerCase();
          const found = projs.find(p => String(p.name || '').length >= 3 && qLower.includes(String(p.name).toLowerCase()));
          if (found) matchedProject = { id: String(found.id), name: String(found.name) };
        }
      }

      const { businessUpdateService } = await import('../connect/businessUpdateService.ts');
      const audienceRule = matchedProject ? 'PROJECT_INTEREST' : 'ALL_ELIGIBLE';
      const draftTitle = matchedProject ? `Latest Update on ${matchedProject.name}` : 'Important Update from {{company_name}}';
      const draftMessage = matchedProject
        ? `Hello {{customer_name}}, we have a fresh update regarding ${matchedProject.name}. View all details in your personal space: {{relationship_space_url}}`
        : 'Hello {{customer_name}}, we have an important update for you from {{company_name}}. Visit your personal space here: {{relationship_space_url}}';

      const preview = await businessUpdateService.previewAudienceAndContent(ctx, {
        title: draftTitle,
        message: draftMessage,
        category: matchedProject ? 'PROJECT_UPDATE' : 'ANNOUNCEMENT',
        audienceRule,
        targetProjectId: matchedProject?.id || null,
        channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
      });

      const lines = [
        `I have prepared a draft update for review${matchedProject ? ` targeting customers interested in ${matchedProject.name}` : ''}.`,
        `Audience matched: ${preview.totalMatched} customer(s) (${preview.pushEligibleCount} ready for browser push notifications, ${preview.personalSpaceEligibleCount} personal spaces).`,
        `Draft Title: "${draftTitle}"`,
        `Draft Message: "${draftMessage}"`,
        'Nothing has been published or sent automatically. Please review the audience and personalized previews before publishing.',
      ];

      return {
        toolName,
        executed: true,
        hasData: preview.totalMatched > 0 || Boolean(matchedProject),
        summaryLines: lines,
        calculationNote: `Prepared draft update preview using audience rule '${audienceRule}' (${preview.totalMatched} matched, ${preview.pushEligibleCount} push-eligible).`,
        evidenceReferences: matchedProject
          ? [{ sourceType: 'PROJECT', sourceId: matchedProject.id, label: matchedProject.name, organizationScoped: true }]
          : [],
        limitations: preview.totalMatched === 0 ? ['No customers currently match this project interest filter.'] : [],
        suggestedNextAction: 'Open Campaigns → Updates to inspect the audience preview, edit the message, and confirm publication.',
      };
    }
  }
}
