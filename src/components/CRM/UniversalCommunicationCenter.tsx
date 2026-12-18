import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  Mail,
  MessageSquare,
  Play,
  RefreshCw,
  Send,
  Smartphone,
  Users,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';

type CommChannel = 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'SMS' | 'EMAIL';
type DeliveryMode = 'MANUAL_ASSISTED' | 'AUTOMATED_PROVIDER';

interface UniversalCommunicationCenterProps {
  organizationId: string;
  projects: Project[];
  preselectedCustomerIds?: string[];
  preselectedChannel?: CommChannel;
  onClearPreselection?: () => void;
}

const STATUS_STYLE: Record<string, { label: string; color: string; bg: string }> = {
  ELIGIBLE: { label: 'Ready', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  EXCLUDED: { label: 'Excluded', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
  QUEUED: { label: 'Queued', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  PROCESSING: { label: 'Processing', color: '#a78bfa', bg: 'rgba(167,139,250,0.14)' },
  MANUAL_COMPOSER_OPENED: { label: 'Composer Opened (Not Sent)', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  MANUALLY_CONFIRMED_SENT: { label: 'Manually Confirmed Sent', color: '#34d399', bg: 'rgba(16,185,129,0.16)' },
  PROVIDER_ACCEPTED: { label: 'Provider Accepted', color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  SENT: { label: 'Sent', color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  DELIVERED: { label: 'Delivered (Confirmed)', color: '#34d399', bg: 'rgba(16,185,129,0.2)' },
  READ: { label: 'Read', color: '#22c55e', bg: 'rgba(34,197,94,0.2)' },
  FAILED: { label: 'Failed', color: '#f87171', bg: 'rgba(248,113,113,0.16)' },
  SUPPRESSED: { label: 'Suppressed', color: '#f97316', bg: 'rgba(249,115,22,0.16)' },
  CANCELLED: { label: 'Cancelled', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
};

function computeClientSmsMetrics(text: string): { chars: number; segments: number; encoding: string } {
  const isGsm = /^[\r\n @£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/.test(text);
  const len = text.length;
  if (isGsm) {
    return { chars: len, segments: len === 0 ? 0 : len <= 160 ? 1 : Math.ceil(len / 153), encoding: 'GSM-7' };
  }
  return { chars: len, segments: len === 0 ? 0 : len <= 70 ? 1 : Math.ceil(len / 67), encoding: 'Unicode' };
}

export const UniversalCommunicationCenter: React.FC<UniversalCommunicationCenterProps> = ({
  organizationId,
  projects,
  preselectedCustomerIds = [],
  preselectedChannel = 'WHATSAPP_MESSENGER',
  onClearPreselection,
}) => {
  const [channel, setChannel] = useState<CommChannel>(preselectedChannel);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>(
    preselectedChannel === 'WHATSAPP_MESSENGER' ? 'MANUAL_ASSISTED' : 'AUTOMATED_PROVIDER'
  );
  const [batchName, setBatchName] = useState('Relationship Space URL Distribution');
  const [purpose, setPurpose] = useState<'RELATIONSHIP_URL_SHARE' | 'PROJECT_UPDATE' | 'FOLLOWUP' | 'GENERAL' | 'CAMPAIGN'>('RELATIONSHIP_URL_SHARE');
  const [audienceRule, setAudienceRule] = useState('ALL_ELIGIBLE');
  const [targetProjectId, setTargetProjectId] = useState('');
  const [targetLocation, setTargetLocation] = useState('');
  const [subjectTemplate, setSubjectTemplate] = useState('Your personal space with {{company_name}} is ready');
  const [bodyTemplate, setBodyTemplate] = useState(
    'Hello {{customer_name}}, your personal relationship space with {{company_name}} is ready. You can use the link below to view your relevant updates and information:\n\n{{relationship_space_url}}\n\nPlease keep this personal link private.'
  );
  const [allowLocalPreview, setAllowLocalPreview] = useState(false);

  const [preview, setPreview] = useState<any | null>(null);
  const [batches, setBatches] = useState<any[]>([]);
  const [activeBatchDetail, setActiveBatchDetail] = useState<{ batch: any; items: any[] } | null>(null);
  const [confirmAutomated, setConfirmAutomated] = useState(false);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setChannel(preselectedChannel);
    if (preselectedChannel === 'WHATSAPP_MESSENGER') setDeliveryMode('MANUAL_ASSISTED');
    if (preselectedChannel === 'WHATSAPP_CLOUD_API') setDeliveryMode('AUTOMATED_PROVIDER');
  }, [preselectedChannel]);

  const loadBatches = async () => {
    try {
      const res = await api.listCommunicationBatches(25);
      setBatches(res.batches || []);
    } catch {}
  };

  useEffect(() => {
    void loadBatches();
  }, [organizationId]);

  const smsMetrics = useMemo(() => (channel === 'SMS' ? computeClientSmsMetrics(bodyTemplate) : null), [channel, bodyTemplate]);

  const handleChannelChange = (next: CommChannel) => {
    setChannel(next);
    setPreview(null);
    if (next === 'WHATSAPP_MESSENGER') setDeliveryMode('MANUAL_ASSISTED');
    else if (next === 'WHATSAPP_CLOUD_API') setDeliveryMode('AUTOMATED_PROVIDER');
  };

  const buildRequestPayload = () => ({
    name: batchName.trim() || 'Relationship Space Distribution',
    channel,
    deliveryMode: channel === 'WHATSAPP_MESSENGER' ? 'MANUAL_ASSISTED' : channel === 'WHATSAPP_CLOUD_API' ? 'AUTOMATED_PROVIDER' : deliveryMode,
    purpose,
    subjectTemplate: channel === 'EMAIL' ? subjectTemplate.trim() : null,
    bodyTemplate: bodyTemplate.trim(),
    customerIds: preselectedCustomerIds.length > 0 ? preselectedCustomerIds : undefined,
    audienceRule: preselectedCustomerIds.length > 0 ? undefined : audienceRule,
    targetProjectId: audienceRule === 'PROJECT_INTEREST' ? targetProjectId || null : null,
    targetLocation: audienceRule === 'LOCATION' ? targetLocation.trim() || null : null,
    requirePublicUrl: !allowLocalPreview,
  });

  const handlePreview = async () => {
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.previewCommunicationDistribution(buildRequestPayload());
      setPreview(res.preview);
    } catch (err: any) {
      setError(err?.message || 'Failed to validate recipients.');
    } finally {
      setWorking(false);
    }
  };

  const handleCreateBatch = async () => {
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createCommunicationBatch(buildRequestPayload());
      setActiveBatchDetail({ batch: res.batch, items: res.items });
      setConfirmAutomated(false);
      setNotice(
        res.batch.deliveryMode === 'MANUAL_ASSISTED'
          ? `Assisted sending workspace ready for ${res.batch.eligibleCount} eligible recipient(s). Open each conversation individually and confirm once sent.`
          : `Automated batch prepared for ${res.batch.eligibleCount} eligible recipient(s). Review recipients and confirm to start background delivery.`
      );
      await loadBatches();
    } catch (err: any) {
      setError(err?.message || 'Unable to create communication batch.');
    } finally {
      setWorking(false);
    }
  };

  const openBatch = async (batchId: string) => {
    setWorking(true);
    setError(null);
    try {
      const res = await api.getCommunicationBatchDetail(batchId);
      setActiveBatchDetail({ batch: res.batch, items: res.items });
    } catch (err: any) {
      setError(err?.message || 'Unable to load batch details.');
    } finally {
      setWorking(false);
    }
  };

  const handleManualAction = async (item: any, action: 'OPEN_COMPOSER' | 'CONFIRM_SENT' | 'CANCEL') => {
    setError(null);
    try {
      if (action === 'OPEN_COMPOSER' && item.composerUrl) {
        window.open(item.composerUrl, '_blank', 'noopener,noreferrer');
      }
      await api.recordManualDistributionAction(item.id, action);
      if (activeBatchDetail?.batch?.id) {
        await openBatch(activeBatchDetail.batch.id);
        await loadBatches();
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to update recipient state.');
    }
  };

  const handleDispatchAutomated = async (resumeOnly = false) => {
    if (!activeBatchDetail?.batch?.id) return;
    if (!confirmAutomated && !resumeOnly) {
      setError('Please check the confirmation box before starting automated delivery.');
      return;
    }
    setWorking(true);
    setError(null);
    try {
      const res = await api.dispatchCommunicationBatch(activeBatchDetail.batch.id, true, resumeOnly);
      setNotice(
        `Queued ${res.queuedCount} message(s) for background provider delivery (${res.suppressedCount} suppressed, ${res.skippedAlreadyProcessed} already processed).`
      );
      await openBatch(activeBatchDetail.batch.id);
      await loadBatches();
    } catch (err: any) {
      setError(err?.message || 'Failed to start automated delivery.');
    } finally {
      setWorking(false);
    }
  };

  const handleCancelBatch = async (batchId: string) => {
    setWorking(true);
    setError(null);
    try {
      const res = await api.cancelCommunicationBatch(batchId);
      setNotice(`Cancelled ${res.cancelledCount} pending recipient(s). Sent history preserved.`);
      await openBatch(batchId);
      await loadBatches();
    } catch (err: any) {
      setError(err?.message || 'Failed to cancel batch.');
    } finally {
      setWorking(false);
    }
  };

  const insertVariable = (tokenStr: string) => {
    setBodyTemplate(prev => `${prev}${prev.endsWith(' ') || prev.endsWith('\n') ? '' : ' '}${tokenStr}`);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0 }}>
      {/* Composer & Pre-Send Validation Card */}
      <div className="card" style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.06rem', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
              <Send size={16} color="#38bdf8" /> Universal Communication Center &amp; Relationship URL Distribution
            </h3>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Send individualized messages and permanent customer Relationship Space URLs across WhatsApp Messenger, WhatsApp Cloud API, SMS, and Email.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadBatches()}>
            <RefreshCw size={13} /> Refresh History
          </button>
        </div>

        {preselectedCustomerIds.length > 0 && (
          <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(56,189,248,0.10)', border: '1px solid rgba(56,189,248,0.35)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.82rem' }}>
            <span style={{ color: '#e2e8f0' }}>
              <Users size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              <strong>{preselectedCustomerIds.length}</strong> selected customer(s) loaded from Customer Directory / Customer 360.
            </span>
            {onClearPreselection && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={onClearPreselection}>
                Clear Selection &amp; Use Audience Filter
              </button>
            )}
          </div>
        )}

        {error && (
          <div role="alert" style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.82rem' }}>
            {error}
          </div>
        )}
        {notice && (
          <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.82rem' }}>
            {notice}
          </div>
        )}

        {/* Channel Selector */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.55rem' }}>
          {[
            { id: 'WHATSAPP_MESSENGER' as CommChannel, title: 'WhatsApp Messenger', sub: 'Manual click-to-chat review', icon: MessageSquare },
            { id: 'WHATSAPP_CLOUD_API' as CommChannel, title: 'WhatsApp Cloud API', sub: 'Automated official API', icon: Send },
            { id: 'SMS' as CommChannel, title: 'SMS', sub: 'Manual or SMS provider', icon: Smartphone },
            { id: 'EMAIL' as CommChannel, title: 'Email', sub: 'Manual or Email provider', icon: Mail },
          ].map(ch => {
            const Icon = ch.icon;
            const active = channel === ch.id;
            return (
              <button
                key={ch.id}
                type="button"
                onClick={() => handleChannelChange(ch.id)}
                style={{
                  textAlign: 'left',
                  padding: '0.7rem 0.85rem',
                  borderRadius: 10,
                  cursor: 'pointer',
                  background: active ? 'rgba(56,189,248,0.15)' : '#0f172a',
                  border: active ? '1px solid rgba(56,189,248,0.65)' : '1px solid var(--border-subtle)',
                  color: '#fff',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700, fontSize: '0.84rem' }}>
                  <Icon size={14} color={active ? '#38bdf8' : '#94a3b8'} /> {ch.title}
                </div>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 2 }}>{ch.sub}</div>
              </button>
            );
          })}
        </div>

        {/* Batch Settings & Delivery Mode */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.6rem' }}>
          <input type="text" value={batchName} onChange={e => setBatchName(e.target.value)} placeholder="Batch / Distribution Name *" />
          <select value={purpose} onChange={e => setPurpose(e.target.value as any)}>
            <option value="RELATIONSHIP_URL_SHARE">Share Permanent Relationship URLs</option>
            <option value="PROJECT_UPDATE">Project Update</option>
            <option value="FOLLOWUP">Customer Follow-up</option>
            <option value="GENERAL">General Service Notice</option>
            <option value="CAMPAIGN">Approved Campaign</option>
          </select>
          {(channel === 'SMS' || channel === 'EMAIL') && (
            <select value={deliveryMode} onChange={e => setDeliveryMode(e.target.value as DeliveryMode)}>
              <option value="AUTOMATED_PROVIDER">Automated Provider Queue</option>
              <option value="MANUAL_ASSISTED">Manual Assisted Composer</option>
            </select>
          )}
          {preselectedCustomerIds.length === 0 && (
            <select value={audienceRule} onChange={e => setAudienceRule(e.target.value)}>
              <option value="ALL_ELIGIBLE">All Active Customers</option>
              <option value="PROJECT_INTEREST">Customers Interested in a Project</option>
              <option value="EXISTING_BUYERS">Existing Buyers</option>
              <option value="OVERDUE_FOLLOWUPS">Customers with Overdue Follow-ups</option>
              <option value="LOCATION">Customers in a City / Location</option>
            </select>
          )}
          {preselectedCustomerIds.length === 0 && audienceRule === 'PROJECT_INTEREST' && (
            <select value={targetProjectId} onChange={e => setTargetProjectId(e.target.value)}>
              <option value="">Select Project…</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          {preselectedCustomerIds.length === 0 && audienceRule === 'LOCATION' && (
            <input type="text" value={targetLocation} onChange={e => setTargetLocation(e.target.value)} placeholder="City / Location…" />
          )}
        </div>

        {channel === 'EMAIL' && (
          <input
            type="text"
            value={subjectTemplate}
            onChange={e => setSubjectTemplate(e.target.value)}
            placeholder="Email Subject (supports {{customer_name}}, {{company_name}}, {{project_name}})"
          />
        )}

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem', marginBottom: '0.35rem' }}>
            <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
              {[
                '{{customer_name}}',
                '{{company_name}}',
                '{{project_name}}',
                '{{relationship_space_url}}',
                '{{booking_reference}}',
              ].map(v => (
                <button key={v} type="button" className="btn btn-secondary btn-sm" style={{ fontSize: '0.7rem', padding: '0.2rem 0.45rem' }} onClick={() => insertVariable(v)}>
                  + {v}
                </button>
              ))}
            </div>
            {smsMetrics && (
              <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                SMS Length: <strong style={{ color: '#fff' }}>{smsMetrics.chars}</strong> chars ·{' '}
                <strong style={{ color: '#38bdf8' }}>{smsMetrics.segments}</strong> segment(s) ({smsMetrics.encoding})
              </span>
            )}
          </div>
          <textarea
            rows={4}
            value={bodyTemplate}
            onChange={e => setBodyTemplate(e.target.value)}
            style={{ width: '100%', padding: '0.65rem', borderRadius: 8, background: '#0f172a', color: '#fff', border: '1px solid var(--border-medium)', fontSize: '0.84rem' }}
          />
        </div>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.76rem', color: '#94a3b8', cursor: 'pointer' }}>
          <input type="checkbox" checked={allowLocalPreview} onChange={e => setAllowLocalPreview(e.target.checked)} />
          Local testing preview mode (allow relative `/r/...` paths when `PUBLIC_APP_URL` is not configured — never for external customer sends)
        </label>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working} onClick={() => void handlePreview()}>
            <Eye size={13} /> Validate Recipients &amp; Preview Links
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={working} onClick={() => void handleCreateBatch()}>
            <Users size={13} /> {channel === 'WHATSAPP_MESSENGER' || deliveryMode === 'MANUAL_ASSISTED' ? 'Prepare Assisted Sending Workspace' : 'Create Automated Distribution Batch'}
          </button>
        </div>

        {/* Validation & Individualized Preview Summary */}
        {preview && (
          <div style={{ padding: '0.9rem', borderRadius: 10, background: '#0f172a', border: '1px solid rgba(56,189,248,0.3)', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', fontSize: '0.82rem', color: '#e2e8f0' }}>
              <span>Total: <strong>{preview.totalRequested}</strong></span>
              <span>Eligible: <strong style={{ color: '#34d399' }}>{preview.eligibleCount}</strong></span>
              <span>Excluded: <strong style={{ color: '#fbbf24' }}>{preview.excludedCount}</strong></span>
              <span>Delivery Mode: <strong style={{ color: '#38bdf8' }}>{preview.deliveryMode === 'MANUAL_ASSISTED' ? 'Manual Assisted (Staff Review)' : 'Automated Provider Queue'}</strong></span>
            </div>
            {preview.publicUrlWarning && (
              <div style={{ fontSize: '0.78rem', color: '#fbbf24', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <AlertTriangle size={14} /> {preview.publicUrlWarning}
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', maxHeight: 260, overflowY: 'auto' }}>
              {(preview.recipients || []).slice(0, 12).map((r: any) => (
                <div key={r.customerId} style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', fontSize: '0.78rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <strong style={{ color: '#fff' }}>{r.customerName}</strong>
                    <span style={{ color: r.eligible ? '#34d399' : '#fca5a5', fontWeight: 700, fontSize: '0.72rem' }}>
                      {r.eligible ? `Eligible · ${r.displayAddress}` : `Excluded: ${r.exclusionReason}`}
                    </span>
                  </div>
                  {r.eligible && (
                    <>
                      <div style={{ color: '#7dd3fc', fontSize: '0.72rem', marginTop: 2 }}>
                        Personal URL: {r.relationshipSpaceUrl}
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '0.74rem', marginTop: 2, whiteSpace: 'pre-wrap' }}>
                        {r.renderedBody}
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Active Batch Workspace (Manual Assisted OR Automated Provider Monitor) */}
      {activeBatchDetail && (
        <div className="card" style={{ padding: '1.15rem 1.25rem', border: '1px solid rgba(56,189,248,0.45)', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <span style={{ fontSize: '0.72rem', color: '#38bdf8', fontWeight: 700, textTransform: 'uppercase' }}>
                {activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' ? 'Bulk Assisted Sending Workspace' : 'Automated Provider Distribution Batch'}
              </span>
              <h4 style={{ margin: '0.2rem 0 0', color: '#fff', fontSize: '1.05rem' }}>{activeBatchDetail.batch.name}</h4>
              <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2 }}>
                Channel: {activeBatchDetail.batch.channel.replace(/_/g, ' ')} · Status: <strong style={{ color: '#fff' }}>{activeBatchDetail.batch.status}</strong> · Eligible: {activeBatchDetail.batch.eligibleCount} · Excluded: {activeBatchDetail.batch.excludedCount}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openBatch(activeBatchDetail.batch.id)}>
                <RefreshCw size={12} /> Refresh
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCancelBatch(activeBatchDetail.batch.id)}>
                <XCircle size={12} /> Cancel Pending
              </button>
            </div>
          </div>

          {activeBatchDetail.batch.deliveryMode === 'AUTOMATED_PROVIDER' && (
            <div style={{ padding: '0.75rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>
                <input type="checkbox" checked={confirmAutomated} onChange={e => setConfirmAutomated(e.target.checked)} />
                I confirm recipient eligibility, consent rules, and individualized links for automated sending.
              </label>
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-primary btn-sm" disabled={working} onClick={() => void handleDispatchAutomated(false)}>
                  <Play size={13} /> Start Automated Delivery
                </button>
                <button type="button" className="btn btn-secondary btn-sm" disabled={working} onClick={() => void handleDispatchAutomated(true)}>
                  Resume Unfinished / Failed
                </button>
              </div>
            </div>
          )}

          {activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' && (
            <div style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(251,191,36,0.09)', border: '1px solid rgba(251,191,36,0.3)', fontSize: '0.78rem', color: '#fde68a' }}>
              Manual sending mode: Opening a recipient&apos;s WhatsApp/SMS/Email composer marks them <strong>Composer Opened (Not Sent)</strong>. Click <strong>Confirm Sent</strong> only after you have actually sent the message.
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: 420, overflowY: 'auto' }}>
            {activeBatchDetail.items.map(item => {
              const st = STATUS_STYLE[item.status] || { label: item.status, color: '#cbd5e1', bg: 'rgba(148,163,184,0.16)' };
              return (
                <div key={item.id} style={{ padding: '0.7rem 0.85rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem' }}>
                  <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{item.customerName}</strong>
                      <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>{item.recipientAddress || 'No contact'}</span>
                      <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.14rem 0.5rem', borderRadius: 999, color: st.color, background: st.bg }}>
                        {st.label}
                      </span>
                    </div>
                    {item.exclusionReason ? (
                      <div style={{ fontSize: '0.76rem', color: '#fca5a5', marginTop: 4 }}>{item.exclusionReason}</div>
                    ) : (
                      <>
                        {item.relationshipSpaceUrl && (
                          <div style={{ fontSize: '0.72rem', color: '#7dd3fc', marginTop: 3, wordBreak: 'break-all' }}>
                            Personal Link: {item.relationshipSpaceUrl}
                          </div>
                        )}
                        <div style={{ fontSize: '0.75rem', color: '#cbd5e1', marginTop: 3, whiteSpace: 'pre-wrap' }}>
                          {item.renderedBody}
                        </div>
                        {item.errorMessage && (
                          <div style={{ fontSize: '0.73rem', color: '#fca5a5', marginTop: 3 }}>Error: {item.errorMessage}</div>
                        )}
                      </>
                    )}
                  </div>

                  {activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' && item.status !== 'EXCLUDED' && item.status !== 'CANCELLED' && (
                    <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                      {item.composerUrl && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleManualAction(item, 'OPEN_COMPOSER')}
                        >
                          <ExternalLink size={12} /> {item.status === 'MANUAL_COMPOSER_OPENED' ? 'Re-open Composer' : 'Open Composer'}
                        </button>
                      )}
                      {item.status !== 'MANUALLY_CONFIRMED_SENT' && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleManualAction(item, 'CONFIRM_SENT')}
                        >
                          <CheckCircle2 size={12} /> Confirm Sent
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          try { navigator.clipboard.writeText(item.renderedBody); setNotice(`Copied message for ${item.customerName}.`); } catch {}
                        }}
                      >
                        <Copy size={12} /> Copy
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Recent Distribution Batches (Resume Anytime) */}
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
        <h4 style={{ margin: 0, fontSize: '0.94rem', color: '#fff' }}>Recent Communication &amp; Link Distribution Batches ({batches.length})</h4>
        {batches.length === 0 ? (
          <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>No distribution batches created yet.</div>
        ) : (
          batches.map(b => (
            <div key={b.id} style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <strong style={{ color: '#fff', fontSize: '0.86rem' }}>{b.name}</strong>
                <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 2 }}>
                  {b.channel.replace(/_/g, ' ')} · {b.deliveryMode === 'MANUAL_ASSISTED' ? 'Manual Assisted' : 'Automated Provider'} · {b.eligibleCount}/{b.totalRecipients} eligible · {b.status}
                </div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openBatch(b.id)}>
                Open / Resume
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
