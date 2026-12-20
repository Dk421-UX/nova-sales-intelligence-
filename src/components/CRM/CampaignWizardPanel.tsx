import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BarChart3,
  CheckCircle2,
  Eye,
  Mail,
  Megaphone,
  MessageSquare,
  PauseCircle,
  Play,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Users,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';

type WizardChannel = 'WHATSAPP' | 'EMAIL' | 'SMS' | 'TELEGRAM';

interface CampaignWizardPanelProps {
  organizationId: string;
  projects: Project[];
  initialSegmentPreset?: string | null;
  onOpenIntegrations?: () => void;
  onCompleted?: () => void;
}

const AUDIENCE_PRESETS = [
  { key: 'ALL', label: 'All Customers', desc: 'Every active customer profile with valid contact info' },
  { key: 'EXISTING_BUYERS', label: 'Existing Customers', desc: 'Customers who have completed at least one purchase' },
  { key: 'PROSPECTS', label: 'Potential Customers', desc: 'Leads & prospects without a recorded purchase yet' },
  { key: 'HIGH_INTEREST', label: 'High-Interest Customers', desc: 'Customers with multiple recorded interactions' },
  { key: 'INACTIVE', label: 'Inactive Customers (60d+)', desc: 'No recorded interaction in over 60 days' },
  { key: 'RECENTLY_ENGAGED', label: 'Recently Engaged', desc: 'Interacted within the past 14 days' },
  { key: 'REPEAT_INVESTORS', label: 'Repeat Investors', desc: 'Customers with 2+ recorded purchases' },
  { key: 'PROPERTY_INTEREST', label: 'Property-Specific Interest', desc: 'Customers with saved property/project preferences' },
  { key: 'FOLLOWUP_DUE', label: 'Follow-up Due', desc: 'Customers with open or overdue follow-up tasks' },
  { key: 'CUSTOM', label: 'Custom City / Status Filter', desc: 'Filter manually by city, lifecycle, or project' },
];

const PERSONALIZATION_VARS = [
  '{{customer_name}}',
  '{{company_name}}',
  '{{property_name}}',
  '{{plot_number}}',
  '{{plot_size}}',
  '{{purchase_date}}',
  '{{investment_interest}}',
  '{{customer_status}}',
  '{{location}}',
];

function estimateSmsSegments(text: string) {
  const isUnicode = /[^\u0000-\u007F]/.test(text);
  const single = isUnicode ? 70 : 160;
  const concat = isUnicode ? 67 : 153;
  const max = isUnicode ? 268 : 612;
  const segments = text.length === 0 ? 0 : text.length <= single ? 1 : Math.ceil(text.length / concat);
  return { encoding: isUnicode ? 'UCS-2 (Unicode)' : 'GSM-7', chars: text.length, segments, max, overLimit: text.length > max };
}

function renderSamplePreview(template: string, sampleCustomer: any, projectName: string) {
  const name = sampleCustomer?.customer_name || 'Ananya Krishnan';
  const city = sampleCustomer?.city || 'Chennai';
  const status = sampleCustomer?.customer_status || 'ACTIVE';
  return template
    .replace(/\{\{\s*customer_name\s*\}\}/gi, name)
    .replace(/\{\{\s*company_name\s*\}\}/gi, 'Your Organization')
    .replace(/\{\{\s*property_name\s*\}\}/gi, projectName || 'featured project')
    .replace(/\{\{\s*plot_number\s*\}\}/gi, 'Plot A-101')
    .replace(/\{\{\s*plot_size\s*\}\}/gi, '1500 sq.ft')
    .replace(/\{\{\s*purchase_date\s*\}\}/gi, '12 Aug 2026')
    .replace(/\{\{\s*investment_interest\s*\}\}/gi, 'Residential Plots')
    .replace(/\{\{\s*customer_status\s*\}\}/gi, status)
    .replace(/\{\{\s*location\s*\}\}/gi, city);
}

const CHANNEL_MAP_TO_EXEC: Record<WizardChannel, 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT'> = {
  WHATSAPP: 'WHATSAPP_OFFICIAL',
  EMAIL: 'EMAIL_SMTP',
  SMS: 'SMS_DLT',
  TELEGRAM: 'TELEGRAM_BOT',
};

