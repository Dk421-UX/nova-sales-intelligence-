import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  BarChart3,
  Bell,
  CalendarClock,
  Eye,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Send,
  ShieldCheck,
  TestTube2,
  Users,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

interface BusinessUpdatesPublisherPanelProps {
  organizationId: string;
  projects: Project[];
}

const AUDIENCE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'ALL_ELIGIBLE', label: 'All Eligible Customers' },
  { value: 'PUSH_SUBSCRIBED', label: 'Browser Push Subscribed Customers' },
  { value: 'PUSH_NOT_SUBSCRIBED', label: 'Customers Without Browser Push Enabled' },
  { value: 'RECENTLY_ACTIVE', label: 'Recently Active (Last 14 Days)' },
  { value: 'INACTIVE', label: 'Inactive / Dormant (60+ Days)' },
  { value: 'RETENTION_RISK', label: 'Retention Risk (At-Risk / Overdue / Dormant Buyers)' },
  { value: 'EXISTING_BUYERS', label: 'Existing Buyers (1+ Purchase)' },
  { value: 'REPEAT_BUYERS', label: 'Repeat Buyers (2+ Purchases)' },
  { value: 'ACTIVE_BOOKINGS', label: 'Customers with Active Bookings' },
  { value: 'PROJECT_INTEREST', label: 'Customers Interested in a Project' },
  { value: 'LOCATION', label: 'Customers in a Location / City' },
  { value: 'OVERDUE_FOLLOWUPS', label: 'Customers with Overdue Follow-ups' },
  { value: 'UPCOMING_APPOINTMENTS', label: 'Customers with Upcoming Appointments' },
  { value: 'SELECTED_CUSTOMERS', label: 'Selected Customer IDs' },
];

const PERSONALIZATION_TOKENS = [
  '{{customer_name}}',
  '{{company_name}}',
  '{{project_name}}',
  '{{booking_reference}}',
  '{{customer_portal_url}}',
  '{{purchase_amount}}',
  '{{last_purchase_date}}',
  '{{customer_city}}',
  '{{campaign_name}}',
  '{{relationship_space_url}}',
];

