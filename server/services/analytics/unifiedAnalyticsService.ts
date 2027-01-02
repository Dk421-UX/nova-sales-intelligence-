import { campaignStudioRepository } from '../../repositories/campaignStudioRepository.ts';
import { communicationRepository } from '../../repositories/communicationRepository.ts';
import { customerRepository } from '../../repositories/customerRepository.ts';
import { dataIntelligenceRepository } from '../../repositories/dataIntelligenceRepository.ts';
import { executionRepository } from '../../repositories/executionRepository.ts';
import { intelligenceRepository } from '../../repositories/intelligenceRepository.ts';
import { qualityRepository } from '../../repositories/qualityRepository.ts';
import { retentionRepository } from '../../repositories/retentionRepository.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { hasRequiredPermissions } from '../aiBi/unifiedTools.ts';

export type MetricStatus = 'AVAILABLE' | 'UNAVAILABLE' | 'PERMISSION_RESTRICTED';

export interface MetricPoint<T> {
  value: T | null;
  status: MetricStatus;
  note?: string;
}

function available<T>(value: T, note?: string): MetricPoint<T> {
  return { value, status: 'AVAILABLE', ...(note ? { note } : {}) };
}

function unavailable<T>(note: string): MetricPoint<T> {
  return { value: null, status: 'UNAVAILABLE', note };
}

function restricted<T>(missingPerm: string): MetricPoint<T> {
  return { value: null, status: 'PERMISSION_RESTRICTED', note: `Requires '${missingPerm}' permission.` };
}

function bucketMonth(iso?: string | null): string | null {
  if (!iso || typeof iso !== 'string') return null;
  const m = iso.slice(0, 7);
  return /^\d{4}-\d{2}$/.test(m) ? m : null;
}

const ANALYTICS_CACHE_TTL_MS = 15_000;
const ANALYTICS_CACHE_MAX_ENTRIES = 100;
const analyticsReadCache = new Map<string, { expiresAt: number; payload: any }>();
const analyticsInFlight = new Map<string, Promise<any>>();

export function invalidateUnifiedAnalyticsCache(organizationId?: string): void {
  if (!organizationId) {
    analyticsReadCache.clear();
    return;
  }
  const prefix = `${organizationId}:`;
  for (const key of analyticsReadCache.keys()) {
    if (key.startsWith(prefix)) analyticsReadCache.delete(key);
  }
}

