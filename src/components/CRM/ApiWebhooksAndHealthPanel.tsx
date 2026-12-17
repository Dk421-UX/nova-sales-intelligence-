import React, { useEffect, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, KeyRound, Pause, Play, RefreshCw, Send, Trash2, Webhook } from 'lucide-react';
import { api } from '../../services/api.ts';

export const ApiWebhooksAndHealthPanel: React.FC<{ organizationId: string }> = ({ organizationId }) => {
  const [ops, setOps] = useState<any | null>(null);
  const [endpoints, setEndpoints] = useState<any[]>([]);
  const [supportedEvents, setSupportedEvents] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [selectedEvents, setSelectedEvents] = useState<string[]>(['customer.created', 'purchase.recorded']);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<any[] | null>(null);
  const [deliveriesFor, setDeliveriesFor] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [opsRes, whRes] = await Promise.all([
        api.getOperationalStatus().catch(() => ({ operations: null })),
        api.listWebhooks().catch(() => ({ endpoints: [], supportedEvents: [] })),
      ]);
      setOps(opsRes.operations || null);
      setEndpoints(whRes.endpoints || []);
      setSupportedEvents(whRes.supportedEvents || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load workspace health and integrations.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [organizationId]);

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setRevealedSecret(null);
    try {
      const res = await api.createWebhook({
        name: name.trim(),
        targetUrl: targetUrl.trim(),
        eventTypes: selectedEvents.length > 0 ? selectedEvents : ['*'],
      });
      setRevealedSecret(res.signingSecret);
      setName('');
      setTargetUrl('');
      setNotice('Webhook endpoint created. Copy the signing secret below — it will not be shown again.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to create webhook endpoint.');
    }
  };

  const handleToggleStatus = async (ep: any) => {
    setError(null);
    const next = ep.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
    try {
      await api.updateWebhookStatus(ep.id, next);
      setNotice(`Webhook "${ep.name}" is now ${next.toLowerCase()}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to update webhook status.');
    }
  };

  const handleRotate = async (ep: any) => {
    setError(null);
    try {
      const res = await api.rotateWebhookSecret(ep.id);
      setRevealedSecret(res.signingSecret);
      setNotice(`Signing secret rotated for "${ep.name}". Copy the new secret now.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to rotate signing secret.');
    }
  };

  const handleDelete = async (ep: any) => {
    setError(null);
    try {
      await api.deleteWebhook(ep.id);
      setNotice(`Webhook "${ep.name}" removed.`);
      if (deliveriesFor === ep.id) {
        setDeliveries(null);
        setDeliveriesFor(null);
      }
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to delete webhook.');
    }
  };

  const handleTest = async (ep: any) => {
    setError(null);
    try {
      await api.testWebhook(ep.id);
      const delRes = await api.listWebhookDeliveries(ep.id);
      setDeliveriesFor(ep.id);
      setDeliveries(delRes.deliveries || []);
      setNotice(`Test event dispatched to "${ep.name}".`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to test webhook.');
    }
  };

  const handleViewDeliveries = async (ep: any) => {
    const res = await api.listWebhookDeliveries(ep.id).catch(() => ({ deliveries: [] }));
    setDeliveriesFor(ep.id);
    setDeliveries(res.deliveries || []);
  };

  const toggleEvent = (evt: string) => {
    setSelectedEvents(prev => (prev.includes(evt) ? prev.filter(x => x !== evt) : [...prev, evt]));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      {/* Operational Health Card */}
      <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Activity size={16} color="#34d399" /> Workspace Operational Health
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
              Live status of database connectivity, message queues, webhook deliveries, and AI availability.
            </div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        {ops && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: '0.6rem' }}>
              <div style={{ background: '#0f172a', padding: '0.75rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Overall Status</div>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: ops.status === 'HEALTHY' ? '#34d399' : '#fbbf24' }}>{ops.status}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.75rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Messages Delivered (24h)</div>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff' }}>{ops.communications?.delivered24h ?? 0}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.75rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Messages Waiting / Failed</div>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: (ops.communications?.deadLetter || 0) > 0 ? '#f87171' : '#fff' }}>
                  {(ops.communications?.pending || 0) + (ops.communications?.retryWait || 0)} / {ops.communications?.deadLetter || 0}
                </div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.75rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Active Webhooks</div>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#7dd3fc' }}>{ops.webhooks?.activeEndpoints ?? 0}</div>
              </div>
            </div>

            {Array.isArray(ops.alerts) && ops.alerts.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                {ops.alerts.map((al: any, idx: number) => (
                  <div key={idx} style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.35)', fontSize: '0.8rem', color: '#fde68a', display: 'flex', gap: '0.5rem' }}>
                    <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
                    <div>
                      <strong>{al.message}</strong>
                      <div style={{ color: '#cbd5e1', fontSize: '0.76rem', marginTop: 2 }}>{al.remediation}</div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: '0.8rem', color: '#34d399', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                <CheckCircle2 size={14} /> No active operational alerts.
              </div>
            )}
          </>
        )}
      </div>

      {/* Outbound Webhooks Manager */}
      <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
        <div>
          <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Webhook size={16} color="#d4af37" /> Outbound Webhooks
          </h3>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
            Receive signed real-time event notifications in your external accounting, ERP, or automation tools.
          </div>
        </div>

        {error && <div role="alert" style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.8rem' }}>{error}</div>}
        {notice && <div role="status" style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', color: '#6ee7b7', fontSize: '0.8rem' }}>{notice}</div>}
        {revealedSecret && (
          <div style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(212,175,55,0.12)', border: '1px solid rgba(212,175,55,0.4)', fontSize: '0.8rem', color: '#fef08a', wordBreak: 'break-all' }}>
            <strong>Signing Secret (shown once):</strong> <code>{revealedSecret}</code>
          </div>
        )}

        <form onSubmit={handleCreateWebhook} style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem', padding: '0.85rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: '0.55rem' }}>
            <input
              type="text"
              required
              placeholder="Endpoint name (e.g. Accounting Sync)"
              value={name}
              onChange={e => setName(e.target.value)}
            />
            <input
              type="url"
              required
              placeholder="https://your-app.example.com/webhooks/viyaan"
              value={targetUrl}
              onChange={e => setTargetUrl(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', fontSize: '0.74rem' }}>
            {(supportedEvents.length > 0 ? supportedEvents : ['*', 'customer.created', 'purchase.recorded', 'campaign.status_changed']).map(ev => (
              <label key={ev} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', padding: '0.2rem 0.5rem', borderRadius: 6, background: 'rgba(30,41,59,0.8)', color: '#cbd5e1' }}>
                <input type="checkbox" checked={selectedEvents.includes(ev)} onChange={() => toggleEvent(ev)} />
                {ev}
              </label>
            ))}
          </div>
          <div>
            <button type="submit" className="btn btn-primary btn-sm">Add Webhook Endpoint</button>
          </div>
        </form>

        {endpoints.length === 0 ? (
          <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            No external webhooks configured yet. Add an HTTPS endpoint above if you want external tools notified automatically.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            {endpoints.map(ep => (
              <div key={ep.id} style={{ padding: '0.75rem 0.85rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: '#fff', fontWeight: 600, fontSize: '0.86rem' }}>
                    {ep.name} <span style={{ fontSize: '0.72rem', color: ep.status === 'ACTIVE' ? '#34d399' : '#fbbf24' }}>({ep.status})</span>
                  </div>
                  <div style={{ fontSize: '0.76rem', color: '#94a3b8', wordBreak: 'break-all' }}>{ep.targetUrl}</div>
                  <div style={{ fontSize: '0.72rem', color: '#64748b' }}>Events: {(ep.eventTypes || []).join(', ')} · Key prefix: {ep.signingSecretPrefix}…</div>
                </div>
                <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleTest(ep)}><Send size={12} /> Test</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleViewDeliveries(ep)}>Logs</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleToggleStatus(ep)}>
                    {ep.status === 'ACTIVE' ? <><Pause size={12} /> Pause</> : <><Play size={12} /> Resume</>}
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleRotate(ep)}><KeyRound size={12} /> Rotate</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleDelete(ep)}><Trash2 size={12} /></button>
                </div>
              </div>
            ))}
          </div>
        )}

        {deliveries && (
          <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(2,6,23,0.65)', border: '1px solid rgba(148,163,184,0.2)', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.82rem' }}>Recent Delivery Attempts ({deliveries.length})</strong>
            {deliveries.length === 0 ? (
              <div style={{ fontSize: '0.77rem', color: '#94a3b8' }}>No deliveries recorded yet.</div>
            ) : (
              deliveries.slice(0, 10).map(d => (
                <div key={d.id} style={{ fontSize: '0.75rem', color: '#cbd5e1', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem' }}>
                  <span>{d.eventType} · {d.status} {d.httpStatus ? `(HTTP ${d.httpStatus})` : ''}</span>
                  <span style={{ color: '#94a3b8' }}>Attempts: {d.attemptCount}/{d.maxAttempts}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
};
