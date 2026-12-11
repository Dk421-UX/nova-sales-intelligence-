import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { WorkspaceSectionKey } from '../../utils/appRouter.ts';

type ActionStatus = 'NEW' | 'IN_PROGRESS' | 'COMPLETED' | 'DISMISSED' | 'NEEDS_REVIEW';

interface InsightsActionsPanelProps {
  organizationId: string;
  propertiesEnabled: boolean;
  onNavigate: (section: WorkspaceSectionKey) => void;
  onAskAi: (prompt: string, context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }) => void;
}

const STATUS_META: Record<ActionStatus, { label: string; color: string; bg: string }> = {
  NEW: { label: 'New', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  IN_PROGRESS: { label: 'In Progress', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  COMPLETED: { label: 'Completed', color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  DISMISSED: { label: 'Dismissed', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
  NEEDS_REVIEW: { label: 'Needs Review', color: '#c084fc', bg: 'rgba(168,85,247,0.16)' },
};

const EVIDENCE_LABEL: Record<string, string> = {
  HIGH_VERIFIED: 'Verified Evidence',
  MODERATE_PARTIAL: 'Moderate Evidence',
  LOW_LIMITED: 'Limited Evidence',
};

function mapActionRoute(category: string, propertiesEnabled: boolean): { section: WorkspaceSectionKey; label: string } {
  switch (category) {
    case 'FOLLOW_UP':
      return { section: 'RETENTION', label: 'Open Follow-ups' };
    case 'RECORD_CONFLICT':
    case 'INCOMPLETE_PROFILE':
      return { section: 'QUALITY', label: 'Open Data Hub Review' };
    case 'PROPERTY_MATCH':
      return propertiesEnabled
        ? { section: 'PROPERTIES', label: 'Open Property Matching' }
        : { section: 'CUSTOMERS', label: 'Open Customers' };
    case 'CAMPAIGN_CONSENT':
      return { section: 'CAMPAIGNS', label: 'Open Campaigns' };
    case 'FAILED_COMMUNICATION':
      return { section: 'COMMUNICATIONS', label: 'Review Communications' };
    default:
      return { section: 'CUSTOMERS', label: 'Inspect Records' };
  }
}

export const InsightsActionsPanel: React.FC<InsightsActionsPanelProps> = ({
  organizationId,
  propertiesEnabled,
  onNavigate,
  onAskAi,
}) => {
  const storageKey = `viyaan_nba_status_${organizationId}`;
  const [nbaData, setNbaData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMap, setStatusMap] = useState<Record<string, ActionStatus>>({});

  useEffect(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      setStatusMap(saved ? JSON.parse(saved) : {});
    } catch {
      setStatusMap({});
    }
  }, [storageKey]);

  const setItemStatus = (id: string, next: ActionStatus) => {
    setStatusMap(prev => {
      const updated = { ...prev, [id]: next };
      try {
        localStorage.setItem(storageKey, JSON.stringify(updated));
      } catch {}
      return updated;
    });
  };

  const loadActions = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getNextBestActions();
      setNbaData(res);
    } catch (err: any) {
      setError(err?.message || 'Unable to load recommended actions.');
      setNbaData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadActions();
  }, [organizationId]);

  const recommendations: any[] = (nbaData?.recommendations || []).filter((r: any) =>
    propertiesEnabled ? true : r.category !== 'PROPERTY_MATCH'
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <CheckCircle2 size={17} color="var(--brand-gold)" /> Recommended Actions
          </h3>
          <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
            {nbaData?.humanApprovalNotice || 'Prioritized, evidence-backed actions derived from authorized company records. Human approval is always required.'}
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadActions()} disabled={loading}>
          <RefreshCw size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}

      {loading && !nbaData ? (
        <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
          Evaluating authorized workspace records…
        </div>
      ) : recommendations.length === 0 ? (
        <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem' }}>
          <ShieldCheck size={28} color="#34d399" style={{ margin: '0 auto 0.5rem' }} />
          <div style={{ color: '#fff', fontWeight: 600, marginBottom: '0.25rem' }}>No Urgent Actions Pending</div>
          <div>
            No follow-up, data-quality, campaign consent, or communication issues are currently triggered from your workspace records.
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
          {recommendations.map(rec => {
            const currentStatus: ActionStatus = statusMap[rec.id] || 'NEW';
            const stMeta = STATUS_META[currentStatus];
            const route = mapActionRoute(rec.category, propertiesEnabled);
            return (
              <div key={rec.id} className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginBottom: '0.3rem' }}>
                      <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.15rem 0.5rem', borderRadius: 999, background: rec.priority === 'HIGH' ? 'rgba(239,68,68,0.18)' : 'rgba(245,158,11,0.18)', color: rec.priority === 'HIGH' ? '#fca5a5' : '#fde68a' }}>
                        {rec.priority} Priority
                      </span>
                      <span style={{ fontSize: '0.7rem', fontWeight: 600, padding: '0.15rem 0.5rem', borderRadius: 999, background: 'rgba(59,130,246,0.16)', color: '#93c5fd' }}>
                        {EVIDENCE_LABEL[rec.evidenceQuality] || rec.evidenceQuality}
                      </span>
                      <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.15rem 0.5rem', borderRadius: 999, color: stMeta.color, background: stMeta.bg }}>
                        {stMeta.label}
                      </span>
                    </div>
                    <strong style={{ color: '#fff', fontSize: '0.96rem' }}>{rec.recommendation}</strong>
                  </div>

                  <select
                    aria-label={`Status for ${rec.recommendation}`}
                    value={currentStatus}
                    onChange={e => setItemStatus(rec.id, e.target.value as ActionStatus)}
                    style={{ width: 'auto', fontSize: '0.78rem', padding: '0.35rem 0.6rem' }}
                  >
                    <option value="NEW">Status: New</option>
                    <option value="IN_PROGRESS">Status: In Progress</option>
                    <option value="NEEDS_REVIEW">Status: Needs Review</option>
                    <option value="COMPLETED">Status: Completed</option>
                    <option value="DISMISSED">Status: Dismissed</option>
                  </select>
                </div>

                <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', lineHeight: 1.5 }}>{rec.reason}</div>

                {Array.isArray(rec.supportingEvidence) && rec.supportingEvidence.length > 0 && (
                  <div style={{ background: '#0f172a', borderRadius: 8, padding: '0.65rem 0.85rem', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '0.25rem' }}>
                      Supporting Evidence
                    </div>
                    <ul style={{ margin: '0 0 0 1rem', padding: 0, fontSize: '0.8rem', color: '#cbd5e1', display: 'grid', gap: '0.2rem' }}>
                      {rec.supportingEvidence.map((ev: string, i: number) => (
                        <li key={i}>{ev}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div style={{ fontSize: '0.8rem', color: 'var(--brand-gold)' }}>
                  <strong>Suggested next step:</strong> {rec.suggestedNextStep}
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', paddingTop: '0.45rem', borderTop: '1px solid var(--border-subtle)' }}>
                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => onNavigate(route.section)}>
                      {route.label} <ArrowRight size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        onAskAi(`Explain why this action is recommended and what details I should check first: "${rec.recommendation}".`, {
                          contextLabel: `Recommended Action`,
                        })
                      }
                    >
                      <Sparkles size={13} /> Ask AI
                    </button>
                  </div>
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Human approval required · Permission: {rec.requiredPermission}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
