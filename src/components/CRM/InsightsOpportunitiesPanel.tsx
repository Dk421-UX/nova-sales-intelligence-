import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Compass,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { WorkspaceSectionKey } from '../../utils/appRouter.ts';

type OppCategoryFilter = 'ALL' | 'CUSTOMER_RETENTION' | 'FOLLOW_UP' | 'PROPERTY_INVENTORY' | 'DATA_QUALITY';

interface InsightsOpportunitiesPanelProps {
  organizationId: string;
  propertiesEnabled: boolean;
  onNavigate: (section: WorkspaceSectionKey) => void;
  onAskAi: (prompt: string, context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }) => void;
}

const PRIO_BADGE: Record<string, { label: string; color: string; bg: string; explain: string }> = {
  HIGH: {
    label: 'High Priority',
    color: '#fca5a5',
    bg: 'rgba(239,68,68,0.16)',
    explain: 'Urgent operational or relationship impact backed by current records.',
  },
  MEDIUM: {
    label: 'Medium Priority',
    color: '#fde68a',
    bg: 'rgba(245,158,11,0.16)',
    explain: 'Valuable improvement or follow-up opportunity worth reviewing soon.',
  },
  LOW: {
    label: 'Low Priority',
    color: '#7dd3fc',
    bg: 'rgba(56,189,248,0.14)',
    explain: 'Informational opportunity when higher-priority items are complete.',
  },
};

function classifyOpportunityCategory(oppType?: string): Exclude<OppCategoryFilter, 'ALL'> {
  const t = String(oppType || '').toUpperCase();
  if (t.includes('FOLLOWUP') || t.includes('ENQUIRY')) return 'FOLLOW_UP';
  if (t.includes('DATA_GAP') || t.includes('CONFLICT')) return 'DATA_QUALITY';
  if (t.includes('INVENTORY') || t.includes('PROJECT')) return 'PROPERTY_INVENTORY';
  return 'CUSTOMER_RETENTION';
}

function getCategoryLabel(cat: Exclude<OppCategoryFilter, 'ALL'>): string {
  if (cat === 'FOLLOW_UP') return 'Follow-up & Enquiries';
  if (cat === 'DATA_QUALITY') return 'Data Quality & Reliability';
  if (cat === 'PROPERTY_INVENTORY') return 'Property & Inventory';
  return 'Customer & Retention';
}

function getTargetSectionForOpportunity(opp: any, propertiesEnabled: boolean): { section: WorkspaceSectionKey; label: string } {
  const cat = classifyOpportunityCategory(opp.opportunity_type || opp.opportunityType);
  if (cat === 'DATA_QUALITY') return { section: 'QUALITY', label: 'Review in Data Hub' };
  if (cat === 'PROPERTY_INVENTORY' && propertiesEnabled) return { section: 'PROPERTIES', label: 'Open Properties' };
  if (cat === 'FOLLOW_UP') return { section: 'RETENTION', label: 'Open Follow-ups' };
  return { section: 'CUSTOMERS', label: 'Open Customers' };
}

