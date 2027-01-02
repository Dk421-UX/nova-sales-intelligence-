import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  CheckCircle2,
  KeyRound,
  Mail,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Wrench,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { OpenWAGatewayAdminPanel } from './OpenWAGatewayAdminPanel.tsx';

type CommSectionKey =
  | 'OVERVIEW'
  | 'WHATSAPP'
  | 'OPENWA'
  | 'SMS'
  | 'TELEGRAM'
  | 'EMAIL'
  | 'WEB_PUSH'
  | 'TEMPLATES'
  | 'DELIVERY_LOGS'
  | 'POLICIES';

interface CommunicationSettingsPanelProps {
  onOpenFullCommunicationsWorkspace: () => void;
}

const PROVIDER_WIZARD_GUIDES: Record<
  'WHATSAPP' | 'SMS' | 'TELEGRAM' | 'EMAIL',
  {
    title: string;
    channelType: string;
    whatItDoes: string;
    requiredAccount: string;
    steps: string[];
    credentialsNeeded: string[];
    webhookPath: string;
    troubleshooting: string;
  }
> = {
  WHATSAPP: {
    title: 'WhatsApp — Official Meta Cloud API',
    channelType: 'WHATSAPP_OFFICIAL',
    whatItDoes: 'Sends approved templates, booking updates, and customer replies using Meta’s official WhatsApp Business Cloud API.',
    requiredAccount: 'Meta Business Manager + WhatsApp Business Account (WABA) + Permanent System User Access Token.',
    steps: [
      'Create a Meta App in Meta Developers and add the WhatsApp product.',
      'Copy your Phone Number ID and WhatsApp Business Account ID.',
      'Generate a Permanent System User Access Token with whatsapp_business_messaging permission.',
      'Save credentials in VIYAAN AI (AES-256-GCM encrypted) and click Test Connection.',
      'Configure the Webhook URL below in Meta Developers and subscribe to messages & statuses.',
    ],
    credentialsNeeded: ['Phone Number ID', 'WhatsApp Business Account ID', 'Permanent Access Token', 'App Secret (for webhook HMAC verification)'],
    webhookPath: '/api/webhooks/communications/whatsapp',
    troubleshooting: 'Ensure marketing messages use Meta-approved templates and the system user token has not expired.',
  },
  SMS: {
    title: 'SMS — Provider-Independent Gateway (India TRAI DLT Ready)',
    channelType: 'SMS_DLT',
    whatItDoes: 'Delivers transactional alerts, OTP notices, and campaign SMS through your authorized SMS gateway.',
    requiredAccount: 'An authorized SMS gateway account (and DLT Entity ID + approved Header/Template IDs for India).',
    steps: [
      'Register your Entity ID, Sender ID (Header), and SMS templates on a TRAI DLT portal (if sending in India).',
      'Obtain your gateway API endpoint URL and API key from your SMS provider.',
      'Enter Sender ID, gateway endpoint, and API secret in VIYAAN AI.',
      'Configure delivery receipt webhook URL and run a connection test.',
    ],
    credentialsNeeded: ['Gateway Endpoint URL', 'API Key / Secret', 'Approved Sender ID', 'DLT Entity ID (India)'],
    webhookPath: '/api/webhooks/communications/sms',
    troubleshooting: 'Rejected India SMS messages usually indicate a DLT template variable mismatch or unapproved Sender ID.',
  },
  TELEGRAM: {
    title: 'Telegram — Official Bot API',
    channelType: 'TELEGRAM_BOT',
    whatItDoes: 'Sends instant updates to customers who have explicitly started a chat with your company’s Telegram Bot.',
    requiredAccount: 'A Telegram Bot created via @BotFather.',
    steps: [
      'Message @BotFather on Telegram and run /newbot to receive your Bot Token.',
      'Save the encrypted Bot Token in VIYAAN AI and generate a Webhook Secret Token.',
      'Test the connection and register your webhook URL with Telegram.',
      'Remember: Telegram policy only allows bots to message users who started the bot first.',
    ],
    credentialsNeeded: ['Bot Token (from @BotFather)', 'Webhook Secret Token'],
    webhookPath: '/api/webhooks/communications/telegram',
    troubleshooting: '403 Forbidden means the customer has not started your bot or blocked it.',
  },
  EMAIL: {
    title: 'Email — Unified SMTP & HTTP Relay',
    channelType: 'EMAIL_SMTP',
    whatItDoes: 'Sends transactional emails, Relationship Space invitations, and notifications through your SMTP server or HTTP email relay.',
    requiredAccount: 'Company SMTP credentials (host, port, username, password) or an authorized HTTP email relay API key.',
    steps: [
      'Publish SPF, DKIM (2048-bit), and DMARC TXT records for your sending domain.',
      'Enter your SMTP host/port/credentials OR HTTP relay endpoint + API key.',
      'Set your verified Sender Name and Sender Address.',
      'Click Test Connection to verify the SMTP handshake or relay URL.',
    ],
    credentialsNeeded: ['Sender Address & Name', 'SMTP Host/Port/User/Password OR HTTP Relay URL & API Key'],
    webhookPath: '/api/webhooks/communications/email',
    troubleshooting: 'SMTP submission confirms server acceptance (SENT), not inbox placement. Verify SPF/DKIM/DMARC for best deliverability.',
  },
};

