import React, { lazy, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  CheckCircle2,
  Compass,
  Info,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { WorkspaceSectionKey } from '../../utils/appRouter.ts';
import { LazyBoundary } from './LazyBoundary.tsx';
import { BusinessPulsePanel } from './BusinessPulsePanel.tsx';

const AiBusinessIntelligenceWorkspace = lazy(() =>
  import('./AiBusinessIntelligenceWorkspace.tsx').then(m => ({ default: m.AiBusinessIntelligenceWorkspace }))
);
const InsightsOpportunitiesPanel = lazy(() =>
  import('./InsightsOpportunitiesPanel.tsx').then(m => ({ default: m.InsightsOpportunitiesPanel }))
);
const InsightsActionsPanel = lazy(() =>
  import('./InsightsActionsPanel.tsx').then(m => ({ default: m.InsightsActionsPanel }))
);
const AnalyticsChartsPanel = lazy(() =>
  import('./AnalyticsChartsPanel.tsx').then(m => ({ default: m.AnalyticsChartsPanel }))
);

export type InsightsHubTab = 'OVERVIEW' | 'CHARTS' | 'ASK_AI' | 'OPPORTUNITIES' | 'ACTIONS';

interface InsightsHubWorkspaceProps {
  organizationId: string;
  projects?: Project[];
  propertiesEnabled?: boolean;
  initialTab?: InsightsHubTab;
  onNavigate?: (section: WorkspaceSectionKey) => void;
  onLaunchSegmentCampaign?: (segmentPreset: string) => void;
}

function formatPoint(pt: any, suffix = ''): { text: string; muted: boolean } {
  if (!pt) return { text: 'Unavailable', muted: true };
  if (pt.status === 'AVAILABLE') return { text: `${pt.value}${suffix}`, muted: false };
  if (pt.status === 'PERMISSION_RESTRICTED') return { text: 'Restricted', muted: true };
  return { text: 'Unavailable', muted: true };
}

export const InsightsHubWorkspace: React.FC<InsightsHubWorkspaceProps> = ({
  organizationId,
  projects = [],
  propertiesEnabled = false,
  initialTab = 'OVERVIEW',
  onNavigate,
  onLaunchSegmentCampaign,
}) => {
  const [tab, setTab] = useState<InsightsHubTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  const [analytics, setAnalytics] = useState<any | null>(null);
  const [nbaData, setNbaData] = useState<any | null>(null);
  const [openOppsCount, setOpenOppsCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Embedded Ask AI handoff state inside Insights
  const [askQuestion, setAskQuestion] = useState<string | null>(null);
  const [askContext, setAskContext] = useState<{
    customerId?: string | null;
    projectId?: string | null;
    propertyIds?: string[];
    contextLabel?: string | null;
  } | null>(null);

  const loadOverview = async () => {
    setLoading(true);
    setError(null);
    try {
      const [anRes, nbaRes, oppRes] = await Promise.all([
        api.getUnifiedBusinessAnalytics(),
        api.getNextBestActions().catch(() => null),
        api.listBusinessOpportunities().catch(() => null),
      ]);
      setAnalytics(anRes.analytics || null);
      setNbaData(nbaRes);
      if (oppRes && Array.isArray(oppRes.opportunities)) {
        const open = oppRes.opportunities.filter(
          (o: any) => !['ACTIONED', 'DISMISSED'].includes(String(o.status || 'NEW').toUpperCase())
        );
        setOpenOppsCount(open.length);
      } else {
        setOpenOppsCount(null);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to load unified business insights.');
      setAnalytics(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setAnalytics(null);
    setNbaData(null);
    setAskQuestion(null);
    setAskContext(null);
    void loadOverview();
  }, [organizationId]);

  const handleOpenAskAi = (
    prompt: string,
    ctx?: { customerId?: string | null; projectId?: string | null; propertyIds?: string[]; contextLabel?: string | null }
  ) => {
    setAskQuestion(prompt);
    setAskContext(ctx || null);
    setTab('ASK_AI');
  };

  const navigateSafe = (section: WorkspaceSectionKey) => {
    if (onNavigate) onNavigate(section);
  };

  // Honest Data Availability & Trust Assessment (Distinguishes 0 vs Missing vs Restricted)
  const availabilitySummary = useMemo(() => {
    if (!analytics) return null;
    const totalCustomers =
      analytics.customerAnalytics?.totalCustomers?.status === 'AVAILABLE'
        ? Number(analytics.customerAnalytics.totalCustomers.value || 0)
        : null;
    const totalInventory =
      analytics.realEstateAnalytics?.totalInventory?.status === 'AVAILABLE'
        ? Number(analytics.realEstateAnalytics.totalInventory.value || 0)
        : null;
    const totalProjects =
      analytics.realEstateAnalytics?.totalProjects?.status === 'AVAILABLE'
        ? Number(analytics.realEstateAnalytics.totalProjects.value || 0)
        : null;
    const overdueFollowups =
      analytics.relationshipAnalytics?.overdueFollowups?.status === 'AVAILABLE'
        ? Number(analytics.relationshipAnalytics.overdueFollowups.value || 0)
        : null;
    const failedComms =
      analytics.communicationAnalytics?.failedMessages?.status === 'AVAILABLE'
        ? Number(analytics.communicationAnalytics.failedMessages.value || 0)
        : null;

    return { totalCustomers, totalInventory, totalProjects, overdueFollowups, failedComms };
  }, [analytics]);

  const domainCards = useMemo(() => {
    if (!analytics) return [];
    const cards = [
      {
        title: 'Customer Analytics',
        d: analytics.customerAnalytics,
        rows: [
          ['Total Customers', analytics.customerAnalytics?.totalCustomers],
          ['New (30d)', analytics.customerAnalytics?.newCustomers30d],
          ['Active', analytics.customerAnalytics?.activeCustomers],
          ['Repeat Buyers', analytics.customerAnalytics?.repeatCustomers],
          ['Avg Profile Completeness', analytics.customerAnalytics?.averageProfileCompleteness, '%'],
          ['Avg Quality Score', analytics.customerAnalytics?.dataQualityIndicators?.averageQualityScore, '%'],
        ],
      },
      ...(propertiesEnabled
        ? [
            {
              title: `${analytics.realEstateAnalytics?.labels?.inventoryLabel || 'Real-Estate'} Analytics`,
              d: analytics.realEstateAnalytics,
              rows: [
                ['Projects', analytics.realEstateAnalytics?.totalProjects],
                ['Total Inventory', analytics.realEstateAnalytics?.totalInventory],
                ['Available', analytics.realEstateAnalytics?.availableInventory],
                ['Booked', analytics.realEstateAnalytics?.bookedInventory],
                ['Sold / Registered', analytics.realEstateAnalytics?.soldInventory],
                ['Matching Runs', analytics.realEstateAnalytics?.matchingActivityCount],
              ],
            },
          ]
        : []),
      {
        title: 'Relationship & Follow-up Health',
        d: analytics.relationshipAnalytics,
        rows: [
          ['Recorded Interactions', analytics.relationshipAnalytics?.totalInteractions],
          ['Pending Follow-ups', analytics.relationshipAnalytics?.pendingFollowups],
          ['Overdue Follow-ups', analytics.relationshipAnalytics?.overdueFollowups],
          ['Customers w/ Interactions', analytics.relationshipAnalytics?.engagementIndicators?.customersWithRecordedInteractions],
        ],
      },
      {
        title: 'Campaign Readiness',
        d: analytics.campaignAnalytics,
        rows: [
          ['Total Campaigns', analytics.campaignAnalytics?.totalCampaigns],
          ['Pending Approval', analytics.campaignAnalytics?.approvalStatus?.pendingApproval],
          ['Approved', analytics.campaignAnalytics?.approvalStatus?.approved],
          ['Ready for Execution', analytics.campaignAnalytics?.approvalStatus?.readyForExecution],
        ],
      },
      {
        title: 'Communication Execution Analytics',
        d: analytics.communicationAnalytics,
        rows: [
          ['Executions', analytics.communicationAnalytics?.totalExecutions],
          ['Queued / Pending', analytics.communicationAnalytics?.queuedMessages],
          ['Delivered', analytics.communicationAnalytics?.deliveredMessages],
          ['Failed / Needs Retry', analytics.communicationAnalytics?.failedMessages],
          ['Unconfirmed Outcomes', analytics.communicationAnalytics?.unknownDeliveryOutcomes],
          ['Active Suppressions', analytics.communicationAnalytics?.suppressionIndicators?.activeSuppressions],
        ],
      },
      {
        title: 'Data Intelligence Analytics',
        d: analytics.dataIntelligenceAnalytics,
        rows: [
          ['Connected Sources', analytics.dataIntelligenceAnalytics?.connectedSources],
          ['Cataloged Datasets', analytics.dataIntelligenceAnalytics?.catalogedDatasets],
          ['Cataloged Rows', analytics.dataIntelligenceAnalytics?.importedRecords],
          ['Avg Dataset Completeness', analytics.dataIntelligenceAnalytics?.averageCompletenessScore, '%'],
          ['Pending Format Changes', analytics.dataIntelligenceAnalytics?.pendingSchemaChanges],
        ],
      },
    ];
    return cards;
  }, [analytics, propertiesEnabled]);

  const topRecommendations: any[] = (nbaData?.recommendations || [])
    .filter((r: any) => (propertiesEnabled ? true : r.category !== 'PROPERTY_MATCH'))
    .slice(0, 3);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      {/* Unified Insights Navigation */}
      <div className="viyaan-subtabs" role="tablist" aria-label="Insights Sections">
        {[
          { key: 'OVERVIEW' as InsightsHubTab, label: 'Executive Overview', icon: BarChart3 },
          { key: 'CHARTS' as InsightsHubTab, label: 'Visual Analytics & Segments', icon: Compass },
          { key: 'ASK_AI' as InsightsHubTab, label: 'Ask AI', icon: Sparkles },
          {
            key: 'OPPORTUNITIES' as InsightsHubTab,
            label: openOppsCount !== null ? `Opportunities (${openOppsCount})` : 'Opportunities',
            icon: Compass,
          },
          {
            key: 'ACTIONS' as InsightsHubTab,
            label: `Recommended Actions (${(nbaData?.recommendations || []).length})`,
            icon: CheckCircle2,
          },
        ].map(t => {
          const Icon = t.icon;
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              className={`btn btn-sm ${active ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setTab(t.key)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
            >
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
      </div>

      {/* ==================== TAB 1: UNIFIED OVERVIEW ==================== */}
      {tab === 'OVERVIEW' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.05rem', minWidth: 0 }}>
          {/* Proactive Daily Business Attention & Date-Filtered Pulse */}
          <BusinessPulsePanel organizationId={organizationId} onNavigate={navigateSafe} />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
            <div>
              <h3 style={{ margin: 0, color: '#fff', fontSize: '1.06rem' }}>Unified Business Insights</h3>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                {analytics?.honestMetricsPolicy || 'Every figure is derived from authorized workspace records. Zero (0) is distinct from Unavailable or Restricted.'}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-outline-gold btn-sm"
                onClick={() =>
                  handleOpenAskAi('Summarize what changed in our business recently and what needs attention first.', {
                    contextLabel: 'Insights Overview',
                  })
                }
              >
                <Sparkles size={14} /> Ask AI About Insights
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOverview()} disabled={loading}>
                <RefreshCw size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
          </div>

          {error && (
            <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
              {error}
            </div>
          )}

          {/* Honest Data Availability & Reliability Banner */}
          {availabilitySummary && (
            <div
              className="card"
              style={{
                padding: '0.95rem 1.15rem',
                border: `1px solid ${availabilitySummary.totalCustomers === 0 ? 'rgba(251, 191, 36, 0.35)' : 'rgba(56, 189, 248, 0.3)'}`,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '0.75rem',
              }}
            >
              <div style={{ display: 'flex', gap: '0.65rem', alignItems: 'flex-start', minWidth: 0, flex: '1 1 260px' }}>
                {availabilitySummary.totalCustomers === 0 ? (
                  <AlertTriangle size={18} color="#fbbf24" style={{ flexShrink: 0, marginTop: 2 }} />
                ) : (
                  <Info size={18} color="#38bdf8" style={{ flexShrink: 0, marginTop: 2 }} />
                )}
                <div style={{ fontSize: '0.82rem', color: '#cbd5e1', lineHeight: 1.5 }}>
                  <strong style={{ color: '#fff' }}>Data Availability &amp; Reliability: </strong>
                  {availabilitySummary.totalCustomers === 0 ? (
                    <>
                      Customer retention and purchase-trend insights are currently data-limited because <strong>0 customer records</strong> are imported in this workspace.
                      {propertiesEnabled && availabilitySummary.totalInventory !== null && availabilitySummary.totalInventory > 0 && (
                        <> Validated inventory intelligence is active across <strong>{availabilitySummary.totalProjects} project(s)</strong> and <strong>{availabilitySummary.totalInventory} property record(s)</strong>.</>
                      )}
                    </>
                  ) : (
                    <>
                      Live intelligence is grounded in <strong>{availabilitySummary.totalCustomers} customer record(s)</strong>
                      {propertiesEnabled && availabilitySummary.totalInventory !== null ? ` and ${availabilitySummary.totalInventory} property record(s)` : ''}.
                      {availabilitySummary.overdueFollowups ? ` ${availabilitySummary.overdueFollowups} follow-up(s) are overdue.` : ''}
                      {availabilitySummary.failedComms ? ` ${availabilitySummary.failedComms} communication delivery issue(s) need review.` : ''}
                    </>
                  )}
                </div>
              </div>
              {availabilitySummary.totalCustomers === 0 && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => navigateSafe('INGESTION')}>
                  Import Customers in Data Hub <ArrowRight size={13} />
                </button>
              )}
            </div>
          )}

          {/* Top Prioritized Recommended Actions Preview */}
          {topRecommendations.length > 0 && (
            <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <strong style={{ color: '#fff', fontSize: '0.94rem' }}>What Needs Attention Next</strong>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTab('ACTIONS')}>
                  View All Recommended Actions <ArrowRight size={13} />
                </button>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))', gap: '0.65rem' }}>
                {topRecommendations.map(rec => (
                  <div key={rec.id} style={{ background: '#0f172a', borderRadius: 8, padding: '0.8rem 0.9rem', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                    <span style={{ fontSize: '0.68rem', fontWeight: 700, color: rec.priority === 'HIGH' ? '#fca5a5' : '#fde68a' }}>
                      {rec.priority} PRIORITY
                    </span>
                    <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.86rem' }}>{rec.recommendation}</div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>{rec.reason}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Industry-Aware Domain Analytics Grid */}
          {loading && !analytics ? (
            <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
              Loading unified business analytics…
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(270px, 100%), 1fr))', gap: '0.9rem' }}>
              {domainCards.map((card, idx) => (
                <div
                  key={idx}
                  className="card"
                  style={{ padding: '1rem 1.1rem', display: 'flex', flexDirection: 'column', gap: '0.48rem' }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem' }}>
                    <strong style={{ color: '#fff', fontSize: '0.92rem' }}>{card.title}</strong>
                    {card.d?.permissionRestricted && (
                      <span style={{ fontSize: '0.7rem', color: '#fbbf24', fontWeight: 600 }}>Restricted</span>
                    )}
                  </div>
                  {card.rows.map(([label, pt, suffix]: any, rIdx: number) => {
                    const fmt = formatPoint(pt, suffix);
                    return (
                      <div
                        key={rIdx}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          fontSize: '0.82rem',
                          borderBottom: '1px solid var(--border-subtle)',
                          paddingBottom: '0.26rem',
                        }}
                      >
                        <span style={{ color: 'var(--text-muted)' }}>{label}</span>
                        <span style={{ color: fmt.muted ? 'var(--text-muted)' : '#fff', fontWeight: 600 }}>
                          {fmt.text}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB: VISUAL ANALYTICS & CUSTOMER SEGMENTS ==================== */}
      {tab === 'CHARTS' && (
        <LazyBoundary label="Visual Analytics & Segments">
          <AnalyticsChartsPanel
            key={`ins-charts-${organizationId}`}
            organizationId={organizationId}
            propertiesEnabled={propertiesEnabled}
            onLaunchSegmentCampaign={onLaunchSegmentCampaign}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB 2: UNIFIED ASK AI ==================== */}
      {tab === 'ASK_AI' && (
        <LazyBoundary label="Ask AI">
          <AiBusinessIntelligenceWorkspace
            key={`ins-ask-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            propertiesEnabled={propertiesEnabled}
            streamlined
            initialQuestion={askQuestion}
            onInitialQuestionConsumed={() => setAskQuestion(null)}
            initialContext={askContext}
            onInitialContextConsumed={() => setAskContext(null)}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB 3: OPPORTUNITIES ==================== */}
      {tab === 'OPPORTUNITIES' && (
        <LazyBoundary label="Opportunities">
          <InsightsOpportunitiesPanel
            key={`ins-opp-${organizationId}`}
            organizationId={organizationId}
            propertiesEnabled={propertiesEnabled}
            onNavigate={navigateSafe}
            onAskAi={handleOpenAskAi}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB 4: RECOMMENDED ACTIONS ==================== */}
      {tab === 'ACTIONS' && (
        <LazyBoundary label="Recommended Actions">
          <InsightsActionsPanel
            key={`ins-act-${organizationId}`}
            organizationId={organizationId}
            propertiesEnabled={propertiesEnabled}
            onNavigate={navigateSafe}
            onAskAi={handleOpenAskAi}
          />
        </LazyBoundary>
      )}
    </div>
  );
};
