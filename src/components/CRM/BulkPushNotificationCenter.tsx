import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CalendarClock,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  KeyRound,
  Monitor,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Smartphone,
  Upload,
  Users,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

interface BulkPushNotificationCenterProps {
  organizationId: string;
  projects: Project[];
}

const PUSH_VARIABLE_CHIPS = [
  '{{customer_name}}',
  '{{company_name}}',
  '{{project_name}}',
  '{{booking_reference}}',
  '{{relationship_url}}',
];

export const BulkPushNotificationCenter: React.FC<BulkPushNotificationCenterProps> = ({
  organizationId,
  projects,
}) => {
  // Composer fields (plain language)
  const [campaignName, setCampaignName] = useState('');
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('Hello {{customer_name}}, we have an important update from {{company_name}}. Open your personal space: {{relationship_url}}');
  const [category, setCategory] = useState<'ANNOUNCEMENT' | 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'APPOINTMENT_REMINDER' | 'DOCUMENT_SHARED' | 'COMPANY_NEWS'>('ANNOUNCEMENT');
  const [priority, setPriority] = useState<'NORMAL' | 'HIGH' | 'URGENT'>('NORMAL');
  const [actionLabel, setActionLabel] = useState('Open Customer Space');
  const [imageUrl, setImageUrl] = useState('');
  const [iconUrl, setIconUrl] = useState('');
  const [destinationUrl, setDestinationUrl] = useState('');
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduledAt, setScheduledAt] = useState('');

  // Targeting
  const [audienceRule, setAudienceRule] = useState<string>('PUSH_SUBSCRIBED');
  const [targetProjectId, setTargetProjectId] = useState('');
  const [targetBookingId, setTargetBookingId] = useState('');
  const [excludedIdsText, setExcludedIdsText] = useState('');
  const [csvText, setCsvText] = useState('');
  const [csvResolution, setCsvResolution] = useState<any | null>(null);
  const [selectedCustomerIds, setSelectedCustomerIds] = useState<string[]>([]);
  const [batchSize, setBatchSize] = useState(100);
  const [concurrency, setConcurrency] = useState(4);

  // Customers + Preview
  const [customers, setCustomers] = useState<any[]>([]);
  const [customerSearch, setCustomerSearch] = useState('');
  const [previewCustomerId, setPreviewCustomerId] = useState('');
  const [previewDevice, setPreviewDevice] = useState<'MOBILE' | 'DESKTOP'>('MOBILE');
  const [recipientPreview, setRecipientPreview] = useState<any | null>(null);
  const [audiencePreview, setAudiencePreview] = useState<any | null>(null);

  // Campaigns & Analytics
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [activeAnalytics, setActiveAnalytics] = useState<any | null>(null);
  const [capabilities, setCapabilities] = useState<any | null>(null);

  // Customer Portal Quick Link Manager
  const [linkCustomerId, setLinkCustomerId] = useState('');
  const [linkResult, setLinkResult] = useState<any | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    try {
      const [custRes, updRes, capRes] = await Promise.all([
        api.listCustomers({ limit: 200 }).catch(() => ({ customers: [] })),
        api.listBusinessUpdates().catch(() => ({ updates: [] })),
        api.getBusinessUpdateCapabilities().catch(() => null),
      ]);
      const list = custRes.customers || [];
      setCustomers(list);
      if (list.length > 0 && !previewCustomerId) setPreviewCustomerId(list[0].id);
      if (list.length > 0 && !linkCustomerId) setLinkCustomerId(list[0].id);
      setCampaigns(updRes.updates || []);
      setCapabilities(capRes);
    } catch {}
  };

  useEffect(() => {
    void loadData();
  }, [organizationId]);

  const handleResolveCsv = async () => {
    const tokens = csvText
      .split(/[\r\n,;]+/)
      .map(s => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) {
      setError('Paste customer IDs, phone numbers, or emails (one per line or comma-separated).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.resolveCsvPushAudience(tokens);
      setCsvResolution(res);
      setSelectedCustomerIds(res.matchedCustomerIds || []);
      setAudienceRule('SELECTED_CUSTOMERS');
      setNotice(
        `CSV validated: ${res.matchedCustomerIds.length} customer(s) matched (${res.pushSubscribedCount} with active browser push, ${res.pushNotSubscribedCount} without push enabled, ${res.unmatchedCount} unmatched).`
      );
    } catch (err: any) {
      setError(err?.message || 'Failed to validate CSV customer list.');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewCampaign = async () => {
    if (!title.trim() || !message.trim()) {
      setError('Enter both a notification title and message to preview.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const excludeCustomerIds = excludedIdsText
        .split(/[\s,]+/)
        .map(x => x.trim())
        .filter(Boolean);
      const [audRes, recRes] = await Promise.all([
        api.previewBusinessUpdate({
          title,
          message,
          category,
          imageUrl: imageUrl.trim() || null,
          audienceRule: audienceRule as any,
          targetCustomerIds: audienceRule === 'SELECTED_CUSTOMERS' ? selectedCustomerIds : undefined,
          excludeCustomerIds,
          targetProjectId: targetProjectId || null,
          targetBookingId: targetBookingId.trim() || null,
          destinationUrl: destinationUrl.trim() || null,
          channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
        }),
        previewCustomerId
          ? api
              .previewRecipientPushNotification({
                customerId: previewCustomerId,
                title,
                message,
                category,
                priority,
                actionLabel: actionLabel.trim() || null,
                iconUrl: iconUrl.trim() || null,
                imageUrl: imageUrl.trim() || null,
                destinationUrl: destinationUrl.trim() || null,
                targetProjectId: targetProjectId || null,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      setAudiencePreview(audRes.preview || audRes);
      if (recRes?.preview) setRecipientPreview(recRes.preview);
    } catch (err: any) {
      setError(err?.message || 'Preview failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchCampaign = async (mode: 'SEND_NOW' | 'SCHEDULE') => {
    if (!title.trim() || !message.trim()) {
      setError('Please enter a notification title and message.');
      return;
    }
    if (mode === 'SCHEDULE' && !scheduledAt) {
      setError('Choose a scheduled delivery date and time.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const excludeCustomerIds = excludedIdsText
        .split(/[\s,]+/)
        .map(x => x.trim())
        .filter(Boolean);
      const created = await api.createBusinessUpdate({
        campaignName: campaignName.trim() || title.trim(),
        title: title.trim(),
        message: message.trim(),
        category,
        priority,
        actionLabel: actionLabel.trim() || null,
        iconUrl: iconUrl.trim() || null,
        imageUrl: imageUrl.trim() || null,
        audienceRule: audienceRule as any,
        targetCustomerIds: audienceRule === 'SELECTED_CUSTOMERS' ? selectedCustomerIds : undefined,
        excludeCustomerIds,
        targetProjectId: targetProjectId || null,
        targetBookingId: targetBookingId.trim() || null,
        destinationUrl: destinationUrl.trim() || null,
        channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
        status: mode === 'SCHEDULE' ? 'SCHEDULED' : 'DRAFT',
        scheduledAt: mode === 'SCHEDULE' ? new Date(scheduledAt).toISOString() : null,
        batchSize,
        concurrency,
      });

      if (mode === 'SEND_NOW') {
        await api.publishBusinessUpdate(created.update.id);
        setNotice(`Bulk notification "${created.update.campaignName || created.update.title}" queued for asynchronous batch delivery (ID: ${created.update.id}).`);
      } else {
        setNotice(`Scheduled bulk notification "${created.update.campaignName || created.update.title}" for ${new Date(scheduledAt).toLocaleString()}.`);
      }
      await loadData();
      const an = await api.getBusinessUpdateAnalytics(created.update.id).catch(() => null);
      if (an?.analytics) setActiveAnalytics(an.analytics);
    } catch (err: any) {
      setError(err?.message || 'Unable to launch bulk notification.');
    } finally {
      setBusy(false);
    }
  };

  const handleLoadCustomerLink = async (rotate = false) => {
    if (!linkCustomerId) return;
    setLinkBusy(true);
    setError(null);
    try {
      const res = await api.issueShortRelationshipLink(linkCustomerId, rotate);
      setLinkResult(res);
      setNotice(rotate ? 'New customer access link generated; previous link was immediately revoked.' : 'Customer Relationship Space link ready.');
    } catch (err: any) {
      setError(err?.message || 'Unable to retrieve customer link.');
    } finally {
      setLinkBusy(false);
    }
  };

  const handleRevokeCustomerLink = async () => {
    if (!linkCustomerId) return;
    setLinkBusy(true);
    setError(null);
    try {
      await api.revokeCustomerRelationshipSpace(linkCustomerId, 'Revoked from Communication Centre');
      setLinkResult(null);
      setNotice('Customer Relationship Space link revoked immediately.');
    } catch (err: any) {
      setError(err?.message || 'Unable to revoke customer access.');
    } finally {
      setLinkBusy(false);
    }
  };

  const filteredCustomers = customers.filter(c => {
    const q = customerSearch.trim().toLowerCase();
    return !q || String(c.customer_name || '').toLowerCase().includes(q) || String(c.city || '').toLowerCase().includes(q);
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%', minWidth: 0 }}>
      {/* Push Readiness Banner */}
      <div className="card" style={{ padding: '0.9rem 1.1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
        <div>
          <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Bell size={17} color="var(--brand-gold)" /> Bulk Customer Push Notifications (1,000+ Ready)
          </h3>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
            Send one personalized update to thousands of customers asynchronously. Each customer receives their own secure Relationship Space link and device-isolated push delivery.
          </div>
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <span className={`badge ${capabilities?.browserPush?.available ? 'badge-available' : 'badge-booked'}`}>
            Browser Push: {capabilities?.browserPush?.available ? 'Configured (VAPID/FCM)' : 'In-App Only (Push Keys Needed)'}
          </span>
          <span className="badge badge-plot">In-App Delivery: Always Ready</span>
        </div>
      </div>

      {notice && (
        <div style={{ padding: '0.65rem 0.9rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', color: '#a7f3d0', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <CheckCircle2 size={15} /> {notice}
        </div>
      )}
      {error && (
        <div style={{ padding: '0.65rem 0.9rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)', color: '#fecaca', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <AlertTriangle size={15} /> {error}
        </div>
      )}

      {/* Composer + Realistic Preview Grid */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '1rem', alignItems: 'start' }}>
        {/* Left: Plain-Language Composer */}
        <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <strong style={{ color: '#fff', fontSize: '0.95rem' }}>1. Select Customers &amp; Write Update</strong>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.55rem' }}>
            <input type="text" value={campaignName} onChange={e => setCampaignName(e.target.value)} placeholder="Campaign name (for your reports)" />
            <select value={audienceRule} onChange={e => setAudienceRule(e.target.value)}>
              <option value="PUSH_SUBSCRIBED">Customers with Active Browser Push</option>
              <option value="ALL_ELIGIBLE">All Eligible Customers</option>
              <option value="PUSH_NOT_SUBSCRIBED">Customers Without Browser Push Enabled</option>
              <option value="SELECTED_CUSTOMERS">Selected / CSV Customers ({selectedCustomerIds.length})</option>
              <option value="PROJECT_INTEREST">Customers Linked to a Project</option>
              <option value="ACTIVE_BOOKINGS">Customers with Active Bookings</option>
              <option value="RECENTLY_ACTIVE">Recently Active Customers</option>
              <option value="INACTIVE">Inactive Customers (Re-engagement)</option>
              <option value="RETENTION_RISK">At-Risk Retention Customers</option>
            </select>
          </div>

          {audienceRule === 'PROJECT_INTEREST' && (
            <select value={targetProjectId} onChange={e => setTargetProjectId(e.target.value)}>
              <option value="">Choose Project…</option>
              {projects.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          )}

          {audienceRule === 'SELECTED_CUSTOMERS' && (
            <div style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <div style={{ fontSize: '0.76rem', color: '#cbd5e1', fontWeight: 600 }}>Pick Customers or Paste CSV (IDs, Phones, or Emails)</div>
              <input type="text" value={customerSearch} onChange={e => setCustomerSearch(e.target.value)} placeholder="Filter customers by name or city…" />
              <div style={{ maxHeight: 130, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                {filteredCustomers.slice(0, 40).map(c => {
                  const checked = selectedCustomerIds.includes(c.id);
                  return (
                    <label key={c.id} style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.78rem', color: '#e2e8f0', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={e =>
                          setSelectedCustomerIds(prev => (e.target.checked ? [...prev, c.id] : prev.filter(x => x !== c.id)))
                        }
                        style={{ width: 'auto' }}
                      />
                      <span>{c.customer_name}{c.city ? ` (${c.city})` : ''}</span>
                    </label>
                  );
                })}
              </div>
              <textarea
                rows={2}
                value={csvText}
                onChange={e => setCsvText(e.target.value)}
                placeholder="Or paste CSV customer IDs, phone numbers, or emails to match inside your company…"
              />
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleResolveCsv()} disabled={busy} style={{ alignSelf: 'flex-start' }}>
                <Upload size={13} /> Validate CSV Customers
              </button>
              {csvResolution && (
                <div style={{ fontSize: '0.74rem', color: '#a7f3d0' }}>
                  Matched: {csvResolution.matchedCustomerIds.length} · Push Active: {csvResolution.pushSubscribedCount} · No Push: {csvResolution.pushNotSubscribedCount} · Unmatched: {csvResolution.unmatchedCount}
                </div>
              )}
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.55rem' }}>
            <select value={category} onChange={e => setCategory(e.target.value as any)}>
              <option value="ANNOUNCEMENT">Announcement</option>
              <option value="PROJECT_UPDATE">Project Update</option>
              <option value="BOOKING_UPDATE">Booking Update</option>
              <option value="APPOINTMENT_REMINDER">Appointment Reminder</option>
              <option value="DOCUMENT_SHARED">Document Shared</option>
              <option value="COMPANY_NEWS">Company News</option>
            </select>
            <select value={priority} onChange={e => setPriority(e.target.value as any)}>
              <option value="NORMAL">Normal Priority (respects quiet hours)</option>
              <option value="HIGH">High Priority</option>
              <option value="URGENT">Urgent / Essential Transactional</option>
            </select>
            <input type="text" value={actionLabel} onChange={e => setActionLabel(e.target.value)} placeholder="Button label (e.g. View Update)" />
          </div>

          <input type="text" value={title} onChange={e => setTitle(e.target.value)} placeholder="Notification Title (e.g. New Update for {{customer_name}})" />
          <textarea rows={3} value={message} onChange={e => setMessage(e.target.value)} placeholder="Write your message…" />

          <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Insert personal field:</span>
            {PUSH_VARIABLE_CHIPS.map(chip => (
              <button
                key={chip}
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ padding: '0.2rem 0.5rem', fontSize: '0.72rem' }}
                onClick={() => setMessage(prev => `${prev}${prev.endsWith(' ') || !prev ? '' : ' '}${chip}`)}
              >
                {chip}
              </button>
            ))}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.55rem' }}>
            <input type="text" value={imageUrl} onChange={e => setImageUrl(e.target.value)} placeholder="Optional banner image URL (HTTPS)" />
            <input type="text" value={destinationUrl} onChange={e => setDestinationUrl(e.target.value)} placeholder="Optional destination path (defaults to Customer Space)" />
            <input type="text" value={targetBookingId} onChange={e => setTargetBookingId(e.target.value)} placeholder="Optional booking reference filter" />
            <input type="text" value={excludedIdsText} onChange={e => setExcludedIdsText(e.target.value)} placeholder="Exclude customer IDs (comma-separated)" />
          </div>

          {/* Controlled Batching Steppers (Phase 7 non-overlapping QuantityStepper) */}
          <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'center', padding: '0.55rem 0.7rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)' }}>
            <QuantityStepper label="Batch size" value={batchSize} onChange={setBatchSize} min={25} max={250} step={25} ariaLabel="Push campaign batch size" />
            <QuantityStepper label="Workers" value={concurrency} onChange={setConcurrency} min={1} max={10} step={1} ariaLabel="Push campaign worker concurrency" />
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.78rem', color: '#e2e8f0', cursor: 'pointer' }}>
              <input type="checkbox" checked={scheduleEnabled} onChange={e => setScheduleEnabled(e.target.checked)} style={{ width: 'auto' }} />
              <CalendarClock size={14} /> Schedule for later
            </label>
            {scheduleEnabled && (
              <input type="datetime-local" value={scheduledAt} onChange={e => setScheduledAt(e.target.value)} style={{ width: 'auto' }} />
            )}
          </div>

          <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handlePreviewCampaign()} disabled={busy}>
              <Eye size={14} /> Preview Message
            </button>
            {!scheduleEnabled ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleLaunchCampaign('SEND_NOW')} disabled={busy}>
                <Send size={14} /> {busy ? 'Queuing…' : 'Send Now'}
              </button>
            ) : (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleLaunchCampaign('SCHEDULE')} disabled={busy}>
                <CalendarClock size={14} /> {busy ? 'Scheduling…' : 'Schedule'}
              </button>
            )}
          </div>
        </div>

        {/* Right: Realistic Desktop / Mobile Branded Notification Preview */}
        <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.95rem' }}>2. Realistic Customer Preview</strong>
            <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
              <button type="button" className={`btn btn-sm ${previewDevice === 'MOBILE' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setPreviewDevice('MOBILE')}>
                <Smartphone size={13} /> Mobile
              </button>
              <button type="button" className={`btn btn-sm ${previewDevice === 'DESKTOP' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setPreviewDevice('DESKTOP')}>
                <Monitor size={13} /> Desktop
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            <select value={previewCustomerId} onChange={e => setPreviewCustomerId(e.target.value)} style={{ flex: 1 }}>
              <option value="">Select sample customer for live preview…</option>
              {customers.slice(0, 100).map(c => (
                <option key={c.id} value={c.id}>{c.customer_name}{c.city ? ` (${c.city})` : ''}</option>
              ))}
            </select>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handlePreviewCampaign()} disabled={busy}>
              Refresh Preview
            </button>
          </div>

          {/* Branded Notification Card Mockup */}
          <div
            style={{
              maxWidth: previewDevice === 'MOBILE' ? 340 : '100%',
              margin: previewDevice === 'MOBILE' ? '0 auto' : 0,
              padding: '0.85rem',
              borderRadius: 14,
              background: 'linear-gradient(145deg, #161f2e, #0f172a)',
              border: '1px solid rgba(212,175,55,0.35)',
              boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.7rem', color: '#94a3b8', marginBottom: '0.45rem' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontWeight: 700, color: '#e2e8f0' }}>
                <img
                  src={recipientPreview?.iconUrl || iconUrl || '/viyaan-ai-logo.png'}
                  alt="Company badge"
                  style={{ width: 16, height: 16, borderRadius: 4, objectFit: 'cover' }}
                />
                {recipientPreview?.companyName || 'Your Company'} · Chrome
              </span>
              <span>now</span>
            </div>
            <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.9rem' }}>
              {recipientPreview?.renderedTitle || title || 'Notification title appears here'}
            </div>
            <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: '0.25rem', whiteSpace: 'pre-wrap' }}>
              {recipientPreview?.renderedBody || message}
            </div>
            {(recipientPreview?.imageUrl || imageUrl) && (
              <img
                src={recipientPreview?.imageUrl || imageUrl}
                alt="Notification banner preview"
                style={{ width: '100%', maxHeight: 150, objectFit: 'cover', borderRadius: 8, marginTop: '0.55rem' }}
              />
            )}
            <div style={{ marginTop: '0.6rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid rgba(148,163,184,0.16)', paddingTop: '0.45rem' }}>
              <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700 }}>
                {recipientPreview?.actionLabel || actionLabel || 'Open Customer Space'}
              </span>
              <span style={{ fontSize: '0.68rem', color: '#94a3b8' }}>{priority}</span>
            </div>
          </div>

          {recipientPreview && (
            <div style={{ fontSize: '0.76rem', color: '#cbd5e1', padding: '0.6rem 0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)' }}>
              <div>Destination: <strong style={{ color: '#fff' }}>{recipientPreview.destinationPreviewLabel}</strong></div>
              <div style={{ marginTop: 3 }}>
                Active Push Devices for {recipientPreview.customerName}:{' '}
                <strong style={{ color: recipientPreview.hasActivePushSubscription ? '#34d399' : '#fbbf24' }}>
                  {recipientPreview.activePushDeviceCount} {recipientPreview.hasActivePushSubscription ? '(Push Ready)' : '(In-App Only — customer has not enabled browser notifications yet)'}
                </strong>
              </div>
              {recipientPreview.quietHoursActive && (
                <div style={{ color: '#fbbf24', marginTop: 3 }}>Quiet hours are currently active for this customer; non-urgent push will stay silent.</div>
              )}
            </div>
          )}

          {audiencePreview && (
            <div style={{ fontSize: '0.78rem', color: '#e2e8f0', padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.25)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700 }}>
                <Users size={14} color="#38bdf8" /> Audience Summary: {audiencePreview.totalMatched ?? audiencePreview.audienceCount ?? 0} eligible customer(s)
              </div>
              {typeof audiencePreview.pushEligibleCount === 'number' && (
                <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 3 }}>
                  Browser push reachable: {audiencePreview.pushEligibleCount} · Without active push subscription: {Math.max(0, (audiencePreview.totalMatched || 0) - audiencePreview.pushEligibleCount)}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Customer Relationship Space Quick Link & Token Manager (Part 3) */}
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <strong style={{ color: '#fff', fontSize: '0.95rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <KeyRound size={16} color="var(--brand-gold)" /> Individual Customer Portal Link &amp; Token Manager
        </strong>
        <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <select value={linkCustomerId} onChange={e => setLinkCustomerId(e.target.value)} style={{ flex: '1 1 240px', maxWidth: 380 }}>
            <option value="">Choose a customer…</option>
            {customers.map(c => (
              <option key={c.id} value={c.id}>{c.customer_name}{c.city ? ` (${c.city})` : ''}</option>
            ))}
          </select>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleLoadCustomerLink(false)} disabled={linkBusy || !linkCustomerId}>
            <KeyRound size={13} /> Get Secure Link
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleLoadCustomerLink(true)} disabled={linkBusy || !linkCustomerId}>
            <RefreshCw size={13} /> Regenerate Link
          </button>
          <button type="button" className="btn btn-danger btn-sm" onClick={() => void handleRevokeCustomerLink()} disabled={linkBusy || !linkCustomerId}>
            <XCircle size={13} /> Revoke Access
          </button>
        </div>
        {linkResult && (
          <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(15,23,42,0.6)', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div style={{ fontSize: '0.8rem', color: '#e2e8f0', wordBreak: 'break-all' }}>
              <strong>Customer Portal URL:</strong>{' '}
              {linkResult.shareUrl || linkResult.effectiveUrl || linkResult.relationshipUrl || linkResult.shortRelationshipPath}
            </div>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  const url = linkResult.shareUrl || linkResult.effectiveUrl || linkResult.relationshipUrl || '';
                  if (url && navigator.clipboard) {
                    void navigator.clipboard.writeText(url);
                    setNotice('Customer link copied to clipboard.');
                  }
                }}
              >
                <Copy size={12} /> Copy Link
              </button>
              {(linkResult.shareUrl || linkResult.effectiveUrl) && (
                <a
                  href={linkResult.shareUrl || linkResult.effectiveUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-secondary btn-sm"
                >
                  <ExternalLink size={12} /> Preview Space
                </a>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Live Campaign Progress & Delivery Controls */}
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ color: '#fff', fontSize: '0.95rem' }}>3. Recent Bulk Push Campaigns &amp; Delivery Status</strong>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData()}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>

        {activeAnalytics && (
          <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.65)', border: '1px solid rgba(56,189,248,0.3)', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(115px, 1fr))', gap: '0.5rem', fontSize: '0.76rem' }}>
            <div>Eligible: <strong>{activeAnalytics.funnel?.eligibleCustomers ?? 0}</strong></div>
            <div>Queued: <strong>{activeAnalytics.funnel?.queued ?? 0}</strong></div>
            <div>Processing: <strong>{activeAnalytics.funnel?.processing ?? 0}</strong></div>
            <div>Accepted: <strong style={{ color: '#34d399' }}>{activeAnalytics.funnel?.providerAccepted ?? 0}</strong></div>
            <div>Retrying: <strong style={{ color: '#fbbf24' }}>{activeAnalytics.funnel?.retrying ?? 0}</strong></div>
            <div>Failed: <strong style={{ color: '#f87171' }}>{activeAnalytics.funnel?.failed ?? 0}</strong></div>
            <div>Expired: <strong style={{ color: '#94a3b8' }}>{activeAnalytics.funnel?.expired ?? 0}</strong></div>
            <div>Displayed: <strong style={{ color: '#38bdf8' }}>{activeAnalytics.funnel?.pushDisplayRequestSucceeded ?? 0}</strong></div>
            <div>Clicked: <strong style={{ color: 'var(--brand-gold)' }}>{activeAnalytics.funnel?.notificationClicked ?? 0}</strong></div>
            <div>Progress: <strong>{activeAnalytics.funnel?.completionPercent ?? 0}%</strong></div>
          </div>
        )}

        {campaigns.length === 0 ? (
          <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>No bulk push campaigns sent yet.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {campaigns.slice(0, 12).map(u => (
              <div key={u.id} style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(15,23,42,0.45)', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.86rem' }}>
                    {u.campaignName || u.title}{' '}
                    <span className="badge badge-plot" style={{ marginLeft: 6 }}>{u.status}</span>
                  </div>
                  <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)', marginTop: 2 }}>
                    {u.category} · {u.audienceRule} · Materialization: {u.materializationStatus || 'COMPLETED'} ({u.materializationTotal || 0} recipients)
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      const res = await api.getBusinessUpdateAnalytics(u.id);
                      setActiveAnalytics(res.analytics);
                    }}
                  >
                    View Report
                  </button>
                  {u.status === 'PUBLISHED' && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={async () => { await api.pauseBusinessUpdate(u.id); await loadData(); }}>
                      <Pause size={12} /> Pause
                    </button>
                  )}
                  {u.status === 'PAUSED' && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={async () => { await api.resumeBusinessUpdate(u.id); await loadData(); }}>
                      <Play size={12} /> Resume
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-warning btn-sm"
                    onClick={async () => {
                      const res = await api.retryFailedBusinessUpdate(u.id);
                      setNotice(`Requeued ${res.requeuedCount || 0} failed delivery(ies) for "${u.title}".`);
                      await loadData();
                    }}
                  >
                    <RotateCcw size={12} /> Retry Failed
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
