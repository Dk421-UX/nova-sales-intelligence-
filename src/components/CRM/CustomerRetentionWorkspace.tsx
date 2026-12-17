import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CalendarClock,
  CheckCircle2,
  Filter,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Trash2,
  Users,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';

type RetentionSubTab = 'overview' | 'attention' | 'insights' | 'segments' | 'followups' | 'activities';

const FOLLOWUP_BADGE: Record<string, { color: string; bg: string }> = {
  OVERDUE: { color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  DUE: { color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  PENDING: { color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  COMPLETED: { color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  CANCELLED: { color: '#94a3b8', bg: 'rgba(148,163,184,0.14)' },
};

export const CustomerRetentionWorkspace: React.FC<{ organizationId: string; dataVersion?: number }> = ({ organizationId, dataVersion = 0 }) => {
  const [subTab, setSubTab] = useState<RetentionSubTab>('overview');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [dashboard, setDashboard] = useState<any | null>(null);
  const [phase2Summary, setPhase2Summary] = useState<any | null>(null);
  const [attentionQueue, setAttentionQueue] = useState<{ items: any[]; total: number; limit: number; offset: number }>({
    items: [],
    total: 0,
    limit: 25,
    offset: 0,
  });
  const [attentionCohortFilter, setAttentionCohortFilter] = useState('ALL');
  const [attentionOnlyNeeds, setAttentionOnlyNeeds] = useState(true);
  const [recommendations, setRecommendations] = useState<any[]>([]);
  const [segments, setSegments] = useState<any[]>([]);
  const [followups, setFollowups] = useState<any[]>([]);
  const [activities, setActivities] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [teamMembers, setTeamMembers] = useState<any[]>([]);

  // Config form
  const [industryAdapter, setIndustryAdapter] = useState<'universal' | 'real_estate'>('real_estate');
  const [inactivityDays, setInactivityDays] = useState(60);

  // Segment Builder state
  const [segName, setSegName] = useState('');
  const [segDesc, setSegDesc] = useState('');
  const [segLogic, setSegLogic] = useState<'AND' | 'OR'>('AND');
  const [segField, setSegField] = useState('has_purchases');
  const [segOperator, setSegOperator] = useState('is_true');
  const [segValue, setSegValue] = useState('');
  const [segConditions, setSegConditions] = useState<any[]>([]);
  const [segPreview, setSegPreview] = useState<any | null>(null);
  const [activeSegmentMembers, setActiveSegmentMembers] = useState<{ name: string; members: any[] } | null>(null);

  // Follow-up form state
  const [fupCustomerId, setFupCustomerId] = useState('');
  const [fupAssigneeId, setFupAssigneeId] = useState('');
  const [fupTitle, setFupTitle] = useState('');
  const [fupCategory, setFupCategory] = useState('General Follow-up');
  const [fupDueAt, setFupDueAt] = useState(() => new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 16));
  const [fupNotes, setFupNotes] = useState('');

  // Activity form state
  const [actCustomerId, setActCustomerId] = useState('');
  const [actType, setActType] = useState('FOLLOWUP_CALL');
  const [actTitle, setActTitle] = useState('');
  const loadRequestRef = useRef(0);

  const loadAll = async (requestVersion = ++loadRequestRef.current) => {
    setLoading(true);
    setError(null);
    try {
      const [dashRes, p2SumRes, p2QueueRes, recRes, segRes, fupRes, actRes, custRes, memRes] = await Promise.all([
        api.getRetentionDashboard(),
        api.getPhase2RetentionSummary().catch(() => ({ summary: null })),
        api.getPhase2AttentionQueue({ limit: 25, offset: 0, onlyNeedsAttention: attentionOnlyNeeds, cohort: attentionCohortFilter }).catch(() => ({ items: [], total: 0, limit: 25, offset: 0 })),
        api.listRetentionRecommendations(),
        api.listCustomerSegments(),
        api.listCustomerFollowups(),
        api.listCustomerActivities(),
        api.listCustomers().catch(() => ({ customers: [] })),
        organizationId ? api.listWorkspaceMembers(organizationId).catch(() => ({ members: [] })) : Promise.resolve({ members: [] }),
      ]);
      if (requestVersion !== loadRequestRef.current) return;
      setDashboard(dashRes.dashboard);
      setPhase2Summary(p2SumRes.summary || null);
      setAttentionQueue({
        items: p2QueueRes.items || [],
        total: p2QueueRes.total || 0,
        limit: p2QueueRes.limit || 25,
        offset: p2QueueRes.offset || 0,
      });
      if (dashRes.dashboard?.config) {
        setIndustryAdapter(dashRes.dashboard.config.industryAdapter || 'universal');
        setInactivityDays(dashRes.dashboard.config.inactivityDays || 60);
      }
      setRecommendations(recRes.recommendations || []);
      setSegments(segRes.segments || []);
      setFollowups(fupRes.followups || []);
      setActivities(actRes.activities || []);
      setCustomers(custRes.customers || []);
      setTeamMembers((memRes.members || []).filter((m: any) => m.status === 'ACTIVE'));
    } catch (err: any) {
      if (requestVersion !== loadRequestRef.current) return;
      setError(err?.message || 'Unable to load customer insights.');
    } finally {
      if (requestVersion === loadRequestRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll(++loadRequestRef.current);
  }, [organizationId, dataVersion]);

  const handleRefreshInsights = async () => {
    setRefreshing(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.refreshRetentionInsights();
      setNotice(
        `Insights refreshed: evaluated ${res.summary.customersEvaluated} customer(s), recorded ${res.summary.transitionsRecorded} lifecycle update(s), and generated ${res.summary.recommendationsGenerated} evidence-backed opportunity item(s).`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to refresh insights.');
    } finally {
      setRefreshing(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await api.updateRetentionConfig({ industryAdapter, inactivityDays: Number(inactivityDays) });
      setNotice('Customer lifecycle settings saved.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to save lifecycle settings.');
    }
  };

  const handleAddCondition = () => {
    const cond: any = { field: segField, operator: segOperator };
    if (!['is_true', 'is_false'].includes(segOperator)) {
      cond.value = ['min_purchases', 'inactive_days_gt'].includes(segField) ? Number(segValue || 1) : segValue;
    }
    setSegConditions(prev => [...prev, cond]);
    setSegValue('');
  };

  const handlePreviewSegment = async () => {
    setError(null);
    try {
      const res = await api.previewCustomerSegment({ logicOperator: segLogic, conditions: segConditions });
      setSegPreview(res.preview);
    } catch (err: any) {
      setError(err?.message || 'Segment preview failed.');
    }
  };

  const handleSaveSegment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!segName.trim()) return;
    setError(null);
    setNotice(null);
    try {
      await api.createCustomerSegment({
        name: segName.trim(),
        description: segDesc.trim() || undefined,
        logicOperator: segLogic,
        conditions: segConditions,
      });
      setSegName('');
      setSegDesc('');
      setSegConditions([]);
      setSegPreview(null);
      setNotice('Customer segment saved.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to save customer segment.');
    }
  };

  const handleViewSegmentMembers = async (seg: any) => {
    setError(null);
    try {
      const res = await api.getSegmentMembers(seg.id);
      setActiveSegmentMembers({ name: seg.name, members: res.members || [] });
    } catch (err: any) {
      setError(err?.message || 'Unable to load segment members.');
    }
  };

  const handleCreateFollowup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fupCustomerId || !fupTitle.trim()) return;
    setError(null);
    setNotice(null);
    try {
      await api.createCustomerFollowup({
        customerId: fupCustomerId,
        assignedToUserId: fupAssigneeId || undefined,
        category: fupCategory,
        title: fupTitle.trim(),
        notes: fupNotes.trim() || undefined,
        dueAt: new Date(fupDueAt).toISOString(),
      });
      setFupTitle('');
      setFupNotes('');
      setNotice('Follow-up scheduled cleanly.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to create follow-up.');
    }
  };

  const handleFollowupStatus = async (id: string, status: 'COMPLETED' | 'CANCELLED') => {
    setError(null);
    try {
      await api.updateCustomerFollowup(id, { status });
      setNotice(`Follow-up marked ${status.toLowerCase()}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to update follow-up.');
    }
  };

  const handleRecAction = async (id: string, status: 'ACTIONED' | 'DISMISSED') => {
    setError(null);
    try {
      await api.updateRetentionRecommendation(id, status);
      setNotice(`Opportunity marked ${status.toLowerCase()}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to update opportunity.');
    }
  };

  const handleLogActivity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actCustomerId || !actTitle.trim()) return;
    setError(null);
    try {
      await api.logCustomerActivity({ customerId: actCustomerId, activityType: actType, title: actTitle.trim() });
      setActTitle('');
      setNotice('Customer activity recorded.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to record activity.');
    }
  };

  const metrics = dashboard?.metrics;
  const openRecs = recommendations.filter(r => r.status === 'OPEN');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Header */}
      <div className="card" style={{ padding: '1.25rem 1.4rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700, color: '#f8fafc' }}>
            Customer Insights &amp; Retention
          </h2>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.86rem', color: '#94a3b8' }}>
            Track customer relationships, build reusable customer groups, identify follow-up opportunities, and manage team follow-ups.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading || refreshing}>
            <RefreshCw size={14} /> Reload
          </button>
          <button className="btn btn-primary btn-sm" onClick={handleRefreshInsights} disabled={refreshing}>
            <Sparkles size={14} /> {refreshing ? 'Refreshing...' : 'Refresh Insights'}
          </button>
        </div>
      </div>

      {error && <div style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.86rem' }}>{error}</div>}
      {notice && <div style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.86rem' }}>{notice}</div>}

      {/* Sub-navigation */}
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
        {[
          { id: 'overview', label: 'Retention Overview', icon: CheckCircle2 },
          { id: 'attention', label: `Needs Attention (${attentionQueue.items.filter(i => i.needsAttention).length})`, icon: Users },
          { id: 'insights', label: `Follow-up Opportunities (${openRecs.length})`, icon: Sparkles },
          { id: 'segments', label: `Customer Segments (${segments.length})`, icon: Filter },
          { id: 'followups', label: `Follow-ups (${followups.filter(f => f.status === 'PENDING').length})`, icon: CalendarClock },
          { id: 'activities', label: `Activity History (${activities.length})`, icon: Activity },
        ].map(t => {
          const Icon = t.icon;
          return (
            <button key={t.id} className={`btn btn-sm ${subTab === t.id ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab(t.id as RetentionSubTab)}>
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>Loading customer retention intelligence...</div>
      ) : (
        <>
          {/* 1B. PHASE 2 NEEDS ATTENTION & HISTORICAL COHORT QUEUE */}
          {subTab === 'attention' && (
            <div className="card" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.02rem', color: '#f8fafc' }}>
                    Customer Lifecycle &amp; Attention Queue
                  </h3>
                  <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: '#94a3b8' }}>
                    Evidence-backed retention priorities with historical relationship cohorts, data confidence, and contact permission.
                  </p>
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <select
                    aria-label="Filter by historical cohort"
                    value={attentionCohortFilter}
                    onChange={async e => {
                      const next = e.target.value;
                      setAttentionCohortFilter(next);
                      const qRes = await api.getPhase2AttentionQueue({ limit: 25, offset: 0, cohort: next, onlyNeedsAttention: attentionOnlyNeeds }).catch(() => ({ items: [], total: 0, limit: 25, offset: 0 }));
                      setAttentionQueue({ items: qRes.items || [], total: qRes.total || 0, limit: qRes.limit || 25, offset: qRes.offset || 0 });
                    }}
                    className="form-input"
                    style={{ fontSize: '0.8rem', minHeight: 34 }}
                  >
                    <option value="ALL">All Historical Cohorts</option>
                    <option value="VERY_OLD">Very Old (5+ yrs)</option>
                    <option value="OLD">Old (2-5 yrs)</option>
                    <option value="RECENT">Recent (&lt;2 yrs)</option>
                    <option value="UNKNOWN_DATE">Unknown Date</option>
                  </select>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                    <input
                      type="checkbox"
                      checked={attentionOnlyNeeds}
                      onChange={async e => {
                        const checked = e.target.checked;
                        setAttentionOnlyNeeds(checked);
                        const qRes = await api.getPhase2AttentionQueue({ limit: 25, offset: 0, cohort: attentionCohortFilter, onlyNeedsAttention: checked }).catch(() => ({ items: [], total: 0, limit: 25, offset: 0 }));
                        setAttentionQueue({ items: qRes.items || [], total: qRes.total || 0, limit: qRes.limit || 25, offset: qRes.offset || 0 });
                      }}
                    />
                    Needs Attention Only
                  </label>
                </div>
              </div>

              {phase2Summary && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '0.65rem' }}>
                  {[
                    { label: 'Very Old (5+ yrs)', value: phase2Summary.historicalCohortCounts?.VERY_OLD ?? 0, color: '#f59e0b' },
                    { label: 'Old (2-5 yrs)', value: phase2Summary.historicalCohortCounts?.OLD ?? 0, color: '#38bdf8' },
                    { label: 'Recent (<2 yrs)', value: phase2Summary.historicalCohortCounts?.RECENT ?? 0, color: '#34d399' },
                    { label: 'Overdue Follow-ups', value: phase2Summary.overdueFollowups ?? 0, color: '#f87171' },
                    { label: 'Opted-In Permitted', value: phase2Summary.optedInPermitted ?? 0, color: '#6ee7b7' },
                    { label: 'Suppressed / Opt-Out', value: phase2Summary.suppressedOrOptedOut ?? 0, color: '#fca5a5' },
                  ].map(card => (
                    <div key={card.label} style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(15,23,42,0.7)', border: '1px solid var(--border-subtle)' }}>
                      <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>{card.label}</div>
                      <strong style={{ fontSize: '1.15rem', color: card.color }}>{card.value}</strong>
                    </div>
                  ))}
                </div>
              )}

              {attentionQueue.items.length === 0 ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: '#94a3b8', fontSize: '0.86rem' }}>
                  No customers currently match this attention filter. Once customer datasets are imported, evidence-backed priorities will appear here automatically.
                </div>
              ) : (
                <div className="saas-table-wrap">
                  <table className="inventory-table" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>Customer</th>
                        <th>Lifecycle &amp; Cohort</th>
                        <th>Why Attention Needed</th>
                        <th>Confidence</th>
                        <th>Suggested Action</th>
                        <th>Contact Permission</th>
                      </tr>
                    </thead>
                    <tbody>
                      {attentionQueue.items.map(item => (
                        <tr key={item.customerId}>
                          <td>
                            <div style={{ fontWeight: 600, color: '#fff' }}>{item.customerName}</div>
                            <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>{item.city || '—'}</div>
                          </td>
                          <td>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.14rem 0.45rem', borderRadius: 999, background: 'rgba(56,189,248,0.16)', color: '#7dd3fc', marginRight: 4 }}>
                              {item.lifecycleClass}
                            </span>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.14rem 0.45rem', borderRadius: 999, background: 'rgba(245,158,11,0.16)', color: '#fbbf24' }}>
                              {String(item.historicalCohort || '').replace(/_/g, ' ')}
                            </span>
                          </td>
                          <td style={{ fontSize: '0.8rem', color: '#e2e8f0' }}>
                            <div>{item.whySelected}</div>
                            {Array.isArray(item.evidence) && item.evidence.length > 0 && (
                              <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 2 }}>{item.evidence.slice(0, 2).join(' · ')}</div>
                            )}
                          </td>
                          <td style={{ fontSize: '0.78rem', fontWeight: 600, color: item.dataConfidence === 'HIGH' ? '#6ee7b7' : item.dataConfidence === 'MEDIUM' ? '#fbbf24' : '#fca5a5' }}>
                            {item.dataConfidence}
                          </td>
                          <td style={{ fontSize: '0.79rem', color: '#cbd5e1' }}>{item.suggestedNextAction}</td>
                          <td>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.14rem 0.45rem', borderRadius: 999, background: item.canContact ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)', color: item.canContact ? '#6ee7b7' : '#fca5a5' }}>
                              {String(item.communicationPermission || '').replace(/_/g, ' ')}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* 1. OVERVIEW */}
          {subTab === 'overview' && metrics && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.85rem' }}>
                {[
                  { label: 'Total Customers', value: metrics.totalCustomers },
                  { label: 'New Customers', value: metrics.newCustomers },
                  { label: 'Active Relationships', value: metrics.activeCustomers },
                  { label: 'Repeat Customers', value: metrics.repeatCustomers },
                  { label: 'Inactive Customers', value: metrics.inactiveCustomers },
                  { label: 'Need Follow-up', value: metrics.customersRequiringFollowup },
                  { label: 'Pending Follow-ups', value: metrics.pendingFollowups },
                  { label: 'Overdue Follow-ups', value: metrics.overdueFollowups },
                  { label: 'Unresolved Enquiries', value: metrics.unresolvedEnquiries },
                ].map(kpi => (
                  <div key={kpi.label} className="card" style={{ padding: '1rem 1.15rem' }}>
                    <div style={{ fontSize: '0.74rem', color: '#94a3b8', textTransform: 'uppercase' }}>{kpi.label}</div>
                    <div style={{ fontSize: '1.65rem', fontWeight: 700, color: '#f8fafc', marginTop: '0.25rem' }}>{kpi.value}</div>
                  </div>
                ))}
              </div>

              {/* Lifecycle Breakdown */}
              <div className="card" style={{ padding: '1.25rem 1.4rem' }}>
                <h3 style={{ margin: '0 0 0.85rem', fontSize: '1rem', color: '#f8fafc' }}>Customer Lifecycle Stages</h3>
                {Object.keys(dashboard.lifecycleBreakdown || {}).length === 0 ? (
                  <div style={{ fontSize: '0.86rem', color: '#94a3b8' }}>No customers evaluated yet. Add or import customers and click <strong>Refresh Insights</strong>.</div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.75rem' }}>
                    {Object.entries(dashboard.lifecycleBreakdown).map(([stage, count]) => (
                      <div key={stage} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.16)' }}>
                        <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>{stage.replace(/_/g, ' ')}</div>
                        <div style={{ fontSize: '1.3rem', fontWeight: 700, color: '#38bdf8' }}>{String(count)}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Lifecycle & Industry Configuration */}
              <form className="card" style={{ padding: '1.25rem 1.4rem' }} onSubmit={handleSaveConfig}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.85rem' }}>
                  <Settings2 size={16} color="#38bdf8" />
                  <h3 style={{ margin: 0, fontSize: '1rem', color: '#f8fafc' }}>Lifecycle &amp; Inactivity Settings</h3>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.85rem' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Business Lifecycle Model
                    <select value={industryAdapter} onChange={e => setIndustryAdapter(e.target.value as any)}>
                      <option value="universal">Universal Business Lifecycle</option>
                      <option value="real_estate">Real Estate Customer Lifecycle (Site Visits, Bookings, Projects)</option>
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Inactivity Window (Days)
                    <input type="number" min={7} max={730} value={inactivityDays} onChange={e => setInactivityDays(Number(e.target.value))} />
                  </label>
                </div>
                <div style={{ marginTop: '0.9rem' }}>
                  <button type="submit" className="btn btn-primary btn-sm">Save Lifecycle Settings</button>
                </div>
              </form>
            </div>
          )}

          {/* 2. EVIDENCE-BACKED RETENTION INSIGHTS */}
          {subTab === 'insights' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              {recommendations.length === 0 ? (
                <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                  No follow-up opportunities detected yet. Click <strong>Refresh Insights</strong> to evaluate your current customer records.
                </div>
              ) : (
                recommendations.map(rec => (
                  <div key={rec.id} className="card" style={{ padding: '1.1rem 1.3rem', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.9rem' }}>
                    <div style={{ flex: 1, minWidth: 240 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span style={{ padding: '0.15rem 0.55rem', borderRadius: 999, fontSize: '0.72rem', fontWeight: 600, color: '#38bdf8', background: 'rgba(56,189,248,0.14)' }}>
                          {rec.category}
                        </span>
                        <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>{String(rec.evidence_strength).replace(/_/g, ' ')}</span>
                      </div>
                      <div style={{ fontWeight: 700, color: '#f8fafc', fontSize: '0.96rem', marginTop: '0.35rem' }}>
                        {rec.customer_name || rec.customer_id} — {rec.title}
                      </div>
                      <p style={{ margin: '0.3rem 0', fontSize: '0.85rem', color: '#cbd5e1' }}>{rec.explanation}</p>
                      <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                        <strong>Suggested Next Step:</strong> {rec.suggested_action}
                      </div>
                    </div>
                    {rec.status === 'OPEN' ? (
                      <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                        <button
                          className="btn btn-primary btn-sm"
                          onClick={() => {
                            setFupCustomerId(rec.customer_id);
                            setFupTitle(rec.title);
                            setFupCategory(rec.category);
                            setSubTab('followups');
                          }}
                        >
                          <CalendarClock size={14} /> Schedule Follow-up
                        </button>
                        <button className="btn btn-secondary btn-sm" onClick={() => handleRecAction(rec.id, 'ACTIONED')}>
                          Mark Done
                        </button>
                        <button className="btn btn-secondary btn-sm" onClick={() => handleRecAction(rec.id, 'DISMISSED')}>
                          Dismiss
                        </button>
                      </div>
                    ) : (
                      <span style={{ fontSize: '0.78rem', color: '#6ee7b7' }}>{rec.status}</span>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {/* 3. CUSTOMER SEGMENTS */}
          {subTab === 'segments' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
              <form className="card" style={{ padding: '1.25rem 1.4rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }} onSubmit={handleSaveSegment}>
                <h3 style={{ margin: 0, fontSize: '1rem', color: '#f8fafc' }}>Create Customer Segment</h3>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                  <input type="text" required value={segName} onChange={e => setSegName(e.target.value)} placeholder="Segment name (e.g. Repeat Buyers in Chennai)" />
                  <input type="text" value={segDesc} onChange={e => setSegDesc(e.target.value)} placeholder="Short description (optional)" />
                  <select value={segLogic} onChange={e => setSegLogic(e.target.value as 'AND' | 'OR')}>
                    <option value="AND">Match ALL rules (AND)</option>
                    <option value="OR">Match ANY rule (OR)</option>
                  </select>
                </div>

                {/* Add Rule Row */}
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <select value={segField} onChange={e => setSegField(e.target.value)} style={{ flex: 1, minWidth: 160 }}>
                    <option value="has_purchases">Has Purchases</option>
                    <option value="min_purchases">Minimum Purchases</option>
                    <option value="project_name">Associated Project</option>
                    <option value="city">City</option>
                    <option value="lifecycle_stage">Lifecycle Stage</option>
                    <option value="has_enquiries">Has Enquiries</option>
                    <option value="unresolved_enquiry">Unresolved Enquiry</option>
                    <option value="missing_contact">Missing Phone or Email</option>
                    <option value="inactive_days_gt">Inactive Days &gt;=</option>
                  </select>
                  <select value={segOperator} onChange={e => setSegOperator(e.target.value)} style={{ width: 140 }}>
                    <option value="is_true">Is Yes</option>
                    <option value="is_false">Is No</option>
                    <option value="eq">Equals</option>
                    <option value="contains">Contains</option>
                    <option value="gte">At least (&gt;=)</option>
                  </select>
                  {!['is_true', 'is_false'].includes(segOperator) && (
                    <input type="text" value={segValue} onChange={e => setSegValue(e.target.value)} placeholder="Value..." style={{ flex: 1, minWidth: 130 }} />
                  )}
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handleAddCondition}>
                    <Plus size={14} /> Add Rule
                  </button>
                </div>

                {segConditions.length > 0 && (
                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                    {segConditions.map((c, idx) => (
                      <span key={idx} style={{ padding: '0.25rem 0.6rem', borderRadius: 999, background: 'rgba(56,189,248,0.14)', color: '#7dd3fc', fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                        {c.field} {c.operator} {c.value !== undefined ? String(c.value) : ''}
                        <button type="button" onClick={() => setSegConditions(prev => prev.filter((_, i) => i !== idx))} style={{ color: '#f87171' }}>×</button>
                      </span>
                    ))}
                  </div>
                )}

                <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handlePreviewSegment}>
                    Preview Matching Customers
                  </button>
                  <button type="submit" className="btn btn-primary btn-sm">Save Segment</button>
                </div>

                {segPreview && (
                  <div style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    Matched <strong>{segPreview.memberCount}</strong> of {segPreview.totalEvaluated} customer(s).
                  </div>
                )}
              </form>

              {/* Saved Segments List */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.85rem' }}>
                {segments.map(seg => (
                  <div key={seg.id} className="card" style={{ padding: '1.1rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                      <div style={{ fontWeight: 700, color: '#f8fafc' }}>{seg.name}</div>
                      <span style={{ fontSize: '0.78rem', color: '#38bdf8', fontWeight: 600 }}>{seg.last_member_count} customer(s)</span>
                    </div>
                    {seg.description && <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>{seg.description}</div>}
                    <div style={{ display: 'flex', gap: '0.45rem', marginTop: '0.35rem' }}>
                      <button className="btn btn-secondary btn-sm" onClick={() => handleViewSegmentMembers(seg)}>
                        <Users size={13} /> View Members
                      </button>
                      <button className="btn btn-secondary btn-sm" onClick={() => api.deleteCustomerSegment(seg.id).then(() => loadAll())}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {activeSegmentMembers && (
                <div className="card" style={{ padding: '1.15rem 1.3rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
                    <h4 style={{ margin: 0, color: '#f8fafc' }}>Segment Members — {activeSegmentMembers.name} ({activeSegmentMembers.members.length})</h4>
                    <button className="btn btn-secondary btn-sm" onClick={() => setActiveSegmentMembers(null)}>Close</button>
                  </div>
                  <div className="saas-table-wrap">
                    <table className="inventory-table" style={{ width: '100%' }}>
                      <thead>
                        <tr><th>Customer</th><th>City</th><th>Stage</th><th>Purchases</th></tr>
                      </thead>
                      <tbody>
                        {activeSegmentMembers.members.map((m: any) => (
                          <tr key={m.id}>
                            <td>{m.customerName}</td>
                            <td>{m.city || '—'}</td>
                            <td>{String(m.lifecycleStage || '').replace(/_/g, ' ')}</td>
                            <td>{m.purchaseCount}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 4. FOLLOW-UP MANAGEMENT */}
          {subTab === 'followups' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
              <form className="card" style={{ padding: '1.25rem 1.4rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }} onSubmit={handleCreateFollowup}>
                <h3 style={{ margin: 0, fontSize: '1rem', color: '#f8fafc' }}>Schedule Employee Follow-up</h3>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                  <select required value={fupCustomerId} onChange={e => setFupCustomerId(e.target.value)}>
                    <option value="">Select Customer *</option>
                    {customers.map(c => <option key={c.id} value={c.id}>{c.customer_name}</option>)}
                  </select>
                  <select value={fupAssigneeId} onChange={e => setFupAssigneeId(e.target.value)}>
                    <option value="">Assign to Myself</option>
                    {teamMembers.map(m => <option key={m.userId} value={m.userId}>{m.displayName || m.email}</option>)}
                  </select>
                  <input type="text" required value={fupTitle} onChange={e => setFupTitle(e.target.value)} placeholder="Follow-up task title *" />
                  <input type="datetime-local" required value={fupDueAt} onChange={e => setFupDueAt(e.target.value)} />
                </div>
                <input type="text" value={fupNotes} onChange={e => setFupNotes(e.target.value)} placeholder="Notes or context (optional)" />
                <div>
                  <button type="submit" className="btn btn-primary btn-sm"><CalendarClock size={14} /> Schedule Follow-up</button>
                </div>
              </form>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
                {followups.length === 0 ? (
                  <div className="card" style={{ padding: '1.75rem', textAlign: 'center', color: '#94a3b8' }}>No follow-ups scheduled yet.</div>
                ) : (
                  followups.map(f => {
                    const badge = FOLLOWUP_BADGE[f.displayStatus] || FOLLOWUP_BADGE.PENDING;
                    return (
                      <div key={f.id} className="card" style={{ padding: '1rem 1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                            <span style={{ padding: '0.15rem 0.55rem', borderRadius: 999, fontSize: '0.72rem', fontWeight: 600, color: badge.color, background: badge.bg }}>
                              {f.displayStatus}
                            </span>
                            <strong style={{ color: '#f8fafc' }}>{f.title}</strong>
                          </div>
                          <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                            Customer: <strong>{f.customer_name || f.customer_id}</strong> · Due: {new Date(f.due_at).toLocaleString()}
                            {f.assigned_to_name ? ` · Assigned to ${f.assigned_to_name}` : ''}
                          </div>
                          {f.notes && <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: '0.2rem' }}>{f.notes}</div>}
                        </div>
                        {f.status === 'PENDING' && (
                          <div style={{ display: 'flex', gap: '0.45rem' }}>
                            <button className="btn btn-primary btn-sm" onClick={() => handleFollowupStatus(f.id, 'COMPLETED')}>
                              <CheckCircle2 size={14} /> Complete
                            </button>
                            <button className="btn btn-secondary btn-sm" onClick={() => handleFollowupStatus(f.id, 'CANCELLED')}>
                              <XCircle size={14} /> Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* 5. ACTIVITY HISTORY */}
          {subTab === 'activities' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <form className="card" style={{ padding: '1.15rem 1.35rem', display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }} onSubmit={handleLogActivity}>
                <select required value={actCustomerId} onChange={e => setActCustomerId(e.target.value)} style={{ minWidth: 180, flex: 1 }}>
                  <option value="">Select Customer *</option>
                  {customers.map(c => <option key={c.id} value={c.id}>{c.customer_name}</option>)}
                </select>
                <select value={actType} onChange={e => setActType(e.target.value)} style={{ width: 175 }}>
                  <option value="FOLLOWUP_CALL">Phone Follow-up</option>
                  <option value="SITE_VISIT">Site Visit</option>
                  <option value="MEETING">Customer Meeting</option>
                  <option value="NOTE">Relationship Note</option>
                </select>
                <input type="text" required value={actTitle} onChange={e => setActTitle(e.target.value)} placeholder="Summary of interaction..." style={{ flex: 2, minWidth: 200 }} />
                <button type="submit" className="btn btn-primary btn-sm">Log Activity</button>
              </form>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                {activities.length === 0 ? (
                  <div className="card" style={{ padding: '1.75rem', textAlign: 'center', color: '#94a3b8' }}>No customer activities recorded yet.</div>
                ) : (
                  activities.map(a => (
                    <div key={a.id} className="card" style={{ padding: '0.9rem 1.15rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div>
                        <div style={{ fontWeight: 600, color: '#f8fafc', fontSize: '0.9rem' }}>
                          {a.customer_name || a.customer_id} — {a.title}
                        </div>
                        <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                          {String(a.activity_type).replace(/_/g, ' ')} · Source: {a.source}
                        </div>
                      </div>
                      <div style={{ fontSize: '0.76rem', color: '#64748b' }}>{new Date(a.occurred_at).toLocaleString()}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
