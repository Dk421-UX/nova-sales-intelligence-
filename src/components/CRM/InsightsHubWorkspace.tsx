import React, { useEffect, useState } from 'react';
import { BarChart3, CheckCircle2, Compass, RefreshCw } from 'lucide-react';
import { api } from '../../services/api.ts';
import { BusinessIntelligenceWorkspace } from './BusinessIntelligenceWorkspace.tsx';

export type InsightsHubTab = 'ANALYTICS' | 'ACTIONS' | 'OPPORTUNITIES';

interface InsightsHubWorkspaceProps {
  organizationId: string;
  initialTab?: InsightsHubTab;
}

export const InsightsHubWorkspace: React.FC<InsightsHubWorkspaceProps> = ({
  organizationId,
  initialTab = 'ANALYTICS',
}) => {
  const [tab, setTab] = useState<InsightsHubTab>(initialTab);
  const [analytics, setAnalytics] = useState<any | null>(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);

  const [nbaData, setNbaData] = useState<any | null>(null);
  const [loadingNba, setLoadingNba] = useState(false);
  const [nbaError, setNbaError] = useState<string | null>(null);

  const loadAnalytics = async () => {
    setLoadingAnalytics(true);
    setAnalyticsError(null);
    try {
      const res = await api.getUnifiedBusinessAnalytics();
      setAnalytics(res.analytics || null);
    } catch (err: any) {
      setAnalyticsError(err?.message || 'Unable to load unified business analytics.');
      setAnalytics(null);
    } finally {
      setLoadingAnalytics(false);
    }
  };

  const loadNba = async () => {
    setLoadingNba(true);
    setNbaError(null);
    try {
      const res = await api.getNextBestActions();
      setNbaData(res);
    } catch (err: any) {
      setNbaError(err?.message || 'Unable to load recommended actions.');
      setNbaData(null);
    } finally {
      setLoadingNba(false);
    }
  };

  useEffect(() => {
    setAnalytics(null);
    setNbaData(null);
    if (tab === 'ANALYTICS') void loadAnalytics();
    if (tab === 'ACTIONS') void loadNba();
  }, [organizationId]);

  useEffect(() => {
    if (tab === 'ANALYTICS' && !analytics && !loadingAnalytics) void loadAnalytics();
    if (tab === 'ACTIONS' && !nbaData && !loadingNba) void loadNba();
  }, [tab]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="viyaan-subtabs" role="tablist" aria-label="Insights Sections">
        {[
          { key: 'ANALYTICS' as InsightsHubTab, label: 'Business Analytics', icon: BarChart3 },
          { key: 'ACTIONS' as InsightsHubTab, label: 'Next Best Actions', icon: CheckCircle2 },
          { key: 'OPPORTUNITIES' as InsightsHubTab, label: 'Opportunities & Explorer', icon: Compass },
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

      {tab === 'ANALYTICS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>Unified Business Analytics</h3>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                {analytics?.honestMetricsPolicy || 'Every figure is computed from authorized company records. Zero (0) is distinct from Unavailable.'}
              </div>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAnalytics()} disabled={loadingAnalytics}>
              <RefreshCw size={14} /> {loadingAnalytics ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          {analyticsError && (
            <div style={{ padding: '0.75rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.84rem' }}>
              {analyticsError}
            </div>
          )}

          {loadingAnalytics && !analytics ? (
            <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Loading 6-domain analytics…</div>
          ) : analytics ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '0.9rem' }}>
              {[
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
                {
                  title: 'Relationship Analytics',
                  d: analytics.relationshipAnalytics,
                  rows: [
                    ['Recorded Interactions', analytics.relationshipAnalytics?.totalInteractions],
                    ['Pending Follow-ups', analytics.relationshipAnalytics?.pendingFollowups],
                    ['Overdue Follow-ups', analytics.relationshipAnalytics?.overdueFollowups],
                    ['Customers w/ Interactions', analytics.relationshipAnalytics?.engagementIndicators?.customersWithRecordedInteractions],
                  ],
                },
                {
                  title: 'Campaign Analytics',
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
              ].map((card, idx) => (
                <div
                  key={idx}
                  style={{
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-medium)',
                    borderRadius: 'var(--radius-md)',
                    padding: '1rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.5rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ color: '#fff', fontSize: '0.92rem' }}>{card.title}</strong>
                    {card.d?.permissionRestricted && <span style={{ fontSize: '0.72rem', color: '#fbbf24' }}>Restricted</span>}
                  </div>
                  {card.rows.map(([label, pt, suffix]: any, rIdx: number) => (
                    <div key={rIdx} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', fontSize: '0.82rem', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.25rem' }}>
                      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
                      <span style={{ color: pt?.status === 'AVAILABLE' ? '#fff' : 'var(--text-muted)', fontWeight: 600 }}>
                        {pt?.status === 'AVAILABLE'
                          ? `${pt.value}${suffix || ''}`
                          : pt?.status === 'PERMISSION_RESTRICTED'
                            ? 'Restricted'
                            : 'Unavailable'}
                      </span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {tab === 'ACTIONS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>Evidence-Backed Next Best Actions</h3>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                {nbaData?.humanApprovalNotice || 'Advisory recommendations grounded in verified company records. Human approval is always required.'}
              </div>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadNba()} disabled={loadingNba}>
              <RefreshCw size={14} /> {loadingNba ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>

          {nbaError && (
            <div style={{ padding: '0.75rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.84rem' }}>
              {nbaError}
            </div>
          )}

          {loadingNba && !nbaData ? (
            <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Evaluating company records…</div>
          ) : (nbaData?.recommendations || []).length === 0 ? (
            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', padding: '1rem', fontSize: '0.86rem', color: 'var(--text-muted)' }}>
              No urgent next-best-action recommendations triggered from current company records.
            </div>
          ) : (
            (nbaData.recommendations || []).map((rec: any) => (
              <div
                key={rec.id}
                style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-medium)',
                  borderRadius: 'var(--radius-md)',
                  padding: '1rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.45rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.94rem' }}>{rec.recommendation}</strong>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: rec.priority === 'HIGH' ? 'rgba(239,68,68,0.18)' : 'rgba(245,158,11,0.18)', color: rec.priority === 'HIGH' ? '#fca5a5' : '#fbbf24' }}>
                      {rec.priority}
                    </span>
                    <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: 'rgba(59,130,246,0.16)', color: '#60a5fa' }}>
                      {rec.evidenceQuality}
                    </span>
                    <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: 'rgba(148,163,184,0.16)', color: '#cbd5e1' }}>
                      Permission: {rec.requiredPermission}
                    </span>
                  </div>
                </div>
                <div style={{ fontSize: '0.83rem', color: 'var(--text-secondary)' }}>{rec.reason}</div>
                {Array.isArray(rec.supportingEvidence) && rec.supportingEvidence.length > 0 && (
                  <ul style={{ margin: '0.2rem 0 0 1.1rem', padding: 0, fontSize: '0.79rem', color: 'var(--text-muted)' }}>
                    {rec.supportingEvidence.map((ev: string, i: number) => (
                      <li key={i}>{ev}</li>
                    ))}
                  </ul>
                )}
                <div style={{ fontSize: '0.79rem', color: 'var(--brand-gold)', marginTop: '0.2rem' }}>
                  Suggested Next Step (Human Approval Required): {rec.suggestedNextStep}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'OPPORTUNITIES' && (
        <BusinessIntelligenceWorkspace key={`ins-bi-${organizationId}`} />
      )}
    </div>
  );
};
