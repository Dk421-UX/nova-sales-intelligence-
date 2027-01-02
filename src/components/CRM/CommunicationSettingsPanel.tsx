import React, { useEffect, useState } from 'react';
import {
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Mail,
  MessageSquare,
  Power,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wrench,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { formatDeliveryStatusLabel } from '../../utils/businessLanguage.ts';
import { OpenWAGatewayAdminPanel } from './OpenWAGatewayAdminPanel.tsx';

type SimpleCommTab = 'WHATSAPP' | 'SMS' | 'EMAIL' | 'NOTIFICATIONS';

interface CommunicationSettingsPanelProps {
  onOpenFullCommunicationsWorkspace: () => void;
}

export const CommunicationSettingsPanel: React.FC<CommunicationSettingsPanelProps> = ({
  onOpenFullCommunicationsWorkspace,
}) => {
  const [section, setSection] = useState<SimpleCommTab>('WHATSAPP');
  const [providers, setProviders] = useState<any[]>([]);
  const [waStatus, setWaStatus] = useState<any | null>(null);
  const [webPushInfo, setWebPushInfo] = useState<any | null>(null);
  const [dnsGuidance, setDnsGuidance] = useState<any | null>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [apiKeys, setApiKeys] = useState<any[]>([]);
  const [newKeyName, setNewKeyName] = useState('');
  const [createdKeySecret, setCreatedKeySecret] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingMeta, setSavingMeta] = useState(false);
  const [savingPreferred, setSavingPreferred] = useState(false);
  const [showAdvancedAdmin, setShowAdvancedAdmin] = useState(false);

  // Official Meta WhatsApp Wizard State (write-only secrets; never pre-filled from server)
  const [metaPhoneNumberId, setMetaPhoneNumberId] = useState('');
  const [metaBusinessAccountId, setMetaBusinessAccountId] = useState('');
  const [metaAccessToken, setMetaAccessToken] = useState('');
  const [metaAppSecret, setMetaAppSecret] = useState('');
  const [metaTemplates, setMetaTemplates] = useState<any[]>([]);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [provRes, waRes, msgRes, keyRes] = await Promise.all([
        api.v1ListCommProviders().catch(() => ({ providers: [], webPush: null, emailDnsGuidance: null })),
        api.getWhatsAppProviderStatus({ verify: true }).catch(() => ({ providerStatus: null })),
        api.v1ListCommMessages({ limit: 20 }).catch(() => ({ messages: [] })),
        api.v1ListCommApiKeys().catch(() => ({ apiKeys: [] })),
      ]);
      const list = provRes.providers || [];
      setProviders(list);
      setWaStatus(waRes.providerStatus || null);
      setWebPushInfo(provRes.webPush || null);
      setDnsGuidance(provRes.emailDnsGuidance || null);
      setMessages(msgRes.messages || []);
      setApiKeys(keyRes.apiKeys || []);

      const existingMeta = list.find((p: any) => p.channelType === 'WHATSAPP_OFFICIAL');
      if (existingMeta) {
        if (existingMeta.senderIdentifier) setMetaPhoneNumberId(String(existingMeta.senderIdentifier));
        if (existingMeta.metadata?.businessAccountId) setMetaBusinessAccountId(String(existingMeta.metadata.businessAccountId));
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleSaveMetaWhatsApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!metaPhoneNumberId.trim()) return;
    setSavingMeta(true);
    setStatusBanner(null);
    try {
      await api.upsertExecutionProvider({
        channelType: 'WHATSAPP_OFFICIAL',
        providerName: 'meta_whatsapp',
        displayLabel: 'Official WhatsApp (Meta)',
        isEnabled: true,
        senderIdentifier: metaPhoneNumberId.trim(),
        secretValue: metaAccessToken.trim() || undefined,
        webhookSecret: metaAppSecret.trim() || undefined,
        metadata: {
          businessAccountId: metaBusinessAccountId.trim() || undefined,
          phoneNumberId: metaPhoneNumberId.trim(),
        },
      });
      setMetaAccessToken('');
      setMetaAppSecret('');
      setStatusBanner({ tone: 'success', text: 'Official WhatsApp settings saved securely. Click "Test Connection" to verify with Meta.' });
      await loadAll();
    } catch (err: any) {
      setStatusBanner({ tone: 'error', text: err?.message || 'Unable to save Official WhatsApp settings.' });
    } finally {
      setSavingMeta(false);
    }
  };

  const handleTestMetaConnection = async () => {
    setStatusBanner(null);
    try {
      const res = await api.testExecutionProviderConnection('WHATSAPP_OFFICIAL');
      setStatusBanner({
        tone: res.testResult?.ok ? 'success' : 'error',
        text: `${res.testResult?.ok ? 'Official WhatsApp connected' : 'Connection check failed'}: ${res.testResult?.detail || ''}`,
      });
      await loadAll();
    } catch (err: any) {
      setStatusBanner({ tone: 'error', text: err?.message || 'Unable to test Official WhatsApp connection.' });
    }
  };

  const handleSyncMetaTemplates = async () => {
    setStatusBanner(null);
    try {
      const res = await api.syncWhatsAppTemplates();
      setMetaTemplates(res.templates || []);
      setStatusBanner({
        tone: res.ok ? 'success' : 'info',
        text: res.detail || `Loaded ${(res.templates || []).length} approved WhatsApp template(s).`,
      });
    } catch (err: any) {
      setStatusBanner({ tone: 'error', text: err?.message || 'Unable to load approved templates from Meta.' });
    }
  };

  const handleDisconnectMeta = async () => {
    if (!window.confirm('Disconnect Official WhatsApp (Meta) for this company?')) return;
    setStatusBanner(null);
    try {
      await api.disconnectExecutionProvider('WHATSAPP_OFFICIAL');
      setStatusBanner({ tone: 'info', text: 'Official WhatsApp disconnected.' });
      await loadAll();
    } catch (err: any) {
      setStatusBanner({ tone: 'error', text: err?.message || 'Unable to disconnect Official WhatsApp.' });
    }
  };

  const handleSetPreferredProvider = async (preferred: 'meta_whatsapp_cloud' | 'openwa_gateway' | 'manual_delivery') => {
    setSavingPreferred(true);
    setStatusBanner(null);
    try {
      const res = await api.setPreferredWhatsAppProvider(preferred);
      setWaStatus(res.providerStatus || waStatus);
      setStatusBanner({ tone: 'success', text: 'Preferred WhatsApp connection updated. Active campaigns are never switched automatically.' });
    } catch (err: any) {
      setStatusBanner({ tone: 'error', text: err?.message || 'Unable to save preferred WhatsApp connection.' });
    } finally {
      setSavingPreferred(false);
    }
  };

  const handleTestProvider = async (providerId: string) => {
    setStatusBanner(null);
    try {
      const res = await api.v1TestCommProvider(providerId);
      setStatusBanner({
        tone: res.testResult?.ok ? 'success' : 'error',
        text: `${res.testResult?.ok ? 'Connected' : 'Needs attention'}: ${res.testResult?.detail || ''}`,
      });
    } catch (err: any) {
      setStatusBanner({ tone: 'error', text: err?.message || 'Connection test failed.' });
    }
  };

  const handleCreateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyName.trim()) return;
    setCreatedKeySecret(null);
    try {
      const res = await api.v1CreateCommApiKey({ name: newKeyName.trim(), scopes: ['comm:send', 'comm:read', 'comm:analytics'] });
      setCreatedKeySecret(res.plaintextKey);
      setNewKeyName('');
      await loadAll();
    } catch (err: any) {
      setStatusBanner({ tone: 'error', text: err?.message || 'Unable to create access key.' });
    }
  };

  const handleRevokeKey = async (id: string) => {
    await api.v1RevokeCommApiKey(id);
    await loadAll();
  };

  const handleCancelMessage = async (id: string) => {
    await api.v1CancelCommMessage(id);
    await loadAll();
  };

  const navItems: Array<{ key: SimpleCommTab; label: string; icon: React.ComponentType<{ size?: number }> }> = [
    { key: 'WHATSAPP', label: 'WhatsApp', icon: MessageSquare },
    { key: 'SMS', label: 'SMS', icon: Smartphone },
    { key: 'EMAIL', label: 'Email', icon: Mail },
    { key: 'NOTIFICATIONS', label: 'Notifications', icon: Bell },
  ];

  const smsProviders = providers.filter(p => p.channelType === 'SMS_DLT');
  const emailProviders = providers.filter(p => p.channelType === 'EMAIL_SMTP');
  const whatsappRecentActivity = messages.filter(m => String(m.channel || '').toUpperCase().includes('WHATSAPP')).slice(0, 8);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
        <div className="viyaan-subtabs" role="tablist" aria-label="Communication Settings">
          {navItems.map(item => {
            const Icon = item.icon;
            const active = section === item.key;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={`viyaan-subtab ${active ? 'active' : ''}`}
                onClick={() => setSection(item.key)}
              >
                <Icon size={14} /> {item.label}
              </button>
            );
          })}
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw size={13} /> Refresh Status
        </button>
      </div>

      {statusBanner && (
        <div
          role={statusBanner.tone === 'error' ? 'alert' : 'status'}
          style={{
            padding: '0.7rem 0.95rem',
            borderRadius: 8,
            background:
              statusBanner.tone === 'success'
                ? 'rgba(16,185,129,0.12)'
                : statusBanner.tone === 'error'
                  ? 'rgba(239,68,68,0.12)'
                  : 'rgba(56,189,248,0.12)',
            border:
              statusBanner.tone === 'success'
                ? '1px solid rgba(16,185,129,0.35)'
                : statusBanner.tone === 'error'
                  ? '1px solid rgba(239,68,68,0.35)'
                  : '1px solid rgba(56,189,248,0.32)',
            color: statusBanner.tone === 'success' ? '#6ee7b7' : statusBanner.tone === 'error' ? '#fca5a5' : '#e0f2fe',
            fontSize: '0.82rem',
          }}
        >
          {statusBanner.text}
        </div>
      )}

      {loading ? (
        <div style={{ color: '#94a3b8', fontSize: '0.84rem' }}>Checking connection status…</div>
      ) : (
        <>
          {/* TAB 1: WHATSAPP (Official Meta + OpenWA + Preferred Choice + Recent Activity) */}
          {section === 'WHATSAPP' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {/* Live Connection Summary & Preferred Provider Selection */}
              <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div>
                    <h3 style={{ margin: 0, color: '#fff', fontSize: '1.02rem' }}>WhatsApp Connections</h3>
                    <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: '#94a3b8' }}>
                      Connect Official WhatsApp (Meta) or OpenWA, or keep using free Manual WhatsApp anytime.
                    </p>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.6rem' }}>
                  <div style={{ padding: '0.75rem', borderRadius: 10, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Official WhatsApp (Meta)</div>
                    <strong style={{ color: waStatus?.metaConfigured ? '#34d399' : '#cbd5e1', fontSize: '0.88rem' }}>
                      {waStatus?.metaConfigured ? 'Official WhatsApp connected' : 'Not connected'}
                    </strong>
                  </div>
                  <div style={{ padding: '0.75rem', borderRadius: 10, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>OpenWA (Unofficial)</div>
                    <strong style={{ color: waStatus?.openwaAccountConnected ? '#34d399' : waStatus?.openwaGatewayConnected ? '#fbbf24' : '#cbd5e1', fontSize: '0.88rem' }}>
                      {waStatus?.openwaAccountConnected
                        ? 'OpenWA connected'
                        : waStatus?.openwaGatewayConnected
                          ? 'Gateway online — scan QR'
                          : waStatus?.openwaConfigured
                            ? 'Gateway offline'
                            : 'Not connected'}
                    </strong>
                  </div>
                  <div style={{ padding: '0.75rem', borderRadius: 10, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Manual WhatsApp</div>
                    <strong style={{ color: '#38bdf8', fontSize: '0.88rem' }}>Manual WhatsApp available</strong>
                  </div>
                </div>

                {(waStatus?.metaConfigured || waStatus?.openwaConfigured) && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem', paddingTop: '0.55rem', borderTop: '1px solid var(--border-subtle)' }}>
                    <div>
                      <strong style={{ color: '#fff', fontSize: '0.84rem' }}>Preferred WhatsApp for New Campaigns</strong>
                      <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                        Sets the default WhatsApp choice. Running campaigns never switch providers automatically.
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      {waStatus?.metaConfigured && (
                        <button
                          type="button"
                          disabled={savingPreferred}
                          className={`btn btn-sm ${waStatus?.activeProviderId === 'meta_whatsapp_cloud' ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => void handleSetPreferredProvider('meta_whatsapp_cloud')}
                        >
                          Official WhatsApp
                        </button>
                      )}
                      {waStatus?.openwaConfigured && (
                        <button
                          type="button"
                          disabled={savingPreferred}
                          className={`btn btn-sm ${waStatus?.activeProviderId === 'openwa_gateway' ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => void handleSetPreferredProvider('openwa_gateway')}
                        >
                          OpenWA
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={savingPreferred}
                        className={`btn btn-sm ${waStatus?.activeProviderId === 'manual_delivery' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => void handleSetPreferredProvider('manual_delivery')}
                      >
                        Manual WhatsApp
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Official Meta WhatsApp Cloud API Connection Wizard */}
              <form onSubmit={handleSaveMetaWhatsApp} className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div>
                    <strong style={{ color: '#fff', fontSize: '0.96rem' }}>Connect Official WhatsApp (Meta Business)</strong>
                    <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2 }}>
                      Recommended for reliable business messaging, approved templates, and automatic delivery confirmations.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    {waStatus?.metaConfigured && (
                      <>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleTestMetaConnection()}>
                          <CheckCircle2 size={13} /> Test Connection
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleSyncMetaTemplates()}>
                          <RefreshCw size={13} /> Sync Templates
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" style={{ color: '#fca5a5' }} onClick={() => void handleDisconnectMeta()}>
                          <Power size={13} /> Disconnect
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.6rem' }}>
                  <input
                    type="text"
                    required
                    value={metaPhoneNumberId}
                    onChange={e => setMetaPhoneNumberId(e.target.value)}
                    placeholder="Phone Number ID *"
                  />
                  <input
                    type="text"
                    value={metaBusinessAccountId}
                    onChange={e => setMetaBusinessAccountId(e.target.value)}
                    placeholder="WhatsApp Business Account ID"
                  />
                  <input
                    type="password"
                    value={metaAccessToken}
                    onChange={e => setMetaAccessToken(e.target.value)}
                    placeholder="Permanent Access Token (stored encrypted)"
                    autoComplete="new-password"
                  />
                  <input
                    type="password"
                    value={metaAppSecret}
                    onChange={e => setMetaAppSecret(e.target.value)}
                    placeholder="App Secret (for delivery updates)"
                    autoComplete="new-password"
                  />
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                    Automatic delivery updates URL: <code>/api/webhooks/communications/whatsapp</code>
                  </span>
                  <button type="submit" className="btn btn-primary btn-sm" disabled={savingMeta}>
                    <CheckCircle2 size={13} /> {savingMeta ? 'Saving…' : 'Save Official WhatsApp'}
                  </button>
                </div>

                {metaTemplates.length > 0 && (
                  <div style={{ padding: '0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', fontSize: '0.78rem' }}>
                    <strong style={{ color: '#fff' }}>Synced Approved Templates ({metaTemplates.length})</strong>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.4rem' }}>
                      {metaTemplates.slice(0, 12).map((t: any, idx: number) => (
                        <span key={t.name || idx} style={{ padding: '0.16rem 0.5rem', borderRadius: 999, background: 'rgba(16,185,129,0.14)', color: '#6ee7b7' }}>
                          {t.name} ({t.status || 'APPROVED'})
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </form>

              {/* OpenWA Self-Hosted Gateway Connection */}
              <OpenWAGatewayAdminPanel />

              {/* Recent WhatsApp Delivery Activity */}
              <div className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Recent WhatsApp Activity</strong>
                {whatsappRecentActivity.length === 0 ? (
                  <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No WhatsApp messages sent yet.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                    {whatsappRecentActivity.map(m => (
                      <div key={m.id} style={{ padding: '0.55rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem', fontSize: '0.8rem' }}>
                        <div>
                          <strong style={{ color: '#fff' }}>{m.recipientAddress}</strong>
                          <span style={{ marginLeft: 8, color: '#7dd3fc' }}>{formatDeliveryStatusLabel(m.status)}</span>
                          {m.errorMessage && <div style={{ fontSize: '0.73rem', color: '#fca5a5' }}>{m.errorMessage}</div>}
                        </div>
                        <span style={{ fontSize: '0.73rem', color: '#94a3b8' }}>{new Date(m.createdAt).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: SMS */}
          {section === 'SMS' && (
            <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>SMS Connection</h3>
                  <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: '#94a3b8' }}>
                    Send booking reminders and customer updates via your approved SMS service.
                  </p>
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={onOpenFullCommunicationsWorkspace}>
                  Configure SMS Account
                </button>
              </div>
              {smsProviders.length === 0 ? (
                <div style={{ fontSize: '0.84rem', color: '#cbd5e1' }}>No SMS account connected yet. Click “Configure SMS Account” when ready.</div>
              ) : (
                smsProviders.map(p => (
                  <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', padding: '0.7rem 0.85rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.84rem', color: '#e2e8f0' }}>
                      <strong>{p.displayLabel}</strong> ·{' '}
                      <strong style={{ color: p.isEnabled ? '#34d399' : '#94a3b8' }}>{p.isEnabled ? 'Connected' : 'Disconnected'}</strong>
                    </div>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleTestProvider(p.id)}>
                      Test Connection
                    </button>
                  </div>
                ))
              )}
            </div>
          )}

          {/* TAB 3: EMAIL */}
          {section === 'EMAIL' && (
            <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>Email Connection</h3>
                  <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: '#94a3b8' }}>
                    Connect your company email (SMTP, Resend, Brevo, SendGrid, or Amazon SES) to send customer portal invites and updates.
                  </p>
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={onOpenFullCommunicationsWorkspace}>
                  Configure Email Account
                </button>
              </div>
              {emailProviders.length === 0 ? (
                <div style={{ fontSize: '0.84rem', color: '#cbd5e1' }}>No email account connected yet.</div>
              ) : (
                emailProviders.map(p => (
                  <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', padding: '0.7rem 0.85rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.84rem', color: '#e2e8f0' }}>
                      <strong>{p.displayLabel}</strong> ·{' '}
                      <strong style={{ color: p.isEnabled ? '#34d399' : '#94a3b8' }}>{p.isEnabled ? 'Connected' : 'Disconnected'}</strong>
                    </div>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleTestProvider(p.id)}>
                      Test Connection
                    </button>
                  </div>
                ))
              )}
              {dnsGuidance && (
                <div style={{ fontSize: '0.78rem', color: '#cbd5e1', background: 'rgba(56,189,248,0.08)', padding: '0.75rem', borderRadius: 8 }}>
                  <strong>Recommended Email Domain Records:</strong>
                  <div style={{ marginTop: 4 }}>SPF: {dnsGuidance.spf}</div>
                  <div>DKIM: {dnsGuidance.dkim}</div>
                  <div>DMARC: {dnsGuidance.dmarc}</div>
                </div>
              )}
            </div>
          )}

          {/* TAB 4: NOTIFICATIONS */}
          {section === 'NOTIFICATIONS' && (
            <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
              <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>Customer &amp; Browser Notifications</h3>
              <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1', lineHeight: 1.55 }}>
                Built-in customer portal updates and browser alerts work automatically without purchasing external messaging services. Customers choose whether to turn on device alerts inside their personal space.
              </p>
              <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>
                Browser Alert Service:{' '}
                <strong style={{ color: webPushInfo?.configuredViaEnv ? '#34d399' : '#fbbf24' }}>
                  {webPushInfo?.configuredViaEnv ? 'Ready for production' : 'Setup required on server'}
                </strong>
              </div>
            </div>
          )}

          {/* Collapsible Advanced Administrator Settings */}
          <div className="card" style={{ padding: '0.9rem 1.05rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <button
              type="button"
              onClick={() => setShowAdvancedAdmin(v => !v)}
              style={{
                background: 'transparent',
                border: 'none',
                color: '#cbd5e1',
                display: 'flex',
                alignItems: 'center',
                gap: '0.45rem',
                cursor: 'pointer',
                padding: 0,
                fontSize: '0.86rem',
                fontWeight: 600,
              }}
            >
              {showAdvancedAdmin ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <Wrench size={14} /> Advanced Settings (Administrators Only)
            </button>

            {showAdvancedAdmin && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', paddingTop: '0.4rem', borderTop: '1px solid var(--border-subtle)' }}>
                {/* Message Queue History */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Recent Message Queue ({messages.length})</strong>
                  {messages.length === 0 ? (
                    <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>No queued messages yet.</div>
                  ) : (
                    messages.slice(0, 10).map(m => (
                      <div key={m.id} style={{ padding: '0.55rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem', fontSize: '0.78rem' }}>
                        <div>
                          <strong style={{ color: '#fff' }}>{m.channel}</strong> ·{' '}
                          <span style={{ color: '#7dd3fc' }}>{formatDeliveryStatusLabel(m.status)}</span> · {m.recipientAddress}
                          {m.errorMessage ? ` · ${m.errorMessage}` : ''}
                        </div>
                        {(m.status === 'PENDING' || m.status === 'RETRY_WAIT') && (
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCancelMessage(m.id)}>
                            Cancel
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>

                {/* API Keys */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.9rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                    <KeyRound size={14} color="#d4af37" /> External Integration Keys
                  </strong>
                  <form onSubmit={handleCreateApiKey} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      placeholder="Key label (e.g. Accounting System)"
                      value={newKeyName}
                      onChange={e => setNewKeyName(e.target.value)}
                      style={{ flex: '1 1 200px' }}
                    />
                    <button type="submit" className="btn btn-primary btn-sm">Generate Key</button>
                  </form>
                  {createdKeySecret && (
                    <div style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', fontSize: '0.78rem', color: '#6ee7b7', wordBreak: 'break-all' }}>
                      <strong>Copy this key now (shown once):</strong> <code>{createdKeySecret}</code>
                    </div>
                  )}
                  {apiKeys.map(k => (
                    <div key={k.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.5rem 0.75rem', borderRadius: 8, background: '#070b14', fontSize: '0.78rem' }}>
                      <span style={{ color: '#e2e8f0' }}><strong>{k.name}</strong> ({k.keyPrefix}…)</span>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleRevokeKey(k.id)}>Revoke</button>
                    </div>
                  ))}
                </div>

                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenFullCommunicationsWorkspace}>
                    <ShieldCheck size={13} /> Open Full Channel Console
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
