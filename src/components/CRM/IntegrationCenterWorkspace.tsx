import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Copy,
  KeyRound,
  Mail,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Trash2,
  Zap,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { SkeletonKpiRow } from './PerformancePrimitives.tsx';

type ChannelKey = 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT';

interface IntegrationCenterWorkspaceProps {
  organizationId: string;
  isAdmin?: boolean;
  onOpenDocs?: (guideKey?: string) => void;
  onOpenCampaigns?: () => void;
}

interface ChannelDraft {
  vendor: string;
  displayLabel: string;
  isEnabled: boolean;
  senderIdentifier: string;
  senderName: string;
  businessAccountId: string;
  apiVersion: string;
  endpointUrl: string;
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  peId: string;
  peTmBound: boolean;
  secretValue: string;
  webhookSecret: string;
  testRecipient: string;
  testMessageBody: string;
  testTemplateName: string;
  testDltTemplateId: string;
}

const CHANNEL_META: Array<{
  key: ChannelKey;
  title: string;
  providerName: 'meta_whatsapp' | 'configurable_email' | 'india_dlt_sms' | 'telegram_bot';
  icon: React.ComponentType<{ size?: number }>;
  webhookPath: string;
  webhookHeader: string;
  vendors: Array<{ value: string; label: string }>;
  troubleshooting: string;
}> = [
  {
    key: 'WHATSAPP_OFFICIAL',
    title: 'WhatsApp Business Cloud API',
    providerName: 'meta_whatsapp',
    icon: MessageSquare,
    webhookPath: '/api/webhooks/communications/meta_whatsapp',
    webhookHeader: 'X-Hub-Signature-256 (HMAC-SHA256)',
    vendors: [{ value: 'meta_whatsapp', label: 'Meta WhatsApp Cloud API (Official)' }],
    troubleshooting: 'Requires a Permanent System User Token, valid Phone Number ID, WABA ID for template sync, and Meta-approved templates for outbound marketing.',
  },
  {
    key: 'EMAIL_SMTP',
    title: 'Email Delivery Provider',
    providerName: 'configurable_email',
    icon: Mail,
    webhookPath: '/api/webhooks/communications/configurable_email',
    webhookHeader: 'x-comm-signature-256 (HMAC-SHA256)',
    vendors: [
      { value: 'resend', label: 'Resend (API)' },
      { value: 'brevo', label: 'Brevo / Sendinblue (API)' },
      { value: 'sendgrid', label: 'SendGrid (API)' },
      { value: 'ses', label: 'Amazon SES (SMTP)' },
      { value: 'smtp', label: 'Custom SMTP Server' },
      { value: 'custom_relay', label: 'Custom HTTPS Email Relay' },
    ],
    troubleshooting: 'Verify SPF, 2048-bit DKIM, and DMARC TXT records on your sending domain. Never expose API keys in frontend code.',
  },
  {
    key: 'SMS_DLT',
    title: 'SMS Gateway & India DLT',
    providerName: 'india_dlt_sms',
    icon: Smartphone,
    webhookPath: '/api/webhooks/communications/india_dlt_sms',
    webhookHeader: 'x-comm-signature-256 (HMAC-SHA256)',
    vendors: [
      { value: 'twilio', label: 'Twilio Programmable SMS' },
      { value: 'msg91', label: 'MSG91 (India DLT Ready)' },
      { value: 'generic_dlt', label: 'Generic India TRAI DLT Gateway' },
    ],
    troubleshooting: 'Commercial SMS to +91 Indian numbers legally requires registered DLT Entity ID (PE ID), 6-char Header, approved Template ID, and PE-TM binding.',
  },
  {
    key: 'TELEGRAM_BOT',
    title: 'Telegram Bot API',
    providerName: 'telegram_bot',
    icon: Send,
    webhookPath: '/api/webhooks/communications/telegram_bot',
    webhookHeader: 'X-Telegram-Bot-Api-Secret-Token',
    vendors: [{ value: 'telegram_bot', label: 'Official Telegram Bot API (@BotFather)' }],
    troubleshooting: 'Recipients must open your bot and click Start first, or add the bot as an admin to an authorized channel/group.',
  },
];