export const InsightsOpportunitiesPanel: React.FC<InsightsOpportunitiesPanelProps> = ({
  organizationId,
  propertiesEnabled,
  onNavigate,
  onAskAi,
}) => {
  const [opportunities, setOpportunities] = useState<any[]>([]);
  const [categoryFilter, setCategoryFilter] = useState<OppCategoryFilter>('ALL');
  const [statusFilter, setStatusFilter] = useState<'OPEN' | 'ALL'>('OPEN');
  const [loading, setLoading] = useState(true);
  const [discovering, setDiscovering] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    id: string;
    title: string;
    status: 'REVIEWED' | 'ACTIONED' | 'DISMISSED';
  } | null>(null);

  const loadOpportunities = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listBusinessOpportunities();
      setOpportunities(res.opportunities || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load business opportunities.');
      setOpportunities([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setConfirmAction(null);
    void loadOpportunities();
  }, [organizationId]);

  const handleDiscover = async () => {
    setDiscovering(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.discoverBusinessOpportunities();
      setNotice(
        `Opportunity check complete: found ${res.summary.discoveredCount} evidence-backed item(s) (${res.summary.highPriorityCount} high priority).`
      );
      await loadOpportunities();
    } catch (err: any) {
      setError(err?.message || 'Opportunity discovery could not run.');
    } finally {
      setDiscovering(false);
    }
  };

  const handleExecuteReview = async () => {
    if (!confirmAction) return;
    setBusyId(confirmAction.id);
    setError(null);
    setNotice(null);
    try {
      await api.reviewBusinessOpportunity(confirmAction.id, { status: confirmAction.status });
      setNotice(`Opportunity "${confirmAction.title}" marked as ${confirmAction.status.toLowerCase()}.`);
      setConfirmAction(null);
      await loadOpportunities();
    } catch (err: any) {
      setError(err?.message || 'Could not update opportunity status.');
    } finally {
      setBusyId(null);
    }
  };

  const visibleOpportunities = useMemo(() => {
    return opportunities.filter(opp => {
      const cat = classifyOpportunityCategory(opp.opportunity_type || opp.opportunityType);
      if (!propertiesEnabled && cat === 'PROPERTY_INVENTORY') return false;
      if (categoryFilter !== 'ALL' && cat !== categoryFilter) return false;
      const st = String(opp.status || 'NEW').toUpperCase();
      if (statusFilter === 'OPEN' && (st === 'ACTIONED' || st === 'DISMISSED')) return false;
      return true;
    });
  }, [opportunities, propertiesEnabled, categoryFilter, statusFilter]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      {/* Header */}
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Compass size={17} color="var(--brand-gold)" /> Evidence-Backed Opportunities
          </h3>
          <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
            Practical opportunities discovered from verified workspace records. Priorities reflect operational relevance and evidence strength—not revenue predictions.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleDiscover()} disabled={discovering}>
            <RefreshCw size={14} className={discovering ? 'animate-spin' : ''} /> {discovering ? 'Scanning…' : 'Scan for Opportunities'}
          </button>
          <button
            type="button"
            className="btn btn-outline-gold btn-sm"
            onClick={() =>
              onAskAi('Explain the biggest opportunities in our current data and what evidence supports them.', {
                contextLabel: 'Insights: Opportunities',
              })
            }
          >
            <Sparkles size={14} /> Ask AI
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}
      {notice && (
        <div role="status" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', color: '#6ee7b7', fontSize: '0.84rem' }}>
          {notice}
        </div>
      )}

      {/* Explicit Confirmation Bar for Consequential Status Updates */}
      {confirmAction && (
        <div className="card" style={{ padding: '0.9rem 1.1rem', border: '1px solid rgba(212, 175, 55, 0.45)', background: 'rgba(212, 175, 55, 0.08)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div style={{ fontSize: '0.84rem', color: '#f8fafc' }}>
            Confirm updating <strong>{confirmAction.title}</strong> to <strong>{confirmAction.status}</strong>?
          </div>
          <div style={{ display: 'flex', gap: '0.45rem' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirmAction(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleExecuteReview()} disabled={busyId === confirmAction.id}>
              Confirm {confirmAction.status}
            </button>
          </div>
        </div>
      )}

      {/* Category & Status Filters */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.55rem' }}>
        <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
          {[
            { key: 'ALL' as OppCategoryFilter, label: 'All Categories' },
            { key: 'CUSTOMER_RETENTION' as OppCategoryFilter, label: 'Customer & Retention' },
            { key: 'FOLLOW_UP' as OppCategoryFilter, label: 'Follow-ups' },
            ...(propertiesEnabled ? [{ key: 'PROPERTY_INVENTORY' as OppCategoryFilter, label: 'Property & Inventory' }] : []),
            { key: 'DATA_QUALITY' as OppCategoryFilter, label: 'Data Quality' },
          ].map(f => (
            <button
              key={f.key}
              type="button"
              className={`btn btn-sm ${categoryFilter === f.key ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setCategoryFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <select aria-label="Filter opportunities by status" value={statusFilter} onChange={e => setStatusFilter(e.target.value as any)} style={{ width: 'auto' }}>
          <option value="OPEN">Open Opportunities</option>
          <option value="ALL">Include Completed &amp; Dismissed</option>
        </select>
      </div>

      {/* Opportunity Cards */}
      {loading ? (
        <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
          Evaluating workspace evidence…
        </div>
      ) : visibleOpportunities.length === 0 ? (
        <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem', lineHeight: 1.55 }}>
          <ShieldCheck size={28} color="var(--brand-gold)" style={{ margin: '0 auto 0.5rem' }} />
          <div style={{ color: '#fff', fontWeight: 600, marginBottom: '0.25rem' }}>No Open Opportunities Detected for This Filter</div>
          <div>
            VIYAAN AI only surfaces opportunities supported by verified records. Click <strong>Scan for Opportunities</strong> after importing customer, follow-up, or inventory records.
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {visibleOpportunities.map(opp => {
            const cat = classifyOpportunityCategory(opp.opportunity_type || opp.opportunityType);
            const prio = PRIO_BADGE[String(opp.priority || 'MEDIUM').toUpperCase()] || PRIO_BADGE.MEDIUM;
            const target = getTargetSectionForOpportunity(opp, propertiesEnabled);
            const status = String(opp.status || 'NEW').toUpperCase();
            return (
              <div key={opp.id} className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '0.3rem' }}>
                      <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.15rem 0.5rem', borderRadius: 999, color: prio.color, background: prio.bg }}>
                        {prio.label}
                      </span>
                      <span style={{ fontSize: '0.7rem', fontWeight: 600, padding: '0.15rem 0.5rem', borderRadius: 999, color: '#cbd5e1', background: 'rgba(148,163,184,0.16)' }}>
                        {getCategoryLabel(cat)}
                      </span>
                      <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Status: {status}</span>
                    </div>
                    <strong style={{ color: '#fff', fontSize: '0.96rem' }}>{opp.title}</strong>
                  </div>
                </div>

                <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>{opp.explanation}</div>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                  <strong style={{ color: '#cbd5e1' }}>Why prioritized:</strong> {prio.explain}
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', paddingTop: '0.45rem', borderTop: '1px solid var(--border-subtle)' }}>
                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => onNavigate(target.section)}>
                      {target.label} <ArrowRight size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        onAskAi(`Explain the evidence and best next step for this opportunity: "${opp.title}".`, {
                          customerId: opp.customer_id || null,
                          projectId: opp.project_id || null,
                          contextLabel: `Opportunity: ${opp.title}`,
                        })
                      }
                    >
                      <Sparkles size={13} /> Ask AI
                    </button>
                  </div>

                  {status !== 'ACTIONED' && status !== 'DISMISSED' && (
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setConfirmAction({ id: opp.id, title: opp.title, status: 'ACTIONED' })}
                      >
                        <CheckCircle2 size={13} /> Mark Completed
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setConfirmAction({ id: opp.id, title: opp.title, status: 'DISMISSED' })}
                      >
                        <XCircle size={13} /> Dismiss
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