export async function getUnifiedBusinessAnalytics(ctx: ScopeContext, opts?: { forceRefresh?: boolean }) {
  assertStaffContext(ctx);

  const canProjects = hasRequiredPermissions(ctx, ['org:read', 'projects:read']);
  const canProperties = hasRequiredPermissions(ctx, ['org:read', 'projects:read', 'properties:read']);
  const cacheEnabled = process.env.NODE_ENV !== 'test' && !opts?.forceRefresh;
  const cacheKey = `${ctx.organizationId}:${canProjects.allowed ? 1 : 0}:${canProperties.allowed ? 1 : 0}`;

  if (cacheEnabled) {
    const cached = analyticsReadCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.payload;
    }
    const existing = analyticsInFlight.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const compute = async () => {
    const generatedAt = new Date().toISOString();

    // Bounded concurrency waves avoid saturating PostgreSQL poolMax (10) with 16 simultaneous transactions
    // 1. Customer & Relationship data
    const [customerAnalytics, retentionDash, snapshots] = canProjects.allowed
      ? await Promise.all([
          customerRepository.getWorkspaceAnalytics(ctx),
          retentionRepository.getRetentionDashboard(ctx),
          retentionRepository.loadCustomerSnapshots(ctx),
        ])
      : [null, null, []];

    const [activities, pendingFollowups, qualityOv] = canProjects.allowed
      ? await Promise.all([
          retentionRepository.listActivities(ctx, { limit: 300 }),
          retentionRepository.listFollowups(ctx, { status: 'PENDING', limit: 300 }),
          qualityRepository.getQualityOverview(ctx),
        ])
      : [[], [], null];

    // 2. Real-Estate & Inventory data
    const [intelOv, rawProjProps, statusHistory, matchingRuns] = canProperties.allowed
      ? await Promise.all([
          intelligenceRepository.getIntelligenceOverview(ctx),
          intelligenceRepository.loadProjectsAndProperties(ctx),
          intelligenceRepository.listRecentStatusHistory(ctx, { limit: 100 }),
          intelligenceRepository.listMatchingRuns(ctx, { limit: 100 }),
        ])
      : [null, null, [], []];

    // 3. Campaign & Communication Execution data
    const [studioOv, studioCampaigns, commOv] = await Promise.all([
      canProjects.allowed ? campaignStudioRepository.getStudioOverview(ctx) : Promise.resolve(null),
      canProjects.allowed ? campaignStudioRepository.listCampaigns(ctx, { limit: 100 }) : Promise.resolve([]),
      communicationRepository.getOverview(ctx),
    ]);
    const [execAnalytics, executions, dataObs] = await Promise.all([
      executionRepository.getExecutionAnalytics(ctx),
      executionRepository.listExecutions(ctx, { limit: 100 }),
      canProjects.allowed ? dataIntelligenceRepository.getObservabilitySummary(ctx) : Promise.resolve(null),
    ]);

  // --- Build Domain 1: Customer Analytics ---
  const nowMs = Date.now();
  const thirtyDaysMs = 30 * 86_400_000;
  let customerDomain: any;
  if (!canProjects.allowed || !retentionDash || !customerAnalytics || !qualityOv) {
    const miss = canProjects.missing || 'projects:read';
    customerDomain = {
      permissionRestricted: true,
      totalCustomers: restricted(miss),
      newCustomers30d: restricted(miss),
      activeCustomers: restricted(miss),
      repeatCustomers: restricted(miss),
      inactiveCustomers: restricted(miss),
      lifecycleDistribution: {},
      customerGrowthMonthly: [],
      averageProfileCompleteness: restricted(miss),
      dataQualityIndicators: {
        averageQualityScore: restricted(miss),
        potentialDuplicates: restricted(miss),
        openConflicts: restricted(miss),
        invalidRecords: restricted(miss),
      },
    };
  } else {
    const m = retentionDash.metrics;
    const new30d = snapshots.filter(s => {
      const t = new Date(s.createdAt).getTime();
      return Number.isFinite(t) && nowMs - t <= thirtyDaysMs;
    }).length;

    const lifecycleDist: Record<string, number> = {};
    const growthMap: Record<string, number> = {};
    let completenessSum = 0;
    for (const s of snapshots) {
      const stage = s.lifecycleStage || 'UNCLASSIFIED';
      lifecycleDist[stage] = (lifecycleDist[stage] || 0) + 1;
      const mo = bucketMonth(s.createdAt);
      if (mo) growthMap[mo] = (growthMap[mo] || 0) + 1;
      let filled = 0;
      if (s.customerName) filled++;
      if (s.city) filled++;
      if (s.contacts.length > 0) filled++;
      if (s.purchases.length > 0 || s.enquiries.length > 0 || s.lastInteractionAt) filled++;
      completenessSum += Math.round((filled / 4) * 100);
    }

    const avgCompleteness =
      snapshots.length > 0
        ? available(Math.round(completenessSum / snapshots.length), 'Computed across recorded customer profiles (distinct from data trust).')
        : unavailable<number>('No customer records exist yet.');

    customerDomain = {
      permissionRestricted: false,
      totalCustomers: available(m.totalCustomers),
      newCustomers30d: available(new30d),
      activeCustomers: available(m.activeCustomers),
      repeatCustomers: available(m.repeatCustomers),
      inactiveCustomers: available(m.inactiveCustomers),
      lifecycleDistribution: lifecycleDist,
      customerGrowthMonthly: Object.entries(growthMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(-6)
        .map(([month, count]) => ({ month, count })),
      averageProfileCompleteness: avgCompleteness,
      dataQualityIndicators: {
        averageQualityScore:
          qualityOv.totalRecordsAssessed > 0
            ? available(qualityOv.averageQualityScore)
            : unavailable<number>('No assessed customer records yet.'),
        potentialDuplicates: available(qualityOv.potentialDuplicates),
        openConflicts: available(qualityOv.conflictingInformation),
        invalidRecords: available(qualityOv.invalidOrSuspiciousRecords),
      },
    };
  }

  // --- Build Domain 2: Real-Estate Analytics ---
  let realEstateDomain: any;
  if (!canProperties.allowed || !intelOv || !rawProjProps) {
    const miss = canProperties.missing || 'properties:read';
    realEstateDomain = {
      permissionRestricted: true,
      labels: { projectLabel: 'Project', inventoryLabel: 'Property', unitLabel: 'Unit' },
      totalProjects: restricted(miss),
      totalInventory: restricted(miss),
      availableInventory: restricted(miss),
      bookedInventory: restricted(miss),
      soldInventory: restricted(miss),
      propertyDistributionByStatus: {},
      propertyTypes: {},
      priceDistribution: { min: restricted(miss), max: restricted(miss), avg: restricted(miss), missingCount: restricted(miss) },
      areaDistribution: { minSqft: restricted(miss), maxSqft: restricted(miss), avgSqft: restricted(miss), missingCount: restricted(miss) },
      recentInventoryChangesCount: restricted(miss),
      matchingActivityCount: restricted(miss),
    };
  } else {
    const inv = intelOv.inventoryOverview;
    const activeProps = rawProjProps.properties.filter(p => !p.isArchived);
    const statusDist: Record<string, number> = {};
    const typeDist: Record<string, number> = {};
    const prices: number[] = [];
    const areas: number[] = [];
    let missingPrice = 0;
    let missingArea = 0;

    for (const p of activeProps) {
      const st = String(p.status || 'UNKNOWN').toUpperCase();
      statusDist[st] = (statusDist[st] || 0) + 1;
      const pt = String(p.propertyType || 'UNSPECIFIED').toUpperCase();
      typeDist[pt] = (typeDist[pt] || 0) + 1;
      const priceVal = p.price !== null && p.price !== undefined ? Number(p.price) : NaN;
      if (Number.isFinite(priceVal) && priceVal > 0) prices.push(priceVal);
      else missingPrice++;
      const areaVal = p.areaSqft !== null && p.areaSqft !== undefined ? Number(p.areaSqft) : NaN;
      if (Number.isFinite(areaVal) && areaVal > 0) areas.push(areaVal);
      else missingArea++;
    }

    realEstateDomain = {
      permissionRestricted: false,
      labels: intelOv.labels,
      totalProjects: available(inv.totalProjects),
      totalInventory: available(inv.totalInventory),
      availableInventory: available(inv.availableInventory),
      bookedInventory: available(inv.bookedInventory),
      soldInventory: available(inv.soldOrRegisteredInventory),
      completenessPercent:
        inv.totalInventory > 0 ? available(inv.completenessPercent) : unavailable<number>('No active inventory records.'),
      propertyDistributionByStatus: statusDist,
      propertyTypes: typeDist,
      priceDistribution: {
        min: prices.length > 0 ? available(Math.min(...prices)) : unavailable<number>('No priced inventory records.'),
        max: prices.length > 0 ? available(Math.max(...prices)) : unavailable<number>('No priced inventory records.'),
        avg:
          prices.length > 0
            ? available(Math.round(prices.reduce((a, b) => a + b, 0) / prices.length))
            : unavailable<number>('No priced inventory records.'),
        missingCount: available(missingPrice),
      },
      areaDistribution: {
        minSqft: areas.length > 0 ? available(Math.min(...areas)) : unavailable<number>('No area measurements recorded.'),
        maxSqft: areas.length > 0 ? available(Math.max(...areas)) : unavailable<number>('No area measurements recorded.'),
        avgSqft:
          areas.length > 0
            ? available(Math.round(areas.reduce((a, b) => a + b, 0) / areas.length))
            : unavailable<number>('No area measurements recorded.'),
        missingCount: available(missingArea),
      },
      recentInventoryChangesCount: available(statusHistory.length),
      matchingActivityCount: available(matchingRuns.length),
    };
  }

  // --- Build Domain 3: Relationship Analytics ---
  let relationshipDomain: any;
  if (!canProjects.allowed || !retentionDash) {
    const miss = canProjects.missing || 'projects:read';
    relationshipDomain = {
      permissionRestricted: true,
      totalInteractions: restricted(miss),
      pendingFollowups: restricted(miss),
      overdueFollowups: restricted(miss),
      interactionTrendsMonthly: [],
      engagementIndicators: {
        customersWithRecordedInteractions: restricted(miss),
        customersWithNoRecordedInteraction: restricted(miss),
      },
    };
  } else {
    const nowIso = new Date().toISOString();
    const overdueCount = pendingFollowups.filter((f: any) => {
      const due = f.due_at || f.due_date;
      return due && String(due) < nowIso;
    }).length;
    const trendMap: Record<string, number> = {};
    for (const a of activities as any[]) {
      const mo = bucketMonth(a.occurred_at || a.created_at);
      if (mo) trendMap[mo] = (trendMap[mo] || 0) + 1;
    }
    const withInt = snapshots.filter(s => Boolean(s.lastInteractionAt) || s.purchases.length > 0 || s.enquiries.length > 0).length;
    const withoutInt = snapshots.length - withInt;

    relationshipDomain = {
      permissionRestricted: false,
      totalInteractions: available(activities.length),
      pendingFollowups: available(pendingFollowups.length),
      overdueFollowups: available(overdueCount),
      interactionTrendsMonthly: Object.entries(trendMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(-6)
        .map(([month, count]) => ({ month, count })),
      engagementIndicators: {
        customersWithRecordedInteractions: available(withInt),
        customersWithNoRecordedInteraction: available(
          withoutInt,
          'Missing interaction records are not treated as confirmed inactivity.'
        ),
      },
    };
  }

  // --- Build Domain 4: Campaign Analytics ---
  let campaignDomain: any;
  if (!canProjects.allowed || !studioOv) {
    const miss = canProjects.missing || 'projects:read';
    campaignDomain = {
      permissionRestricted: true,
      totalCampaigns: restricted(miss),
      byStatus: {},
      approvalStatus: { pendingApproval: restricted(miss), approved: restricted(miss), readyForExecution: restricted(miss) },
      audienceSizeTotal: restricted(miss),
      eligibleAudienceTotal: restricted(miss),
      deliveryPerformanceAvailable: false,
    };
  } else {
    const pm = studioOv.planningMetrics;
    const hasDeliveryEvidence = execAnalytics.metrics.totalExecutions > 0;
    campaignDomain = {
      permissionRestricted: false,
      totalCampaigns: available(pm.totalCampaigns),
      byStatus: pm.byStatus || {},
      approvalStatus: {
        pendingApproval: available(pm.pendingApprovalCount),
        approved: available(pm.approvedCount),
        readyForExecution: available(pm.readyForExecutionCount),
      },
      audienceSizeTotal:
        pm.totalCampaigns > 0
          ? available(Number((pm as any).totalMatchedAudience ?? 0))
          : unavailable<number>('No campaign audience snapshots yet.'),
      eligibleAudienceTotal:
        pm.totalCampaigns > 0
          ? available(Number((pm as any).totalEligibleAudience ?? 0))
          : unavailable<number>('No campaign audience snapshots yet.'),
      deliveryPerformanceAvailable: hasDeliveryEvidence,
      deliveryPerformanceSummary: hasDeliveryEvidence
        ? available(
            {
              executedCampaigns: execAnalytics.metrics.totalExecutions,
              deliveredMessages: execAnalytics.metrics.deliveredMessages,
              failedMessages: execAnalytics.metrics.failedMessages + execAnalytics.metrics.deadLetterMessages,
            },
            'Derived strictly from persisted Stage 5.6 delivery events.'
          )
        : unavailable('No campaign execution delivery evidence recorded yet.'),
      recentCampaignCount: studioCampaigns.length,
    };
  }

  // --- Build Domain 5: Communication Analytics ---
  const em = execAnalytics.metrics;
  const channelPerf: Record<string, { executions: number; delivered: number; failed: number; queued: number }> = {};
  for (const ex of executions as any[]) {
    const ch = String(ex.channel_type || 'UNKNOWN');
    if (!channelPerf[ch]) channelPerf[ch] = { executions: 0, delivered: 0, failed: 0, queued: 0 };
    channelPerf[ch].executions += 1;
    channelPerf[ch].delivered += Number(ex.delivered_count || 0);
    channelPerf[ch].failed += Number(ex.failed_count || 0);
    channelPerf[ch].queued += Number(ex.pending_count || 0);
  }

  const communicationDomain = {
    permissionRestricted: false,
    totalExecutions: available(em.totalExecutions),
    queuedMessages: available(em.queuedMessages),
    deliveredMessages: available(em.deliveredMessages),
    readMessages: available(em.readMessages),
    failedMessages: available(em.failedMessages + em.deadLetterMessages),
    pendingMessages: available(em.queuedMessages),
    unknownDeliveryOutcomes: available(em.unknownReconciliationMessages),
    channelPerformance: channelPerf,
    suppressionIndicators: {
      activeSuppressions: available(em.activeSuppressions),
      optedInConsents: available(commOv.stats.opted_in_consents),
      optedOutConsents: available(commOv.stats.opted_out_consents),
      inboundReplies: available(em.inboundReplies),
    },
    metricsDefinitionsNotice: em.metricsDefinitionsNotice,
  };

  // --- Build Domain 6: Data Intelligence Analytics ---
  let dataIntelligenceDomain: any;
  if (!canProjects.allowed || !dataObs || !qualityOv) {
    const miss = canProjects.missing || 'projects:read';
    dataIntelligenceDomain = {
      permissionRestricted: true,
      connectedSources: restricted(miss),
      catalogedDatasets: restricted(miss),
      importedRecords: restricted(miss),
      averageCompletenessScore: restricted(miss),
      pendingSchemaChanges: restricted(miss),
      totalSchemaChanges: restricted(miss),
      missingValuesAndQualityIssues: restricted(miss),
    };
  } else {
    dataIntelligenceDomain = {
      permissionRestricted: false,
      connectedSources: available(dataObs.registeredSourcesCount),
      catalogedDatasets: available(dataObs.catalogAssetsCount),
      importedRecords: available(dataObs.totalRowsCataloged),
      averageCompletenessScore:
        dataObs.averageCompletenessScore !== null
          ? available(dataObs.averageCompletenessScore)
          : unavailable<number>('No cataloged datasets assessed yet.'),
      pendingSchemaChanges: available(dataObs.pendingDriftAlertsCount),
      totalSchemaChanges: available(dataObs.totalDriftEventsCount),
      missingValuesAndQualityIssues: available(qualityOv.invalidOrSuspiciousRecords),
    };
  }

    return {
      generatedAt,
      organizationId: ctx.organizationId,
      honestMetricsPolicy:
        'All metrics derive strictly from authorized organization records. Zero (0) indicates verified zero records; UNAVAILABLE indicates no source data or disabled/restricted scope.',
      customerAnalytics: customerDomain,
      realEstateAnalytics: realEstateDomain,
      relationshipAnalytics: relationshipDomain,
      campaignAnalytics: campaignDomain,
      communicationAnalytics: communicationDomain,
      dataIntelligenceAnalytics: dataIntelligenceDomain,
    };
  };

  if (!cacheEnabled) {
    return compute();
  }

  const pending = compute()
    .then(payload => {
      if (analyticsReadCache.size >= ANALYTICS_CACHE_MAX_ENTRIES) {
        const oldestKey = analyticsReadCache.keys().next().value;
        if (oldestKey) analyticsReadCache.delete(oldestKey);
      }
      analyticsReadCache.set(cacheKey, { expiresAt: Date.now() + ANALYTICS_CACHE_TTL_MS, payload });
      return payload;
    })
    .finally(() => {
      analyticsInFlight.delete(cacheKey);
    });
  analyticsInFlight.set(cacheKey, pending);
  return pending;
}
