/**
 * Phase 7 — Universal Business Intelligence, Performance & Proactive Attention Engine
 *
 * Connects customers, activity, lifecycle, retention, purchases, products/projects,
 * recommendations, Relationship Spaces, notifications, and campaigns into ONE
 * human-centered business advisor without manufacturing numbers.
 * Zero tenant-specific assumptions; adapts terminology by industry.
 */
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { humanizeBusinessText } from './humanLanguageFormatter.ts';

export interface IndustryVocabulary {
  industryKey: string;
  offeringSingular: string;
  offeringPlural: string;
  groupSingular: string;
  groupPlural: string;
}

const INDUSTRY_VOCABULARY: Record<string, IndustryVocabulary> = {
  real_estate: { industryKey: 'real_estate', offeringSingular: 'property', offeringPlural: 'properties', groupSingular: 'project', groupPlural: 'projects' },
  retail: { industryKey: 'retail', offeringSingular: 'product', offeringPlural: 'products', groupSingular: 'collection', groupPlural: 'collections' },
  education: { industryKey: 'education', offeringSingular: 'program', offeringPlural: 'programs', groupSingular: 'department', groupPlural: 'departments' },
  professional_services: { industryKey: 'professional_services', offeringSingular: 'service', offeringPlural: 'services', groupSingular: 'practice', groupPlural: 'practices' },
  ecommerce: { industryKey: 'ecommerce', offeringSingular: 'product', offeringPlural: 'products', groupSingular: 'category', groupPlural: 'categories' },
  healthcare: { industryKey: 'healthcare', offeringSingular: 'care service', offeringPlural: 'care services', groupSingular: 'clinic', groupPlural: 'clinics' },
  general: { industryKey: 'general', offeringSingular: 'offering', offeringPlural: 'offerings', groupSingular: 'catalog group', groupPlural: 'catalog groups' },
};

export function resolveIndustryVocabulary(rawIndustry?: string | null): IndustryVocabulary {
  const s = String(rawIndustry || '').trim().toLowerCase();
  if (s.includes('real') || s.includes('estate') || s.includes('property')) return INDUSTRY_VOCABULARY.real_estate;
  if (s.includes('retail')) return INDUSTRY_VOCABULARY.retail;
  if (s.includes('edu') || s.includes('school') || s.includes('training')) return INDUSTRY_VOCABULARY.education;
  if (s.includes('health') || s.includes('clinic') || s.includes('medical')) return INDUSTRY_VOCABULARY.healthcare;
  if (s.includes('ecom') || s.includes('commerce')) return INDUSTRY_VOCABULARY.ecommerce;
  if (s.includes('service') || s.includes('consult')) return INDUSTRY_VOCABULARY.professional_services;
  return INDUSTRY_VOCABULARY.general;
}

export interface BusinessInsightCard {
  id: string;
  category: 'TODAY' | 'NEEDS_ATTENTION' | 'OPPORTUNITIES';
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  whatHappened: string;
  supportingInfo: string;
  whyItMatters: string;
  suggestedNextStep: string;
  actionTarget: string;
}

export interface UniversalBusinessPulse {
  generatedAt: string;
  dateRange: { from: string | null; to: string | null };
  vocabulary: IndustryVocabulary;
  hasCustomerData: boolean;
  measurements: {
    customers: {
      total: number;
      newInPeriod: number;
      withPurchases: number;
      returningBuyers: number;
      inactiveEstimate: number;
      pendingFollowups: number;
      overdueFollowups: number;
    };
    engagement: {
      recentActivities: number;
      relationshipSpaceVisits: number;
      unreadStaffNotifications: number;
      openSupportConversations: number;
    };
    productsAndOpportunities: {
      totalGroups: number;
      availableOfferings: number;
      openOpportunities: number;
      recordedMatchFeedback: number;
      interestedMatches: number;
      popularGroups: Array<{ name: string; interestCount: number }>;
    };
    campaigns: {
      totalActiveOrDraft: number;
      activeCount: number;
      scheduledCount: number;
      pausedCount: number;
      completedCount: number;
      archivedCount: number;
      messagesAttempted: number;
      messagesSent: number;
      messagesDelivered: number;
      messagesFailed: number;
    };
  };
  missingDataNotes: string[];
  attentionBoard: {
    today: BusinessInsightCard[];
    needsAttention: BusinessInsightCard[];
    opportunities: BusinessInsightCard[];
  };
  insights: BusinessInsightCard[];
}

