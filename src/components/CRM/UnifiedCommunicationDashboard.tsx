import React, { useEffect, useState } from 'react';
import { Activity, Bell, CheckCircle2, MessageSquare, RefreshCw, Send, ShieldAlert } from 'lucide-react';
import { api } from '../../services/api.ts';
import { formatDeliveryStatusLabel } from '../../utils/businessLanguage.ts';

interface UnifiedCommunicationDashboardProps {
  organizationId?: string;
}

const STATE_BADGE_STYLE: Record<string, { color: string; bg: string }> = {
  CREATED: { color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
  QUEUED: { color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  PROCESSING: { color: '#a78bfa', bg: 'rgba(167,139,250,0.16)' },
  MATERIALIZED: { color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  AVAILABLE_IN_PERSONAL_SPACE: { color: '#34d399', bg: 'rgba(16,185,129,0.16)' },
  PUSH_QUEUED: { color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  PUSH_ACCEPTED: { color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  RETRYING: { color: '#f59e0b', bg: 'rgba(245,158,11,0.16)' },
  FAILED: { color: '#f87171', bg: 'rgba(248,113,113,0.16)' },
};

const MetricTile: React.FC<{ label: string; value: number | string; color?: string }> = ({
  label,
  value,
  color = '#fff',
}) => (
  <div
    style={{
      padding: '0.55rem 0.7rem',
      borderRadius: 8,
      background: '#070b14',
      border: '1px solid var(--border-subtle)',
      minWidth: 0,
    }}
  >
    <div style={{ fontSize: '0.69rem', color: '#94a3b8' }}>{label}</div>
    <strong style={{ fontSize: '1.12rem', color }}>{value}</strong>
  </div>
);

export const UnifiedCommunicationDashboard: React.FC<UnifiedCommunicationDashboardProps> = ({
  organizationId,
}) => {
  const [data, setData] = useState<any | null>(null);
  const [providerFilter, setProviderFilter] = useState<'ALL' | 'OPENWA' | 'META' | 'MANUAL'>('ALL');
  const [statusFilter, setStatusFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getUnifiedCommunicationDashboard({
        provider: providerFilter,
        status: statusFilter || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
      });
      setData(res.dashboard || null);
    } catch (err: any) {
      setError(err?.message || 'Unable to load unified communication dashboard.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDashboard();
  }, [organizationId, providerFilter, statusFilter, dateFrom, dateTo]);

  const upd = data?.updateDistribution;
  const waManual = data?.whatsappManual;
  const waOpenwa = data?.whatsappOpenwa;
  const waAuto = data?.whatsappAutomated;
  const push = data?.browserNotifications;

  const showManual = providerFilter === 'ALL' || providerFilter === 'MANUAL';
  const showOpenwa = providerFilter === 'ALL' || providerFilter === 'OPENWA';
  const showMeta = providerFilter === 'ALL' || providerFilter === 'META';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%' }}>
      <div
        className="card"
        style={{
          padding: '1rem 1.2rem',
          display: 'flex',
          flexDirection: 'column',
          gap: '0.7rem',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
          <div>
            <h4 style={{ margin: 0, color: '#fff', fontSize: '1rem', display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
              <Activity size={16} color="#38bdf8" /> Message Delivery Overview
            </h4>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              Each channel is tracked separately so customer portal updates, manual WhatsApp, OpenWA, Official WhatsApp, and browser alerts are never mixed together.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={loading} onClick={() => void loadDashboard()}>
            <RefreshCw size={13} /> {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <select value={providerFilter} onChange={e => setProviderFilter(e.target.value as any)} aria-label="Filter by provider">
            <option value="ALL">All Providers</option>
            <option value="META">Official Meta Cloud API</option>
            <option value="OPENWA">OpenWA Gateway (Unofficial)</option>
            <option value="MANUAL">Free Manual WhatsApp</option>
          </select>
          <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} aria-label="Filter by delivery status">
            <option value="">All Statuses</option>
            <option value="QUEUED">Queued</option>
            <option value="PROVIDER_ACCEPTED">Submitted / Accepted</option>
            <option value="DELIVERED">Delivered</option>
            <option value="READ">Read</option>
            <option value="FAILED">Failed</option>
            <option value="SUPPRESSED">Suppressed</option>
          </select>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} aria-label="Filter date from" />
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} aria-label="Filter date to" />
        </div>
      </div>

      {error && (
        <div
          role="alert"
          style={{
            padding: '0.7rem 0.9rem',
            borderRadius: 8,
            background: 'rgba(239,68,68,0.12)',
            border: '1px solid rgba(239,68,68,0.35)',
            color: '#fca5a5',
            fontSize: '0.82rem',
          }}
        >
          {error}
        </div>
      )}

      {data && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))', gap: '1rem' }}>
          {/* Panel 1: Customer Update Distribution (Relationship Space) */}
          <section
            aria-label="Customer Update Distribution"
            className="card"
            style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <strong style={{ color: '#fff', fontSize: '0.92rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                <CheckCircle2 size={15} color="#34d399" /> Customer Update Distribution
              </strong>
              <span style={{ fontSize: '0.68rem', color: '#34d399', fontWeight: 700 }}>Relationship Space</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.45rem' }}>
              <MetricTile label="Updates Published" value={upd?.totalUpdatesPublished ?? 0} />
              <MetricTile label="Total Intended" value={upd?.totalIntendedRecipients ?? 0} color="#e2e8f0" />
              <MetricTile label="Available in Space" value={upd?.availableInPersonalSpace ?? 0} color="#34d399" />
              <MetricTile label="Processing / Queued" value={upd?.processingOrQueued ?? 0} color="#fbbf24" />
              <MetricTile label="Failed" value={upd?.failedPersonalSpace ?? 0} color="#f87171" />
            </div>
            {Array.isArray(upd?.recentUpdates) && upd.recentUpdates.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                <div style={{ fontSize: '0.7rem', color: '#94a3b8', fontWeight: 600 }}>Recent Updates</div>
                {upd.recentUpdates.map((u: any) => {
                  const st = STATE_BADGE_STYLE[u.deliveryState] || STATE_BADGE_STYLE.CREATED;
                  return (
                    <div
                      key={u.id}
                      style={{
                        padding: '0.45rem 0.6rem',
                        borderRadius: 7,
                        background: '#070b14',
                        border: '1px solid var(--border-subtle)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '0.4rem',
                        fontSize: '0.74rem',
                      }}
                    >
                      <span style={{ color: '#e2e8f0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {u.title}
                      </span>
                      <span
                        style={{
                          fontSize: '0.64rem',
                          fontWeight: 700,
                          padding: '0.12rem 0.42rem',
                          borderRadius: 999,
                          color: st.color,
                          background: st.bg,
                          flexShrink: 0,
                        }}
                      >
                        {formatDeliveryStatusLabel(u.deliveryState)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
              Updates remain permanently accessible in Relationship Space even if every WhatsApp or push provider fails.
            </div>
          </section>

          {/* Panel 2: WhatsApp — Free Manual Distribution */}
          {showManual && (
            <section
              aria-label="WhatsApp Free Manual Distribution"
              className="card"
              style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <strong style={{ color: '#fff', fontSize: '0.92rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                  <MessageSquare size={15} color="#34d399" /> WhatsApp — Free Manual
                </strong>
                <span style={{ fontSize: '0.68rem', color: '#fde68a', fontWeight: 700 }}>Human Confirmed</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.45rem' }}>
                <MetricTile label="Active / Interrupted" value={waManual?.activeOrInterruptedBatches ?? 0} color="#38bdf8" />
                <MetricTile label="Prepared Pending" value={waManual?.preparedPending ?? 0} color="#e2e8f0" />
                <MetricTile label="Opened (Not Sent)" value={waManual?.composerOpenedNotSent ?? 0} color="#fbbf24" />
                <MetricTile label="Staff Confirmed Sent" value={waManual?.manuallyConfirmedSent ?? 0} color="#34d399" />
                <MetricTile label="Skipped" value={waManual?.skipped ?? 0} color="#cbd5e1" />
                <MetricTile label="Excluded / Opt-Out" value={waManual?.excludedOrOptedOut ?? 0} color="#f97316" />
              </div>
              <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                Composer Opened &ne; Sent. Only explicit operator confirmation increments Staff Confirmed Sent.
              </div>
            </section>
          )}

          {/* Panel 3: WhatsApp — OpenWA Self-Hosted Gateway (Experimental / Unofficial) */}
          {showOpenwa && (
            <section
              aria-label="WhatsApp OpenWA Gateway"
              className="card"
              style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', borderColor: 'rgba(251,191,36,0.3)' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                <strong style={{ color: '#fff', fontSize: '0.92rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                  <ShieldAlert size={15} color="#fbbf24" /> WhatsApp — OpenWA (Unofficial)
                </strong>
                <span
                  style={{
                    fontSize: '0.66rem',
                    fontWeight: 700,
                    padding: '0.12rem 0.48rem',
                    borderRadius: 999,
                    color: waOpenwa?.providerConfigured ? '#34d399' : '#fde68a',
                    background: waOpenwa?.providerConfigured ? 'rgba(16,185,129,0.16)' : 'rgba(251,191,36,0.16)',
                  }}
                >
                  {waOpenwa?.providerConfigured ? `Configured · ${waOpenwa?.circuitBreakerState || 'CLOSED'}` : 'Not Configured'}
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.45rem' }}>
                <MetricTile label="Campaigns (Total/Act/Done)" value={`${waOpenwa?.totalBatches ?? 0}/${waOpenwa?.activeBatches ?? 0}/${waOpenwa?.completedBatches ?? 0}`} color="#e2e8f0" />
                <MetricTile label="Queued / Retrying" value={waOpenwa?.queuedOrRetrying ?? 0} color="#fbbf24" />
                <MetricTile label="Submitted / Accepted" value={waOpenwa?.providerAccepted ?? 0} color="#38bdf8" />
                <MetricTile label="Delivered" value={waOpenwa?.delivered ?? 0} color="#34d399" />
                <MetricTile label="Read" value={waOpenwa?.read ?? 0} color="#22c55e" />
                <MetricTile label="Failed / Suppressed" value={`${waOpenwa?.failed ?? 0} / ${waOpenwa?.suppressed ?? 0}`} color="#f87171" />
              </div>
              <div style={{ fontSize: '0.7rem', color: '#fde68a' }}>
                Experimental / unofficial (`rmyndharis/OpenWA` v{waOpenwa?.pinnedVersion || '0.43.1'}, MIT). Not Meta-authorized; strictly isolated from Meta &amp; Relationship Space.
              </div>
            </section>
          )}

          {/* Panel 4: WhatsApp — Official Meta Cloud API */}
          {showMeta && (
            <section
              aria-label="WhatsApp Official Meta Automated API"
              className="card"
              style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                <strong style={{ color: '#fff', fontSize: '0.92rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                  <Send size={15} color="#38bdf8" /> WhatsApp — Official Meta API
                </strong>
                <span
                  style={{
                    fontSize: '0.67rem',
                    fontWeight: 700,
                    padding: '0.12rem 0.48rem',
                    borderRadius: 999,
                    color: waAuto?.providerConfigured ? '#34d399' : '#fde68a',
                    background: waAuto?.providerConfigured ? 'rgba(16,185,129,0.16)' : 'rgba(251,191,36,0.16)',
                  }}
                >
                  {waAuto?.providerConfigured ? 'Configured' : 'Not Configured'}
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.45rem' }}>
                <MetricTile label="Campaigns (Total/Act/Done)" value={`${waAuto?.totalBatches ?? 0}/${waAuto?.activeBatches ?? 0}/${waAuto?.completedBatches ?? 0}`} color="#e2e8f0" />
                <MetricTile label="Queued / Retrying" value={waAuto?.queuedOrRetrying ?? 0} color="#fbbf24" />
                <MetricTile label="Submitted / Accepted" value={waAuto?.providerAccepted ?? 0} color="#38bdf8" />
                <MetricTile label="Delivered" value={waAuto?.delivered ?? 0} color="#34d399" />
                <MetricTile label="Read" value={waAuto?.read ?? 0} color="#22c55e" />
                <MetricTile label="Failed / Suppressed" value={`${waAuto?.failed ?? 0} / ${waAuto?.suppressed ?? 0}`} color="#f87171" />
              </div>
              <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                Official Meta Cloud API requires verified business credentials and approved templates. Submitted &ne; Delivered.
              </div>
            </section>
          )}

          {/* Panel 5: Browser Notifications (Web Push / FCM) */}
          <section
            aria-label="Browser Notifications"
            className="card"
            style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <strong style={{ color: '#fff', fontSize: '0.92rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                <Bell size={15} color="#a78bfa" /> Browser Notifications (Web Push / FCM)
              </strong>
              <span style={{ fontSize: '0.68rem', color: '#c4b5fd', fontWeight: 700 }}>
                {push?.activeSubscribedDevices ?? 0} Devices
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.45rem' }}>
              <MetricTile label="Active Devices" value={`${push?.activeSubscribedDevices ?? 0}`} color="#c4b5fd" />
              <MetricTile label="Waiting" value={push?.pushQueuedOrRetrying ?? 0} color="#fbbf24" />
              <MetricTile label="Sent to Device Service" value={push?.pushAcceptedByProvider ?? 0} color="#38bdf8" />
              <MetricTile label="Shown on Device" value={push?.displayConfirmed ?? 0} color="#34d399" />
              <MetricTile label="Opened by Customer" value={push?.clicked ?? 0} color="#22c55e" />
              <MetricTile label="Message Failed" value={push?.failedOrExpired ?? 0} color="#f87171" />
            </div>
            <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
              Accepted by push provider &ne; device display. OS Doze/focus settings govern final on-screen banner display.
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
