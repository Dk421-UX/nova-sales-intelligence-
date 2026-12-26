import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { campaignStudioRepository } from '../../repositories/campaignStudioRepository.ts';
import { communicationRepository } from '../../repositories/communicationRepository.ts';
import { customerRepository } from '../../repositories/customerRepository.ts';
import { dataIntelligenceRepository } from '../../repositories/dataIntelligenceRepository.ts';
import { executionRepository } from '../../repositories/executionRepository.ts';
import { ingestionRepository } from '../../repositories/ingestionRepository.ts';
import { intelligenceRepository } from '../../repositories/intelligenceRepository.ts';
import { qualityRepository } from '../../repositories/qualityRepository.ts';
import { retentionRepository } from '../../repositories/retentionRepository.ts';
import { runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { customerEngagementEngine } from '../intelligence/customerEngagementEngine.ts';
import { explainableRetentionEngine } from '../intelligence/explainableRetentionEngine.ts';
import { salesIntelligenceService } from '../intelligence/salesIntelligenceService.ts';
import { PermissionKey } from '../tenant/types.ts';

// Keep business figures deterministic across host locales. The API and AI
// answers use western thousands separators; currency labels remain explicit.
const formatBusinessNumber = (value: number | null | undefined): string =>
  value === null || value === undefined ? '' : Number(value).toLocaleString('en-US');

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
  | 'prepare_business_update_draft'
  | 'proactive_attention_and_retention'
  | 'customer_risk_and_next_action'
  | 'inbound_reply_engagement_summary'
  | 'sales_and_revenue_intelligence'
  | 'project_performance_intelligence'
  | 'employee_performance_intelligence'
  | 'management_daily_priorities'
  | 'excel_workbook_and_import_intelligence';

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
    | 'dataIntelligence'
    | 'businessAnalytics';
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
  proactive_attention_and_retention: {
    name: 'proactive_attention_and_retention',
    moduleKey: 'customerIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Explains which customers need attention today, stopped responding, may be losing interest, have unresolved issues, or are repeat-purchase opportunities.',
  },
  customer_risk_and_next_action: {
    name: 'customer_risk_and_next_action',
    moduleKey: 'customerIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Explains why a specific customer is considered at risk and recommends practical next steps grounded in real records.',
  },
  inbound_reply_engagement_summary: {
    name: 'inbound_reply_engagement_summary',
    moduleKey: 'customerIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Summarizes recent classified customer replies, complaints, callback requests, and items awaiting human review.',
  },
  sales_and_revenue_intelligence: {
    name: 'sales_and_revenue_intelligence',
    moduleKey: 'businessAnalytics',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Deterministic sales totals, booking value vs recognized revenue, monthly/quarterly/YoY comparisons, acquisition conversion, anomalies, and forecast eligibility.',
  },
  project_performance_intelligence: {
    name: 'project_performance_intelligence',
    moduleKey: 'realEstateIntelligence',
    requiredPermissions: ['org:read', 'projects:read', 'properties:read'],
    description: 'Project-wise sales ranking, authoritative unsold inventory share, and inventory freshness.',
  },
  employee_performance_intelligence: {
    name: 'employee_performance_intelligence',
    moduleKey: 'businessAnalytics',
    requiredPermissions: ['org:manage'],
    description: 'Management-only employee follow-up discipline, workload, logged activities, and attributed customer sales with sample-size fairness context.',
  },
  management_daily_priorities: {
    name: 'management_daily_priorities',
    moduleKey: 'businessAnalytics',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Executive daily briefing combining urgent retention risks, overdue follow-ups, sales anomalies, and operational priorities.',
  },
  excel_workbook_and_import_intelligence: {
    name: 'excel_workbook_and_import_intelligence',
    moduleKey: 'dataIntelligence',
    requiredPermissions: ['org:read', 'projects:read'],
    description: 'Latest Excel/CSV import summaries, workbook contents, data-quality changes, and reconciled XLSX report export links.',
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

  // Milestone 7: Management daily focus / executive performance briefing
  if (
    /\b(what\s+should\s+management\s+focus\s+on|what\s+needs\s+my\s+attention\s+today|biggest\s+operational\s+risks?|how\s+is\s+our\s+business\s+performing)\b/i.test(
      q
    )
  ) {
    return ['management_daily_priorities'];
  }

  // Milestone 7: Employee performance intelligence (RBAC-protected org:manage)
  if (
    /\b(which\s+employees?\s+need|employee\s+performance|staff\s+performance|sales\s+rep\s+performance|follow-?up\s+discipline|team\s+workload)\b/i.test(
      q
    )
  ) {
    return ['employee_performance_intelligence'];
  }

  // Milestone 7: Excel workbook inspection & on-demand reconciled report generation
  if (
    /\b(generate\s+(?:a\s+)?(?:sales|retention|customer|project|employee|data[- ]?quality)\s+report|download\s+(?:an?\s+)?(?:excel|xlsx)\s+report|what\s+does\s+this\s+workbook\s+contain|what\s+changed\s+after\s+the\s+latest\s+import|which\s+sheets?\s+contain)\b/i.test(
      q
    )
  ) {
    return ['excel_workbook_and_import_intelligence'];
  }

  // Milestone 7: Project sales / unsold inventory leadership
  if (
    /\b(which\s+project\s+(?:is\s+performing|performs)\s+best|best[- ]performing\s+project|highest\s+unsold\s+inventory|most\s+unsold\s+(?:units?|plots?|inventory))\b/i.test(
      q
    )
  ) {
    return ['project_performance_intelligence'];
  }

  // Milestone 7: Sales, revenue, period comparisons, acquisition conversion, and forecast eligibility
  if (
    /\b(how\s+much\s+(?:did\s+we\s+sell|revenue\s+did\s+we\s+generate)|compare\s+this\s+(?:month|quarter)\s+with|why\s+did\s+sales\s+decline|sales\s+forecast|forecast\s+next\s+month|which\s+acquisition\s+source\s+converts|conversion\s+rate|gross\s+booking\s+value|recognized\s+revenue)\b/i.test(
      q
    )
  ) {
    return ['sales_and_revenue_intelligence'];
  }

  // Focused Stage 3C/3D conversational customer-specific questions (next action / why at risk)
  const asksSpecificCustomerRiskOrNext =
    /\b(what\s+should\s+i\s+do\s+next\s+(?:with|for)|next\s+step\s+(?:with|for)|why\s+is\s+.+\s+(?:considered\s+)?at\s+risk|why\s+is\s+this\s+customer\s+(?:considered\s+)?at\s+risk|how\s+should\s+i\s+follow\s+up\s+with)\b/i.test(
      q
    );
  if (asksSpecificCustomerRiskOrNext) {
    return ['customer_risk_and_next_action'];
  }

  // Focused Stage 3D proactive retention & attention questions
  const asksProactiveRetention =
    /\b(need\w*\s+(?:my\s+|our\s+)?attention|stopped\s+responding|losing\s+interest|likely\s+to\s+purchase\s+again|repeat\s+purchase\s+opportunit|unresolved\s+issues?|personalized\s+follow-?up|who\s+is\s+at\s+risk|customers?\s+at\s+risk)\b/i.test(
      q
    );
  if (asksProactiveRetention) {
    pushUnique('proactive_attention_and_retention');
    if (/\b(complaint\w*|repl(?:y|ies)|human\s+review)\b/i.test(q)) {
      pushUnique('inbound_reply_engagement_summary');
    }
    return selected.slice(0, 4);
  }

  if (/\b(customer\s+repl(?:y|ies)|inbound\s+repl(?:y|ies)|replies\s+(?:need|pending)\s+review|pending\s+review\s+repl|customer\s+complaints?)\b/i.test(q)) {
    pushUnique('inbound_reply_engagement_summary');
  }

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
            try {
              await db.query(`SAVEPOINT sp_aibi_notif_fcm`);
              const res = await db.query<any>(
                `SELECT c.id, c.customer_name, c.city,
                        COUNT(d.dev_id)::int AS device_count,
                        MAX(d.updated_at) AS last_updated
                 FROM customers c
                 JOIN (
                   SELECT organization_id, customer_id, id AS dev_id, updated_at
                   FROM customer_web_push_subscriptions WHERE status = 'ACTIVE'
                   UNION ALL
                   SELECT organization_id, customer_id, id AS dev_id, updated_at
                   FROM customer_fcm_tokens WHERE status = 'ACTIVE'
                 ) d ON d.organization_id = c.organization_id AND d.customer_id = c.id
                 WHERE c.organization_id = $1::uuid AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED'
                 GROUP BY c.id, c.customer_name, c.city
                 ORDER BY last_updated DESC`,
                [ctx.organizationId]
              );
              await db.query(`RELEASE SAVEPOINT sp_aibi_notif_fcm`);
              return res.rows.map(r => ({
                id: String(r.id),
                customer_name: String(r.customer_name),
                city: r.city ?? null,
                device_count: Number(r.device_count || 0),
                last_updated: String(r.last_updated),
              }));
            } catch {
              try { await db.query(`ROLLBACK TO SAVEPOINT sp_aibi_notif_fcm`); } catch {}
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
            }
          })
        : (() => {
            try {
              return getDb()
                .prepare(
                  `SELECT c.id, c.customer_name, c.city, COUNT(d.dev_id) AS device_count, MAX(d.updated_at) AS last_updated
                   FROM customers c
                   JOIN (
                     SELECT organization_id, customer_id, id AS dev_id, updated_at
                     FROM customer_web_push_subscriptions WHERE status = 'ACTIVE'
                     UNION ALL
                     SELECT organization_id, customer_id, id AS dev_id, updated_at
                     FROM customer_fcm_tokens WHERE status = 'ACTIVE'
                   ) d ON d.organization_id = c.organization_id AND d.customer_id = c.id
                   WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED'
                   GROUP BY c.id, c.customer_name, c.city
                   ORDER BY last_updated DESC`
                )
                .all(ctx.organizationId) as Array<{ id: string; customer_name: string; city: string | null; device_count: number; last_updated: string }>;
            } catch {
              return getDb()
                .prepare(
                  `SELECT c.id, c.customer_name, c.city, COUNT(s.id) AS device_count, MAX(s.updated_at) AS last_updated
                   FROM customers c
                   JOIN customer_web_push_subscriptions s ON s.organization_id = c.organization_id AND s.customer_id = c.id
                   WHERE c.organization_id = ? AND COALESCE(c.customer_status, 'ACTIVE') <> 'MERGED' AND s.status = 'ACTIVE'
                   GROUP BY c.id, c.customer_name, c.city
                   ORDER BY last_updated DESC`
                )
                .all(ctx.organizationId) as Array<{ id: string; customer_name: string; city: string | null; device_count: number; last_updated: string }>;
            }
          })();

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

    case 'proactive_attention_and_retention': {
      const q = String(options?.question || '');
      const qLower = q.toLowerCase();
      const wantsNumbers = /\b(score|scores|table|numbers|breakdown|metrics|exact|count|percentage|ltv|statistics|stats)\b/i.test(qLower);

      const [workspace, engSummary] = await Promise.all([
        explainableRetentionEngine.assessWorkspace(ctx, { limit: 200 }),
        customerEngagementEngine.listEngagementSummary(ctx, { limit: 30 }),
      ]);

      if (workspace.assessments.length === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: [
            "There aren't any customer records in your workspace yet, so I can't point out who needs attention or who is ready for a follow-up.",
          ],
          calculationNote: 'Checked workspace customer records, activities, follow-ups, purchases, and replies (0 customers found).',
          evidenceReferences: [],
          limitations: ['Add or import customers and log interactions so retention intelligence has verified history to work from.'],
          suggestedNextAction: 'Import or add customers in the Customers workspace.',
        };
      }

      const asksRepeat = /\b(purchase\s+again|repeat\s+purchase|buy\s+again|upsell)\b/i.test(qLower);
      const asksStopped = /\b(stopped\s+responding|unanswered|no\s+reply|not\s+responding)\b/i.test(qLower);
      const asksUnresolved = /\b(unresolved\s+issues?|complaint\w*|overdue)\b/i.test(qLower);
      const asksLosingInterest = /\b(losing\s+interest|at\s+risk|churn|going\s+cold)\b/i.test(qLower);
      const asksPersonalized = /\b(personalized\s+follow-?up|who\s+should\s+receive)\b/i.test(qLower);

      const lines: string[] = [];
      const refs: ToolEvidenceRef[] = [];
      const limitations: string[] = [];

      const formatItem = (a: (typeof workspace.assessments)[number]) => {
        const topRec = a.recommendations[0];
        if (wantsNumbers) {
          const scoreStr =
            a.churnRiskScore !== null && a.engagementScore !== null
              ? ` | Risk: ${a.churnRiskBand} (${a.churnRiskScore}/100), Engagement: ${a.engagementScore}/100`
              : ' | Insufficient history for numeric score';
          const ltvStr = a.estimatedLifetimeValue !== null ? ` | Verified spend: ₹${a.estimatedLifetimeValue.toLocaleString()}` : '';
          return `• ${a.customerName}${scoreStr}${ltvStr} — ${topRec ? `${topRec.whatWeNoticed} Suggested step: ${topRec.recommendedAction}` : a.humanSummary}`;
        }
        return `• ${a.customerName}: ${a.humanSummary}`;
      };

      const addRefs = (list: typeof workspace.assessments) => {
        for (const a of list.slice(0, 6)) {
          refs.push({
            sourceType: 'CUSTOMER',
            sourceId: a.customerId,
            label: `${a.customerName} (${a.churnRiskBand.toLowerCase().replace(/_/g, ' ')})`,
            organizationScoped: true,
          });
        }
      };

      if (asksRepeat) {
        const list = workspace.repeatOpportunities.slice(0, 5);
        if (list.length === 0) {
          lines.push(
            "Right now, none of your recorded buyers meet the verified repeat-purchase criteria (a past purchase with healthy recent engagement and no open complaints)."
          );
        } else {
          lines.push(
            `Based on recorded purchases and recent activity, ${list.length === 1 ? 'this customer looks' : `these ${list.length} customers look`} well-positioned for a thoughtful follow-up or repeat offer (note: this reflects observed patterns, not a guaranteed purchase):`
          );
          for (const a of list) lines.push(formatItem(a));
          addRefs(list);
        }
      } else if (asksStopped) {
        const list = workspace.stoppedResponding.slice(0, 5);
        if (list.length === 0) {
          lines.push("Good news — I don't see any customers who have stopped responding to recent outreach or gone quiet beyond 30 days.");
        } else {
          lines.push(
            `Here ${list.length === 1 ? 'is the customer who has' : `are ${list.length} customers who have`} gone quiet or not replied to recent messages:`
          );
          for (const a of list) lines.push(formatItem(a));
          addRefs(list);
        }
      } else if (asksUnresolved) {
        const list = workspace.unresolvedIssues.slice(0, 5);
        if (list.length === 0) {
          lines.push('There are no open customer complaints or overdue follow-ups recorded right now.');
        } else {
          lines.push(
            `${list.length === 1 ? 'One customer currently has' : `${list.length} customers currently have`} an open complaint or overdue follow-up that needs resolution:`
          );
          for (const a of list) lines.push(formatItem(a));
          addRefs(list);
        }
      } else if (asksLosingInterest || asksPersonalized) {
        const list = workspace.needsAttention.slice(0, 5);
        if (list.length === 0) {
          lines.push("None of your customers currently show clear signs of losing interest based on recorded history.");
        } else {
          lines.push(
            asksPersonalized
              ? `These ${list.length} customer(s) would benefit most from a personalized check-in right now rather than a generic broadcast:`
              : `Based on recent activity and follow-up records, ${list.length === 1 ? 'this customer appears' : `these ${list.length} customers appear`} to be cooling off:`
          );
          for (const a of list) lines.push(formatItem(a));
          addRefs(list);
        }
      } else {
        // Default: "Which customers need my attention today?"
        const urgent = workspace.needsAttention.slice(0, 5);
        if (urgent.length === 0) {
          lines.push(
            'Nothing looks urgent in your customer records today — no open complaints, overdue follow-ups, or high-risk silent accounts.'
          );
          if (workspace.repeatOpportunities.length > 0) {
            lines.push(
              `If you have time for proactive outreach, ${workspace.repeatOpportunities
                .slice(0, 2)
                .map(c => c.customerName)
                .join(' and ')} ${workspace.repeatOpportunities.length === 1 ? 'is a' : 'are'} strong repeat-buyer check-in candidate(s).`
            );
            addRefs(workspace.repeatOpportunities.slice(0, 2));
          }
        } else {
          lines.push(
            `Here ${urgent.length === 1 ? 'is the customer who needs' : `are the top ${urgent.length} customers who need`} your attention today:`
          );
          for (const a of urgent) lines.push(formatItem(a));
          addRefs(urgent);
        }
        if (engSummary.pendingReviewCount > 0) {
          lines.push(
            `Also, ${engSummary.pendingReviewCount} recent customer repl${engSummary.pendingReviewCount === 1 ? 'y is' : 'ies are'} flagged for quick human review so nothing gets misclassified.`
          );
        }
      }

      if (workspace.summary.insufficientDataCount > 0) {
        limitations.push(
          `${workspace.summary.insufficientDataCount} customer(s) have no recorded interaction history yet, so they were not assigned a risk rating.`
        );
      }
      if (wantsNumbers) {
        lines.push(workspace.methodologyDisclaimer);
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Evaluated ${workspace.assessments.length} workspace customers deterministically from recorded activities, follow-ups, purchases, messages, and replies.`,
        evidenceReferences: refs.length > 0 ? refs : [{ sourceType: 'ANALYTICS', sourceId: ctx.organizationId, label: `Retention Assessment (${workspace.assessments.length} customers)`, organizationScoped: true }],
        limitations,
        suggestedNextAction:
          workspace.needsAttention.length > 0
            ? `Start with ${workspace.needsAttention[0].customerName} in Customer 360 to review their timeline and follow up directly.`
            : 'Review Customer Insights → Explainable Retention for the full list.',
      };
    }

    case 'customer_risk_and_next_action': {
      const q = String(options?.question || '');
      const qLower = q.toLowerCase();
      const wantsNumbers = /\b(score|scores|table|numbers|breakdown|metrics|exact|count|percentage|ltv|evidence)\b/i.test(qLower);

      // Resolve customer from context.customerId OR exact/partial name mention in the question (strictly tenant-scoped)
      let targetCustomerId: string | null = options?.customerId || null;
      let matchedCandidates: Array<{ id: string; customer_name: string }> = [];

      if (!targetCustomerId) {
        const allCustomers = isPostgresEnabled()
          ? await runScopedRead(ctx, async db => {
              const r = await db.query<any>(
                `SELECT id, customer_name FROM customers WHERE organization_id = $1::uuid AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL LIMIT 500`,
                [ctx.organizationId]
              );
              return r.rows;
            })
          : (getDb()
              .prepare(`SELECT id, customer_name FROM customers WHERE organization_id = ? AND COALESCE(customer_status, 'ACTIVE') NOT IN ('MERGED', 'DELETED') AND deleted_at IS NULL LIMIT 500`)
              .all(ctx.organizationId) as any[]);

        matchedCandidates = allCustomers
          .filter(c => {
            const full = String(c.customer_name || '').trim().toLowerCase();
            if (full.length < 3) return false;
            if (qLower.includes(full)) return true;
            const firstToken = full.split(/\s+/)[0];
            if (firstToken && firstToken.length >= 3) {
              const tokenRe = new RegExp(`\\b${firstToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
              return tokenRe.test(qLower);
            }
            return false;
          })
          .map(c => ({ id: String(c.id), customer_name: String(c.customer_name) }));

        if (matchedCandidates.length === 1) {
          targetCustomerId = matchedCandidates[0].id;
        }
      }

      if (!targetCustomerId) {
        if (matchedCandidates.length > 1) {
          const names = matchedCandidates.slice(0, 5).map(c => c.customer_name).join(', ');
          return {
            toolName,
            executed: true,
            hasData: true,
            summaryLines: [
              `I found more than one customer matching that name (${names}). Which one would you like me to look at?`,
            ],
            calculationNote: 'Ambiguous customer name reference — requested clarification instead of guessing.',
            evidenceReferences: [],
            limitations: ['Clarification needed to ensure recommendations match the exact customer record.'],
            suggestedNextAction: `Reply with the customer's full name (for example, "${matchedCandidates[0].customer_name}") or select them in Customer 360.`,
          };
        }
        return {
          toolName,
          executed: true,
          hasData: true,
          summaryLines: [
            "I'd be glad to help with that, though I'm not sure which customer you mean yet. Could you share their name or open their profile in Customer 360 so I can check their exact history?",
          ],
          calculationNote: 'No customer selected in context or matched by name in the question — asked clarifying question.',
          evidenceReferences: [],
          limitations: ['I never guess which customer you mean without a selected profile or name match.'],
          suggestedNextAction: 'Include the customer name in your question or open their profile in Customer 360.',
        };
      }

      const assessment = await explainableRetentionEngine.assessCustomer(ctx, targetCustomerId);
      const lines: string[] = [];

      if (assessment.churnRiskBand === 'INSUFFICIENT_DATA') {
        lines.push(assessment.humanSummary);
        lines.push(assessment.uncertaintyNotice || 'Not enough recorded history is available to assess risk reliably.');
      } else {
        lines.push(assessment.humanSummary);
        const topRec = assessment.recommendations[0];
        if (topRec && !assessment.humanSummary.includes(topRec.recommendedAction)) {
          lines.push(`Why this matters: ${topRec.whyItMatters}`);
          lines.push(`Suggested next step: ${topRec.recommendedAction}`);
        }
        if (wantsNumbers) {
          lines.push(
            `Supporting details: Risk band ${assessment.churnRiskBand} (${assessment.churnRiskScore}/100), Engagement ${assessment.engagementScore}/100, Recorded purchases: ${assessment.purchaseCount}${
              assessment.estimatedLifetimeValue !== null ? ` (₹${assessment.estimatedLifetimeValue.toLocaleString()})` : ''
            }, Overdue follow-ups: ${assessment.overdueFollowupCount}, Unanswered messages: ${assessment.unansweredOutboundCount}.`
          );
        }
      }

      const refs: ToolEvidenceRef[] = [
        {
          sourceType: 'CUSTOMER',
          sourceId: assessment.customerId,
          label: `${assessment.customerName} (${assessment.churnRiskBand})`,
          organizationScoped: true,
        },
      ];
      for (const rec of assessment.recommendations.slice(0, 2)) {
        for (const ev of rec.supportingEvidence.slice(0, 2)) {
          refs.push({
            sourceType: ev.source === 'FOLLOWUP' ? 'FOLLOWUP' : ev.source === 'MESSAGE' ? 'EXECUTION' : 'CUSTOMER',
            sourceId: ev.recordId || assessment.customerId,
            label: ev.detail,
            timestamp: ev.occurredAt || null,
            organizationScoped: true,
          });
        }
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Assessed ${assessment.customerName} deterministically from recorded purchases, activities, follow-ups, messages, and replies.`,
        evidenceReferences: refs,
        limitations: assessment.uncertaintyNotice ? [assessment.uncertaintyNotice] : [],
        suggestedNextAction: assessment.recommendations[0]?.recommendedAction || `Open ${assessment.customerName}'s Customer 360 profile.`,
      };
    }

    case 'inbound_reply_engagement_summary': {
      const summary = await customerEngagementEngine.listEngagementSummary(ctx, { limit: 20 });
      if (summary.recentReplies.length === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: ['No inbound customer replies have been recorded in your workspace yet.'],
          calculationNote: 'Checked customer_reply_classifications for this workspace (0 replies recorded).',
          evidenceReferences: [],
          limitations: ['Record customer replies from email, WhatsApp, SMS, Telegram, or portal to enable reply intelligence.'],
          suggestedNextAction: 'Log or connect inbound customer replies in Customer Retention & Engagement.',
        };
      }

      const lines: string[] = [
        `There ${summary.recentReplies.length === 1 ? 'is 1 recent customer reply' : `are ${summary.recentReplies.length} recent customer replies`} recorded${
          summary.openComplaints.length > 0 ? `, including ${summary.openComplaints.length} complaint(s)` : ''
        }${summary.pendingReviewCount > 0 ? ` and ${summary.pendingReviewCount} item(s) waiting for human review` : ''}.`,
      ];
      for (const r of summary.recentReplies.slice(0, 4)) {
        const effIntent = (r.reviewedIntent || r.intent).toLowerCase().replace(/_/g, ' ');
        lines.push(
          `• ${r.customerName} (${r.channel}): classified as "${effIntent}"${r.requiresHumanReview && r.reviewStatus === 'PENDING_REVIEW' ? ' (needs human review)' : ''} — "${r.messageText.slice(0, 90)}${r.messageText.length > 90 ? '…' : ''}"`
        );
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Summarized ${summary.recentReplies.length} classified inbound replies (${summary.pendingReviewCount} pending human review, ${summary.openComplaints.length} complaints).`,
        evidenceReferences: summary.recentReplies.slice(0, 4).map(r => ({
          sourceType: 'CUSTOMER',
          sourceId: r.customerId,
          label: `${r.customerName} reply (${r.reviewedIntent || r.intent})`,
          timestamp: r.createdAt,
          organizationScoped: true,
        })),
        limitations: [
          'Reply classifications are automated suggestions and are never treated as verified customer commitments without human confirmation.',
        ],
        suggestedNextAction:
          summary.pendingReviewCount > 0
            ? 'Review pending reply classifications in Customer Insights → Explainable Retention.'
            : 'Follow up with customers who requested a callback or meeting.',
      };
    }

    case 'sales_and_revenue_intelligence': {
      const q = String(options?.question || '').toLowerCase();
      const wantsYoy = /\b(yoy|year[- ]over[- ]year|last\s+year)\b/i.test(q);
      const wantsForecast = /\b(forecast|predict|projection|next\s+month)\b/i.test(q);
      const wantsQuarter = /\b(quarter|quarterly)\b/i.test(q);
      const wantsDecline = /\b(why\s+did\s+sales\s+decline|drop|down|decline)\b/i.test(q);
      const wantsSource = /\b(acquisition\s+source|channel\s+converts|where\s+are\s+we\s+losing\s+leads)\b/i.test(q);

      const report = await salesIntelligenceService.getSalesOverview(ctx, {
        compare: wantsYoy ? 'yoy' : 'previous_period',
      });
      const m = report.metrics;
      const lines: string[] = [];

      if (report.recordsAnalyzed.purchases === 0 && report.recordsAnalyzed.enquiries === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: [
            "There are no recorded sales, bookings, or enquiries in your workspace yet, so I can't compute sales performance or period comparisons.",
          ],
          calculationNote: 'Checked customer_purchases and enquiries via deterministic Metric Registry (0 records found).',
          evidenceReferences: [],
          limitations: ['Import or record purchase and enquiry data to unlock verified sales intelligence.'],
          suggestedNextAction: 'Upload a sales workbook in Data Ingestion or record bookings in Customers.',
        };
      }

      if (wantsForecast) {
        const fc = report.forecastEligibility;
        if (!fc.eligible) {
          lines.push(
            `I cannot generate a reliable sales forecast yet (INSUFFICIENT_DATA): ${fc.missingRequirements.join(' ')}`
          );
        } else {
          lines.push(
            `Deterministic trend projection for ${fc.forecastPeriod} (based on ${fc.historicalMonthsCount} months of recorded history): projected gross booking value is ${report.currency} ${formatBusinessNumber(fc.projectedGrossBookingValue)} (uncertainty range ${report.currency} ${formatBusinessNumber(fc.uncertaintyRange?.low)}–${formatBusinessNumber(fc.uncertaintyRange?.high)}). This is a rule-based moving-average projection, not a guaranteed outcome.`
          );
        }
      } else if (wantsSource) {
        if (report.acquisitionSources.length === 0) {
          lines.push('No enquiry acquisition source records exist yet to compare conversion rates across channels.');
        } else {
          lines.push(
            `Lead-to-booking conversion across ${report.recordsAnalyzed.enquiries} recorded enquiry(ies) is ${m.leadToBookingConversionPct !== null ? `${m.leadToBookingConversionPct}%` : 'unavailable'}:`
          );
          for (const src of report.acquisitionSources.slice(0, 5)) {
            lines.push(
              `• ${src.source}: ${src.enquiryCount} enquiry(ies), ${src.convertedCount} converted (${src.conversionRatePct !== null ? `${src.conversionRatePct}%` : 'N/A'}).`
            );
          }
        }
      } else if (wantsQuarter && report.quarterlySeries.length >= 2) {
        const currQ = report.quarterlySeries[report.quarterlySeries.length - 1];
        const prevQ = report.quarterlySeries[report.quarterlySeries.length - 2];
        const delta =
          prevQ.grossBookingValue > 0
            ? `${(((currQ.grossBookingValue - prevQ.grossBookingValue) / prevQ.grossBookingValue) * 100).toFixed(1)}%`
            : 'N/A (prior quarter was 0)';
        lines.push(
          `Quarter comparison (${currQ.quarter} vs ${prevQ.quarter}): ${currQ.quarter} recorded ${currQ.salesCount} sale(s) with gross booking value ${report.currency} ${formatBusinessNumber(currQ.grossBookingValue)} (recognized completed revenue: ${report.currency} ${formatBusinessNumber(currQ.recognizedRevenue)}), compared with ${prevQ.quarter} at ${prevQ.salesCount} sale(s) and ${report.currency} ${formatBusinessNumber(prevQ.grossBookingValue)} (change: ${delta}).`
        );
      } else {
        const bookingStr =
          m.grossBookingValue !== null ? `${report.currency} ${formatBusinessNumber(m.grossBookingValue)}` : 'unavailable (missing amounts)';
        const revStr =
          m.recognizedRevenue !== null
            ? `${report.currency} ${formatBusinessNumber(m.recognizedRevenue)} (${m.completedSalesCount} completed)`
            : 'not yet recorded (0 completed transactions with amounts)';
        lines.push(
          `Verified sales summary (${report.recordsAnalyzed.purchases} non-cancelled bookings/purchases): Gross booking value is ${bookingStr}, while recognized (completed) revenue is ${revStr}.`
        );
        if (report.periodComparison) {
          const pc = report.periodComparison;
          const pctStr = pc.bookingValueDeltaPct !== null ? `${pc.bookingValueDeltaPct >= 0 ? '+' : ''}${pc.bookingValueDeltaPct}%` : 'N/A';
          lines.push(
          `Latest period comparison (${pc.currentPeriodLabel} vs ${pc.previousPeriodLabel}): ${report.currency} ${formatBusinessNumber(pc.currentBookingValue)} (${pc.currentSalesCount} sales) vs ${report.currency} ${formatBusinessNumber(pc.previousBookingValue)} (${pc.previousSalesCount} sales) — change: ${pctStr}.`
          );
        }
        if (wantsDecline) {
          if (report.anomalies.length > 0) {
            const a = report.anomalies[0];
            lines.push(`Statistical observation: ${a.title}.`);
            lines.push(`Possible hypotheses (not confirmed root causes): ${a.possibleHypotheses.join(' ')}`);
          } else {
            lines.push(
              'Verified records do not show a statistically confirmed sales decline anomaly yet, or there are not enough historical months to isolate a specific cause.'
            );
          }
        }
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Computed deterministically via Metric Registry across ${report.recordsAnalyzed.purchases} purchases, ${report.recordsAnalyzed.customers} customers, and ${report.recordsAnalyzed.enquiries} enquiries.`,
        evidenceReferences: [
          {
            sourceType: 'ANALYTICS',
            sourceId: ctx.organizationId,
            label: `Sales Intelligence (${report.recordsAnalyzed.purchases} bookings, ${report.monthlySeries.length} month(s) history)`,
            timestamp: report.generatedAt,
            organizationScoped: true,
          },
        ],
        limitations: report.limitations,
        suggestedNextAction: 'Open Business Intelligence → Sales Intelligence or export the reconciled Sales Performance .xlsx report.',
      };
    }

    case 'project_performance_intelligence': {
      const report = await salesIntelligenceService.getSalesOverview(ctx);
      if (report.projectPerformance.length === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: ['No projects or recorded project sales exist in your workspace yet.'],
          calculationNote: 'Checked projects, properties, and customer_purchases (0 projects found).',
          evidenceReferences: [],
          limitations: ['Add projects and inventory records to compare project performance.'],
          suggestedNextAction: 'Add projects in the Properties workspace.',
        };
      }

      const q = String(options?.question || '').toLowerCase();
      const wantsUnsold = /\b(unsold|available|remaining|slow)\b/i.test(q);
      const ranked = wantsUnsold
        ? [...report.projectPerformance].sort((a, b) => b.availableUnits - a.availableUnits || (b.unsoldRatePct || 0) - (a.unsoldRatePct || 0))
        : report.projectPerformance;
      const top = ranked[0];
      const lines: string[] = [];

      if (wantsUnsold) {
        lines.push(
          `${top.projectName} currently has the most unsold inventory with ${top.availableUnits} available unit(s) out of ${top.totalUnits} (${top.unsoldRatePct !== null ? `${top.unsoldRatePct}%` : 'N/A'} unsold), based on authoritative live properties records${report.inventorySummary.lastUpdatedAt ? ` last updated ${report.inventorySummary.lastUpdatedAt.slice(0, 10)}` : ''}.`
        );
      } else {
        lines.push(
          `${top.projectName} is currently leading in recorded bookings with ${top.salesCount} sale(s) and gross booking value ${report.currency} ${formatBusinessNumber(top.grossBookingValue)} (${top.availableUnits}/${top.totalUnits} units still available).`
        );
      }
      for (const p of ranked.slice(1, 4)) {
        lines.push(
          `• ${p.projectName}: ${p.salesCount} sale(s), ${report.currency} ${formatBusinessNumber(p.grossBookingValue)} booking value, ${p.availableUnits}/${p.totalUnits} available.`
        );
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Evaluated ${report.projectPerformance.length} projects against authoritative properties inventory (${report.inventorySummary.totalUnits} units).`,
        evidenceReferences: ranked.slice(0, 4).map(p => ({
          sourceType: 'PROJECT',
          sourceId: p.projectId || p.projectName,
          label: `${p.projectName} (${p.salesCount} sales, ${p.availableUnits}/${p.totalUnits} available)`,
          timestamp: p.inventoryLastUpdatedAt,
          organizationScoped: true,
        })),
        limitations: report.limitations,
        suggestedNextAction: 'Download the Project Performance .xlsx report or inspect inventory in Business Intelligence.',
      };
    }

    case 'employee_performance_intelligence': {
      const empReport = await salesIntelligenceService.getEmployeePerformance(ctx);
      if (empReport.employees.length === 0 && empReport.unassignedFollowupsCount === 0) {
        return {
          toolName,
          executed: true,
          hasData: false,
          summaryLines: ['No staff follow-ups or attributed employee activities have been recorded yet.'],
          calculationNote: 'Checked customer_followups and customer_activities by employee (0 records found).',
          evidenceReferences: [],
          limitations: [empReport.fairnessNotice],
          suggestedNextAction: 'Assign follow-up owners in Customer 360 to track team discipline.',
        };
      }

      const lines: string[] = [];
      const needsHelp = empReport.employees.filter(e => e.overdueFollowups > 0);
      if (needsHelp.length > 0) {
        lines.push(
          `${needsHelp.length} team member(s) currently have overdue follow-ups that may need workload support:`
        );
        for (const e of needsHelp.slice(0, 5)) {
          lines.push(
            `• ${e.employeeName}: ${e.overdueFollowups} overdue, ${e.completedFollowups} completed (${e.followupDisciplinePct !== null ? `${e.followupDisciplinePct}%` : 'N/A'} discipline), ${e.loggedActivities} logged activity(ies)${e.sampleSizeNote ? ` — Note: ${e.sampleSizeNote}` : ''}`
          );
        }
      } else {
        lines.push('No assigned employees currently have overdue follow-ups.');
      }
      if (empReport.unassignedOverdueCount > 0) {
        lines.push(`Attention: ${empReport.unassignedOverdueCount} overdue follow-up(s) currently have no assigned employee owner.`);
      }

      return {
        toolName,
        executed: true,
        hasData: true,
        summaryLines: lines,
        calculationNote: `Evaluated ${empReport.employees.length} team member(s) and ${empReport.unassignedFollowupsCount} unassigned follow-up(s).`,
        evidenceReferences: [
          {
            sourceType: 'ANALYTICS',
            sourceId: ctx.organizationId,
            label: `Employee Performance Summary (${empReport.employees.length} staff)`,
            timestamp: empReport.generatedAt,
            organizationScoped: true,
          },
        ],
        limitations: [empReport.fairnessNotice],
        suggestedNextAction: 'Review team workload in Business Intelligence → Employee Performance or export the Employee Performance .xlsx report.',
      };
    }

    case 'management_daily_priorities': {
      const [retIntel, sales, eng] = await Promise.all([
        explainableRetentionEngine.assessWorkspace(ctx, { limit: 200 }),
        salesIntelligenceService.getSalesOverview(ctx),
        customerEngagementEngine.listEngagementSummary(ctx, { limit: 25 }),
      ]);

      const lines: string[] = [];
      lines.push(
        `Here is your grounded workspace briefing across ${sales.recordsAnalyzed.customers} customer(s) and ${sales.recordsAnalyzed.purchases} recorded booking(s):`
      );
      if (retIntel.summary.needsAttentionCount > 0) {
        const topNames = retIntel.needsAttention.slice(0, 3).map(c => c.customerName).join(', ');
        lines.push(
          `• Retention priority: ${retIntel.summary.needsAttentionCount} customer(s) need immediate attention (${topNames}), including ${eng.openComplaints.length} open complaint(s) and ${eng.overdueFollowups.length} overdue follow-up(s).`
        );
      } else {
        lines.push('• Retention priority: No urgent complaints or high-risk customer alerts today.');
      }
      if (retIntel.summary.repeatPurchaseOpportunityCount > 0) {
        lines.push(
          `• Growth opportunity: ${retIntel.summary.repeatPurchaseOpportunityCount} existing buyer(s) match verified repeat-purchase criteria.`
        );
      }
      if (sales.anomalies.length > 0) {
        lines.push(`• Operational signal: ${sales.anomalies[0].title}.`);
      }
      if (eng.pendingReviewCount > 0) {
        lines.push(`• Human review queue: ${eng.pendingReviewCount} inbound customer repl${eng.pendingReviewCount === 1 ? 'y needs' : 'ies need'} confirmation.`);
      }

      return {
        toolName,
        executed: true,
        hasData: sales.recordsAnalyzed.customers > 0 || sales.recordsAnalyzed.purchases > 0,
        summaryLines: lines,
        calculationNote: `Combined Explainable Retention (${retIntel.totalEvaluated} customers), Sales Intelligence (${sales.recordsAnalyzed.purchases} bookings), and Engagement Summary.`,
        evidenceReferences: [
          {
            sourceType: 'ANALYTICS',
            sourceId: ctx.organizationId,
            label: `Management Daily Briefing (${sales.recordsAnalyzed.customers} customers, ${sales.recordsAnalyzed.purchases} bookings)`,
            timestamp: sales.generatedAt,
            organizationScoped: true,
          },
        ],
        limitations: sales.limitations,
        suggestedNextAction:
          retIntel.needsAttention.length > 0
            ? `Start by resolving ${retIntel.needsAttention[0].customerName}'s open issue in Customer 360.`
            : 'Review Business Intelligence → Sales Intelligence for trends and exportable reports.',
      };
    }

    case 'excel_workbook_and_import_intelligence': {
      const q = String(options?.question || '').toLowerCase();
      const wantsReport = /\b(generate|download|export)\b/i.test(q);
      const [impRes, qOv] = await Promise.all([
        ingestionRepository.listImportHistory(ctx, 10),
        qualityRepository.getQualityOverview(ctx),
      ]);
      const imports = Array.isArray(impRes) ? impRes : (impRes as any)?.items || [];

      const lines: string[] = [];
      if (wantsReport) {
        const reportType = /\b(retention)\b/i.test(q)
          ? 'RETENTION_OPPORTUNITIES'
          : /\b(employee|staff)\b/i.test(q)
            ? 'EMPLOYEE_PERFORMANCE'
            : /\b(project|inventory)\b/i.test(q)
              ? 'PROJECT_PERFORMANCE'
              : /\b(customer)\b/i.test(q)
                ? 'CUSTOMER_ANALYSIS'
                : /\b(quality|duplicate)\b/i.test(q)
                  ? 'DATA_QUALITY'
                  : 'SALES_PERFORMANCE';
        lines.push(
          `Your reconciled ${reportType.replace(/_/g, ' ').toLowerCase()} Excel workbook (.xlsx) is ready to generate directly from the verified Metric Registry.`
        );
        lines.push(
          `Use the Excel Report Export bar in Business Intelligence (or GET /api/crm/intelligence/reports/export?type=${reportType}) to download it with summary formulas, filters, and metric definitions.`
        );
      }

      if (imports.length === 0) {
        lines.push('No spreadsheet workbooks have been uploaded into this workspace yet.');
      } else {
        const latest = imports[0];
        lines.push(
          `Latest workbook import: "${latest.filename}" (category: ${latest.dataset_category || latest.detected_category || 'UNCLASSIFIED'}, status: ${latest.lifecycle_status || latest.status}, ${Number(latest.total_rows || 0)} total row(s), ${Number(latest.applied_rows || latest.imported_rows || 0)} applied, ${Number(latest.invalid_rows || 0)} invalid).`
        );
        lines.push(
          `Workspace data quality currently shows ${qOv.pendingReviews} pending review(s) and ${qOv.conflictingInformation} open field conflict(s).`
        );
      }

      return {
        toolName,
        executed: true,
        hasData: imports.length > 0 || wantsReport,
        summaryLines: lines,
        calculationNote: `Checked ${imports.length} recent import record(s) and workspace data quality overview.`,
        evidenceReferences: imports.slice(0, 3).map((imp: any) => ({
          sourceType: 'DATA_QUALITY' as const,
          sourceId: String(imp.id),
          label: `Import: ${imp.filename} (${imp.lifecycle_status || imp.status})`,
          timestamp: imp.created_at || null,
          organizationScoped: true as const,
        })),
        limitations: [],
        suggestedNextAction: wantsReport
          ? 'Open Business Intelligence → Export Excel Reports to download the reconciled .xlsx workbook.'
          : 'Open Data Ingestion to inspect sheet mappings, data quality, or run background imports.',
      };
    }
  }
}
