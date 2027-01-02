import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Link2, Power, QrCode, RefreshCw, ShieldAlert } from 'lucide-react';
import { api } from '../../services/api.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

/**
 * Admin-Only (`org:manage`) OpenWA Self-Hosted Gateway Session & Configuration Panel.
 * Uses `rmyndharis/OpenWA` (MIT, pinned v0.43.1) over isolated backend-to-backend HTTP(S).
 * NEVER rendered to non-admin CRM users.
 */
export const OpenWAGatewayAdminPanel: React.FC = () => {
  const [status, setStatus] = useState<any | null>(null);
  const [endpointUrl, setEndpointUrl] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [rateLimitPerMinute, setRateLimitPerMinute] = useState(20);
  const [isEnabled, setIsEnabled] = useState(true);
  const [qrData, setQrData] = useState<{ qr: string | null; state: string; instructions: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getOpenWAGatewayStatus();
      const o = res.openwa || null;
      setStatus(o);
      if (o?.endpointUrl) setEndpointUrl(o.endpointUrl);
      if (o?.sessionId) setSessionId(o.sessionId);
      if (typeof o?.rateLimitPerMinute === 'number') setRateLimitPerMinute(o.rateLimitPerMinute);
      if (typeof o?.isEnabled === 'boolean') setIsEnabled(o.isEnabled);
    } catch (err: any) {
      setError(err?.message || 'Unable to load OpenWA Gateway status (admin permission required).');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      await api.saveOpenWAGatewayConfig({
        endpointUrl: endpointUrl.trim(),
        sessionId: sessionId.trim(),
        apiKey: apiKey.trim() || undefined,
        webhookSecret: webhookSecret.trim() || undefined,
        rateLimitPerMinute,
        isEnabled,
      });
      setApiKey('');
      setWebhookSecret('');
      setNotice('OpenWA Gateway configuration saved with AES-256-GCM encrypted credentials.');
      await loadStatus();
    } catch (err: any) {
      setError(err?.message || 'Failed to save OpenWA configuration.');
    } finally {
      setWorking(false);
    }
  };

  const handleSessionAction = async (action: 'connect' | 'reconnect' | 'stop' | 'logout' | 'qr') => {
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      if (action === 'connect') {
        const res = await api.connectOpenWASession();
        setNotice(res.detail || 'Session start requested.');
        await loadStatus();
      } else if (action === 'reconnect') {
        const res = await api.reconnectOpenWASession();
        setNotice(res.detail || 'Session reconnect requested.');
        await loadStatus();
      } else if (action === 'stop') {
        const res = await api.disconnectOpenWASession('stop');
        setNotice(res.detail || 'Session stopped.');
        setQrData(null);
        await loadStatus();
      } else if (action === 'logout') {
        if (!window.confirm('Unlink this WhatsApp device from OpenWA and clear session auth?')) {
          setWorking(false);
          return;
        }
        const res = await api.disconnectOpenWASession('logout');
        setNotice(res.detail || 'Session unlinked.');
        setQrData(null);
        await loadStatus();
      } else if (action === 'qr') {
        const res = await api.getOpenWASessionQr();
        setQrData({ qr: res.qr, state: res.state, instructions: res.instructions });
      }
    } catch (err: any) {
      setError(err?.message || `OpenWA ${action} operation failed.`);
    } finally {
      setWorking(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
      <div
        style={{
          padding: '0.8rem 1rem',
          borderRadius: 10,
          background: 'rgba(251,191,36,0.11)',
          border: '1px solid rgba(251,191,36,0.42)',
          color: '#fde68a',
          fontSize: '0.8rem',
          display: 'flex',
          gap: '0.6rem',
          alignItems: 'flex-start',
        }}
      >
        <ShieldAlert size={18} style={{ flexShrink: 0, marginTop: 2 }} />
        <div>
          <strong>Experimental / Unofficial WhatsApp Gateway (rmyndharis/OpenWA · MIT · v0.43.1 pinned)</strong>
          <div style={{ marginTop: 2, opacity: 0.92 }}>
            Not Meta-authorized. Account safety and unlimited sending are never guaranteed. Use strictly with authorized numbers, opted-in customers, and conservative rate limits (max 60/min). Credentials &amp; QR codes are visible ONLY to workspace administrators.
          </div>
        </div>
      </div>

      {notice && (
        <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.82rem' }}>
          {notice}
        </div>
      )}
      {error && (
        <div role="alert" style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.82rem' }}>
          {error}
        </div>
      )}

      {/* Live Gateway & Circuit Breaker Status */}
      <div className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Gateway Health &amp; Session Status</strong>
          <button type="button" className="btn btn-secondary btn-sm" disabled={loading || working} onClick={() => void loadStatus()}>
            <RefreshCw size={13} /> Refresh Status
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.5rem', fontSize: '0.78rem' }}>
          <div style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
            <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Gateway Health</div>
            <strong style={{ color: status?.health?.healthy ? '#34d399' : '#fca5a5' }}>
              {status?.health ? (status.health.healthy ? `Ready (${status.health.latencyMs}ms)` : status.health.detail) : 'Not Configured'}
            </strong>
          </div>
          <div style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
            <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Session State</div>
            <strong style={{ color: status?.session?.state === 'ready' ? '#34d399' : '#fbbf24' }}>
              {status?.session?.state || 'disconnected'} {status?.session?.phoneHint ? `(${status.session.phoneHint})` : ''}
            </strong>
          </div>
          <div style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
            <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Circuit Breaker</div>
            <strong style={{ color: status?.circuit?.state === 'CLOSED' ? '#34d399' : '#f87171' }}>
              {status?.circuit?.state || 'CLOSED'}
            </strong>
          </div>
          <div style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
            <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Last Success</div>
            <strong style={{ color: '#e2e8f0' }}>
              {status?.circuit?.lastSuccessAt ? new Date(status.circuit.lastSuccessAt).toLocaleString() : 'Never'}
            </strong>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('connect')}>
            <Link2 size={13} /> Connect / Start
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('qr')}>
            <QrCode size={13} /> Show QR Code
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('reconnect')}>
            <RefreshCw size={13} /> Reconnect
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('stop')}>
            <Power size={13} /> Stop Session
          </button>
          <button type="button" className="btn btn-secondary btn-sm" style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.4)' }} disabled={working || !status?.configured} onClick={() => void handleSessionAction('logout')}>
            <AlertTriangle size={13} /> Unlink / Logout
          </button>
        </div>

        {qrData && (
          <div style={{ padding: '0.85rem', borderRadius: 8, background: '#0f172a', border: '1px solid rgba(56,189,248,0.4)', fontSize: '0.8rem', color: '#e2e8f0' }}>
            <div style={{ marginBottom: '0.4rem' }}><strong>Linking Instructions:</strong> {qrData.instructions}</div>
            {qrData.qr ? (
              qrData.qr.startsWith('data:image') ? (
                <img src={qrData.qr} alt="OpenWA WhatsApp Linking QR Code" style={{ width: 220, height: 220, background: '#fff', padding: 8, borderRadius: 8 }} />
              ) : (
                <pre style={{ margin: 0, padding: '0.5rem', background: '#070b14', borderRadius: 6, overflowX: 'auto', fontSize: '0.72rem' }}>
                  {qrData.qr}
                </pre>
              )
            ) : (
              <span style={{ color: '#fde68a' }}>No QR payload available right now (state: {qrData.state}).</span>
            )}
          </div>
        )}
      </div>

      {/* Private Gateway Configuration Form (Write-Only Secrets) */}
      <form onSubmit={handleSaveConfig} className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
        <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Private Backend Connection Configuration</strong>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.6rem' }}>
          <input
            type="url"
            required
            value={endpointUrl}
            onChange={e => setEndpointUrl(e.target.value)}
            placeholder="Gateway URL (e.g., http://openwa.internal:2785)"
          />
          <input
            type="text"
            required
            value={sessionId}
            onChange={e => setSessionId(e.target.value)}
            placeholder="OpenWA Session ID (UUID)"
          />
          <input
            type="password"
            value={apiKey}
            onChange={e => setApiKey(e.target.value)}
            placeholder="OpenWA API Key (write-only, AES-256-GCM)"
            autoComplete="new-password"
          />
          <input
            type="password"
            value={webhookSecret}
            onChange={e => setWebhookSecret(e.target.value)}
            placeholder="Webhook Secret (X-OpenWA-Signature)"
            autoComplete="new-password"
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
          <QuantityStepper
            label="Max Msgs/Min:"
            value={rateLimitPerMinute}
            onChange={setRateLimitPerMinute}
            min={1}
            max={60}
            step={5}
            ariaLabel="OpenWA conservative messages per minute"
          />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', color: '#e2e8f0' }}>
            <input type="checkbox" checked={isEnabled} onChange={e => setIsEnabled(e.target.checked)} />
            Enable OpenWA Gateway Provider
          </label>
          <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
            <CheckCircle2 size={13} /> Save Encrypted Config
          </button>
        </div>

        <div style={{ fontSize: '0.73rem', color: '#94a3b8' }}>
          Webhook endpoint for OpenWA: <code>/api/webhooks/communications/openwa</code> (subscribe to <code>message.ack</code>, <code>message.received</code>, <code>session.status</code>).
        </div>
      </form>
    </div>
  );
};