export const universalBusinessInsightsService = {
  async getBusinessPulse(
    ctx: ScopeContext,
    filters: { from?: string | null; to?: string | null; industryOverride?: string | null } = {}
  ): Promise<UniversalBusinessPulse> {
    assertStaffContext(ctx);
    const orgId = ctx.organizationId;
    const now = new Date();
    const fromIso = filters.from && !Number.isNaN(Date.parse(filters.from)) ? new Date(filters.from).toISOString() : null;
    const toIso = filters.to && !Number.isNaN(Date.parse(filters.to)) ? new Date(filters.to).toISOString() : null;
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 86_400_000).toISOString();

    const perms = new Set('permissions' in ctx ? ctx.permissions || [] : []);
    const canReadCatalog = perms.has('projects:read') || perms.has('properties:read') || perms.has('org:manage');

    let rawIndustry = filters.industryOverride || null;
    let totalCustomers = 0;
    let newInPeriod = 0;
    let withPurchases = 0;
    let returningBuyers = 0;
    let inactiveEstimate = 0;
    let pendingFollowups = 0;
    let overdueFollowups = 0;
    let recentActivities = 0;
    let relVisits = 0;
    let unreadStaffNotifications = 0;
    let openSupportConversations = 0;
    let totalGroups = 0;
    let availableOfferings = 0;
    let openOpportunities = 0;
    let recordedMatchFeedback = 0;
    let interestedMatches = 0;
    let popularGroups: Array<{ name: string; interestCount: number }> = [];
    let activeCount = 0;
    let scheduledCount = 0;
    let pausedCount = 0;
    let completedCount = 0;
    let archivedCount = 0;
    let totalActiveOrDraft = 0;
    let messagesAttempted = 0;
    let messagesSent = 0;
    let messagesDelivered = 0;
    let messagesFailed = 0;

    if (isPostgresEnabled()) {
      const pgData = await runScopedRead(ctx, async pg => {
        const qCount = async (sql: string, params: unknown[]): Promise<number> => {
          try {
            const r = await pg.query<{ c: string }>(sql, params);
            return Number(r.rows[0]?.c || 0);
          } catch {
            return 0;
          }
        };
        const pgDateClause = (col: string, baseParams: unknown[]) => {
          const clauses: string[] = [];
          const params = [...baseParams];
          if (fromIso) {
            params.push(fromIso);
            clauses.push(`${col} >= $${params.length}::timestamptz`);
          }
          if (toIso) {
            params.push(toIso);
            clauses.push(`${col} <= $${params.length}::timestamptz`);
          }
          return { sql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '', params };
        };

        let ind = rawIndustry;
        if (!ind) {
          const sRes = await pg
            .query<{ business_category: string | null }>(
              `SELECT business_category FROM organization_settings WHERE organization_id = $1::uuid LIMIT 1`,
              [orgId]
            )
            .catch(() => ({ rows: [] as Array<{ business_category: string | null }> }));
          ind = sRes.rows[0]?.business_category || null;
        }

        const newF = pgDateClause('created_at', [orgId]);
        const actF = pgDateClause('created_at', [orgId]);
        const msgF = pgDateClause('created_at', [orgId]);

        let popGroups: Array<{ name: string; interestCount: number }> = [];
        if (canReadCatalog) {
          const gRes = await pg
            .query<{ grp_name: string; cnt: string }>(
              `SELECT COALESCE(p.name, cp.project_name_raw, 'General') AS grp_name, COUNT(*)::text AS cnt
               FROM customer_purchases cp
               LEFT JOIN projects p ON p.id = cp.project_id AND p.organization_id = cp.organization_id
               WHERE cp.organization_id = $1::uuid
               GROUP BY grp_name ORDER BY COUNT(*) DESC LIMIT 5`,
              [orgId]
            )
            .catch(() => ({ rows: [] as Array<{ grp_name: string; cnt: string }> }));
          popGroups = gRes.rows.map(r => ({ name: String(r.grp_name), interestCount: Number(r.cnt) }));
        }

        return {
          ind,
          totalCustomers: await qCount(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL`, [orgId]),
          newInPeriod: fromIso || toIso
            ? await qCount(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL${newF.sql}`, newF.params)
            : await qCount(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL AND created_at >= $2::timestamptz`, [orgId, thirtyDaysAgo]),
          withPurchases: await qCount(`SELECT COUNT(DISTINCT customer_id)::text AS c FROM customer_purchases WHERE organization_id = $1::uuid`, [orgId]),
          returningBuyers: await qCount(`SELECT COUNT(*)::text AS c FROM (SELECT customer_id FROM customer_purchases WHERE organization_id = $1::uuid GROUP BY customer_id HAVING COUNT(*) >= 2) sub`, [orgId]),
          inactiveEstimate: await qCount(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL AND updated_at < $2::timestamptz`, [orgId, sixtyDaysAgo]),
          pendingFollowups: await qCount(`SELECT COUNT(*)::text AS c FROM customer_followups WHERE organization_id = $1::uuid AND UPPER(status) IN ('OPEN', 'PENDING')`, [orgId]),
          overdueFollowups: await qCount(`SELECT COUNT(*)::text AS c FROM customer_followups WHERE organization_id = $1::uuid AND UPPER(status) IN ('OPEN', 'PENDING') AND due_at IS NOT NULL AND due_at < $2::timestamptz`, [orgId, now.toISOString()]),
          recentActivities: fromIso || toIso
            ? await qCount(`SELECT COUNT(*)::text AS c FROM customer_activities WHERE organization_id = $1::uuid${actF.sql}`, actF.params)
            : await qCount(`SELECT COUNT(*)::text AS c FROM customer_activities WHERE organization_id = $1::uuid AND created_at >= $2::timestamptz`, [orgId, thirtyDaysAgo]),
          relVisits: await qCount(`SELECT COUNT(*)::text AS c FROM relationship_space_events WHERE organization_id = $1::uuid AND event_type IN ('PUBLIC_ACCESSED', 'VERIFIED_ACCESSED')`, [orgId]),
          unreadStaffNotifications: await qCount(`SELECT COUNT(*)::text AS c FROM viyaan_notifications WHERE organization_id = $1::uuid AND audience_type = 'STAFF' AND is_read = FALSE`, [orgId]),
          openSupportConversations: await qCount(`SELECT COUNT(*)::text AS c FROM connect_conversations WHERE organization_id = $1::uuid AND UPPER(status) IN ('OPEN', 'PENDING')`, [orgId]),
          totalGroups: canReadCatalog ? await qCount(`SELECT COUNT(*)::text AS c FROM projects WHERE organization_id = $1::uuid`, [orgId]) : 0,
          availableOfferings: canReadCatalog ? await qCount(`SELECT COUNT(*)::text AS c FROM properties WHERE organization_id = $1::uuid AND status = 'AVAILABLE' AND is_archived = FALSE`, [orgId]) : 0,
          openOpportunities: await qCount(`SELECT COUNT(*)::text AS c FROM business_opportunities WHERE organization_id = $1::uuid AND status IN ('NEW', 'REVIEWED')`, [orgId]),
          recordedMatchFeedback: await qCount(`SELECT COUNT(*)::text AS c FROM matching_recommendation_feedback WHERE organization_id = $1::uuid`, [orgId]),
          interestedMatches: await qCount(`SELECT COUNT(*)::text AS c FROM matching_recommendation_feedback WHERE organization_id = $1::uuid AND feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED')`, [orgId]),
          popGroups,
          activeCount: await qCount(`SELECT COUNT(*)::text AS c FROM campaign_studio_campaigns WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status IN ('ACTIVE', 'EXECUTING', 'APPROVED')`, [orgId]),
          scheduledCount: await qCount(`SELECT COUNT(*)::text AS c FROM campaign_studio_campaigns WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status = 'SCHEDULED'`, [orgId]),
          pausedCount: await qCount(`SELECT COUNT(*)::text AS c FROM campaign_studio_campaigns WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status = 'PAUSED'`, [orgId]),
          completedCount: await qCount(`SELECT COUNT(*)::text AS c FROM campaign_studio_campaigns WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status = 'COMPLETED'`, [orgId]),
          archivedCount: await qCount(`SELECT COUNT(*)::text AS c FROM campaign_studio_campaigns WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status = 'ARCHIVED'`, [orgId]),
          totalActiveOrDraft: await qCount(`SELECT COUNT(*)::text AS c FROM campaign_studio_campaigns WHERE organization_id = $1::uuid AND deleted_at IS NULL AND status != 'ARCHIVED'`, [orgId]),
          messagesAttempted: await qCount(`SELECT COUNT(*)::text AS c FROM comm_outbox_messages WHERE organization_id = $1::uuid${msgF.sql}`, msgF.params),
          messagesSent: await qCount(`SELECT COUNT(*)::text AS c FROM comm_outbox_messages WHERE organization_id = $1::uuid AND status IN ('SENT', 'DELIVERED')${msgF.sql}`, msgF.params),
          messagesDelivered: await qCount(`SELECT COUNT(*)::text AS c FROM comm_outbox_messages WHERE organization_id = $1::uuid AND status = 'DELIVERED'${msgF.sql}`, msgF.params),
          messagesFailed: await qCount(`SELECT COUNT(*)::text AS c FROM comm_outbox_messages WHERE organization_id = $1::uuid AND status = 'FAILED'${msgF.sql}`, msgF.params),
        };
      });
      rawIndustry = pgData.ind;
      totalCustomers = pgData.totalCustomers;
      newInPeriod = pgData.newInPeriod;
      withPurchases = pgData.withPurchases;
      returningBuyers = pgData.returningBuyers;
      inactiveEstimate = pgData.inactiveEstimate;
      pendingFollowups = pgData.pendingFollowups;
      overdueFollowups = pgData.overdueFollowups;
      recentActivities = pgData.recentActivities;
      relVisits = pgData.relVisits;
      unreadStaffNotifications = pgData.unreadStaffNotifications;
      openSupportConversations = pgData.openSupportConversations;
      totalGroups = pgData.totalGroups;
      availableOfferings = pgData.availableOfferings;
      openOpportunities = pgData.openOpportunities;
      recordedMatchFeedback = pgData.recordedMatchFeedback;
      interestedMatches = pgData.interestedMatches;
      popularGroups = pgData.popGroups;
      activeCount = pgData.activeCount;
      scheduledCount = pgData.scheduledCount;
      pausedCount = pgData.pausedCount;
      completedCount = pgData.completedCount;
      archivedCount = pgData.archivedCount;
      totalActiveOrDraft = pgData.totalActiveOrDraft;
      messagesAttempted = pgData.messagesAttempted;
      messagesSent = pgData.messagesSent;
      messagesDelivered = pgData.messagesDelivered;
      messagesFailed = pgData.messagesFailed;
    } else {
      const db = getDb();
      if (!rawIndustry) {
        try {
          const sRow = db.prepare(`SELECT business_category FROM saas_organization_settings WHERE organization_id = ?`).get(orgId) as any;
          rawIndustry = sRow?.business_category || null;
        } catch {}
      }

      const safeCount = (sql: string, params: unknown[]): number => {
        try {
          const r = db.prepare(sql).get(...params) as { c?: number } | undefined;
          return Number(r?.c || 0);
        } catch {
          return 0;
        }
      };

      const dateClause = (col: string, baseParams: unknown[]) => {
        const clauses: string[] = [];
        const params = [...baseParams];
        if (fromIso) {
          clauses.push(`${col} >= ?`);
          params.push(fromIso);
        }
        if (toIso) {
          clauses.push(`${col} <= ?`);
          params.push(toIso);
        }
        return { sql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '', params };
      };

      totalCustomers = safeCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`, [orgId]);
      const newFilter = dateClause('created_at', [orgId]);
      newInPeriod = fromIso || toIso
        ? safeCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?${newFilter.sql}`, newFilter.params)
        : safeCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND created_at >= ?`, [orgId, thirtyDaysAgo]);

      withPurchases = safeCount(`SELECT COUNT(DISTINCT customer_id) AS c FROM customer_purchases WHERE organization_id = ?`, [orgId]);
      returningBuyers = safeCount(
        `SELECT COUNT(*) AS c FROM (SELECT customer_id FROM customer_purchases WHERE organization_id = ? GROUP BY customer_id HAVING COUNT(*) >= 2)`,
        [orgId]
      );
      inactiveEstimate = safeCount(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND updated_at < ?`, [orgId, sixtyDaysAgo]);
      pendingFollowups = safeCount(`SELECT COUNT(*) AS c FROM customer_followups WHERE organization_id = ? AND UPPER(status) IN ('OPEN', 'PENDING')`, [orgId]);
      overdueFollowups = safeCount(
        `SELECT COUNT(*) AS c FROM customer_followups WHERE organization_id = ? AND UPPER(status) IN ('OPEN', 'PENDING') AND due_at IS NOT NULL AND due_at < ?`,
        [orgId, now.toISOString()]
      );

      const actFilter = dateClause('created_at', [orgId]);
      recentActivities = fromIso || toIso
        ? safeCount(`SELECT COUNT(*) AS c FROM customer_activities WHERE organization_id = ?${actFilter.sql}`, actFilter.params)
        : safeCount(`SELECT COUNT(*) AS c FROM customer_activities WHERE organization_id = ? AND created_at >= ?`, [orgId, thirtyDaysAgo]);

      relVisits = safeCount(
        `SELECT COUNT(*) AS c FROM relationship_space_events WHERE organization_id = ? AND event_type IN ('PUBLIC_ACCESSED', 'VERIFIED_ACCESSED')`,
        [orgId]
      );
      unreadStaffNotifications = safeCount(`SELECT COUNT(*) AS c FROM viyaan_notifications WHERE organization_id = ? AND audience_type = 'STAFF' AND is_read = 0`, [orgId]);
      openSupportConversations = safeCount(`SELECT COUNT(*) AS c FROM connect_conversations WHERE organization_id = ? AND UPPER(status) IN ('OPEN', 'PENDING')`, [orgId]);

      totalGroups = canReadCatalog ? safeCount(`SELECT COUNT(*) AS c FROM projects WHERE organization_id = ?`, [orgId]) : 0;
      availableOfferings = canReadCatalog
        ? safeCount(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND status = 'AVAILABLE' AND is_archived = 0`, [orgId])
        : 0;
      openOpportunities = safeCount(`SELECT COUNT(*) AS c FROM business_opportunities WHERE organization_id = ? AND status IN ('NEW', 'REVIEWED')`, [orgId]);
      recordedMatchFeedback = safeCount(`SELECT COUNT(*) AS c FROM matching_recommendation_feedback WHERE organization_id = ?`, [orgId]);
      interestedMatches = safeCount(
        `SELECT COUNT(*) AS c FROM matching_recommendation_feedback WHERE organization_id = ? AND feedback_status IN ('INTERESTED', 'SHORTLISTED', 'SITE_VISIT_SCHEDULED')`,
        [orgId]
      );

      if (canReadCatalog) {
        try {
          const rows = db
            .prepare(
              `SELECT COALESCE(p.name, cp.project_name_raw, 'General') AS grp_name, COUNT(*) AS cnt
               FROM customer_purchases cp
               LEFT JOIN projects p ON p.id = cp.project_id AND p.organization_id = cp.organization_id
               WHERE cp.organization_id = ?
               GROUP BY grp_name ORDER BY cnt DESC LIMIT 5`
            )
            .all(orgId) as Array<{ grp_name: string; cnt: number }>;
          popularGroups = rows.map(r => ({ name: String(r.grp_name), interestCount: Number(r.cnt) }));
        } catch {}
      }

      activeCount = safeCount(`SELECT COUNT(*) AS c FROM campaign_studio_campaigns WHERE organization_id = ? AND deleted_at IS NULL AND status IN ('ACTIVE', 'EXECUTING', 'APPROVED')`, [orgId]);
      scheduledCount = safeCount(`SELECT COUNT(*) AS c FROM campaign_studio_campaigns WHERE organization_id = ? AND deleted_at IS NULL AND status = 'SCHEDULED'`, [orgId]);
      pausedCount = safeCount(`SELECT COUNT(*) AS c FROM campaign_studio_campaigns WHERE organization_id = ? AND deleted_at IS NULL AND status = 'PAUSED'`, [orgId]);
      completedCount = safeCount(`SELECT COUNT(*) AS c FROM campaign_studio_campaigns WHERE organization_id = ? AND deleted_at IS NULL AND status = 'COMPLETED'`, [orgId]);
      archivedCount = safeCount(`SELECT COUNT(*) AS c FROM campaign_studio_campaigns WHERE organization_id = ? AND deleted_at IS NULL AND status = 'ARCHIVED'`, [orgId]);
      totalActiveOrDraft = safeCount(`SELECT COUNT(*) AS c FROM campaign_studio_campaigns WHERE organization_id = ? AND deleted_at IS NULL AND status != 'ARCHIVED'`, [orgId]);

      const msgFilter = dateClause('created_at', [orgId]);
      messagesAttempted = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ?${msgFilter.sql}`, msgFilter.params);
      messagesSent = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status IN ('SENT', 'DELIVERED')${msgFilter.sql}`, msgFilter.params);
      messagesDelivered = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'DELIVERED'${msgFilter.sql}`, msgFilter.params);
      messagesFailed = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'FAILED'${msgFilter.sql}`, msgFilter.params);
    }

    const vocab = resolveIndustryVocabulary(rawIndustry);

    // 5. Missing Data Honesty & Proactive Attention Board
    const missingDataNotes: string[] = [];
    const today: BusinessInsightCard[] = [];
    const needsAttention: BusinessInsightCard[] = [];
    const opportunities: BusinessInsightCard[] = [];

    if (totalCustomers === 0) {
      missingDataNotes.push('No customer records have been added yet. Add or import customers to unlock retention trends and customer follow-up alerts.');
      today.push({
        id: 'setup-customers',
        category: 'TODAY',
        priority: 'MEDIUM',
        whatHappened: 'Your customer directory is currently empty.',
        supportingInfo: 'No customer records are stored in this workspace yet.',
        whyItMatters: 'Customer insights, follow-ups, and tailored recommendations start working as soon as customer information is added.',
        suggestedNextStep: 'Open Customer Directory or Import Data to add your customers.',
        actionTarget: 'CUSTOMERS',
      });
    } else {
      if (pendingFollowups > 0) {
        today.push({
          id: 'today-followups',
          category: 'TODAY',
          priority: overdueFollowups > 0 ? 'HIGH' : 'MEDIUM',
          whatHappened:
            overdueFollowups > 0
              ? `${overdueFollowups} customer follow-up${overdueFollowups === 1 ? ' is' : 's are'} overdue (${pendingFollowups} waiting in total).`
              : `${pendingFollowups} customer follow-up${pendingFollowups === 1 ? ' is' : 's are'} waiting for your team.`,
          supportingInfo: `We checked your open customer follow-ups across ${totalCustomers} customer records.`,
          whyItMatters: 'Timely responses keep interested buyers engaged and prevent missed opportunities.',
          suggestedNextStep: 'Review the waiting follow-ups in Customers and reach out today.',
          actionTarget: 'CUSTOMERS',
        });
      }

      if (openSupportConversations > 0) {
        today.push({
          id: 'today-inquiries',
          category: 'TODAY',
          priority: 'HIGH',
          whatHappened: `${openSupportConversations} customer conversation${openSupportConversations === 1 ? ' is' : 's are'} waiting for a reply.`,
          supportingInfo: `Found ${openSupportConversations} open customer messages in your shared inbox.`,
          whyItMatters: 'Prompt replies build customer trust and shorten decision times.',
          suggestedNextStep: 'Open Communications to respond to waiting customers.',
          actionTarget: 'COMMUNICATIONS',
        });
      }

      if (inactiveEstimate > 0) {
        needsAttention.push({
          id: 'attn-inactive',
          category: 'NEEDS_ATTENTION',
          priority: 'MEDIUM',
          whatHappened: `${inactiveEstimate} customer${inactiveEstimate === 1 ? ' has' : 's have'} had no recorded activity in the past 60 days.`,
          supportingInfo: `Based on your customer activity history across ${totalCustomers} customers.`,
          whyItMatters: 'Re-engaging quiet customers early helps retain existing relationships.',
          suggestedNextStep: 'Review quiet customers in Customer Insights and plan a helpful check-in.',
          actionTarget: 'RETENTION',
        });
      }

      if (interestedMatches > 0) {
        opportunities.push({
          id: 'opp-interested-matches',
          category: 'OPPORTUNITIES',
          priority: 'HIGH',
          whatHappened: `${interestedMatches} matched ${vocab.offeringPlural} have positive customer interest recorded.`,
          supportingInfo: `Out of ${recordedMatchFeedback} recorded match outcomes, ${interestedMatches} show active interest or scheduled visits.`,
          whyItMatters: 'Following up on already-interested matches delivers the highest conversion value.',
          suggestedNextStep: `Open Matching to follow up with interested customers.`,
          actionTarget: 'PROPERTIES',
        });
      }
    }

    if (messagesFailed > 0) {
      needsAttention.push({
        id: 'attn-failed-msgs',
        category: 'NEEDS_ATTENTION',
        priority: 'HIGH',
        whatHappened: `${messagesFailed} message${messagesFailed === 1 ? '' : 's'} could not be delivered.`,
        supportingInfo: `${messagesDelivered} confirmed delivered out of ${messagesSent} sent (${messagesFailed} failed).`,
        whyItMatters: 'Undelivered messages mean customers may miss important updates.',
        suggestedNextStep: 'Open Settings → Integrations & Channels → Delivery Logs to review the failed messages.',
        actionTarget: 'SETTINGS',
      });
    }

    if (canReadCatalog && availableOfferings > 0 && openOpportunities > 0) {
      opportunities.push({
        id: 'opp-catalog',
        category: 'OPPORTUNITIES',
        priority: 'MEDIUM',
        whatHappened: `${openOpportunities} open business opportunit${openOpportunities === 1 ? 'y' : 'ies'} identified across ${availableOfferings} available ${vocab.offeringPlural}.`,
        supportingInfo: `Based on your active ${vocab.groupPlural} (${totalGroups}) and available ${vocab.offeringPlural}.`,
        whyItMatters: 'Focusing your team on ready offerings accelerates deal progress.',
        suggestedNextStep: `Review open opportunities and match them to interested customers.`,
        actionTarget: 'INTELLIGENCE',
      });
    }

    if (messagesAttempted === 0) {
      missingDataNotes.push('No campaign or notification messages have been sent yet, so delivery rates will appear once messaging starts.');
    }

    const insights = [...today, ...needsAttention, ...opportunities].map(card => ({
      ...card,
      whatHappened: humanizeBusinessText(card.whatHappened),
      supportingInfo: humanizeBusinessText(card.supportingInfo),
      whyItMatters: humanizeBusinessText(card.whyItMatters),
      suggestedNextStep: humanizeBusinessText(card.suggestedNextStep),
    }));

    return {
      generatedAt: now.toISOString(),
      dateRange: { from: fromIso, to: toIso },
      vocabulary: vocab,
      hasCustomerData: totalCustomers > 0,
      measurements: {
        customers: {
          total: totalCustomers,
          newInPeriod,
          withPurchases,
          returningBuyers,
          inactiveEstimate,
          pendingFollowups,
          overdueFollowups,
        },
        engagement: {
          recentActivities,
          relationshipSpaceVisits: relVisits,
          unreadStaffNotifications,
          openSupportConversations,
        },
        productsAndOpportunities: {
          totalGroups,
          availableOfferings,
          openOpportunities,
          recordedMatchFeedback,
          interestedMatches,
          popularGroups,
        },
        campaigns: {
          totalActiveOrDraft,
          activeCount,
          scheduledCount,
          pausedCount,
          completedCount,
          archivedCount,
          messagesAttempted,
          messagesSent,
          messagesDelivered,
          messagesFailed,
        },
      },
      missingDataNotes,
      attentionBoard: { today, needsAttention, opportunities },
      insights,
    };
  },
};
