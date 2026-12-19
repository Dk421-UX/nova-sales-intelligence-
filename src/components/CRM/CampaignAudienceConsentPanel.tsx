import React, { useEffect, useState } from 'react';
import { RefreshCw, ShieldAlert, ShieldCheck, Users } from 'lucide-react';
import { api } from '../../services/api.ts';

interface CampaignAudienceConsentPanelProps {
  organizationId: string;
}

export const CampaignAudienceConsentPanel: React.FC<CampaignAudienceConsentPanelProps> = ({
  organizationId,
}) => {
  const [channel, setChannel] = useState<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'>('WHATSAPP_OFFICIAL');
  const [segments, setSegments] = useState<any[]>([]);
  const [consents, setConsents] = useState<any[]>([]);
  const [suppressions, setSuppressions] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [segRes, conRes, supRes] = await Promise.all([
        api.listCustomerSegments().catch(() => ({ segments: [] })),
        api.listCommunicationConsents(channel).catch(() => ({ consents: [] })),
        api.listCommunicationSuppressions().catch(() => ({ suppressions: [] })),
      ]);
      setSegments((segRes as any).segments || []);
      setConsents(conRes.consents || []);
      setSuppressions(supRes.suppressions || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load audience and consent readiness.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [organizationId, channel]);

  const optedIn = consents.filter(c => String(c.consent_status).toUpperCase() === 'OPTED_IN').length;
  const optedOut = consents.filter(c => String(c.consent_status).toUpperCase() === 'OPTED_OUT').length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Users size={17} color="var(--brand-gold)" /> Audience Eligibility, Consent &amp; Suppressions
          </h3>
          <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
            Campaign snapshots evaluate real customer records, explicit channel consent, deduplication, and active opt-out suppressions. Unconsented or suppressed contacts are automatically excluded with clear reasons.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            aria-label="Inspect consent by channel"
            value={channel}
            onChange={e => setChannel(e.target.value as any)}
            style={{ width: 'auto' }}
          >
            <option value="WHATSAPP_OFFICIAL">WhatsApp Consent</option>
            <option value="EMAIL_SMTP">Email Consent</option>
          </select>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData()} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}

      {/* Eligibility Summary Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(165px, 100%), 1fr))', gap: '0.75rem' }}>
        <div className="card" style={{ padding: '0.9rem 1rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Saved Customer Segments</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#fff' }}>{segments.length}</div>
        </div>
        <div className="card" style={{ padding: '0.9rem 1rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Explicitly Opted-In ({channel === 'WHATSAPP_OFFICIAL' ? 'WhatsApp' : 'Email'})</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#34d399' }}>{optedIn}</div>
        </div>
        <div className="card" style={{ padding: '0.9rem 1rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Opted-Out</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#f87171' }}>{optedOut}</div>
        </div>
        <div className="card" style={{ padding: '0.9rem 1rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Active Suppressions</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#fbbf24' }}>{suppressions.length}</div>
        </div>
      </div>

      {/* Saved Segments */}
      <div className="card" style={{ padding: '1rem 1.15rem' }}>
        <div style={{ fontWeight: 700, fontSize: '0.94rem', color: '#fff', marginBottom: '0.65rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <ShieldCheck size={15} color="#34d399" /> Reusable Audience Segments ({segments.length})
        </div>
        {segments.length === 0 ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            No custom segments created yet. Create audience segments in <strong>Customers → Segments &amp; Retention</strong> or filter eligible customers directly inside <strong>Campaign Studio</strong>.
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: '0.65rem' }}>
            {segments.map(seg => (
              <div key={seg.id} style={{ background: '#0f172a', padding: '0.8rem 0.9rem', borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
                <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.88rem' }}>{seg.name}</div>
                <div style={{ fontSize: '0.76rem', color: '#38bdf8', marginTop: '0.15rem' }}>
                  {seg.last_member_count ?? 0} matching customer(s)
                </div>
                {seg.description && <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>{seg.description}</div>}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Channel Suppressions */}
      <div className="card" style={{ padding: '1rem 1.15rem' }}>
        <div style={{ fontWeight: 700, fontSize: '0.94rem', color: '#fff', marginBottom: '0.65rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <ShieldAlert size={15} color="#fbbf24" /> Suppressed Recipients ({suppressions.length})
        </div>
        {suppressions.length === 0 ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            No active opt-out suppressions recorded. Any customer who replies STOP or UNSUBSCRIBE is automatically added here and blocked from future dispatch.
          </div>
        ) : (
          <div className="saas-table-wrap">
            <table className="inventory-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Channel</th>
                  <th>Address</th>
                  <th>Reason</th>
                  <th>Recorded</th>
                </tr>
              </thead>
              <tbody>
                {suppressions.slice(0, 30).map((s: any) => (
                  <tr key={s.id}>
                    <td>{s.channel_type}</td>
                    <td>{s.recipient_address}</td>
                    <td>{s.reason || 'OPT_OUT'}</td>
                    <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                      {s.created_at ? new Date(s.created_at).toLocaleDateString() : '—'}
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