export const CampaignWizardPanel: React.FC<CampaignWizardPanelProps> = ({
  organizationId,
  projects,
  initialSegmentPreset,
  onOpenIntegrations,
  onCompleted,
}) => {
  const [step, setStep] = useState<number>(1);
  const [channel, setChannel] = useState<WizardChannel>('EMAIL');
  const [campaignName, setCampaignName] = useState('');
  const [audiencePreset, setAudiencePreset] = useState<string>(initialSegmentPreset || 'ALL');
  const [cityFilter, setCityFilter] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [subject, setSubject] = useState('Exclusive Update on {{property_name}} — {{company_name}}');
  const [bodyTemplate, setBodyTemplate] = useState(
    'Hello {{customer_name}}, thank you for connecting with {{company_name}}. We have verified availability updates for {{property_name}} ({{plot_size}}) in {{location}}. Reply if you would like details or reply STOP to opt out.'
  );
  const [providerTemplateName, setProviderTemplateName] = useState('');
  const [dltTemplateId, setDltTemplateId] = useState('');
  const [testRecipient, setTestRecipient] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirmPhrase, setConfirmPhrase] = useState('');

  const [providers, setProviders] = useState<any[]>([]);
  const [sampleCustomers, setSampleCustomers] = useState<any[]>([]);
  const [totalAudienceEstimate, setTotalAudienceEstimate] = useState<number>(0);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [launching, setLaunching] = useState(false);
  const [testingSend, setTestingSend] = useState(false);
  const [launchedCampaignId, setLaunchedCampaignId] = useState<string | null>(null);
  const [launchSummary, setLaunchSummary] = useState<any | null>(null);
  const [execAnalytics, setExecAnalytics] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialSegmentPreset) setAudiencePreset(initialSegmentPreset);
  }, [initialSegmentPreset]);

  useEffect(() => {
    void Promise.all([
      api.listExecutionProviders().then(r => setProviders(r.configs || [])).catch(() => setProviders([])),
      api.listCustomers({ limit: 15, offset: 0 }).then(r => {
        setSampleCustomers(r.customers || []);
        setTotalAudienceEstimate(Number(r.totalCount || (r.customers || []).length));
      }).catch(() => {}),
    ]);
  }, [organizationId]);

  const activeProvider = useMemo(
    () => providers.find(p => p.channelType === CHANNEL_MAP_TO_EXEC[channel]),
    [providers, channel]
  );

  const selectedProjectName = useMemo(
    () => projects.find(p => p.id === projectFilter)?.name || projects[0]?.name || 'our latest project',
    [projects, projectFilter]
  );

  const smsInfo = useMemo(() => estimateSmsSegments(bodyTemplate), [bodyTemplate]);
  const previewSubject = useMemo(
    () => renderSamplePreview(subject, sampleCustomers[0], selectedProjectName),
    [subject, sampleCustomers, selectedProjectName]
  );
  const previewBody = useMemo(
    () => renderSamplePreview(bodyTemplate, sampleCustomers[0], selectedProjectName),
    [bodyTemplate, sampleCustomers, selectedProjectName]
  );

  const insertToken = (tok: string) => {
    setBodyTemplate(prev => `${prev}${prev.endsWith(' ') || prev.length === 0 ? '' : ' '}${tok}`);
  };

  const handleSendTest = async () => {
    if (!testRecipient.trim()) {
      setTestResult({ ok: false, text: 'Enter a test recipient address before sending.' });
      return;
    }
    setTestingSend(true);
    setTestResult(null);
    try {
      const res = await api.sendExecutionProviderTestMessage(CHANNEL_MAP_TO_EXEC[channel], {
        recipientAddress: testRecipient.trim(),
        subject: previewSubject,
        bodyText: previewBody,
        providerTemplateName: providerTemplateName.trim() || null,
        dltTemplateId: dltTemplateId.trim() || null,
      });
      const r = res.result;
      setTestResult({
        ok: r?.outcome === 'ACCEPTED',
        text:
          r?.outcome === 'ACCEPTED'
            ? `Test message submitted cleanly via ${channel} (Provider ID: ${r.providerMessageId || 'accepted'}).`
            : `Test failed (${r?.errorCode || r?.normalizedStatus}): ${r?.errorMessage || 'Verify channel credentials in Integration Center.'}`,
      });
    } catch (err: any) {
      setTestResult({ ok: false, text: err?.message || 'Test message failed.' });
    } finally {
      setTestingSend(false);
    }
  };

  const handleConfirmLaunch = async () => {
    if (!confirmChecked || confirmPhrase.trim().toUpperCase() !== 'LAUNCH') {
      setError('Check the confirmation box and type LAUNCH to explicitly authorize campaign dispatch.');
      return;
    }
    setLaunching(true);
    setError(null);
    try {
      const name = campaignName.trim() || `${channel} Campaign — ${new Date().toLocaleDateString()}`;
      const studioChannel = CHANNEL_MAP_TO_EXEC[channel];
      const created = await api.createStudioCampaign({
        name,
        objective: `Guided ${channel} outreach to ${AUDIENCE_PRESETS.find(a => a.key === audiencePreset)?.label || audiencePreset}`,
        campaignType: 'RELATIONSHIP_UPDATE',
        primaryChannel: studioChannel,
        selectedChannels: [studioChannel],
        targetProjectId: projectFilter || null,
        description: `Segment: ${audiencePreset}${cityFilter ? ` · City: ${cityFilter}` : ''}`,
      });
      const campId = created.campaign?.id;
      if (!campId) throw new Error('Campaign record was not created.');
      setLaunchedCampaignId(campId);

      // Enqueue through existing durable chunked outbox engine (consent & opt-outs enforced server-side)
      const execRes = await api.executeHighVolumeCampaign(campId, {
        channel,
        subject: channel === 'EMAIL' ? subject : null,
        bodyTemplate,
        cityFilter: cityFilter.trim() || null,
        lifecycleFilter: audiencePreset === 'PROSPECTS' ? 'PROSPECT' : audiencePreset === 'EXISTING_BUYERS' ? 'ACTIVE' : null,
      });
      setLaunchSummary(execRes.execution || execRes);
      const ana = await api.getExecutionAnalytics().catch(() => null);
      setExecAnalytics(ana);
      setStep(9);
      onCompleted?.();
    } catch (err: any) {
      setError(err?.message || 'Campaign launch failed.');
    } finally {
      setLaunching(false);
    }
  };

  const STEPS = [
    '1. Channel',
    '2. Audience',
    '3. Message',
    '4. Personalize',
    '5. Preview',
    '6. Test Send',
    '7. Review',
    '8. Confirm',
    '9. Monitor',
    '10. Analytics',
  ];

  return (
    <div className="card" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <Megaphone size={18} color="var(--brand-gold)" />
          <h3 style={{ margin: 0, color: '#fff', fontSize: '1.1rem' }}>Unified Campaign Wizard</h3>
        </div>
        <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>Step {step} of 10</span>
      </div>

      {/* 10-Step Progress Bar */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.75rem' }}>
        {STEPS.map((lbl, idx) => {
          const s = idx + 1;
          const active = step === s;
          const done = step > s;
          return (
            <button
              key={lbl}
              type="button"
              disabled={s > 8 && !launchedCampaignId}
              onClick={() => setStep(s)}
              style={{
                fontSize: '0.7rem',
                padding: '0.24rem 0.5rem',
                borderRadius: 999,
                border: `1px solid ${active ? 'var(--brand-gold)' : done ? 'rgba(16,185,129,0.4)' : 'var(--border-subtle)'}`,
                background: active ? 'rgba(212,175,55,0.16)' : done ? 'rgba(16,185,129,0.1)' : 'transparent',
                color: active ? 'var(--brand-gold)' : done ? '#34d399' : 'var(--text-muted)',
                cursor: s > 8 && !launchedCampaignId ? 'not-allowed' : 'pointer',
                fontWeight: active ? 700 : 500,
              }}
            >
              {lbl}
            </button>
          );
        })}
      </div>

      {error && (
        <div role="alert" style={{ padding: '0.7rem 0.9rem', borderRadius: 6, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.82rem' }}>
          {error}
        </div>
      )}

      {/* STEP 1: SELECT CHANNEL */}
      {step === 1 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div>
            <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.3rem' }}>Campaign Name *</label>
            <input value={campaignName} onChange={e => setCampaignName(e.target.value)} placeholder="e.g. Phase 2 Plot Launch Announcement" style={{ width: '100%', maxWidth: 460, padding: '0.5rem 0.7rem' }} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.7rem' }}>
            {[
              { id: 'WHATSAPP' as WizardChannel, label: 'WhatsApp Cloud API', icon: MessageSquare, desc: 'Approved Meta templates & interactive replies' },
              { id: 'EMAIL' as WizardChannel, label: 'Email (Resend / Brevo / SG / SES / SMTP)', icon: Mail, desc: 'Rich HTML + plain-text personalized emails' },
              { id: 'SMS' as WizardChannel, label: 'SMS (Twilio / MSG91 / DLT)', icon: Smartphone, desc: 'Direct mobile alerts with GSM-7/UCS-2 counter' },
              { id: 'TELEGRAM' as WizardChannel, label: 'Telegram Bot API', icon: Send, desc: 'Instant updates to subscribed bot chats/channels' },
            ].map(item => {
              const Icon = item.icon;
              const selected = channel === item.id;
              const prov = providers.find(p => p.channelType === CHANNEL_MAP_TO_EXEC[item.id]);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setChannel(item.id)}
                  style={{
                    textAlign: 'left',
                    padding: '0.9rem',
                    borderRadius: 8,
                    border: `1.5px solid ${selected ? 'var(--brand-gold)' : 'var(--border-subtle)'}`,
                    background: selected ? 'rgba(212,175,55,0.12)' : 'var(--bg-surface-raised)',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.35rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff', fontWeight: 700, fontSize: '0.88rem' }}>
                      <Icon size={16} /> {item.label}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{item.desc}</div>
                  <div style={{ fontSize: '0.7rem', color: prov?.isEnabled ? '#34d399' : '#fbbf24', marginTop: '0.2rem' }}>
                    {prov?.isEnabled ? `Configured (${prov.providerName})` : 'Not yet configured in Integration Center'}
                  </div>
                </button>
              );
            })}
          </div>
          {!activeProvider?.isEnabled && onOpenIntegrations && (
            <div style={{ fontSize: '0.78rem', color: '#fde68a', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <AlertTriangle size={14} />
              <span>{channel} credentials are not enabled yet. Configure them in Integration Center before launching live.</span>
              <button type="button" className="btn btn-outline-gold btn-sm" onClick={onOpenIntegrations}>Open Integrations</button>
            </div>
          )}
        </div>
      )}

      {/* STEP 2: SELECT AUDIENCE */}
      {step === 2 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.6rem' }}>
            {AUDIENCE_PRESETS.map(p => {
              const sel = audiencePreset === p.key;
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => setAudiencePreset(p.key)}
                  style={{
                    textAlign: 'left',
                    padding: '0.7rem 0.85rem',
                    borderRadius: 8,
                    border: `1px solid ${sel ? 'var(--brand-gold)' : 'var(--border-subtle)'}`,
                    background: sel ? 'rgba(212,175,55,0.12)' : 'var(--bg-surface-raised)',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#fff' }}>{p.label}</div>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2 }}>{p.desc}</div>
                </button>
              );
            })}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.65rem' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>Optional Location / City Filter</label>
              <input value={cityFilter} onChange={e => setCityFilter(e.target.value)} placeholder="e.g. Chennai" style={{ width: '100%', padding: '0.45rem 0.6rem' }} />
            </div>
            {projects.length > 0 && (
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>Optional Linked Property / Project</label>
                <select value={projectFilter} onChange={e => setProjectFilter(e.target.value)} style={{ width: '100%', padding: '0.45rem 0.6rem' }}>
                  <option value="">All Projects</option>
                  {projects.map(p => <option key={p.id} value={p.id}>{p.name} ({p.city})</option>)}
                </select>
              </div>
            )}
          </div>
          <div style={{ fontSize: '0.78rem', color: '#7dd3fc' }}>
            Workspace active directory: <strong>{totalAudienceEstimate}</strong> customer(s). Opted-out &amp; suppressed contacts are automatically excluded at launch.
          </div>
        </div>
      )}

      {/* STEP 3 & 4: CONFIGURE MESSAGE & PERSONALIZATION */}
      {(step === 3 || step === 4) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          {channel === 'EMAIL' && (
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>Email Subject *</label>
              <input value={subject} onChange={e => setSubject(e.target.value)} style={{ width: '100%', padding: '0.5rem 0.7rem' }} />
            </div>
          )}
          {channel === 'WHATSAPP' && (
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>Approved Meta Template Name (required for marketing)</label>
              <input value={providerTemplateName} onChange={e => setProviderTemplateName(e.target.value)} placeholder="e.g. viyaan_property_update" style={{ width: '100%', padding: '0.45rem 0.65rem' }} />
            </div>
          )}
          {channel === 'SMS' && (
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>India TRAI DLT Template ID (required for India +91 routes)</label>
              <input value={dltTemplateId} onChange={e => setDltTemplateId(e.target.value)} placeholder="e.g. 1207169000000000000" style={{ width: '100%', padding: '0.45rem 0.65rem' }} />
            </div>
          )}

          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.3rem', flexWrap: 'wrap', gap: '0.4rem' }}>
              <label style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontWeight: 600 }}>Message Body *</label>
              {channel === 'SMS' && (
                <span style={{ fontSize: '0.73rem', color: smsInfo.overLimit ? '#f87171' : '#7dd3fc' }}>
                  {smsInfo.encoding} · {smsInfo.chars}/{smsInfo.max} chars · <strong>{smsInfo.segments} SMS segment(s)</strong>
                </span>
              )}
            </div>
            <textarea rows={5} value={bodyTemplate} onChange={e => setBodyTemplate(e.target.value)} style={{ width: '100%', padding: '0.65rem', fontSize: '0.85rem' }} />
          </div>

          <div style={{ background: 'var(--bg-surface-raised)', padding: '0.75rem', borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--brand-gold)', fontWeight: 700, marginBottom: '0.4rem' }}>
              Click to Insert Personalization Variables (Safe Fallbacks Built-In):
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
              {PERSONALIZATION_VARS.map(v => (
                <button key={v} type="button" className="btn btn-secondary btn-sm" style={{ fontSize: '0.72rem', fontFamily: 'monospace' }} onClick={() => insertToken(v)}>
                  {v}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* STEP 5: PREVIEW */}
      {step === 5 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: 'var(--brand-gold)', fontSize: '0.84rem', fontWeight: 700 }}>
            <Eye size={15} /> Live Rendered Preview (Sample Customer: {sampleCustomers[0]?.customer_name || 'Sample Buyer'})
          </div>
          <div style={{ background: '#0f172a', border: '1px solid var(--border-medium)', borderRadius: 10, padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Channel: <strong style={{ color: '#fff' }}>{channel}</strong></div>
            {channel === 'EMAIL' && (
              <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#fff', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.45rem' }}>
                Subject: {previewSubject}
              </div>
            )}
            <div style={{ whiteSpace: 'pre-wrap', fontSize: '0.86rem', color: '#e2e8f0', lineHeight: 1.6 }}>
              {previewBody}
            </div>
          </div>
        </div>
      )}

      {/* STEP 6: SEND TEST MESSAGE */}
      {step === 6 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
          <p style={{ margin: 0, fontSize: '0.83rem', color: 'var(--text-secondary)' }}>
            Send a single test message to your own phone, email, or Telegram chat before launching to customers.
          </p>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <input
              value={testRecipient}
              onChange={e => setTestRecipient(e.target.value)}
              placeholder={channel === 'EMAIL' ? 'you@yourcompany.com' : channel === 'TELEGRAM' ? 'Numeric Telegram chat_id' : '+919840012345'}
              style={{ flex: '1 1 240px', padding: '0.5rem 0.7rem' }}
            />
            <button type="button" className="btn btn-primary btn-sm" disabled={testingSend} onClick={() => void handleSendTest()}>
              <Send size={14} /> {testingSend ? 'Sending Test…' : 'Send Test Message'}
            </button>
          </div>
          {testResult && (
            <div style={{ padding: '0.65rem 0.85rem', borderRadius: 6, fontSize: '0.8rem', background: testResult.ok ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.12)', border: `1px solid ${testResult.ok ? 'rgba(16,185,129,0.35)' : 'rgba(239,68,68,0.35)'}`, color: testResult.ok ? '#6ee7b7' : '#fca5a5' }}>
              {testResult.text}
            </div>
          )}
        </div>
      )}

      {/* STEP 7: REVIEW RECIPIENTS & DETAILS */}
      {step === 7 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem' }}>
          <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 8 }}>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>CAMPAIGN &amp; CHANNEL</div>
            <div style={{ fontWeight: 700, color: '#fff', marginTop: 4 }}>{campaignName || `${channel} Campaign`}</div>
            <div style={{ fontSize: '0.78rem', color: 'var(--brand-gold)', marginTop: 2 }}>{channel}</div>
          </div>
          <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 8 }}>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>AUDIENCE SEGMENT</div>
            <div style={{ fontWeight: 700, color: '#fff', marginTop: 4 }}>{AUDIENCE_PRESETS.find(a => a.key === audiencePreset)?.label}</div>
            <div style={{ fontSize: '0.78rem', color: '#7dd3fc', marginTop: 2 }}>Directory pool: {totalAudienceEstimate} (opt-outs auto-filtered)</div>
          </div>
          <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 8 }}>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>PROTECTIONS ACTIVE</div>
            <div style={{ fontSize: '0.78rem', color: '#34d399', marginTop: 4 }}>
              ✓ Idempotency · ✓ Opt-out suppression · ✓ Rate limits · ✓ Exponential backoff
            </div>
          </div>
        </div>
      )}

      {/* STEP 8: EXPLICIT LAUNCH CONFIRMATION (NEVER SINGLE-CLICK) */}
      {step === 8 && (
        <div style={{ background: 'rgba(245,158,11,0.08)', border: '1.5px solid rgba(245,158,11,0.4)', borderRadius: 10, padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#fde68a', fontWeight: 700 }}>
            <ShieldCheck size={18} /> Explicit Campaign Launch Confirmation Required
          </div>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', fontSize: '0.82rem', color: '#fff', cursor: 'pointer' }}>
            <input type="checkbox" checked={confirmChecked} onChange={e => setConfirmChecked(e.target.checked)} style={{ width: 'auto', marginTop: 3 }} />
            <span>I confirm this campaign complies with customer consent, opt-out policies, and channel rules (Meta templates / India DLT / Telegram opt-in).</span>
          </label>
          <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              value={confirmPhrase}
              onChange={e => setConfirmPhrase(e.target.value)}
              placeholder='Type LAUNCH to confirm'
              style={{ width: 220, padding: '0.48rem 0.65rem', fontWeight: 700, letterSpacing: '0.06em' }}
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={launching || !confirmChecked || confirmPhrase.trim().toUpperCase() !== 'LAUNCH'}
              onClick={() => void handleConfirmLaunch()}
            >
              <Play size={15} /> {launching ? 'Queueing Durable Outbox…' : 'Confirm & Launch Campaign'}
            </button>
          </div>
        </div>
      )}

      {/* STEP 9: MONITOR DELIVERY */}
      {step === 9 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: 8, padding: '0.9rem 1rem', display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <CheckCircle2 size={22} color="#34d399" />
            <div>
              <div style={{ color: '#fff', fontWeight: 700 }}>Campaign Queued into Durable Outbox</div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                Campaign ID: <code>{launchedCampaignId || '—'}</code> · Queued: <strong>{launchSummary?.queuedCount ?? launchSummary?.enqueued ?? 0}</strong> · Suppressed/Skipped: <strong>{launchSummary?.suppressedCount ?? launchSummary?.skipped ?? 0}</strong>
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={async () => {
                const ana = await api.getExecutionAnalytics().catch(() => null);
                setExecAnalytics(ana);
              }}
            >
              <RefreshCw size={13} /> Refresh Delivery Status
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setStep(10)}>
              <BarChart3 size={13} /> View Campaign Analytics
            </button>
          </div>
        </div>
      )}

      {/* STEP 10: ANALYTICS */}
      {step === 10 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.7rem' }}>
          {[
            { label: 'Queued / Attempted', value: launchSummary?.queuedCount ?? execAnalytics?.summary?.totalItems ?? 0, color: '#fff' },
            { label: 'Suppressed (Opt-Out)', value: launchSummary?.suppressedCount ?? 0, color: '#fbbf24' },
            { label: 'Provider Accepted', value: execAnalytics?.summary?.accepted ?? execAnalytics?.summary?.sent ?? 0, color: '#38bdf8' },
            { label: 'Confirmed Delivered', value: execAnalytics?.summary?.delivered ?? 0, color: '#34d399' },
            { label: 'Failed', value: execAnalytics?.summary?.failed ?? 0, color: '#f87171' },
          ].map(card => (
            <div key={card.label} style={{ background: 'var(--bg-surface-raised)', padding: '0.8rem', borderRadius: 8, textAlign: 'center', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '1.35rem', fontWeight: 800, color: card.color }}>{card.value}</div>
              <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{card.label}</div>
            </div>
          ))}
        </div>
      )}

      {/* Navigation Footer */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-subtle)', paddingTop: '0.85rem' }}>
        <button type="button" className="btn btn-secondary btn-sm" disabled={step <= 1} onClick={() => setStep(s => Math.max(1, s - 1))}>
          <ArrowLeft size={14} /> Previous
        </button>
        {step < 8 && (
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setStep(s => Math.min(8, s + 1))}>
            Next Step <ArrowRight size={14} />
          </button>
        )}
      </div>
    </div>
  );
};
