import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Link2, Power, QrCode, RefreshCw, Send, ShieldAlert } from 'lucide-react';
import { api } from '../../services/api.ts';
import { formatOpenWASessionLabel } from '../../utils/businessLanguage.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

/**
 * Admin-Only (`org:manage`) OpenWA Gateway Connection & Verification Panel.
 * Uses `rmyndharis/OpenWA` (MIT, pinned v0.43.1) over isolated backend-to-backend HTTP(S).
 * Verifies actual gateway reachability and WhatsApp account status separately — never assumes connected.
 */
export const OpenWAGatewayAdminPanel: React.FC = () => {
  const [status, setStatus] = useState<any | null>(null);
  const [endpointUrl, setEndpointUrl] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [rateLimitPerMinute, setRateLimitPerMinute] = useState(20);
  const [isEnabled, setIsEnabled] = useState(true);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [qrData, setQrData] = useState<{ qr: string | null; state: string; instructions: string } | null>(null);
  const [testPhone, setTestPhone] = useState('');
  const [testMsg, setTestMsg] = useState('Hello! This is a test message from our company WhatsApp connection.');
  const [testOutcome, setTestOutcome] = useState<{ ok: boolean; text: string } | null>(null);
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
      setError(err?.message || 'Unable to check OpenWA connection status (administrator access required).');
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
      setNotice('OpenWA settings saved securely. Verifying live connection status now…');
      await loadStatus();
    } catch (err: any) {
      setError(err?.message || 'Failed to save OpenWA settings.');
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
        setNotice(res.detail || 'Starting WhatsApp session…');
        await loadStatus();
      } else if (action === 'reconnect') {
        const res = await api.reconnectOpenWASession();
        setNotice(res.detail || 'Reconnecting WhatsApp session…');
        await loadStatus();
      } else if (action === 'stop') {
        const res = await api.disconnectOpenWASession('stop');
        setNotice(res.detail || 'Session stopped.');
        setQrData(null);
        await loadStatus();
      } else if (action === 'logout') {
        if (!window.confirm('Disconnect this WhatsApp number from OpenWA and remove its saved session?')) {
          setWorking(false);
          return;
        }
        const res = await api.disconnectOpenWASession('logout');
        setNotice(res.detail || 'WhatsApp account disconnected.');
        setQrData(null);
        await loadStatus();
      } else if (action === 'qr') {
        const res = await api.getOpenWASessionQr();
        setQrData({ qr: res.qr, state: res.state, instructions: res.instructions });
      }
    } catch (err: any) {
      setError(err?.message || `Unable to complete OpenWA ${action} action.`);
    } finally {
      setWorking(false);
    }
  };

  const handleSendTestMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testPhone.trim() || !testMsg.trim()) return;
    setWorking(true);
    setTestOutcome(null);
    setError(null);
    try {
      const res = await api.sendOpenWATestMessage({ phone: testPhone.trim(), message: testMsg.trim() });
      setTestOutcome({
        ok: Boolean(res.success),
        text: res.success
          ? `${res.statusLabel || 'Message accepted by OpenWA'}${res.providerMessageId ? ` (Ref: ${res.providerMessageId})` : ''}.`
          : res.errorMessage || 'Message failed.',
      });
    } catch (err: any) {
      setTestOutcome({
        ok: false,
        text: err?.message || 'Test message could not be sent. Verify gateway and WhatsApp account are both connected.',
      });
    } finally {
      setWorking(false);
    }
  };

  const gatewayConnected = Boolean(status?.health?.healthy);
  const sessionView = formatOpenWASessionLabel(status?.session?.state);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
      <div
        style={{
          padding: '0.75rem 0.95rem',
          borderRadius: 10,
          background: 'rgba(251,191,36,0.10)',
          border: '1px solid rgba(251,191,36,0.38)',
          color: '#fde68a',
          fontSize: '0.8rem',
          display: 'flex',
          gap: '0.6rem',
          alignItems: 'flex-start',
        }}
      >
        <ShieldAlert size={18} style={{ flexShrink: 0, marginTop: 2 }} />
        <div>
          <strong>Unofficial Self-Hosted WhatsApp Connection (OpenWA)</strong>
          <div style={{ marginTop: 2, opacity: 0.92 }}>
            OpenWA is not an official Meta service. Use only with opted-in customers, keep message speed conservative, and monitor connection health. For official business reliability, use Official WhatsApp (Meta) above.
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

      {/* Honest Live Status: Gateway vs WhatsApp Account */}
      <div className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <strong style={{ color: '#fff', fontSize: '0.94rem' }}>OpenWA Connection Status</strong>
          <button type="button" className="btn btn-secondary btn-sm" disabled={loading || working} onClick={() => void loadStatus()}>
            <RefreshCw size={13} /> {loading ? 'Checking…' : 'Test Connection'}
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.55rem', fontSize: '0.8rem' }}>
          <div style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
            <div style={{ color: '#94a3b8', fontSize: '0.7rem' }}>1. Gateway Server</div>
            <strong style={{ color: gatewayConnected ? '#34d399' : status?.configured ? '#fca5a5' : '#94a3b8' }}>
              {gatewayConnected
                ? `Gateway connected (${status.health.latencyMs}ms)`
                : status?.configured
                  ? `Gateway offline — ${status?.health?.detail || 'Unreachable'}`
                  : 'Not connected'}
            </strong>
          </div>
          <div style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
            <div style={{ color: '#94a3b8', fontSize: '0.7rem' }}>2. WhatsApp Account</div>
            <strong style={{ color: sessionView.connected ? '#34d399' : sessionView.tone === 'error' ? '#fca5a5' : '#fbbf24' }}>
              {sessionView.label} {status?.session?.phoneHint ? `(${status.session.phoneHint})` : ''}
            </strong>
          </div>
          <div style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
            <div style={{ color: '#94a3b8', fontSize: '0.7rem' }}>Sending Protection</div>
            <strong style={{ color: status?.circuit?.state === 'CLOSED' ? '#34d399' : '#f87171' }}>
              {status?.circuit?.state === 'OPEN' ? 'Paused after repeated errors' : 'Active'}
            </strong>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('connect')}>
            <Link2 size={13} /> Connect WhatsApp
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('qr')}>
            <QrCode size={13} /> Scan QR Code
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('reconnect')}>
            <RefreshCw size={13} /> Reconnect
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !status?.configured} onClick={() => void handleSessionAction('stop')}>
            <Power size={13} /> Pause Connection
          </button>
          <button type="button" className="btn btn-secondary btn-sm" style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.4)' }} disabled={working || !status?.configured} onClick={() => void handleSessionAction('logout')}>
            <AlertTriangle size={13} /> Disconnect Account
          </button>
        </div>

        {qrData && (
          <div style={{ padding: '0.85rem', borderRadius: 8, background: '#0f172a', border: '1px solid rgba(56,189,248,0.4)', fontSize: '0.8rem', color: '#e2e8f0' }}>
            <div style={{ marginBottom: '0.4rem' }}><strong>How to link your phone:</strong> {qrData.instructions}</div>
            {qrData.qr ? (
              qrData.qr.startsWith('data:image') ? (
                <img src={qrData.qr} alt="WhatsApp QR Code" style={{ width: 220, height: 220, background: '#fff', padding: 8, borderRadius: 8 }} />
              ) : (
                <pre style={{ margin: 0, padding: '0.5rem', background: '#070b14', borderRadius: 6, overflowX: 'auto', fontSize: '0.72rem' }}>
                  {qrData.qr}
                </pre>
              )
            ) : (
              <span style={{ color: '#fde68a' }}>No QR code is waiting right now (current status: {formatOpenWASessionLabel(qrData.state).label}).</span>
            )}
          </div>
        )}

        {/* Admin Live Single-Message Verification */}
        {gatewayConnected && sessionView.connected && (
          <form onSubmit={handleSendTestMessage} style={{ paddingTop: '0.65rem', borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <strong style={{ color: '#e2e8f0', fontSize: '0.84rem' }}>Send a Test Message (Verify Live Sending)</strong>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(170px, 220px) 1fr auto', gap: '0.5rem', alignItems: 'center' }}>
              <input
                type="tel"
                required
                value={testPhone}
                onChange={e => setTestPhone(e.target.value)}
                placeholder="Test phone (e.g. +9198...)"
              />
              <input
                type="text"
                required
                value={testMsg}
                onChange={e => setTestMsg(e.target.value)}
                placeholder="Test message text"
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
                <Send size={13} /> Send Test
              </button>
            </div>
            {testOutcome && (
              <div style={{ fontSize: '0.78rem', color: testOutcome.ok ? '#6ee7b7' : '#fca5a5' }}>
                {testOutcome.text}
              </div>
            )}
          </form>
        )}
      </div>

      {/* Private Gateway Configuration Form (Write-Only Secrets) */}
      <form onSubmit={handleSaveConfig} className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
        <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Connect OpenWA Gateway</strong>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.6rem' }}>
          <input
            type="url"
            required
            value={endpointUrl}
            onChange={e => setEndpointUrl(e.target.value)}
            placeholder="Gateway URL (e.g. https://openwa.yourdomain.com)"
          />
          <input
            type="text"
            required
            value={sessionId}
            onChange={e => setSessionId(e.target.value)}
            placeholder="Session ID"
          />
          <input
            type="password"
            value={apiKey}
            onChange={e => setApiKey(e.target.value)}
            placeholder="Gateway Access Key (stored encrypted)"
            autoComplete="new-password"
          />
          <input
            type="password"
            value={webhookSecret}
            onChange={e => setWebhookSecret(e.target.value)}
            placeholder="Delivery updates secret (optional)"
            autoComplete="new-password"
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', color: '#e2e8f0' }}>
            <input type="checkbox" checked={isEnabled} onChange={e => setIsEnabled(e.target.checked)} />
            Enable OpenWA for this company
          </label>
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAdvanced(v => !v)}>
              {showAdvanced ? 'Hide Advanced' : 'Advanced Speed & Updates'}
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
              <CheckCircle2 size={13} /> Save Connection
            </button>
          </div>
        </div>

        {showAdvanced && (
          <div style={{ padding: '0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            <QuantityStepper
              label="Messages per minute:"
              value={rateLimitPerMinute}
              onChange={setRateLimitPerMinute}
              min={1}
              max={60}
              step={5}
              ariaLabel="OpenWA messages per minute limit"
            />
            <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
              Automatic delivery updates URL: <code>/api/webhooks/communications/openwa</code> (events: <code>message.ack</code>, <code>message.received</code>, <code>session.status</code>).
            </div>
          </div>
        )}
      </form>
    </div>
  );
};
