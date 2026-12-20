/**
 * Phase 7 — Universal Business Intelligence, Performance & Proactive Attention Engine
 *
 * Connects customers, activity, lifecycle, retention, purchases, products/projects,
 * recommendations, Relationship Spaces, notifications, and campaigns into ONE
 * human-centered business advisor without manufacturing numbers.
 * Zero tenant-specific assumptions; adapts terminology by industry.
 */
import { getDb } from '../../db/database.ts';
import { config } from '../../config.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { assertStaffContext, runScopedRead, ScopeContext } from '../../repositories/types.ts';
import { humanizeBusinessText } from './humanLanguageFormatter.ts';

// Tenant-scoped 15s read-through cache for heavy analytics aggregations (disabled in NODE_ENV=test)
const PULSE_CACHE_TTL_MS = 15_000;
const MAX_PULSE_CACHE = 200;
const businessPulseCache = new Map<string, { value: UniversalBusinessPulse; expiresAt: number }>();

export function invalidateBusinessPulseCache(organizationId?: string): void {
  if (!organizationId) {
    businessPulseCache.clear();
    return;
  }
  const prefix = `${organizationId}:`;
  for (const key of businessPulseCache.keys()) {
    if (key.startsWith(prefix)) businessPulseCache.delete(key);
  }
}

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

    const cacheKey = `${orgId}:${fromIso || ''}:${toIso || ''}:${filters.industryOverride || ''}`;
    const useCache = config.nodeEnv !== 'test';
    if (useCache) {
      const hit = businessPulseCache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return hit.value;
      }
    }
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
        let spSeq = 0;
        const qSafe = async <R = any>(sql: string, params: unknown[]): Promise<R[]> => {
          const sp = `sp_pulse_${++spSeq}`;
          try {
            await pg.query(`SAVEPOINT ${sp}`);
            const r = await pg.query<any>(sql, params);
            await pg.query(`RELEASE SAVEPOINT ${sp}`);
            return r.rows as R[];
          } catch {
            try {
              await pg.query(`ROLLBACK TO SAVEPOINT ${sp}`);
            } catch {}
            return [];
          }
        };
        const qCount = async (sql: string, params: unknown[]): Promise<number> => {
          const rows = await qSafe<{ c: string }>(sql, params);
          return Number(rows[0]?.c || 0);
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
          const sRows = await qSafe<{ business_category: string | null }>(
            `SELECT business_category FROM organization_settings WHERE organization_id = $1::uuid LIMIT 1`,
            [orgId]
          );
          ind = sRows[0]?.business_category || null;
        }

        const newF = pgDateClause('created_at', [orgId]);
        const actF = pgDateClause('created_at', [orgId]);
        const msgF = pgDateClause('created_at', [orgId]);

        let popGroups: Array<{ name: string; interestCount: number }> = [];
        if (canReadCatalog) {
          const gRows = await qSafe<{ grp_name: string; cnt: string }>(
            `SELECT COALESCE(p.name, cp.project_name_raw, 'General') AS grp_name, COUNT(*)::text AS cnt
             FROM customer_purchases cp
             LEFT JOIN projects p ON p.id = cp.project_id AND p.organization_id = cp.organization_id
             WHERE cp.organization_id = $1::uuid
             GROUP BY grp_name ORDER BY COUNT(*) DESC LIMIT 5`,
            [orgId]
          );
          popGroups = gRows.map(r => ({ name: String(r.grp_name), interestCount: Number(r.cnt) }));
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

    const result: UniversalBusinessPulse = {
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

    if (useCache) {
      if (businessPulseCache.size >= MAX_PULSE_CACHE) {
        businessPulseCache.clear();
      }
      businessPulseCache.set(cacheKey, {
        value: result,
        expiresAt: Date.now() + PULSE_CACHE_TTL_MS,
      });
    }
    return result;
  },

  /**
   * Computes date-filtered, 100% database-grounded analytics series for charts, funnels,
   * channel performance, property interest, and actionable customer segments.
   * Never fabricates read/click rates when providers do not report them.
   */
  async getAdvancedAnalyticsSeries(
    ctx: ScopeContext,
    filters: { days?: number; from?: string | null; to?: string | null } = {}
  ) {
    assertStaffContext(ctx);
    const orgId = ctx.organizationId;
    const now = new Date();
    const days = Math.max(7, Math.min(365, Number(filters.days || 30)));
    const toDate = filters.to && !Number.isNaN(Date.parse(filters.to)) ? new Date(filters.to) : now;
    const fromDate =
      filters.from && !Number.isNaN(Date.parse(filters.from))
        ? new Date(filters.from)
        : new Date(toDate.getTime() - days * 86_400_000);
    const fromIso = fromDate.toISOString();
    const toIso = toDate.toISOString();
    const sixtyDaysAgoIso = new Date(now.getTime() - 60 * 86_400_000).toISOString();
    const fourteenDaysAgoIso = new Date(now.getTime() - 14 * 86_400_000).toISOString();

    let customerDates: string[] = [];
    let activityDates: string[] = [];
    let purchaseDates: string[] = [];
    let priorCustomerCount = 0;
    let channelRows: Array<{ channel: string; total: number; accepted: number; delivered: number; failed: number; readCount: number }> = [];
    let repliesCount = 0;
    let unsubscribesCount = 0;
    let segCounts = {
      all: 0,
      existingBuyers: 0,
      prospects: 0,
      highInterest: 0,
      inactive: 0,
      recentlyEngaged: 0,
      repeatInvestors: 0,
      followupDue: 0,
      propertyInterest: 0,
    };
    let propertyInterestDistribution: Array<{
      projectName: string;
      totalUnits: number;
      availableUnits: number;
      bookedOrSoldUnits: number;
      customerInterestCount: number;
    }> = [];

    if (isPostgresEnabled()) {
      await runScopedRead(ctx, async pg => {
        let sp = 0;
        const qSafe = async <R = any>(sql: string, params: unknown[]): Promise<R[]> => {
          const name = `sp_adv_${++sp}`;
          try {
            await pg.query(`SAVEPOINT ${name}`);
            const r = await pg.query<any>(sql, params);
            await pg.query(`RELEASE SAVEPOINT ${name}`);
            return r.rows as R[];
          } catch {
            try { await pg.query(`ROLLBACK TO SAVEPOINT ${name}`); } catch {}
            return [];
          }
        };

        priorCustomerCount = Number(
          (await qSafe<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL AND created_at < $2::timestamptz`, [orgId, fromIso]))[0]?.c || 0
        );
        customerDates = (
          await qSafe<{ d: string }>(`SELECT created_at::text AS d FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz`, [orgId, fromIso, toIso])
        ).map(r => r.d);
        activityDates = (
          await qSafe<{ d: string }>(`SELECT occurred_at::text AS d FROM customer_activities WHERE organization_id = $1::uuid AND occurred_at >= $2::timestamptz AND occurred_at <= $3::timestamptz`, [orgId, fromIso, toIso])
        ).map(r => r.d);
        purchaseDates = (
          await qSafe<{ d: string }>(`SELECT COALESCE(purchase_date::text, created_at::text) AS d FROM customer_purchases WHERE organization_id = $1::uuid AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz`, [orgId, fromIso, toIso])
        ).map(r => r.d);

        const outboxCh = await qSafe<any>(
          `SELECT channel,
                  COUNT(*)::int AS total,
                  SUM(CASE WHEN status IN ('SENT','DELIVERED','READ','ACCEPTED','PROVIDER_ACCEPTED') THEN 1 ELSE 0 END)::int AS accepted,
                  SUM(CASE WHEN status IN ('DELIVERED','READ') THEN 1 ELSE 0 END)::int AS delivered,
                  SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END)::int AS failed,
                  SUM(CASE WHEN status = 'READ' THEN 1 ELSE 0 END)::int AS read_count
           FROM comm_outbox_messages
           WHERE organization_id = $1::uuid AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz
           GROUP BY channel`,
          [orgId, fromIso, toIso]
        );
        const execCh = await qSafe<any>(
          `SELECT channel_type AS channel,
                  COUNT(*)::int AS total,
                  SUM(CASE WHEN dispatch_state IN ('ACCEPTED','SENT','DELIVERED','READ') THEN 1 ELSE 0 END)::int AS accepted,
                  SUM(CASE WHEN dispatch_state IN ('DELIVERED','READ') THEN 1 ELSE 0 END)::int AS delivered,
                  SUM(CASE WHEN dispatch_state IN ('FAILED','DEAD_LETTER','REJECTED') THEN 1 ELSE 0 END)::int AS failed,
                  SUM(CASE WHEN dispatch_state = 'READ' THEN 1 ELSE 0 END)::int AS read_count
           FROM comm_execution_items
           WHERE organization_id = $1::uuid AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz
           GROUP BY channel_type`,
          [orgId, fromIso, toIso]
        );
        const chMap = new Map<string, { channel: string; total: number; accepted: number; delivered: number; failed: number; readCount: number }>();
        for (const r of [...outboxCh, ...execCh]) {
          const ch = String(r.channel || 'OTHER').replace(/_OFFICIAL|_SMTP|_DLT|_BOT/g, '');
          const cur = chMap.get(ch) || { channel: ch, total: 0, accepted: 0, delivered: 0, failed: 0, readCount: 0 };
          cur.total += Number(r.total || 0);
          cur.accepted += Number(r.accepted || 0);
          cur.delivered += Number(r.delivered || 0);
          cur.failed += Number(r.failed || 0);
          cur.readCount += Number(r.read_count || 0);
          chMap.set(ch, cur);
        }
        channelRows = Array.from(chMap.values());

        repliesCount = Number((await qSafe<{ c: string }>(`SELECT COUNT(*)::text AS c FROM comm_inbound_messages WHERE organization_id = $1::uuid AND received_at >= $2::timestamptz AND received_at <= $3::timestamptz`, [orgId, fromIso, toIso]))[0]?.c || 0);
        unsubscribesCount = Number((await qSafe<{ c: string }>(`SELECT COUNT(*)::text AS c FROM comm_suppressions WHERE organization_id = $1::uuid AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz`, [orgId, fromIso, toIso]))[0]?.c || 0);

        segCounts.all = Number((await qSafe<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL`, [orgId]))[0]?.c || 0);
        segCounts.existingBuyers = Number((await qSafe<{ c: string }>(`SELECT COUNT(DISTINCT customer_id)::text AS c FROM customer_purchases WHERE organization_id = $1::uuid`, [orgId]))[0]?.c || 0);
        segCounts.prospects = Math.max(0, segCounts.all - segCounts.existingBuyers);
        segCounts.repeatInvestors = Number((await qSafe<{ c: string }>(`SELECT COUNT(*)::text AS c FROM (SELECT customer_id FROM customer_purchases WHERE organization_id = $1::uuid GROUP BY customer_id HAVING COUNT(*) >= 2) s`, [orgId]))[0]?.c || 0);
        segCounts.inactive = Number((await qSafe<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customers WHERE organization_id = $1::uuid AND deleted_at IS NULL AND COALESCE(last_interaction_at, updated_at) < $2::timestamptz`, [orgId, sixtyDaysAgoIso]))[0]?.c || 0);
        segCounts.recentlyEngaged = Number((await qSafe<{ c: string }>(`SELECT COUNT(DISTINCT customer_id)::text AS c FROM customer_activities WHERE organization_id = $1::uuid AND occurred_at >= $2::timestamptz`, [orgId, fourteenDaysAgoIso]))[0]?.c || 0);
        segCounts.followupDue = Number((await qSafe<{ c: string }>(`SELECT COUNT(DISTINCT customer_id)::text AS c FROM customer_followups WHERE organization_id = $1::uuid AND UPPER(status) IN ('OPEN','PENDING')`, [orgId]))[0]?.c || 0);
        segCounts.propertyInterest = Number((await qSafe<{ c: string }>(`SELECT COUNT(DISTINCT customer_id)::text AS c FROM customer_preferences WHERE organization_id = $1::uuid`, [orgId]))[0]?.c || 0);
        segCounts.highInterest = Number((await qSafe<{ c: string }>(`SELECT COUNT(*)::text AS c FROM (SELECT customer_id FROM customer_activities WHERE organization_id = $1::uuid GROUP BY customer_id HAVING COUNT(*) >= 2) s`, [orgId]))[0]?.c || 0);

        const propRows = await qSafe<any>(
          `SELECT p.name AS project_name,
                  COUNT(pr.id)::int AS total_units,
                  SUM(CASE WHEN pr.status = 'AVAILABLE' AND pr.is_archived = 0 AND pr.is_superseded = 0 THEN 1 ELSE 0 END)::int AS available_units,
                  SUM(CASE WHEN pr.status IN ('BOOKED','SOLD','REGISTERED') AND pr.is_archived = 0 AND pr.is_superseded = 0 THEN 1 ELSE 0 END)::int AS booked_or_sold,
                  (SELECT COUNT(*)::int FROM customer_purchases cp WHERE cp.organization_id = p.organization_id AND cp.project_id = p.id) AS interest_count
           FROM projects p
           LEFT JOIN properties pr ON pr.project_id = p.id AND pr.organization_id = p.organization_id
           WHERE p.organization_id = $1::uuid
           GROUP BY p.id, p.name, p.organization_id
           ORDER BY interest_count DESC, total_units DESC
           LIMIT 10`,
          [orgId]
        );
        propertyInterestDistribution = propRows.map(r => ({
          projectName: String(r.project_name),
          totalUnits: Number(r.total_units || 0),
          availableUnits: Number(r.available_units || 0),
          bookedOrSoldUnits: Number(r.booked_or_sold || 0),
          customerInterestCount: Number(r.interest_count || 0),
        }));
      });
    } else {
      const db = getDb();
      const qVal = (sql: string, ...args: unknown[]): number => {
        try { return Number((db.prepare(sql).get(...args) as any)?.c || 0); } catch { return 0; }
      };
      const qAll = (sql: string, ...args: unknown[]): any[] => {
        try { return db.prepare(sql).all(...args) as any[]; } catch { return []; }
      };

      priorCustomerCount = qVal(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND deleted_at IS NULL AND created_at < ?`, orgId, fromIso);
      customerDates = qAll(`SELECT created_at AS d FROM customers WHERE organization_id = ? AND deleted_at IS NULL AND created_at >= ? AND created_at <= ?`, orgId, fromIso, toIso).map(r => String(r.d));
      activityDates = qAll(`SELECT occurred_at AS d FROM customer_activities WHERE organization_id = ? AND occurred_at >= ? AND occurred_at <= ?`, orgId, fromIso, toIso).map(r => String(r.d));
      purchaseDates = qAll(`SELECT COALESCE(purchase_date, created_at) AS d FROM customer_purchases WHERE organization_id = ? AND created_at >= ? AND created_at <= ?`, orgId, fromIso, toIso).map(r => String(r.d));

      const outboxCh = qAll(
        `SELECT channel, COUNT(*) AS total,
                SUM(CASE WHEN status IN ('SENT','DELIVERED','READ','ACCEPTED','PROVIDER_ACCEPTED') THEN 1 ELSE 0 END) AS accepted,
                SUM(CASE WHEN status IN ('DELIVERED','READ') THEN 1 ELSE 0 END) AS delivered,
                SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN status = 'READ' THEN 1 ELSE 0 END) AS read_count
         FROM comm_outbox_messages WHERE organization_id = ? AND created_at >= ? AND created_at <= ? GROUP BY channel`,
        orgId, fromIso, toIso
      );
      const execCh = qAll(
        `SELECT channel_type AS channel, COUNT(*) AS total,
                SUM(CASE WHEN dispatch_state IN ('ACCEPTED','SENT','DELIVERED','READ') THEN 1 ELSE 0 END) AS accepted,
                SUM(CASE WHEN dispatch_state IN ('DELIVERED','READ') THEN 1 ELSE 0 END) AS delivered,
                SUM(CASE WHEN dispatch_state IN ('FAILED','DEAD_LETTER','REJECTED') THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN dispatch_state = 'READ' THEN 1 ELSE 0 END) AS read_count
         FROM comm_execution_items WHERE organization_id = ? AND created_at >= ? AND created_at <= ? GROUP BY channel_type`,
        orgId, fromIso, toIso
      );
      const chMap = new Map<string, { channel: string; total: number; accepted: number; delivered: number; failed: number; readCount: number }>();
      for (const r of [...outboxCh, ...execCh]) {
        const ch = String(r.channel || 'OTHER').replace(/_OFFICIAL|_SMTP|_DLT|_BOT/g, '');
        const cur = chMap.get(ch) || { channel: ch, total: 0, accepted: 0, delivered: 0, failed: 0, readCount: 0 };
        cur.total += Number(r.total || 0);
        cur.accepted += Number(r.accepted || 0);
        cur.delivered += Number(r.delivered || 0);
        cur.failed += Number(r.failed || 0);
        cur.readCount += Number(r.read_count || 0);
        chMap.set(ch, cur);
      }
      channelRows = Array.from(chMap.values());
      repliesCount = qVal(`SELECT COUNT(*) AS c FROM comm_inbound_messages WHERE organization_id = ? AND received_at >= ? AND received_at <= ?`, orgId, fromIso, toIso);
      unsubscribesCount = qVal(`SELECT COUNT(*) AS c FROM comm_suppressions WHERE organization_id = ? AND created_at >= ? AND created_at <= ?`, orgId, fromIso, toIso);

      segCounts.all = qVal(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND deleted_at IS NULL`, orgId);
      segCounts.existingBuyers = qVal(`SELECT COUNT(DISTINCT customer_id) AS c FROM customer_purchases WHERE organization_id = ?`, orgId);
      segCounts.prospects = Math.max(0, segCounts.all - segCounts.existingBuyers);
      segCounts.repeatInvestors = qVal(`SELECT COUNT(*) AS c FROM (SELECT customer_id FROM customer_purchases WHERE organization_id = ? GROUP BY customer_id HAVING COUNT(*) >= 2)`, orgId);
      segCounts.inactive = qVal(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ? AND deleted_at IS NULL AND COALESCE(last_interaction_at, updated_at) < ?`, orgId, sixtyDaysAgoIso);
      segCounts.recentlyEngaged = qVal(`SELECT COUNT(DISTINCT customer_id) AS c FROM customer_activities WHERE organization_id = ? AND occurred_at >= ?`, orgId, fourteenDaysAgoIso);
      segCounts.followupDue = qVal(`SELECT COUNT(DISTINCT customer_id) AS c FROM customer_followups WHERE organization_id = ? AND UPPER(status) IN ('OPEN','PENDING')`, orgId);
      segCounts.propertyInterest = qVal(`SELECT COUNT(DISTINCT customer_id) AS c FROM customer_preferences WHERE organization_id = ?`, orgId);
      segCounts.highInterest = qVal(`SELECT COUNT(*) AS c FROM (SELECT customer_id FROM customer_activities WHERE organization_id = ? GROUP BY customer_id HAVING COUNT(*) >= 2)`, orgId);

      const propRows = qAll(
        `SELECT p.name AS project_name,
                COUNT(pr.id) AS total_units,
                SUM(CASE WHEN pr.status = 'AVAILABLE' AND pr.is_archived = 0 AND pr.is_superseded = 0 THEN 1 ELSE 0 END) AS available_units,
                SUM(CASE WHEN pr.status IN ('BOOKED','SOLD','REGISTERED') AND pr.is_archived = 0 AND pr.is_superseded = 0 THEN 1 ELSE 0 END) AS booked_or_sold,
                (SELECT COUNT(*) FROM customer_purchases cp WHERE cp.organization_id = p.organization_id AND cp.project_id = p.id) AS interest_count
         FROM projects p
         LEFT JOIN properties pr ON pr.project_id = p.id AND pr.organization_id = p.organization_id
         WHERE p.organization_id = ?
         GROUP BY p.id
         ORDER BY interest_count DESC, total_units DESC
         LIMIT 10`,
        orgId
      );
      propertyInterestDistribution = propRows.map(r => ({
        projectName: String(r.project_name),
        totalUnits: Number(r.total_units || 0),
        availableUnits: Number(r.available_units || 0),
        bookedOrSoldUnits: Number(r.booked_or_sold || 0),
        customerInterestCount: Number(r.interest_count || 0),
      }));
    }

    // Build chronological buckets (daily for <= 45d, monthly for longer windows)
    const monthly = days > 45;
    const toBucket = (iso: string) => (monthly ? iso.slice(0, 7) : iso.slice(0, 10));
    const bucketKeys: string[] = [];
    const cursor = new Date(fromDate);
    if (monthly) {
      cursor.setUTCDate(1);
      while (cursor <= toDate && bucketKeys.length < 18) {
        bucketKeys.push(cursor.toISOString().slice(0, 7));
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }
    } else {
      while (cursor <= toDate && bucketKeys.length < 46) {
        bucketKeys.push(cursor.toISOString().slice(0, 10));
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }
    const custByBucket = new Map<string, number>();
    const actByBucket = new Map<string, number>();
    const purchByBucket = new Map<string, number>();
    for (const d of customerDates) { const b = toBucket(d); custByBucket.set(b, (custByBucket.get(b) || 0) + 1); }
    for (const d of activityDates) { const b = toBucket(d); actByBucket.set(b, (actByBucket.get(b) || 0) + 1); }
    for (const d of purchaseDates) { const b = toBucket(d); purchByBucket.set(b, (purchByBucket.get(b) || 0) + 1); }

    let running = priorCustomerCount;
    const customerGrowthSeries = bucketKeys.map(bucket => {
      const added = custByBucket.get(bucket) || 0;
      running += added;
      return { bucket, newCustomers: added, cumulativeCustomers: running };
    });
    const engagementSeries = bucketKeys.map(bucket => ({
      bucket,
      activities: actByBucket.get(bucket) || 0,
      purchases: purchByBucket.get(bucket) || 0,
    }));

    const totalRecipients = channelRows.reduce((s, r) => s + r.total, 0);
    const totalAccepted = channelRows.reduce((s, r) => s + r.accepted, 0);
    const totalDelivered = channelRows.reduce((s, r) => s + r.delivered, 0);
    const totalFailed = channelRows.reduce((s, r) => s + r.failed, 0);
    const totalRead = channelRows.reduce((s, r) => s + r.readCount, 0);

    const measuredFacts: string[] = [
      `${segCounts.all} active customers recorded (${customerDates.length} added in selected window).`,
      `${segCounts.existingBuyers} existing buyers (${segCounts.repeatInvestors} repeat investors) and ${segCounts.prospects} prospects.`,
      `${totalRecipients} campaign/outbox messages queued: ${totalAccepted} provider-accepted, ${totalDelivered} confirmed delivered, ${totalFailed} failed.`,
    ];
    const interpretations: string[] = [];
    if (segCounts.inactive > 0) {
      interpretations.push(`${segCounts.inactive} customers have had no recorded contact in over 60 days — consider launching a re-engagement campaign.`);
    }
    if (segCounts.followupDue > 0) {
      interpretations.push(`${segCounts.followupDue} customers currently have open follow-ups awaiting team action.`);
    }
    if (totalRecipients > 0 && totalFailed / totalRecipients >= 0.15) {
      interpretations.push(`Message failure rate (${Math.round((totalFailed / totalRecipients) * 100)}%) is elevated — inspect channel credentials, DLT templates, and suppressed contacts.`);
    }
    if (propertyInterestDistribution.length > 0 && propertyInterestDistribution[0].customerInterestCount > 0) {
      interpretations.push(`${propertyInterestDistribution[0].projectName} leads recorded purchase/interest volume (${propertyInterestDistribution[0].customerInterestCount} records, ${propertyInterestDistribution[0].availableUnits} units available).`);
    }

    return {
      generatedAt: now.toISOString(),
      dateRange: { from: fromIso, to: toIso, days, granularity: monthly ? 'MONTH' : 'DAY' },
      customerGrowthSeries,
      engagementSeries,
      campaignFunnel: {
        recipients: totalRecipients,
        accepted: totalAccepted,
        delivered: totalDelivered,
        failed: totalFailed,
        read: totalRead > 0 ? totalRead : null,
        readTrackingAvailable: totalRead > 0,
        replies: repliesCount,
        unsubscribes: unsubscribesCount,
        deliveryRatePct: totalRecipients > 0 ? Math.round((totalDelivered / totalRecipients) * 100) : 0,
        acceptanceRatePct: totalRecipients > 0 ? Math.round((totalAccepted / totalRecipients) * 100) : 0,
        failureRatePct: totalRecipients > 0 ? Math.round((totalFailed / totalRecipients) * 100) : 0,
      },
      channelPerformance: channelRows.map(c => ({
        channel: c.channel,
        total: c.total,
        accepted: c.accepted,
        delivered: c.delivered,
        failed: c.failed,
        deliveryRatePct: c.total > 0 ? Math.round((c.delivered / c.total) * 100) : 0,
      })),
      customerSegments: [
        { key: 'ALL', label: 'All Customers', description: 'Every active customer profile in this workspace', count: segCounts.all, filterPreset: 'ALL' },
        { key: 'EXISTING_BUYERS', label: 'Existing Customers', description: 'Customers with at least 1 recorded purchase', count: segCounts.existingBuyers, filterPreset: 'EXISTING_BUYERS' },
        { key: 'PROSPECTS', label: 'Potential Customers', description: 'Contacts without a completed purchase yet', count: segCounts.prospects, filterPreset: 'PROSPECTS' },
        { key: 'HIGH_INTEREST', label: 'High-Interest Customers', description: 'Customers with 2+ recorded interactions', count: segCounts.highInterest, filterPreset: 'HIGH_INTEREST' },
        { key: 'RECENTLY_ENGAGED', label: 'Recently Engaged (14d)', description: 'Active interaction recorded within the past 14 days', count: segCounts.recentlyEngaged, filterPreset: 'RECENTLY_ENGAGED' },
        { key: 'INACTIVE', label: 'Inactive Customers (60d+)', description: 'No recorded interaction in over 60 days', count: segCounts.inactive, filterPreset: 'INACTIVE' },
        { key: 'REPEAT_INVESTORS', label: 'Repeat Investors', description: 'Customers with 2 or more recorded purchases', count: segCounts.repeatInvestors, filterPreset: 'REPEAT_INVESTORS' },
        { key: 'FOLLOWUP_DUE', label: 'Requiring Follow-up', description: 'Customers with open or overdue follow-up tasks', count: segCounts.followupDue, filterPreset: 'FOLLOWUP_DUE' },
        { key: 'PROPERTY_INTEREST', label: 'Specific Property Interests', description: 'Customers with saved budget, area, or project preferences', count: segCounts.propertyInterest, filterPreset: 'PROPERTY_INTEREST' },
      ],
      propertyInterestDistribution,
      factsVsInterpretation: {
        measuredFacts,
        interpretations,
      },
    };
  },
};
