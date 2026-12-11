import React, { useEffect, useState } from 'react';
import { BarChart3, Info, RefreshCw, Sparkles } from 'lucide-react';
import { api } from '../../services/api.ts';

interface CampaignPerformancePanelProps {
  organizationId: string;
  onAskAi?: (prompt: string, context?: { contextLabel?: string | null }) => void;
}

function formatRate(numerator: number, denominator: number, denomLabel: string): { value: string; note: string } {
  if (!denominator || denominator <= 0) {
    return { value: 'Unavailable', note: `Requires at least 1 ${denomLabel} event` };
  }
  const pct = Math.round((numerator / denominator) * 1000) / 10;
  return { value: `${pct}%`, note: `${numerator} of ${denominator} ${denomLabel}` };
}

export const CampaignPerformancePanel: React.FC<CampaignPerformancePanelProps> = ({
  organizationId,
  onAskAi,
}) => {
  const [analytics, setAnalytics] = useState<any | null>(null);
  const [executions, setExecutions] = useState<any[]>([]);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [anRes, exRes, cmpRes] = await Promise.all([
        api.getExecutionAnalytics(),
        api.listExecutions().catch(() => ({ executions: [] })),
        api.listStudioCampaigns().catch(() => ({ campaigns: [] })),
      ]);
      setAnalytics(anRes);
      setExecutions(exRes.executions || []);
      setCampaigns(cmpRes.campaigns || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load campaign performance data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [organizationId]);

  const counts = analytics?.analytics || analytics?.summary || analytics || {};
  const queued = Number(counts.queued ?? counts.queuedCount ?? 0);
  const submitted = Number(counts.submitted ?? counts.accepted ?? counts.submittedCount ?? 0);
  const delivered = Number(counts.delivered ?? counts.deliveredCount ?? 0);
  const read = Number(counts.read ?? counts.readCount ?? 0);
  const replied = Number(counts.inboundReplies ?? counts.replied ?? counts.repliesCount ?? 0);
  const failed = Number(counts.failed ?? counts.failedCount ?? 0);
  const suppressed = Number(counts.suppressed ?? counts.suppressedCount ?? 0);
  const unknown = Number(counts.unknown ?? counts.unknownCount ?? 0);

  const deliveryDenominator = submitted + delivered;
  const deliveryRate = formatRate(delivered, deliveryDenominator, 'submitted/confirmed');
  const readRate = formatRate(read, delivered, 'confirmed delivered');
  const replyRate = formatRate(replied, delivered, 'confirmed delivered');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <BarChart3 size={17} color="var(--brand-gold)" /> Campaign Performance &amp; Learning
          </h3>
          <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
            All metrics are derived from real provider delivery and inbound events with explicit denominators. Unavailable rates are never fabricated as 0%.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          {onAskAi && (
            <button
              type="button"
              className="btn btn-outline-gold btn-sm"
              onClick={() =>
                onAskAi('Summarize our campaign delivery performance, failures, and recommended follow-up actions.', {
                  contextLabel: 'Campaign Performance',
                })
              }
            >
              <Sparkles size={14} /> Ask AI to Summarize
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData()} disabled={loading}>
            <RefreshCw size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}

      {/* Explicit-Denominator Rate Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))', gap: '0.75rem' }}>
        {[
          { label: 'Confirmed Delivery Rate', rate: deliveryRate, color: '#34d399' },
          { label: 'Provider Read Rate', rate: readRate, color: '#38bdf8' },
          { label: 'Customer Reply Rate', rate: replyRate, color: 'var(--brand-gold)' },
        ].map(card => (
          <div key={card.label} className="card" style={{ padding: '0.95rem 1.1rem' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{card.label}</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 700, color: card.rate.value === 'Unavailable' ? 'var(--text-muted)' : card.color, marginTop: '0.15rem' }}>
              {card.rate.value}
            </div>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>{card.rate.note}</div>
          </div>
        ))}
      </div>

      {/* Honest Event-Stage Breakdown */}
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ fontWeight: 700, fontSize: '0.94rem', color: '#fff' }}>Real Communication Event Counts</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(130px, 100%), 1fr))', gap: '0.55rem' }}>
          {[
            { label: 'Queued', val: queued, hint: 'In internal queue' },
            { label: 'Submitted', val: submitted, hint: 'Accepted by provider' },
            { label: 'Delivered', val: delivered, hint: 'Provider confirmed' },
            { label: 'Read', val: read, hint: 'Read receipt received' },
            { label: 'Replied', val: replied, hint: 'Inbound reply logged' },
            { label: 'Failed', val: failed, hint: 'Submission/delivery failed' },
            { label: 'Suppressed', val: suppressed, hint: 'Opted-out / blocked' },
            { label: 'Unknown', val: unknown, hint: 'Awaiting reconciliation' },
          ].map(item => (
            <div key={item.label} style={{ background: '#0f172a', padding: '0.7rem 0.8rem', borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{item.label}</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 700, color: '#fff' }}>{item.val}</div>
              <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>{item.hint}</div>
            </div>
          ))}
        </div>

        <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.22)', fontSize: '0.78rem', color: '#cbd5e1', display: 'flex', gap: '0.45rem', alignItems: 'flex-start' }}>
          <Info size={14} color="#38bdf8" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            <strong>Honest Attribution Policy:</strong> Message delivery and read events confirm communication reach only—they do not prove sales conversion or revenue attribution. Total campaigns in workspace: <strong>{campaigns.length}</strong>; executions recorded: <strong>{executions.length}</strong>.
          </span>
        </div>
      </div>

      {/* Per-Execution Breakdown */}
      <div className="card" style={{ padding: '1rem 1.15rem' }}>
        <div style={{ fontWeight: 700, fontSize: '0.94rem', color: '#fff', marginBottom: '0.7rem' }}>
          Execution Run History ({executions.length})
        </div>
        {executions.length === 0 ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            No campaign executions have been dispatched yet. Approve a campaign in Campaign Studio and run Preflight in Delivery &amp; Activity to begin tracking real delivery outcomes.
          </div>
        ) : (
          <div className="saas-table-wrap">
            <table className="inventory-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Execution</th>
                  <th>Channel / Provider</th>
                  <th>Status</th>
                  <th>Total Items</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {executions.map(ex => (
                  <tr key={ex.id}>
                    <td style={{ fontWeight: 600, color: '#fff' }}>{ex.campaign_name || ex.id}</td>
                    <td>{ex.channel_type} · {ex.provider_name}</td>
                    <td><span className="badge badge-draft">{ex.status}</span></td>
                    <td>{ex.total_items ?? 0}</td>
                    <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                      {ex.created_at ? new Date(ex.created_at).toLocaleString() : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