export const BusinessUpdatesPublisherPanel: React.FC<BusinessUpdatesPublisherPanelProps> = ({
  organizationId,
  projects,
}) => {
  const [updates, setUpdates] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState(
    'Hello {{customer_name}},\n\nWe have an important update from {{business_name}} regarding {{project_name}}. View full details in your personal space:\n{{relationship_space_url}}'
  );
  const [category, setCategory] = useState('PROJECT_UPDATE');
  const [audienceRule, setAudienceRule] = useState('ALL_ELIGIBLE');
  const [targetProjectId, setTargetProjectId] = useState('');
  const [targetBookingId, setTargetBookingId] = useState('');
  const [targetLocation, setTargetLocation] = useState('');
  const [selectedIdsText, setSelectedIdsText] = useState('');
  const [excludedIdsText, setExcludedIdsText] = useState('');
  const [batchSize, setBatchSize] = useState(100);
  const [concurrency, setConcurrency] = useState(4);
  const [savedTemplates, setSavedTemplates] = useState<any[]>([]);
  const [capabilities, setCapabilities] = useState<any | null>(null);
  const [imageUrl, setImageUrl] = useState('');
  const [imageUploading, setImageUploading] = useState(false);
  const [destinationUrl, setDestinationUrl] = useState('');
  const [routingMode, setRoutingMode] = useState<'EXPLICIT' | 'AUTO_LOWEST_COST'>('EXPLICIT');
  const [scheduledAt, setScheduledAt] = useState('');

  // All 5 automated outbound channels + always-on Personal Space
  const [sendWebPush, setSendWebPush] = useState(true);
  const [sendEmail, setSendEmail] = useState(false);
  const [sendWhatsApp, setSendWhatsApp] = useState(false);
  const [sendSms, setSendSms] = useState(false);
  const [sendTelegram, setSendTelegram] = useState(false);

  // Test send state (strictly 1-3 explicit addresses, never silent real customers)
  const [testChannel, setTestChannel] = useState<'EMAIL' | 'WHATSAPP' | 'SMS' | 'TELEGRAM' | 'WEB_PUSH'>('EMAIL');
  const [testRecipient, setTestRecipient] = useState('');
  const [testWorking, setTestWorking] = useState(false);

  // Smart Recall & verified channel readiness state
  const [recallEnabled, setRecallEnabled] = useState(false);
  const [recallDelayHours, setRecallDelayHours] = useState(24);
  const [recallStopOn, setRecallStopOn] = useState<'OPENED' | 'VIEWED' | 'ACKNOWLEDGED'>('VIEWED');
  const [channelReadiness, setChannelReadiness] = useState<{
    webPush: { ready: boolean; detail: string };
    email: { ready: boolean; detail: string };
    whatsapp: { ready: boolean; detail: string };
    sms: { ready: boolean; detail: string };
  } | null>(null);
  const [selectedFunnel, setSelectedFunnel] = useState<any | null>(null);
  const [workerHealth, setWorkerHealth] = useState<any | null>(null);

  // Preview, confirmation, and analytics state
  const [preview, setPreview] = useState<any | null>(null);
  const [confirmSend, setConfirmSend] = useState(false);
  const [selectedAnalytics, setSelectedAnalytics] = useState<any | null>(null);
  const [analyticsLoadingId, setAnalyticsLoadingId] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [publishErrorMeta, setPublishErrorMeta] = useState<{
    code?: string | null;
    correlationId?: string | null;
    retryable?: boolean;
  } | null>(null);
  const draftAttemptRef = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);
  const publishInFlightRef = useRef(false);

  const loadUpdates = async () => {
    setLoading(true);
    try {
      const res = await api.listBusinessUpdates();
      setUpdates(res.updates || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load retention campaigns & updates.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadUpdates();
    api
      .getBusinessUpdateChannelReadiness()
      .then(res => setChannelReadiness(res.readiness || null))
      .catch(() => setChannelReadiness(null));
    api
      .getBusinessUpdateCapabilities()
      .then(res => setCapabilities(res.capabilities || null))
      .catch(() => setCapabilities(null));
    api
      .listCommunicationTemplates()
      .then(res => setSavedTemplates(res.templates || []))
      .catch(() => setSavedTemplates([]));
    api
      .v1GetWorkerHealth()
      .then(res => setWorkerHealth(res.workerHealth || null))
      .catch(() => setWorkerHealth(null));
  }, [organizationId]);

  const buildPayload = (statusOverride?: 'DRAFT' | 'SCHEDULED') => {
    const channels: string[] = ['PERSONAL_SPACE'];
    if (sendWebPush) channels.push('WEB_PUSH');
    if (sendTelegram) channels.push('TELEGRAM');
    if (sendEmail) channels.push('EMAIL');
    if (sendWhatsApp) channels.push('WHATSAPP');
    if (sendSms) channels.push('SMS');

    const targetCustomerIds =
      audienceRule === 'SELECTED_CUSTOMERS'
        ? selectedIdsText
            .split(/[\s,]+/)
            .map(s => s.trim())
            .filter(Boolean)
        : undefined;

    const excludeCustomerIds = excludedIdsText
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean);

    return {
      title: title.trim(),
      message: message.trim(),
      category,
      audienceRule,
      targetProjectId: audienceRule === 'PROJECT_INTEREST' ? targetProjectId || null : null,
      targetBookingId: targetBookingId.trim() || null,
      targetLocation: audienceRule === 'LOCATION' ? targetLocation.trim() || null : null,
      ...(targetCustomerIds ? { targetCustomerIds } : {}),
      ...(excludeCustomerIds.length > 0 ? { excludeCustomerIds } : {}),
      batchSize,
      concurrency,
      routingMode,
      imageUrl: imageUrl.trim() || null,
      destinationUrl: destinationUrl.trim() || null,
      channels,
      ...(recallEnabled
        ? {
            recallPolicy: {
              enabled: true,
              stopOn: recallStopOn,
              steps: [{ delayHours: recallDelayHours }],
              channels: (
                [
                  ...(sendWebPush ? ['WEB_PUSH'] : []),
                  ...(sendEmail ? ['EMAIL'] : []),
                  ...(sendWhatsApp ? ['WHATSAPP'] : []),
                  ...(sendSms ? ['SMS'] : []),
                ] as Array<'WEB_PUSH' | 'EMAIL' | 'WHATSAPP' | 'SMS'>
              ).length > 0
                ? ([
                    ...(sendWebPush ? ['WEB_PUSH'] : []),
                    ...(sendEmail ? ['EMAIL'] : []),
                    ...(sendWhatsApp ? ['WHATSAPP'] : []),
                    ...(sendSms ? ['SMS'] : []),
                  ] as Array<'WEB_PUSH' | 'EMAIL' | 'WHATSAPP' | 'SMS'>)
                : ['WEB_PUSH', 'EMAIL'],
            },
          }
        : {}),
      ...(statusOverride ? { status: statusOverride } : {}),
      ...(statusOverride === 'SCHEDULED' && scheduledAt ? { scheduledAt: new Date(scheduledAt).toISOString() } : {}),
    };
  };

  const handlePreview = async () => {
    if (!title.trim() || !message.trim()) return;
    setWorking(true);
    setError(null);
    try {
      const res = await api.previewBusinessUpdate(buildPayload());
      setPreview(res.preview);
    } catch (err: any) {
      setError(err?.message || 'Unable to preview audience eligibility.');
    } finally {
      setWorking(false);
    }
  };

  const handleTestSend = async () => {
    if (!title.trim() || !message.trim() || !testRecipient.trim()) return;
    setTestWorking(true);
    setError(null);
    setNotice(null);
    try {
      const recipients = testRecipient
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 3);
      const res = await api.testSendBusinessUpdate({
        channel: testChannel,
        recipients,
        title: title.trim(),
        message: message.trim(),
        destinationUrl: destinationUrl.trim() || null,
      });
      const okCount = (res.results || []).filter((r: any) => r.finalStatus === 'SENT').length;
      setNotice(`Test send (${testChannel}) completed: ${okCount}/${recipients.length} accepted by provider (never counted in production analytics).`);
    } catch (err: any) {
      setError(err?.message || 'Test send failed.');
    } finally {
      setTestWorking(false);
    }
  };

  const handleSaveDraftOrSchedule = async (mode: 'DRAFT' | 'SCHEDULED') => {
    if (!title.trim() || !message.trim()) return;
    if (mode === 'SCHEDULED' && !scheduledAt) {
      setError('Select a scheduled date & time before scheduling.');
      return;
    }
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const created = await api.createBusinessUpdate(buildPayload(mode));
      setNotice(
        mode === 'SCHEDULED'
          ? `Campaign "${created.update.title}" scheduled for ${new Date(scheduledAt).toLocaleString()}. The background worker will trigger delivery automatically.`
          : `Saved draft "${created.update.title}".`
      );
      setTitle('');
      setImageUrl('');
      setPreview(null);
      setScheduledAt('');
      setConfirmSend(false);
      await loadUpdates();
    } catch (err: any) {
      setError(err?.message || 'Unable to save campaign.');
    } finally {
      setWorking(false);
    }
  };

  const generateCampaignIdempotencyKey = () => {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `camp:${crypto.randomUUID()}`;
      }
    } catch {
      // Fallback below
    }
    return `camp:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 12)}`;
  };

  const handlePublishNow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !message.trim() || publishInFlightRef.current) return;
    if (!confirmSend) {
      setError('Please check the confirmation box before sending a real bulk campaign.');
      setPublishErrorMeta(null);
      return;
    }
    publishInFlightRef.current = true;
    setWorking(true);
    setError(null);
    setPublishErrorMeta(null);
    setNotice(null);
    try {
      const payload = buildPayload('DRAFT');
      const fingerprint = JSON.stringify(payload);
      let idempotencyKey: string;
      if (draftAttemptRef.current && draftAttemptRef.current.fingerprint === fingerprint) {
        idempotencyKey = draftAttemptRef.current.idempotencyKey;
      } else {
        idempotencyKey = generateCampaignIdempotencyKey();
        draftAttemptRef.current = { fingerprint, idempotencyKey };
      }

      const created = await api.createBusinessUpdate({ ...payload, idempotencyKey });
      const pub: any = await api.publishBusinessUpdate(created.update.id);
      draftAttemptRef.current = null;
      setNotice(
        pub.accepted
          ? `Campaign accepted for delivery (${pub.totalRecipients} recipient(s); status: ${pub.materializationStatus}${pub.correlationId ? `; ref: ${pub.correlationId}` : ''}).`
          : `Campaign queued: Personal Space=${pub.personalSpaceDelivered}, Push=${pub.webPushQueued}, Email=${pub.emailQueued || 0}, WhatsApp=${pub.whatsappQueued}, SMS=${pub.smsQueued || 0}, Telegram=${pub.telegramQueued || 0} (Suppressed=${pub.suppressedCount}).`
      );
      setTitle('');
      setImageUrl('');
      setPreview(null);
      setConfirmSend(false);
      await loadUpdates();
    } catch (err: any) {
      setError(err?.message || 'Unable to publish campaign.');
      setPublishErrorMeta({
        code: err?.code || null,
        correlationId: err?.correlationId || null,
        retryable: err?.retryable !== false,
      });
    } finally {
      publishInFlightRef.current = false;
      setWorking(false);
    }
  };

  const handleLoadAnalytics = async (updateId: string) => {
    setAnalyticsLoadingId(updateId);
    setError(null);
    try {
      const [res, funnelRes] = await Promise.all([
        api.getBusinessUpdateAnalytics(updateId),
        api.getBusinessUpdateEngagementFunnel(updateId).catch(() => null),
      ]);
      setSelectedAnalytics(res.analytics);
      setSelectedFunnel(funnelRes?.funnel || null);
    } catch (err: any) {
      setError(err?.message || 'Unable to load truthful campaign analytics.');
    } finally {
      setAnalyticsLoadingId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <form onSubmit={handlePublishNow} className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
              <Bell size={16} color="#38bdf8" /> Omnichannel Retention Campaign &amp; Customer Updates
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
              Unified durable outbox delivery across Personal Space, Web Push, Telegram, Email, WhatsApp Cloud API, and India DLT SMS.
            </div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadUpdates()}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        {/* Truthful Background Communication Worker Health Status */}
        {workerHealth && (
          <div
            style={{
              padding: '0.55rem 0.8rem',
              borderRadius: 10,
              fontSize: '0.76rem',
              background:
                workerHealth.workerStatus === 'WORKER_RUNNING'
                  ? 'rgba(16,185,129,0.1)'
                  : workerHealth.workerStatus === 'WORKER_DEGRADED'
                    ? 'rgba(245,158,11,0.12)'
                    : 'rgba(239,68,68,0.12)',
              border:
                workerHealth.workerStatus === 'WORKER_RUNNING'
                  ? '1px solid rgba(16,185,129,0.32)'
                  : workerHealth.workerStatus === 'WORKER_DEGRADED'
                    ? '1px solid rgba(245,158,11,0.38)'
                    : '1px solid rgba(239,68,68,0.38)',
              color:
                workerHealth.workerStatus === 'WORKER_RUNNING'
                  ? '#6ee7b7'
                  : workerHealth.workerStatus === 'WORKER_DEGRADED'
                    ? '#fde68a'
                    : '#fca5a5',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.45rem',
            }}
          >
            <div>
              <strong>
                {workerHealth.workerStatus === 'WORKER_RUNNING'
                  ? 'Worker Running'
                  : workerHealth.workerStatus === 'WORKER_DEGRADED'
                    ? 'Worker Degraded'
                    : 'Worker Not Running'}
              </strong>{' '}
              ({workerHealth.activeWorkers ?? 0} active) · Queue: {workerHealth.queueDepth?.pending ?? 0} pending ·{' '}
              {workerHealth.queueDepth?.processing ?? 0} processing · {workerHealth.queueDepth?.retryWait ?? 0} retry scheduled ·{' '}
              {workerHealth.queueDepth?.failedDeadLetter ?? 0} failed
            </div>
            {workerHealth.diagnosticMessage && (
              <div style={{ fontSize: '0.72rem', opacity: 0.92 }}>{workerHealth.diagnosticMessage}</div>
            )}
          </div>
        )}

        {error && (
          <div role="alert" style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.32)', color: '#fca5a5', fontSize: '0.82rem', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <span>{error}</span>
              {publishErrorMeta?.retryable && confirmSend && title.trim() && message.trim() && (
                <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
                  <RefreshCw size={12} /> {working ? 'Retrying…' : 'Retry Publish'}
                </button>
              )}
            </div>
            {(publishErrorMeta?.code || publishErrorMeta?.correlationId) && (
              <div style={{ fontSize: '0.72rem', color: '#fecaca', display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                {publishErrorMeta.code ? <span>Code: {publishErrorMeta.code}</span> : null}
                {publishErrorMeta.correlationId ? <span>Ref: {publishErrorMeta.correlationId}</span> : null}
              </div>
            )}
          </div>
        )}
        {notice && <div style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', color: '#6ee7b7', fontSize: '0.82rem' }}>{notice}</div>}

        {/* Audience & Metadata */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.6rem' }}>
          <input type="text" required value={title} onChange={e => setTitle(e.target.value)} placeholder="Campaign / Update title *" />
          <select value={category} onChange={e => setCategory(e.target.value)}>
            <option value="PROJECT_UPDATE">Project Update</option>
            <option value="BOOKING_UPDATE">Booking Update</option>
            <option value="ANNOUNCEMENT">Company Announcement</option>
            <option value="APPOINTMENT_REMINDER">Appointment Reminder</option>
            <option value="COMPANY_NEWS">Company News</option>
            <option value="PROMOTIONAL_APPROVED">Approved Retention Offer</option>
          </select>
          <select value={audienceRule} onChange={e => setAudienceRule(e.target.value)}>
            {AUDIENCE_OPTIONS.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <select value={routingMode} onChange={e => setRoutingMode(e.target.value as 'EXPLICIT' | 'AUTO_LOWEST_COST')}>
            <option value="EXPLICIT">Routing: Send on All Selected Channels</option>
            <option value="AUTO_LOWEST_COST">Routing: Auto Lowest-Cost Eligible Channel</option>
          </select>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.6rem' }}>
          {audienceRule === 'PROJECT_INTEREST' && (
            <select value={targetProjectId} onChange={e => setTargetProjectId(e.target.value)}>
              <option value="">Select Project…</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          {audienceRule === 'LOCATION' && (
            <input type="text" value={targetLocation} onChange={e => setTargetLocation(e.target.value)} placeholder="City or location…" />
          )}
          {audienceRule === 'SELECTED_CUSTOMERS' && (
            <input type="text" value={selectedIdsText} onChange={e => setSelectedIdsText(e.target.value)} placeholder="Comma-separated customer IDs…" />
          )}
          <input
            type="text"
            value={destinationUrl}
            onChange={e => setDestinationUrl(e.target.value)}
            placeholder="Optional destination URL (defaults to each customer's Relationship Space)"
          />
          <input
            type="datetime-local"
            value={scheduledAt}
            onChange={e => setScheduledAt(e.target.value)}
            aria-label="Optional schedule date and time"
          />
        </div>

        {/* Optional Rich Notification Banner Image & Emoji Quick-Insert */}
        <div
          style={{
            padding: '0.65rem 0.8rem',
            borderRadius: 8,
            background: 'rgba(15,23,42,0.55)',
            border: '1px solid rgba(148,163,184,0.2)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.45rem',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.76rem', color: '#e2e8f0', fontWeight: 600 }}>
              Optional Rich Android Notification Image (Big-Picture Banner)
            </span>
            <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <label className="btn btn-secondary btn-sm" style={{ cursor: imageUploading || working ? 'not-allowed' : 'pointer', fontSize: '0.72rem' }}>
                {imageUploading ? 'Uploading…' : 'Upload PNG/JPG/WebP'}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  disabled={imageUploading || working}
                  style={{ display: 'none' }}
                  onChange={async e => {
                    const f = e.target.files?.[0];
                    e.currentTarget.value = '';
                    if (!f) return;
                    setImageUploading(true);
                    setError(null);
                    try {
                      const uploaded = await api.uploadBusinessUpdateNotificationImage(f);
                      setImageUrl(uploaded.imageUrl);
                    } catch (err: any) {
                      setError(err?.message || 'Unable to upload notification banner image.');
                    } finally {
                      setImageUploading(false);
                    }
                  }}
                />
              </label>
              {imageUrl && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={working}
                  onClick={() => setImageUrl('')}
                  style={{ fontSize: '0.72rem', color: '#fca5a5' }}
                >
                  Remove Image
                </button>
              )}
            </div>
          </div>
          <input
            type="text"
            inputMode="url"
            value={imageUrl}
            disabled={working || imageUploading}
            onChange={e => setImageUrl(e.target.value)}
            placeholder="Or paste an approved public HTTPS banner image URL (recommended 1200x600, <= 1 MB)"
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.69rem', color: '#94a3b8' }}>
              Non-confidential public banner images only. Never include private customer documents or personal data.
            </span>
            <div style={{ display: 'flex', gap: '0.25rem', alignItems: 'center' }}>
              <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>Emojis:</span>
              {['🔔', '🎉', '📄', '🏡', '✅', '📅'].map(em => (
                <button
                  key={em}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setTitle(prev => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}${em}`)}
                  style={{ fontSize: '0.74rem', padding: '0.1rem 0.35rem' }}
                >
                  {em}
                </button>
              ))}
            </div>
          </div>
          {imageUrl.trim() && (
            <img
              src={imageUrl.trim()}
              alt="Campaign rich notification banner preview"
              onError={e => {
                (e.currentTarget as HTMLImageElement).style.display = 'none';
              }}
              style={{
                width: '100%',
                maxHeight: 165,
                objectFit: 'cover',
                borderRadius: 8,
                border: '1px solid rgba(56,189,248,0.28)',
              }}
            />
          )}
        </div>

        {/* Phase 6: Reusable Template Picker, Exclusions & Batch Execution Controls */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.5rem' }}>
          <select
            value=""
            onChange={e => {
              const found = savedTemplates.find(t => t.id === e.target.value);
              if (found) {
                if (found.subject_template) setTitle(found.subject_template);
                else if (!title.trim()) setTitle(found.name);
                setMessage(found.body_template || '');
                setNotice(`Loaded template "${found.name}".`);
              }
            }}
            aria-label="Apply reusable update template"
          >
            <option value="">Apply Saved Template ({savedTemplates.length})…</option>
            {savedTemplates.map(t => (
              <option key={t.id} value={t.id}>
                {t.name} [{t.template_scope === 'WHATSAPP_PROVIDER_TEMPLATE' ? 'WA Approved' : 'Internal CRM'}]
              </option>
            ))}
          </select>
          <input
            type="text"
            value={targetBookingId}
            onChange={e => setTargetBookingId(e.target.value)}
            placeholder="Optional Booking / Plot Ref Filter"
          />
          <input
            type="text"
            value={excludedIdsText}
            onChange={e => setExcludedIdsText(e.target.value)}
            placeholder="Exclude Customer IDs (comma-separated)"
          />
          <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <QuantityStepper
              label="Batch:"
              value={batchSize}
              onChange={setBatchSize}
              min={25}
              max={250}
              step={25}
              ariaLabel="Bulk update batch size"
            />
            <QuantityStepper
              label="Workers:"
              value={concurrency}
              onChange={setConcurrency}
              min={1}
              max={10}
              step={1}
              ariaLabel="Bulk update worker count"
            />
          </div>
        </div>

        {capabilities && (
          <div style={{ padding: '0.55rem 0.8rem', borderRadius: 8, background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)', fontSize: '0.74rem', color: '#a7f3d0' }}>
            <strong>No-External-API Mode Ready:</strong> In-App Relationship Space delivery, reusable templates, personalized portal links, async queues, progress tracking, and retries work with zero external credentials.
            {' '}Browser Push: <strong>{capabilities.browserPush?.available ? 'Configured' : 'Not Configured'}</strong> · WhatsApp API: <strong>{capabilities.whatsappAutomated?.available ? 'Official API Ready' : 'Manual Delivery Only'}</strong> · Email: <strong>{capabilities.emailDelivery?.available ? 'Configured' : 'Not Configured'}</strong>.
          </div>
        )}

        {/* Personalization Variable Chips */}
        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Variables:</span>
          {PERSONALIZATION_TOKENS.map(tok => (
            <button
              key={tok}
              type="button"
              onClick={() => setMessage(prev => `${prev}${prev.endsWith(' ') || !prev ? '' : ' '}${tok}`)}
              style={{
                padding: '0.15rem 0.45rem',
                borderRadius: 6,
                border: '1px solid rgba(148,163,184,0.25)',
                background: 'rgba(15,23,42,0.7)',
                color: '#cbd5e1',
                fontSize: '0.7rem',
                cursor: 'pointer',
              }}
            >
              {tok}
            </button>
          ))}
        </div>

        <textarea
          rows={4}
          required
          value={message}
          onChange={e => setMessage(e.target.value)}
          placeholder="Compose personalized message…"
          style={{ width: '100%', padding: '0.6rem', borderRadius: 8, background: '#0f172a', color: '#fff', border: '1px solid var(--border-medium)', fontSize: '0.84rem' }}
        />

        {/* Omnichannel Selection with Cost Transparency */}
        <div style={{ display: 'flex', gap: '0.9rem', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.8rem', color: '#cbd5e1' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
            <input type="checkbox" checked readOnly /> Personal Space <span style={{ color: '#34d399', fontSize: '0.7rem' }}>(Free)</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={sendWebPush} onChange={e => setSendWebPush(e.target.checked)} /> Browser Push{' '}
            <span style={{ color: channelReadiness?.webPush.ready === false ? '#fca5a5' : '#34d399', fontSize: '0.7rem' }}>
              ({channelReadiness ? (channelReadiness.webPush.ready ? 'Ready' : 'Not Configured') : 'Free'})
            </span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={sendTelegram} onChange={e => setSendTelegram(e.target.checked)} /> Telegram Bot <span style={{ color: '#34d399', fontSize: '0.7rem' }}>(Free)</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={sendEmail} onChange={e => setSendEmail(e.target.checked)} /> Email{' '}
            <span style={{ color: channelReadiness?.email.ready ? '#6ee7b7' : '#fbbf24', fontSize: '0.7rem' }}>
              ({channelReadiness ? (channelReadiness.email.ready ? 'Ready' : 'Not Configured') : 'Provider'})
            </span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={sendWhatsApp} onChange={e => setSendWhatsApp(e.target.checked)} /> WhatsApp Cloud API{' '}
            <span style={{ color: channelReadiness?.whatsapp.ready ? '#6ee7b7' : '#fbbf24', fontSize: '0.7rem' }}>
              ({channelReadiness ? (channelReadiness.whatsapp.ready ? 'Ready · Template' : 'Not Configured') : 'Paid · Opt-in'})
            </span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={sendSms} onChange={e => setSendSms(e.target.checked)} /> SMS (India DLT){' '}
            <span style={{ color: channelReadiness?.sms.ready ? '#6ee7b7' : '#fbbf24', fontSize: '0.7rem' }}>
              ({channelReadiness ? (channelReadiness.sms.ready ? 'Ready · DLT' : 'Not Configured') : 'Paid · Opt-in'})
            </span>
          </label>
        </div>

        {/* Smart Recall Automatic Unread Follow-Up */}
        <div style={{ padding: '0.7rem 0.85rem', borderRadius: 10, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(56,189,248,0.22)', display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', color: '#e2e8f0', fontWeight: 600, cursor: 'pointer' }}>
            <input type="checkbox" checked={recallEnabled} onChange={e => setRecallEnabled(e.target.checked)} />
            Smart Recall Reminder (auto-remind if unread)
          </label>
          {recallEnabled && (
            <>
              <QuantityStepper
                label="After:"
                value={recallDelayHours}
                onChange={setRecallDelayHours}
                min={1}
                max={168}
                step={1}
                unit="hrs"
                ariaLabel="Smart recall delay in hours"
              />
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.76rem', color: '#cbd5e1' }}>
                Stop when:
                <select value={recallStopOn} onChange={e => setRecallStopOn(e.target.value as any)}>
                  <option value="OPENED">Opened</option>
                  <option value="VIEWED">Viewed</option>
                  <option value="ACKNOWLEDGED">Acknowledged</option>
                </select>
              </label>
            </>
          )}
        </div>

        {/* Bounded Test Campaign Row */}
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', padding: '0.6rem 0.75rem', borderRadius: 10, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.18)' }}>
          <TestTube2 size={14} color="#a78bfa" />
          <span style={{ fontSize: '0.76rem', color: '#cbd5e1', fontWeight: 600 }}>Test Send (1–3 addresses):</span>
          <select value={testChannel} onChange={e => setTestChannel(e.target.value as any)} style={{ maxWidth: 140 }}>
            <option value="EMAIL">Email</option>
            <option value="WHATSAPP">WhatsApp</option>
            <option value="SMS">SMS</option>
            <option value="TELEGRAM">Telegram</option>
            <option value="WEB_PUSH">Web Push</option>
          </select>
          <input
            type="text"
            value={testRecipient}
            onChange={e => setTestRecipient(e.target.value)}
            placeholder="test@company.com or +9198…"
            style={{ flex: '1 1 200px' }}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={testWorking || !title.trim() || !message.trim() || !testRecipient.trim()}
            onClick={() => void handleTestSend()}
          >
            {testWorking ? 'Sending Test…' : 'Send Test'}
          </button>
        </div>

        {/* Execution Confirmation & Action Buttons */}
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>
          <input type="checkbox" checked={confirmSend} onChange={e => setConfirmSend(e.target.checked)} />
          <ShieldCheck size={14} color="#34d399" /> I confirm this campaign respects customer channel consent and is ready for real bulk execution.
        </label>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !title.trim() || !message.trim()} onClick={() => void handlePreview()}>
            <Eye size={13} /> Preview Audience &amp; Eligibility
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !title.trim() || !message.trim()} onClick={() => void handleSaveDraftOrSchedule('DRAFT')}>
            Save Draft
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working || !title.trim() || !message.trim() || !scheduledAt} onClick={() => void handleSaveDraftOrSchedule('SCHEDULED')}>
            <CalendarClock size={13} /> Schedule Campaign
          </button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={working || !title.trim() || !message.trim() || !confirmSend}>
            <Send size={13} /> {working ? 'Processing…' : 'Send Campaign Now'}
          </button>
        </div>

        {/* Live Audience Eligibility Preview */}
        {preview && (
          <div style={{ padding: '0.85rem', borderRadius: 10, background: 'rgba(15,23,42,0.82)', border: '1px solid rgba(56,189,248,0.28)', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            <div style={{ display: 'flex', gap: '0.9rem', flexWrap: 'wrap', fontSize: '0.8rem', color: '#cbd5e1' }}>
              <span><Users size={13} /> Matched: <strong style={{ color: '#fff' }}>{preview.totalMatched}</strong></span>
              <span>Push Eligible: <strong style={{ color: '#34d399' }}>{preview.pushEligibleCount}</strong></span>
              <span>Email Eligible: <strong style={{ color: '#7dd3fc' }}>{preview.emailEligibleCount ?? 0}</strong></span>
              <span>WhatsApp Opt-in: <strong style={{ color: '#38bdf8' }}>{preview.whatsappEligibleCount}</strong></span>
              <span>SMS Opt-in: <strong style={{ color: '#fbbf24' }}>{preview.smsEligibleCount ?? 0}</strong></span>
              <span>Telegram Opt-in: <strong style={{ color: '#a78bfa' }}>{preview.telegramEligibleCount ?? 0}</strong></span>
              <span>Channel Exclusions: <strong style={{ color: '#f87171' }}>{preview.excludedCount}</strong></span>
            </div>
            {preview.exclusionSummary && Object.keys(preview.exclusionSummary).length > 0 && (
              <div style={{ fontSize: '0.75rem', color: '#fca5a5' }}>
                Exclusion breakdown:{' '}
                {Object.entries(preview.exclusionSummary)
                  .map(([code, cnt]) => `${code}: ${cnt}`)
                  .join(' · ')}
              </div>
            )}
            {(preview.samplePreviews || []).slice(0, 2).map((s: any) => (
              <div key={s.customerId} style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: 'rgba(255,255,255,0.03)', fontSize: '0.78rem' }}>
                <strong style={{ color: '#fff' }}>{s.customerName}</strong> — <span style={{ color: '#e2e8f0' }}>{s.renderedTitle}</span>
                {typeof s.smsSegments === 'number' && (
                  <span style={{ marginLeft: 8, color: '#94a3b8' }}>({s.smsSegments} SMS segment{s.smsSegments === 1 ? '' : 's'})</span>
                )}
                <div style={{ color: '#94a3b8', marginTop: 3, whiteSpace: 'pre-wrap' }}>{s.renderedBody}</div>
                <div style={{ color: '#7dd3fc', marginTop: 3 }}>Space URL: {s.relationshipSpaceUrl}</div>
              </div>
            ))}
          </div>
        )}
      </form>

      {/* Truthful Unified Analytics Funnel Panel */}
      {selectedAnalytics && (
        <div className="card" style={{ padding: '1.1rem', border: '1px solid rgba(56,189,248,0.3)', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h4 style={{ margin: 0, color: '#fff', fontSize: '0.96rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
              <BarChart3 size={15} color="#38bdf8" /> Campaign Analytics Funnel ({selectedAnalytics.campaignId})
            </h4>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedAnalytics(null)}>
              Close
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.5rem' }}>
            {[
              { label: 'Audience Matched', val: selectedAnalytics.funnel.audienceMatched },
              { label: 'Queued', val: selectedAnalytics.funnel.queued },
              { label: 'Processing / Retrying', val: `${selectedAnalytics.funnel.processing ?? 0} / ${selectedAnalytics.funnel.retrying ?? 0}` },
              { label: 'Completion %', val: `${selectedAnalytics.funnel.completionPercent ?? 0}%` },
              { label: 'Provider Accepted', val: selectedAnalytics.funnel.providerAccepted },
              { label: 'Provider Delivered', val: selectedAnalytics.funnel.providerDelivered },
              { label: 'Push SW Received', val: selectedAnalytics.funnel.pushSwReceived },
              { label: 'Push Display Req OK', val: selectedAnalytics.funnel.pushDisplayRequestSucceeded },
              { label: 'Notification Clicked', val: selectedAnalytics.funnel.notificationClicked },
              { label: 'Opened', val: selectedFunnel ? selectedFunnel.opened : '—' },
              { label: 'Space Viewed', val: selectedFunnel ? selectedFunnel.viewed : selectedAnalytics.funnel.relationshipSpaceViewed },
              { label: 'Acknowledged', val: selectedFunnel ? selectedFunnel.acknowledged : '—' },
              { label: 'Recall Pending / Sent', val: selectedFunnel ? `${selectedFunnel.recalls.pending} / ${selectedFunnel.recalls.queued}` : '—' },
              { label: 'Recall Stopped (Engaged)', val: selectedFunnel ? selectedFunnel.recalls.cancelledByEngagement : '—' },
              { label: 'Failed / Suppressed', val: `${selectedAnalytics.funnel.failed} / ${selectedAnalytics.funnel.suppressed}` },
              { label: '30d Purchases (Corr.)', val: selectedAnalytics.funnel.postCampaignPurchases30d },
            ].map(item => (
              <div key={item.label} style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: 'rgba(15,23,42,0.8)', border: '1px solid rgba(148,163,184,0.16)' }}>
                <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>{item.label}</div>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff', marginTop: 2 }}>{item.val}</div>
              </div>
            ))}
          </div>
          <div style={{ fontSize: '0.72rem', color: '#94a3b8', lineHeight: 1.5 }}>
            {(selectedAnalytics.integrityDisclaimers || []).join(' ')}
          </div>
        </div>
      )}

      {/* Published, Scheduled & Paused Campaigns History */}
      <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
        <h4 style={{ margin: 0, color: '#fff', fontSize: '0.96rem' }}>Retention Campaigns &amp; Updates ({updates.length})</h4>
        {loading ? (
          <div style={{ color: '#94a3b8', fontSize: '0.84rem' }}>Loading campaigns…</div>
        ) : updates.length === 0 ? (
          <div style={{ color: '#94a3b8', fontSize: '0.84rem' }}>No retention campaigns or customer updates created yet.</div>
        ) : (
          updates.map(u => {
            const materializationState = String(u.materializationStatus || '').toUpperCase();
            const displayStatus =
              u.status === 'PUBLISHED' && (materializationState === 'QUEUED' || materializationState === 'MATERIALIZING')
                ? 'MAKING AVAILABLE'
                : materializationState === 'PARTIALLY_COMPLETED'
                  ? 'PARTIALLY COMPLETED'
                : u.status;
            return (
            <div
              key={u.id}
              style={{
                padding: '0.8rem 0.95rem',
                borderRadius: 10,
                background: 'rgba(15,23,42,0.8)',
                border: '1px solid rgba(148,163,184,0.18)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                flexWrap: 'wrap',
                gap: '0.6rem',
              }}
            >
              <div style={{ flex: '1 1 320px' }}>
                <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
                  <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{u.title}</strong>
                  <span style={{ fontSize: '0.7rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(56,189,248,0.16)', color: '#7dd3fc' }}>
                    {displayStatus}
                  </span>
                  <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                    {u.audienceRule} · {(u.channels || []).join(', ')}
                    {u.materializationTotal > 0 && u.materializationStatus !== 'IDLE'
                      ? ` · Materialized ${u.materializationCursor || 0}/${u.materializationTotal} (${u.materializationStatus})`
                      : ''}
                  </span>
                </div>
                {u.scheduledAt && u.status === 'SCHEDULED' && (
                  <div style={{ fontSize: '0.74rem', color: '#fbbf24', marginTop: 3 }}>
                    Scheduled for: {new Date(u.scheduledAt).toLocaleString()}
                  </div>
                )}
                <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 4 }}>
                  {Object.entries(u.deliverySummary || {}).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'No deliveries recorded yet'}
                </div>
              </div>
              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={analyticsLoadingId === u.id}
                  onClick={() => void handleLoadAnalytics(u.id)}
                >
                  <BarChart3 size={12} /> {analyticsLoadingId === u.id ? 'Loading…' : 'Analytics'}
                </button>
                {u.status === 'PUBLISHED' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      const r = await api.pauseBusinessUpdate(u.id);
                      setNotice(`Paused campaign (${r.pausedOutboxCount} pending outbox message(s) paused).`);
                      await loadUpdates();
                    }}
                  >
                    <PauseCircle size={12} /> Pause
                  </button>
                )}
                {u.status === 'PAUSED' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      const r = await api.resumeBusinessUpdate(u.id);
                      setNotice(`Resumed campaign (${r.resumedOutboxCount} paused outbox message(s) re-queued).`);
                      await loadUpdates();
                    }}
                  >
                    <PlayCircle size={12} /> Resume
                  </button>
                )}
                {(u.status === 'PUBLISHED' || u.status === 'PAUSED') && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      const r = await api.retryFailedBusinessUpdate(u.id);
                      setNotice(
                        r.requeuedCount > 0
                          ? `Requeued ${r.requeuedCount} failed delivery(ies) safely.`
                          : 'No failed deliveries to retry for this campaign.'
                      );
                      await loadUpdates();
                    }}
                  >
                    <RefreshCw size={12} /> Retry Failed
                  </button>
                )}
                {(u.status === 'PUBLISHED' || u.status === 'PAUSED' || u.status === 'SCHEDULED') && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      const r = await api.cancelPendingBusinessUpdate(u.id);
                      setNotice(`Cancelled ${r.cancelledOutboxCount} pending delivery(ies); historical sent/delivered records preserved.`);
                      await loadUpdates();
                    }}
                  >
                    <XCircle size={12} /> Cancel Pending
                  </button>
                )}
                {u.status !== 'ARCHIVED' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      await api.archiveBusinessUpdate(u.id);
                      await loadUpdates();
                    }}
                  >
                    <Archive size={12} /> Archive
                  </button>
                )}
              </div>
            </div>
            );
          })
        )}
      </div>
    </div>
  );
};