function defaultDraft(ch: ChannelKey, existing?: any): ChannelDraft {
  const meta = existing?.metadata || {};
  const defaultVendor =
    ch === 'WHATSAPP_OFFICIAL'
      ? 'meta_whatsapp'
      : ch === 'EMAIL_SMTP'
        ? meta.emailVendor || 'resend'
        : ch === 'SMS_DLT'
          ? meta.smsVendor || 'twilio'
          : 'telegram_bot';
  return {
    vendor: String(defaultVendor),
    displayLabel: existing?.displayLabel || CHANNEL_META.find(c => c.key === ch)?.title || ch,
    isEnabled: existing ? Boolean(existing.isEnabled) : true,
    senderIdentifier: existing?.senderIdentifier || '',
    senderName: String(meta.senderName || ''),
    businessAccountId: existing?.businessAccountId || String(meta.accountSid || ''),
    apiVersion: existing?.apiVersion || 'v21.0',
    endpointUrl: existing?.endpointUrl || '',
    smtpHost: String(meta.smtpHost || ''),
    smtpPort: String(meta.smtpPort || '587'),
    smtpUser: String(meta.smtpUser || ''),
    peId: String(meta.peId || ''),
    peTmBound: Boolean(meta.peTmBound),
    secretValue: '',
    webhookSecret: '',
    testRecipient: '',
    testMessageBody: 'Hello from VIYAAN AI — this is a verified integration test message.',
    testTemplateName: '',
    testDltTemplateId: '',
  };
}