export const CommunicationSettingsPanel: React.FC<CommunicationSettingsPanelProps> = ({
  onOpenFullCommunicationsWorkspace,
}) => {
  const [section, setSection] = useState<CommSectionKey>('OVERVIEW');
  const [providers, setProviders] = useState<any[]>([]);
  const [webPushInfo, setWebPushInfo] = useState<any | null>(null);
  const [dnsGuidance, setDnsGuidance] = useState<any | null>(null);
  const [analytics, setAnalytics] = useState<any | null>(null);
  const [workerHealth, setWorkerHealth] = useState<any | null>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [apiKeys, setApiKeys] = useState<any[]>([]);
  const [newKeyName, setNewKeyName] = useState('');
  const [createdKeySecret, setCreatedKeySecret] = useState<string | null>(null);
  const [testBanner, setTestBanner] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [provRes, anaRes, whRes, msgRes, keyRes] = await Promise.all([
        api.v1ListCommProviders().catch(() => ({ providers: [], webPush: null, emailDnsGuidance: null })),
        api.v1GetCommAnalytics().catch(() => ({ analytics: null })),
        api.v1GetWorkerHealth().catch(() => ({ workerHealth: null })),
        api.v1ListCommMessages({ limit: 30 }).catch(() => ({ messages: [] })),
        api.v1ListCommApiKeys().catch(() => ({ apiKeys: [] })),
      ]);
      setProviders(provRes.providers || []);
      setWebPushInfo(provRes.webPush || null);
      setDnsGuidance(provRes.emailDnsGuidance || null);
      setAnalytics(anaRes.analytics || null);
      setWorkerHealth(whRes.workerHealth || null);
      setMessages(msgRes.messages || []);
      setApiKeys(keyRes.apiKeys || []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleTestProvider = async (providerId: string) => {
    setTestBanner(null);
    try {
      const res = await api.v1TestCommProvider(providerId);
      setTestBanner(`${res.testResult?.ok ? 'Connected' : 'Check Needed'}: ${res.testResult?.detail || ''}`);
    } catch (err: any) {
      setTestBanner(err?.message || 'Provider connection test failed.');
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
      setTestBanner(err?.message || 'Failed to create API key.');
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

  const navItems: Array<{ key: CommSectionKey; label: string; icon: React.ComponentType<{ size?: number }> }> = [
    { key: 'OVERVIEW', label: 'Overview', icon: Activity },
    { key: 'WHATSAPP', label: 'WhatsApp (Meta)', icon: MessageSquare },
    { key: 'OPENWA', label: 'OpenWA (Unofficial)', icon: Wrench },
    { key: 'SMS', label: 'SMS', icon: Smartphone },
    { key: 'TELEGRAM', label: 'Telegram', icon: Send },
    { key: 'EMAIL', label: 'Email', icon: Mail },
    { key: 'WEB_PUSH', label: 'Web Push', icon: Bell },
    { key: 'TEMPLATES', label: 'Templates', icon: Wrench },
    { key: 'DELIVERY_LOGS', label: 'Delivery Logs', icon: CheckCircle2 },
    { key: 'POLICIES', label: 'Policies & API Keys', icon: ShieldCheck },
  ];

  const renderProviderWizard = (key: 'WHATSAPP' | 'SMS' | 'TELEGRAM' | 'EMAIL') => {
    const guide = PROVIDER_WIZARD_GUIDES[key];
    const configured = providers.filter(p => p.channelType === guide.channelType);
    return (
      <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>{guide.title}</h3>
          <button type="button" className="btn btn-primary btn-sm" onClick={onOpenFullCommunicationsWorkspace}>
            Configure Encrypted Credentials
          </button>
        </div>
        <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1' }}>{guide.whatItDoes}</p>
        <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
          <strong style={{ color: '#f8fafc' }}>Required Account:</strong> {guide.requiredAccount}
        </div>
        <div style={{ background: 'rgba(15,23,42,0.5)', borderRadius: 8, padding: '0.85rem', border: '1px solid rgba(148,163,184,0.16)' }}>
          <strong style={{ color: '#7dd3fc', fontSize: '0.82rem' }}>Step-by-Step Setup</strong>
          <ol style={{ margin: '0.45rem 0 0', paddingLeft: '1.2rem', fontSize: '0.8rem', color: '#cbd5e1', lineHeight: 1.55 }}>
            {guide.steps.map(s => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', fontSize: '0.76rem' }}>
          <strong style={{ color: '#94a3b8' }}>Required Credentials:</strong>
          {guide.credentialsNeeded.map(c => (
            <span key={c} style={{ padding: '0.15rem 0.5rem', borderRadius: 999, background: 'rgba(148,163,184,0.14)', color: '#e2e8f0' }}>
              {c}
            </span>
          ))}
        </div>
        <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
          <strong style={{ color: '#f8fafc' }}>Webhook Endpoint:</strong> <code>{guide.webhookPath}</code> · Secrets are AES-256-GCM encrypted and never returned in plaintext.
        </div>
        {key === 'EMAIL' && dnsGuidance && (
          <div style={{ fontSize: '0.78rem', color: '#cbd5e1', background: 'rgba(56,189,248,0.08)', padding: '0.75rem', borderRadius: 8 }}>
            <div><strong>SPF:</strong> {dnsGuidance.spf}</div>
            <div><strong>DKIM:</strong> {dnsGuidance.dkim}</div>
            <div><strong>DMARC:</strong> {dnsGuidance.dmarc}</div>
          </div>
        )}
        {configured.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {configured.map(p => (
              <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.16)' }}>
                <div style={{ fontSize: '0.82rem', color: '#e2e8f0' }}>
                  <strong>{p.displayLabel}</strong> ({p.providerName}) · Status:{' '}
                  <strong style={{ color: p.isEnabled ? '#34d399' : '#94a3b8' }}>{p.isEnabled ? 'Connected' : 'Disconnected'}</strong>
                  {p.hasSecret ? ' · Vault Secret Stored' : ''}
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleTestProvider(p.id)}>
                  Test Connection
                </button>
              </div>
            ))}
          </div>
        )}
        <div style={{ fontSize: '0.78rem', color: '#fbbf24' }}>
          <strong>Troubleshooting:</strong> {guide.troubleshooting}
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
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

      {testBanner && (
        <div style={{ padding: '0.65rem 0.9rem', borderRadius: 8, background: 'rgba(56,189,248,0.12)', border: '1px solid rgba(56,189,248,0.3)', color: '#e0f2fe', fontSize: '0.82rem' }}>
          {testBanner}
        </div>
      )}

      {loading ? (
        <div style={{ color: '#94a3b8', fontSize: '0.84rem' }}>Loading communication infrastructure status...</div>
      ) : (
        <>
          {section === 'OVERVIEW' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.75rem' }}>
                <div className="card" style={{ padding: '0.9rem' }}>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Total Outbox Messages</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fff' }}>{analytics?.totalMessages ?? 0}</div>
                </div>
                <div className="card" style={{ padding: '0.9rem' }}>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Queue Pending / Retry</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fbbf24' }}>
                    {(workerHealth?.queueDepth?.pending ?? 0) + (workerHealth?.queueDepth?.retryWait ?? 0)}
                  </div>
                </div>
                <div className="card" style={{ padding: '0.9rem' }}>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Dead-Letter Failed</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#f87171' }}>
                    {workerHealth?.queueDepth?.failedDeadLetter ?? 0}
                  </div>
                </div>
                <div className="card" style={{ padding: '0.9rem' }}>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Configured Providers</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#34d399' }}>{providers.length}</div>
                </div>
              </div>
              <div className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                <div style={{ fontSize: '0.83rem', color: '#cbd5e1', lineHeight: 1.55 }}>
                  <strong style={{ color: '#34d399' }}>Priority 1 — Native Browser Notifications (Built-In):</strong>{' '}
                  Low-cost standards-based Web Push (VAPID) + in-app Notification Center works out of the box without purchasing external SMS or WhatsApp providers.
                </div>
                <div style={{ fontSize: '0.82rem', color: '#94a3b8', lineHeight: 1.55 }}>
                  <strong style={{ color: '#7dd3fc' }}>Priority 2 — Optional External Integrations:</strong>{' '}
                  WhatsApp, SMS, Email, and Telegram are completely optional. Connect via <strong>Model A (Company-Owned Account)</strong> using your own encrypted credentials, or <strong>Model B (VIYAAN-Managed)</strong> where contracted. Third-party provider delivery fees apply.
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={loadAll}>
                    <RefreshCw size={13} /> Refresh
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={onOpenFullCommunicationsWorkspace}>
                    Open Channel Console
                  </button>
                </div>
              </div>
            </div>
          )}

          {section === 'WHATSAPP' && renderProviderWizard('WHATSAPP')}
          {section === 'OPENWA' && <OpenWAGatewayAdminPanel />}
          {section === 'SMS' && renderProviderWizard('SMS')}
          {section === 'TELEGRAM' && renderProviderWizard('TELEGRAM')}
          {section === 'EMAIL' && renderProviderWizard('EMAIL')}

          {section === 'WEB_PUSH' && (
            <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>Web Push Notifications (Standards VAPID)</h3>
              <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1' }}>
                Standards-based browser push using ECDSA P-256 VAPID keys and the service worker at <code>{webPushInfo?.serviceWorkerPath || '/sw.js'}</code>. Customers must explicitly opt in after seeing the benefit explanation; denied permissions are never re-prompted automatically.
              </p>
              <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                VAPID Key Mode: <strong style={{ color: '#fff' }}>{webPushInfo?.configuredViaEnv ? 'Environment Configured' : 'Auto-Generated Ephemeral (set VAPID_PUBLIC_KEY & VAPID_PRIVATE_KEY_PEM in production)'}</strong>
              </div>
            </div>
          )}

          {section === 'TEMPLATES' && (
            <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>Reusable Communication Templates</h3>
              <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1' }}>
                Manage tenant-scoped templates with variable validation, preview, versioning, and Meta WhatsApp approval enforcement. Unapproved WhatsApp templates are blocked automatically by the deterministic policy engine.
              </p>
              <div>
                <button type="button" className="btn btn-primary btn-sm" onClick={onOpenFullCommunicationsWorkspace}>
                  Manage Templates in Communications
                </button>
              </div>
            </div>
          )}

          {section === 'DELIVERY_LOGS' && (
            <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Outbox Delivery Logs ({messages.length})</h3>
                <button type="button" className="btn btn-secondary btn-sm" onClick={loadAll}>
                  <RefreshCw size={13} /> Refresh
                </button>
              </div>
              {messages.length === 0 ? (
                <div style={{ fontSize: '0.84rem', color: '#94a3b8' }}>No outbox messages recorded yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  {messages.map(m => (
                    <div key={m.id} style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.8rem' }}>
                      <div>
                        <strong style={{ color: '#fff' }}>{m.channel}</strong> · <span style={{ color: '#7dd3fc' }}>{m.status}</span> · {m.recipientAddress}
                        <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                          Attempts: {m.attemptCount}/{m.maxAttempts} · {new Date(m.createdAt).toLocaleString()}
                          {m.errorMessage ? ` · ${m.errorMessage}` : ''}
                        </div>
                      </div>
                      {(m.status === 'PENDING' || m.status === 'RETRY_WAIT') && (
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleCancelMessage(m.id)}>
                          Cancel
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {section === 'POLICIES' && (
            <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <KeyRound size={16} color="#d4af37" />
                <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Tenant Communication API Keys &amp; Policies</h3>
              </div>
              <p style={{ margin: 0, fontSize: '0.82rem', color: '#cbd5e1' }}>
                Generate tenant-scoped API keys for external systems to call <code>POST /api/v1/communications/send</code>. Keys are SHA-256 hashed at rest and shown once on creation.
              </p>
              <form onSubmit={handleCreateApiKey} style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  placeholder="Key label (e.g. ERP Booking Notifier)"
                  value={newKeyName}
                  onChange={e => setNewKeyName(e.target.value)}
                  style={{ flex: '1 1 220px' }}
                />
                <button type="submit" className="btn btn-primary btn-sm">Generate API Key</button>
              </form>
              {createdKeySecret && (
                <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', fontSize: '0.8rem', color: '#6ee7b7' }}>
                  <strong>Copy this API key now (never shown again):</strong> <code>{createdKeySecret}</code>
                </div>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                {apiKeys.map(k => (
                  <div key={k.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', fontSize: '0.8rem' }}>
                    <div>
                      <strong style={{ color: '#fff' }}>{k.name}</strong> (<code>{k.keyPrefix}…</code>) · {k.status} · Scopes: {(k.scopes || []).join(', ')}
                    </div>
                    {k.status === 'ACTIVE' && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleRevokeKey(k.id)}>
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