export const IntegrationCenterWorkspace: React.FC<IntegrationCenterWorkspaceProps> = ({
  organizationId,
  isAdmin = true,
  onOpenDocs,
  onOpenCampaigns,
}) => {
  const [configs, setConfigs] = useState<any[]>([]);
  const [masterKeyConfigured, setMasterKeyConfigured] = useState<boolean>(true);
  const [drafts, setDrafts] = useState<Record<ChannelKey, ChannelDraft>>({
    WHATSAPP_OFFICIAL: defaultDraft('WHATSAPP_OFFICIAL'),
    EMAIL_SMTP: defaultDraft('EMAIL_SMTP'),
    SMS_DLT: defaultDraft('SMS_DLT'),
    TELEGRAM_BOT: defaultDraft('TELEGRAM_BOT'),
  });
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [channelFeedback, setChannelFeedback] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [waTemplates, setWaTemplates] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);

  const loadConfigs = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listExecutionProviders();
      const list = res.configs || [];
      setConfigs(list);
      setMasterKeyConfigured(res.masterKeyConfigured !== false);
      setDrafts({
        WHATSAPP_OFFICIAL: defaultDraft('WHATSAPP_OFFICIAL', list.find((c: any) => c.channelType === 'WHATSAPP_OFFICIAL')),
        EMAIL_SMTP: defaultDraft('EMAIL_SMTP', list.find((c: any) => c.channelType === 'EMAIL_SMTP')),
        SMS_DLT: defaultDraft('SMS_DLT', list.find((c: any) => c.channelType === 'SMS_DLT')),
        TELEGRAM_BOT: defaultDraft('TELEGRAM_BOT', list.find((c: any) => c.channelType === 'TELEGRAM_BOT')),
      });
    } catch (err: any) {
      setError(err?.message || 'Unable to load channel integrations.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadConfigs();
  }, [organizationId]);

  const updateDraft = (ch: ChannelKey, patch: Partial<ChannelDraft>) => {
    setDrafts(prev => ({ ...prev, [ch]: { ...prev[ch], ...patch } }));
  };

  const handleSave = async (ch: ChannelKey) => {
    const meta = CHANNEL_META.find(c => c.key === ch)!;
    const d = drafts[ch];
    setBusyKey(`save:${ch}`);
    setChannelFeedback(prev => ({ ...prev, [ch]: { ok: true, text: 'Encrypting credentials and saving…' } }));
    try {
      const metadata: Record<string, unknown> = {};
      if (ch === 'EMAIL_SMTP') {
        metadata.emailVendor = d.vendor;
        if (d.senderName.trim()) metadata.senderName = d.senderName.trim();
        if (d.vendor === 'smtp' || d.vendor === 'ses') {
          metadata.smtpHost = d.smtpHost.trim();
          metadata.smtpPort = Number(d.smtpPort || 587);
          metadata.smtpUser = d.smtpUser.trim();
          metadata.smtpSecure = Number(d.smtpPort || 587) === 465;
        }
      } else if (ch === 'SMS_DLT') {
        metadata.smsVendor = d.vendor;
        if (d.vendor === 'twilio' && d.businessAccountId.trim()) metadata.accountSid = d.businessAccountId.trim();
        if (d.peId.trim()) metadata.peId = d.peId.trim();
        metadata.peTmBound = d.peTmBound;
      }

      const payload: any = {
        channelType: ch,
        providerName: meta.providerName,
        displayLabel: d.displayLabel.trim() || meta.title,
        isEnabled: d.isEnabled,
        senderIdentifier: d.senderIdentifier.trim() || null,
        businessAccountId: d.businessAccountId.trim() || null,
        apiVersion: ch === 'WHATSAPP_OFFICIAL' ? d.apiVersion.trim() || 'v21.0' : null,
        endpointUrl: d.endpointUrl.trim() || null,
        metadata,
      };
      if (d.secretValue.trim()) payload.secretValue = d.secretValue.trim();
      if (d.webhookSecret.trim()) payload.webhookSecret = d.webhookSecret.trim();

      await api.upsertExecutionProvider(payload);
      updateDraft(ch, { secretValue: '', webhookSecret: '' });
      await loadConfigs();
      setChannelFeedback(prev => ({
        ...prev,
        [ch]: { ok: true, text: 'Configuration encrypted (AES-256-GCM) and saved. Click Test Connection to verify live credentials.' },
      }));
    } catch (err: any) {
      setChannelFeedback(prev => ({ ...prev, [ch]: { ok: false, text: err?.message || 'Failed to save configuration.' } }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleTestConnection = async (ch: ChannelKey) => {
    setBusyKey(`test:${ch}`);
    try {
      const res = await api.testExecutionProviderConnection(ch);
      const tr = res.testResult;
      await loadConfigs();
      setChannelFeedback(prev => ({
        ...prev,
        [ch]: { ok: Boolean(tr?.ok), text: tr?.detail || (tr?.ok ? 'Connected.' : 'Verification failed.') },
      }));
    } catch (err: any) {
      setChannelFeedback(prev => ({ ...prev, [ch]: { ok: false, text: err?.message || 'Connection test failed.' } }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSendTestMessage = async (ch: ChannelKey) => {
    const d = drafts[ch];
    if (!d.testRecipient.trim()) {
      setChannelFeedback(prev => ({ ...prev, [ch]: { ok: false, text: 'Enter a test recipient address (phone, email, or Telegram chat_id) first.' } }));
      return;
    }
    setBusyKey(`msg:${ch}`);
    try {
      const res = await api.sendExecutionProviderTestMessage(ch, {
        recipientAddress: d.testRecipient.trim(),
        subject: 'VIYAAN AI Live Integration Test',
        bodyText: d.testMessageBody.trim() || 'VIYAAN AI verification test message.',
        providerTemplateName: d.testTemplateName.trim() || null,
        dltTemplateId: d.testDltTemplateId.trim() || null,
      });
      const r = res.result;
      setChannelFeedback(prev => ({
        ...prev,
        [ch]: {
          ok: r?.outcome === 'ACCEPTED',
          text:
            r?.outcome === 'ACCEPTED'
              ? `Test message accepted by provider (ID: ${r.providerMessageId || 'confirmed'}).`
              : `Test send failed (${r?.errorCode || r?.normalizedStatus}): ${r?.errorMessage || 'Check configuration and recipient.'}`,
        },
      }));
    } catch (err: any) {
      setChannelFeedback(prev => ({ ...prev, [ch]: { ok: false, text: err?.message || 'Failed to send test message.' } }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDisconnect = async (ch: ChannelKey) => {
    if (!window.confirm(`Disconnect ${ch.replace(/_/g, ' ')} and wipe its stored encrypted secrets for this organization?`)) return;
    setBusyKey(`disc:${ch}`);
    try {
      await api.disconnectExecutionProvider(ch);
      await loadConfigs();
      setChannelFeedback(prev => ({ ...prev, [ch]: { ok: true, text: 'Integration disconnected and encrypted credentials wiped.' } }));
    } catch (err: any) {
      setChannelFeedback(prev => ({ ...prev, [ch]: { ok: false, text: err?.message || 'Failed to disconnect provider.' } }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSyncWaTemplates = async () => {
    setBusyKey('sync:wa');
    try {
      const res = await api.syncWhatsAppTemplates();
      setWaTemplates(res.templates || []);
      setChannelFeedback(prev => ({
        ...prev,
        WHATSAPP_OFFICIAL: { ok: Boolean(res.ok), text: res.detail || `Synced ${(res.templates || []).length} templates.` },
      }));
    } catch (err: any) {
      setChannelFeedback(prev => ({
        ...prev,
        WHATSAPP_OFFICIAL: { ok: false, text: err?.message || 'Failed to sync WhatsApp templates.' },
      }));
    } finally {
      setBusyKey(null);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-domain';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem', width: '100%' }}>
      {/* Top Banner */}
      <div className="card" style={{ padding: '1.1rem 1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <ShieldCheck size={19} color="var(--brand-gold)" />
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1.15rem' }}>Integration Center</h3>
          </div>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.83rem', color: 'var(--text-muted)' }}>
            Configure WhatsApp, Email, SMS, and Telegram directly without developer intervention. All secrets are encrypted server-side with AES-256-GCM (HKDF-SHA256) and never returned to the browser.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {onOpenDocs && (
            <button type="button" className="btn btn-outline-gold btn-sm" onClick={() => onOpenDocs()}>
              <BookOpen size={14} /> Setup Guides
            </button>
          )}
          {onOpenCampaigns && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenCampaigns}>
              <Zap size={14} /> Launch Campaign
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadConfigs()} disabled={loading}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
      </div>

      {!masterKeyConfigured && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.35)', color: '#fde68a', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <AlertTriangle size={16} />
          <span><strong>Vault Warning:</strong> Set <code>COMM_CREDENTIAL_MASTER_KEY</code> on the server so encrypted credentials persist securely across restarts.</span>
        </div>
      )}

      {error && (
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.83rem' }}>
          {error}
        </div>
      )}

      {loading ? (
        <SkeletonKpiRow count={4} />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(440px, 100%), 1fr))', gap: '1rem' }}>
          {CHANNEL_META.map(ch => {
            const Icon = ch.icon;
            const existing = configs.find(c => c.channelType === ch.key);
            const d = drafts[ch.key];
            const fb = channelFeedback[ch.key];
            const isVerified = Boolean(existing?.senderVerified || existing?.metadata?.lastVerificationOk);
            const isConnected = Boolean(existing?.isEnabled && existing?.hasSecretConfigured);
            const statusPill = isConnected && isVerified
              ? { label: 'Verified & Connected', color: '#34d399', bg: 'rgba(16,185,129,0.16)' }
              : isConnected
                ? { label: 'Saved — Verification Needed', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' }
                : { label: 'Not Connected', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };

            return (
              <section
                key={ch.key}
                className="card"
                style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}
              >
                {/* Card Header */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                    <div style={{ width: 34, height: 34, borderRadius: 8, background: 'rgba(212,175,55,0.14)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--brand-gold)' }}>
                      <Icon size={18} />
                    </div>
                    <div>
                      <h4 style={{ margin: 0, color: '#fff', fontSize: '0.98rem' }}>{ch.title}</h4>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                        Stored secret: <strong style={{ color: '#cbd5e1' }}>{existing?.secretMaskedHint || 'None'}</strong>
                        {existing?.metadata?.lastVerifiedAt && (
                          <> · Last verified: {new Date(existing.metadata.lastVerifiedAt).toLocaleString()}</>
                        )}
                      </div>
                    </div>
                  </div>
                  <span style={{ fontSize: '0.69rem', fontWeight: 700, padding: '0.18rem 0.55rem', borderRadius: 999, color: statusPill.color, background: statusPill.bg, whiteSpace: 'nowrap' }}>
                    {statusPill.label}
                  </span>
                </div>

                {/* Vendor Selector */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '0.5rem', alignItems: 'end' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.73rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>Provider / Vendor</label>
                    <select
                      value={d.vendor}
                      disabled={!isAdmin}
                      onChange={e => updateDraft(ch.key, { vendor: e.target.value })}
                      style={{ width: '100%', padding: '0.45rem 0.6rem', fontSize: '0.82rem' }}
                    >
                      {ch.vendors.map(v => <option key={v.value} value={v.value}>{v.label}</option>)}
                    </select>
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.78rem', color: '#fff', paddingBottom: '0.45rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={d.isEnabled}
                      disabled={!isAdmin}
                      onChange={e => updateDraft(ch.key, { isEnabled: e.target.checked })}
                      style={{ width: 'auto' }}
                    />
                    Enabled
                  </label>
                </div>

                {/* Channel-Specific Credential Fields */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: '0.55rem' }}>
                  {ch.key === 'WHATSAPP_OFFICIAL' && (
                    <>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>Phone Number ID *</label>
                        <input value={d.senderIdentifier} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { senderIdentifier: e.target.value })} placeholder="e.g. 109876543210" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>WhatsApp Business Account ID (WABA)</label>
                        <input value={d.businessAccountId} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { businessAccountId: e.target.value })} placeholder="e.g. 102233445566" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>Graph API Version</label>
                        <input value={d.apiVersion} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { apiVersion: e.target.value })} placeholder="v21.0" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                      </div>
                    </>
                  )}

                  {ch.key === 'EMAIL_SMTP' && (
                    <>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>Verified Sender Email *</label>
                        <input value={d.senderIdentifier} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { senderIdentifier: e.target.value })} placeholder="updates@yourcompany.com" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>Sender Name</label>
                        <input value={d.senderName} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { senderName: e.target.value })} placeholder="Your Company Name" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                      </div>
                      {(d.vendor === 'smtp' || d.vendor === 'ses') && (
                        <>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>{d.vendor === 'ses' ? 'SES SMTP Host *' : 'SMTP Host *'}</label>
                            <input value={d.smtpHost} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { smtpHost: e.target.value })} placeholder={d.vendor === 'ses' ? 'email-smtp.ap-south-1.amazonaws.com' : 'smtp.yourhost.com'} style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                          </div>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>SMTP Port</label>
                            <input value={d.smtpPort} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { smtpPort: e.target.value })} placeholder="587" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                          </div>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>SMTP Username</label>
                            <input value={d.smtpUser} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { smtpUser: e.target.value })} placeholder="SMTP username / SES access key" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                          </div>
                        </>
                      )}
                      {d.vendor === 'custom_relay' && (
                        <div>
                          <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>HTTPS Relay Endpoint *</label>
                          <input value={d.endpointUrl} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { endpointUrl: e.target.value })} placeholder="https://api.provider.com/send" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                        </div>
                      )}
                    </>
                  )}

                  {ch.key === 'SMS_DLT' && (
                    <>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>{d.vendor === 'twilio' ? 'Twilio From Number / Service SID *' : '6-Char DLT Sender ID *'}</label>
                        <input value={d.senderIdentifier} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { senderIdentifier: e.target.value })} placeholder={d.vendor === 'twilio' ? '+15551234567' : 'VIYAAN'} style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                      </div>
                      {d.vendor === 'twilio' ? (
                        <div>
                          <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>Twilio Account SID *</label>
                          <input value={d.businessAccountId} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { businessAccountId: e.target.value })} placeholder="ACxxxxxxxxxxxxxxxxxxxx" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                        </div>
                      ) : (
                        <>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>TRAI DLT Principal Entity ID (PE ID)</label>
                            <input value={d.peId} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { peId: e.target.value })} placeholder="1201159000000000000" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                          </div>
                          {d.vendor === 'generic_dlt' && (
                            <div>
                              <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>SMS Gateway HTTPS URL *</label>
                              <input value={d.endpointUrl} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { endpointUrl: e.target.value })} placeholder="https://sms.gateway.example/send" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                            </div>
                          )}
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: '#cbd5e1', cursor: 'pointer', alignSelf: 'end', paddingBottom: '0.35rem' }}>
                            <input type="checkbox" checked={d.peTmBound} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { peTmBound: e.target.checked })} style={{ width: 'auto' }} />
                            PE-TM Chain Bound
                          </label>
                        </>
                      )}
                    </>
                  )}

                  {ch.key === 'TELEGRAM_BOT' && (
                    <div>
                      <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>Bot Username / Channel Handle</label>
                      <input value={d.senderIdentifier} disabled={!isAdmin} onChange={e => updateDraft(ch.key, { senderIdentifier: e.target.value })} placeholder="@YourCompanyBot" style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }} />
                    </div>
                  )}

                  {/* Secret Credential Input (Rotate / Set — never displays plaintext) */}
                  <div>
                    <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 600, marginBottom: '0.2rem' }}>
                      <KeyRound size={11} style={{ display: 'inline', marginRight: 3 }} />
                      {existing?.hasSecretConfigured ? 'Rotate API Key / Token / Password' : 'API Key / Access Token / Password *'}
                    </label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={d.secretValue}
                      disabled={!isAdmin}
                      onChange={e => updateDraft(ch.key, { secretValue: e.target.value })}
                      placeholder={existing?.hasSecretConfigured ? 'Leave blank to keep encrypted secret' : 'Paste secret credential'}
                      style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }}
                    />
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.2rem' }}>
                      {ch.key === 'WHATSAPP_OFFICIAL' ? 'Meta App Secret (Webhook HMAC)' : 'Webhook Signing Secret'}
                    </label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={d.webhookSecret}
                      disabled={!isAdmin}
                      onChange={e => updateDraft(ch.key, { webhookSecret: e.target.value })}
                      placeholder={existing?.hasWebhookSecretConfigured ? `Stored (${existing.webhookSecretMaskedHint})` : 'Optional webhook verification secret'}
                      style={{ width: '100%', padding: '0.42rem 0.55rem', fontSize: '0.8rem' }}
                    />
                  </div>
                </div>

                {/* Webhook Endpoint Reference */}
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.5rem 0.7rem', borderRadius: 6, border: '1px solid var(--border-subtle)', fontSize: '0.72rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    <span style={{ color: 'var(--text-muted)' }}>Webhook URL: </span>
                    <code style={{ color: '#7dd3fc' }}>{`${origin}${ch.webhookPath}`}</code>
                    <span style={{ color: 'var(--text-muted)', marginLeft: 6 }}>({ch.webhookHeader})</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ fontSize: '0.68rem', padding: '0.18rem 0.45rem' }}
                    onClick={() => {
                      void navigator.clipboard?.writeText(`${origin}${ch.webhookPath}`);
                      setChannelFeedback(prev => ({ ...prev, [ch.key]: { ok: true, text: 'Webhook URL copied to clipboard.' } }));
                    }}
                  >
                    <Copy size={11} /> Copy
                  </button>
                </div>

                {/* Action Buttons */}
                {isAdmin && (
                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-primary btn-sm" disabled={busyKey === `save:${ch.key}`} onClick={() => void handleSave(ch.key)}>
                      {busyKey === `save:${ch.key}` ? 'Saving…' : 'Save & Encrypt'}
                    </button>
                    <button type="button" className="btn btn-outline-gold btn-sm" disabled={!existing || busyKey === `test:${ch.key}`} onClick={() => void handleTestConnection(ch.key)}>
                      <CheckCircle2 size={13} /> {busyKey === `test:${ch.key}` ? 'Testing…' : 'Test Connection'}
                    </button>
                    {ch.key === 'WHATSAPP_OFFICIAL' && (
                      <button type="button" className="btn btn-secondary btn-sm" disabled={!existing || busyKey === 'sync:wa'} onClick={() => void handleSyncWaTemplates()}>
                        {busyKey === 'sync:wa' ? 'Syncing…' : 'Sync Meta Templates'}
                      </button>
                    )}
                    {existing?.hasSecretConfigured && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ color: '#f87171', marginLeft: 'auto' }}
                        disabled={busyKey === `disc:${ch.key}`}
                        onClick={() => void handleDisconnect(ch.key)}
                      >
                        <Trash2 size={13} /> Disconnect
                      </button>
                    )}
                  </div>
                )}

                {/* WhatsApp Synced Templates List */}
                {ch.key === 'WHATSAPP_OFFICIAL' && waTemplates.length > 0 && (
                  <div style={{ background: 'var(--bg-surface-raised)', padding: '0.55rem 0.7rem', borderRadius: 6, fontSize: '0.74rem' }}>
                    <strong style={{ color: 'var(--brand-gold)' }}>Meta Templates ({waTemplates.length}):</strong>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginTop: '0.35rem' }}>
                      {waTemplates.slice(0, 10).map((t, i) => (
                        <span key={i} style={{ padding: '0.15rem 0.45rem', borderRadius: 4, background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', color: '#fff' }}>
                          {t.name} <span style={{ color: t.status === 'APPROVED' ? '#34d399' : '#fbbf24' }}>({t.status})</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* Send Test Message Box */}
                {isAdmin && existing && (
                  <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '0.65rem', display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
                    <input
                      value={d.testRecipient}
                      onChange={e => updateDraft(ch.key, { testRecipient: e.target.value })}
                      placeholder={
                        ch.key === 'EMAIL_SMTP'
                          ? 'Test email (e.g. you@company.com)'
                          : ch.key === 'TELEGRAM_BOT'
                            ? 'Test Telegram chat_id (e.g. 123456789)'
                            : 'Test E.164 phone (e.g. +919840012345)'
                      }
                      style={{ flex: '1 1 180px', padding: '0.38rem 0.55rem', fontSize: '0.78rem' }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busyKey === `msg:${ch.key}`}
                      onClick={() => void handleSendTestMessage(ch.key)}
                    >
                      <Send size={12} /> {busyKey === `msg:${ch.key}` ? 'Sending…' : 'Send Test Message'}
                    </button>
                  </div>
                )}

                {fb && (
                  <div style={{ padding: '0.5rem 0.7rem', borderRadius: 6, fontSize: '0.76rem', background: fb.ok ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.12)', border: `1px solid ${fb.ok ? 'rgba(16,185,129,0.35)' : 'rgba(239,68,68,0.35)'}`, color: fb.ok ? '#6ee7b7' : '#fca5a5' }}>
                    {fb.text}
                  </div>
                )}

                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.45 }}>
                  <strong>Troubleshooting:</strong> {ch.troubleshooting}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
};
