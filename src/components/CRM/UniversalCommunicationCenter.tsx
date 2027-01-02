import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  Mail,
  MessageSquare,
  Pause,
  Play,
  RefreshCw,
  Send,
  SkipForward,
  Smartphone,
  Users,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { formatDeliveryStatusLabel, formatWhatsAppModeLabel } from '../../utils/businessLanguage.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

type CommChannel = 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'WHATSAPP_OPENWA' | 'SMS' | 'EMAIL';
type DeliveryMode = 'MANUAL_ASSISTED' | 'AUTOMATED_PROVIDER';
type CampaignTypeOpt = 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'CUSTOMER_NOTIFICATION' | 'TRANSACTIONAL' | 'APPROVED_MARKETING';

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
  RETRYING: { label: 'Retrying', color: '#f59e0b', bg: 'rgba(245,158,11,0.16)' },
  MANUAL_COMPOSER_OPENED: { label: 'Composer Opened (Not Sent)', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  MANUALLY_CONFIRMED_SENT: { label: 'Employee Confirmed Sent', color: '#34d399', bg: 'rgba(16,185,129,0.16)' },
  PROVIDER_ACCEPTED: { label: 'Provider Accepted', color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  SENT: { label: 'Provider Accepted', color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  DELIVERED: { label: 'Delivered (Confirmed)', color: '#34d399', bg: 'rgba(16,185,129,0.22)' },
  READ: { label: 'Read', color: '#22c55e', bg: 'rgba(34,197,94,0.22)' },
  SKIPPED: { label: 'Skipped', color: '#cbd5e1', bg: 'rgba(148,163,184,0.22)' },
  FAILED: { label: 'Failed', color: '#f87171', bg: 'rgba(248,113,113,0.16)' },
  SUPPRESSED: { label: 'Suppressed', color: '#f97316', bg: 'rgba(249,115,22,0.16)' },
  CANCELLED: { label: 'Cancelled', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
};

const DEFAULT_BODY_TEMPLATE =
  'Hello {{customer_name}},\n\nWelcome to {{company_name}}.\n\nYour personal customer portal is ready.\n\nYou can access your projects, bookings, documents and updates using the secure link below:\n\n{{customer_portal_url}}\n\nThank you,\n{{company_name}}';

function computeClientSmsMetrics(text: string): { chars: number; segments: number; encoding: string } {
  const isGsm = /^[\r\n @£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/.test(text);
  const len = text.length;
  if (isGsm) {
    return { chars: len, segments: len === 0 ? 0 : len <= 160 ? 1 : Math.ceil(len / 153), encoding: 'GSM-7' };
  }
  return { chars: len, segments: len === 0 ? 0 : len <= 70 ? 1 : Math.ceil(len / 67), encoding: 'Unicode' };
}

function getBatchMetrics(batch: any) {
  if (batch?.metrics) return batch.metrics;
  const b = batch?.statusBreakdown || {};
  const composerOpened = Number(b.MANUAL_COMPOSER_OPENED || 0);
  const manuallyConfirmed = Number(b.MANUALLY_CONFIRMED_SENT || 0);
  const providerAccepted = Number(b.PROVIDER_ACCEPTED || 0) + Number(b.SENT || 0);
  const delivered = Number(b.DELIVERED || 0);
  const failed = Number(b.FAILED || 0);
  const skipped = Number(b.SKIPPED || 0);
  const cancelled = Number(b.CANCELLED || 0);
  const suppressed = Number(b.SUPPRESSED || 0);
  const processed = composerOpened + manuallyConfirmed + providerAccepted + delivered + failed + skipped + cancelled + suppressed;
  return {
    totalRecipients: Number(batch?.totalRecipients || 0),
    eligible: Number(batch?.eligibleCount || 0),
    excluded: Number(batch?.excludedCount || 0),
    processed,
    composerOpened,
    manuallyConfirmed,
    providerAccepted,
    delivered,
    failed,
    skipped,
  };
}

export const UniversalCommunicationCenter: React.FC<UniversalCommunicationCenterProps> = ({
  organizationId,
  projects,
  preselectedCustomerIds = [],
  preselectedChannel = 'WHATSAPP_MESSENGER',
  onClearPreselection,
}) => {
  const autoPreviewKeyRef = useRef('');
  const [channel, setChannel] = useState<CommChannel>(preselectedChannel);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>(
    preselectedChannel === 'WHATSAPP_MESSENGER' ? 'MANUAL_ASSISTED' : 'AUTOMATED_PROVIDER'
  );
  const [batchName, setBatchName] = useState('Relationship Space URL Distribution');
  const [purpose, setPurpose] = useState<'RELATIONSHIP_URL_SHARE' | 'PROJECT_UPDATE' | 'FOLLOWUP' | 'GENERAL' | 'CAMPAIGN'>('RELATIONSHIP_URL_SHARE');
  const [campaignType, setCampaignType] = useState<CampaignTypeOpt>('PROJECT_UPDATE');
  const [scheduledFor, setScheduledFor] = useState('');
  const [audienceRule, setAudienceRule] = useState('ALL_ELIGIBLE');
  const [segmentId, setSegmentId] = useState('');
  const [segments, setSegments] = useState<any[]>([]);
  const [targetProjectId, setTargetProjectId] = useState('');
  const [targetBookingId, setTargetBookingId] = useState('');
  const [targetLocation, setTargetLocation] = useState('');
  const [excludedIdsText, setExcludedIdsText] = useState('');
  const [batchSize, setBatchSize] = useState(100);
  const [concurrency, setConcurrency] = useState(4);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [savedTemplates, setSavedTemplates] = useState<any[]>([]);
  const [waProviderStatus, setWaProviderStatus] = useState<any | null>(null);
  const [subjectTemplate, setSubjectTemplate] = useState('Your personal space with {{company_name}} is ready');
  const [bodyTemplate, setBodyTemplate] = useState(DEFAULT_BODY_TEMPLATE);
  const [allowLocalPreview, setAllowLocalPreview] = useState(false);

  const [preview, setPreview] = useState<any | null>(null);
  const [batches, setBatches] = useState<any[]>([]);
  const [centerView, setCenterView] = useState<'DISTRIBUTE' | 'HISTORY'>('DISTRIBUTE');
  const [historySearch, setHistorySearch] = useState('');
  const [historyChannelFilter, setHistoryChannelFilter] = useState('');
  const [historyStatusFilter, setHistoryStatusFilter] = useState('');
  const [activeBatchDetail, setActiveBatchDetail] = useState<{ batch: any; items: any[] } | null>(null);
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [confirmAutomated, setConfirmAutomated] = useState(false);
  const [showAdvancedOptions, setShowAdvancedOptions] = useState(false);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setChannel(preselectedChannel);
    if (preselectedChannel === 'WHATSAPP_MESSENGER') setDeliveryMode('MANUAL_ASSISTED');
    if (preselectedChannel === 'WHATSAPP_CLOUD_API' || preselectedChannel === 'WHATSAPP_OPENWA') setDeliveryMode('AUTOMATED_PROVIDER');
  }, [preselectedChannel]);

  const loadBatches = async () => {
    try {
      const res = await api.listCommunicationBatches(25);
      setBatches(res.batches || []);
    } catch {}
  };

  useEffect(() => {
    void loadBatches();
    api
      .listCustomerSegments()
      .then(res => setSegments(res.segments || []))
      .catch(() => setSegments([]));
    api
      .getWhatsAppProviderStatus()
      .then(res => setWaProviderStatus(res.providerStatus || null))
      .catch(() => setWaProviderStatus(null));
    api
      .listCommunicationTemplates()
      .then(res => setSavedTemplates(res.templates || []))
      .catch(() => setSavedTemplates([]));
  }, [organizationId]);

  const buildRequestPayload = (overrideChannel?: CommChannel) => {
    const ch = overrideChannel || channel;
    const mode: DeliveryMode =
      ch === 'WHATSAPP_MESSENGER' ? 'MANUAL_ASSISTED' : ch === 'WHATSAPP_CLOUD_API' || ch === 'WHATSAPP_OPENWA' ? 'AUTOMATED_PROVIDER' : deliveryMode;
    const excludeCustomerIds = excludedIdsText
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean);
    return {
      name: batchName.trim() || 'Relationship Space Distribution',
      channel: ch,
      deliveryMode: mode,
      purpose,
      campaignType,
      scheduledFor: scheduledFor ? new Date(scheduledFor).toISOString() : null,
      subjectTemplate: ch === 'EMAIL' ? subjectTemplate.trim() : null,
      bodyTemplate: bodyTemplate.trim(),
      templateId: selectedTemplateId || null,
      customerIds: preselectedCustomerIds.length > 0 ? preselectedCustomerIds : undefined,
      excludeCustomerIds: excludeCustomerIds.length > 0 ? excludeCustomerIds : undefined,
      segmentId: preselectedCustomerIds.length === 0 && audienceRule === 'SAVED_SEGMENT' ? segmentId || null : null,
      audienceRule: preselectedCustomerIds.length > 0 || audienceRule === 'SAVED_SEGMENT' ? undefined : audienceRule,
      targetProjectId: audienceRule === 'PROJECT_INTEREST' ? targetProjectId || null : null,
      targetBookingId: targetBookingId.trim() || null,
      targetLocation: audienceRule === 'LOCATION' ? targetLocation.trim() || null : null,
      requirePublicUrl: !allowLocalPreview,
      batchSize,
      concurrency,
    };
  };

  // Auto-open Distribution Review when staff clicks "Send Relationship Links" from Directory / Customer 360
  useEffect(() => {
    const key = `${organizationId}:${preselectedChannel}:${preselectedCustomerIds.join(',')}`;
    if (preselectedCustomerIds.length > 0 && autoPreviewKeyRef.current !== key) {
      autoPreviewKeyRef.current = key;
      setWorking(true);
      setError(null);
      api
        .previewCommunicationDistribution(buildRequestPayload(preselectedChannel))
        .then(res => {
          setPreview(res.preview);
        })
        .catch((err: any) => {
          setError(err?.message || 'Failed to validate selected recipients.');
        })
        .finally(() => setWorking(false));
    }
  }, [organizationId, preselectedCustomerIds, preselectedChannel]);

  const smsMetrics = useMemo(() => (channel === 'SMS' ? computeClientSmsMetrics(bodyTemplate) : null), [channel, bodyTemplate]);

  const handleChannelChange = (next: CommChannel) => {
    setChannel(next);
    setPreview(null);
    if (next === 'WHATSAPP_MESSENGER') setDeliveryMode('MANUAL_ASSISTED');
    else if (next === 'WHATSAPP_CLOUD_API' || next === 'WHATSAPP_OPENWA') setDeliveryMode('AUTOMATED_PROVIDER');
  };

  const handleOneClickLaunchCampaign = async () => {
    if (channel !== 'WHATSAPP_CLOUD_API' && channel !== 'WHATSAPP_OPENWA') return;
    if (!confirmAutomated) {
      setError('Please check the confirmation box before launching an automated campaign.');
      return;
    }
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const p = buildRequestPayload();
      const res = await api.launchWhatsAppCampaignOneClick({
        ...p,
        channel,
        campaignType,
        confirmed: true,
      });
      await openBatch(res.batch.id);
      setNotice(
        `Campaign launched! ${res.queuedCount} recipient(s) queued for durable background processing (${res.suppressedCount} suppressed).`
      );
      await loadBatches();
    } catch (err: any) {
      setError(err?.message || 'Unable to launch WhatsApp campaign.');
    } finally {
      setWorking(false);
    }
  };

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

  const selectNextPendingItem = (items: any[], currentId?: string | null) => {
    const actionable = items.filter(i => i.status === 'ELIGIBLE' || i.status === 'MANUAL_COMPOSER_OPENED');
    if (actionable.length === 0) return null;
    if (currentId) {
      const idx = actionable.findIndex(i => i.id === currentId);
      if (idx >= 0 && idx + 1 < actionable.length) return actionable[idx + 1].id;
    }
    return actionable[0].id;
  };

  const handleCreateBatch = async () => {
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createCommunicationBatch(buildRequestPayload());
      setActiveBatchDetail({ batch: res.batch, items: res.items });
      setFocusedItemId(selectNextPendingItem(res.items || []));
      setConfirmAutomated(false);
      setNotice(
        res.batch.deliveryMode === 'MANUAL_ASSISTED'
          ? `Assisted sending workspace prepared for ${res.batch.eligibleCount} eligible recipient(s). Opening WhatsApp does not mark a message sent — confirm each send individually.`
          : `Automated batch prepared for ${res.batch.eligibleCount} eligible recipient(s). Review recipients and confirm to start background delivery.`
      );
      await loadBatches();
    } catch (err: any) {
      setError(err?.message || 'Unable to create communication batch.');
    } finally {
      setWorking(false);
    }
  };

  const openBatch = async (batchId: string, preferredItemId?: string | null) => {
    setWorking(true);
    setError(null);
    try {
      const res = await api.getCommunicationBatchDetail(batchId);
      setActiveBatchDetail({ batch: res.batch, items: res.items });
      setFocusedItemId(prev => {
        const candidate = preferredItemId !== undefined ? preferredItemId : prev;
        if (candidate && (res.items || []).some((i: any) => i.id === candidate && (i.status === 'ELIGIBLE' || i.status === 'MANUAL_COMPOSER_OPENED'))) {
          return candidate;
        }
        return selectNextPendingItem(res.items || []);
      });
    } catch (err: any) {
      setError(err?.message || 'Unable to load batch details.');
    } finally {
      setWorking(false);
    }
  };

  const handleManualAction = async (item: any, action: 'OPEN_COMPOSER' | 'CONFIRM_SENT' | 'SKIP' | 'CANCEL', advanceAfter = false) => {
    setError(null);
    try {
      if (action === 'OPEN_COMPOSER' && item.composerUrl) {
        window.open(item.composerUrl, '_blank', 'noopener,noreferrer');
      }
      await api.recordManualDistributionAction(item.id, action);
      if (activeBatchDetail?.batch?.id) {
        const detail = await api.getCommunicationBatchDetail(activeBatchDetail.batch.id);
        setActiveBatchDetail({ batch: detail.batch, items: detail.items });
        if (advanceAfter) {
          setFocusedItemId(selectNextPendingItem(detail.items || [], item.id));
        } else if (action === 'OPEN_COMPOSER') {
          setFocusedItemId(item.id);
        }
        await loadBatches();
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to update recipient state.');
    }
  };

  const handleControlledBatchOpen = async (batchLimit = 5) => {
    if (!activeBatchDetail?.batch?.id) return;
    const candidates = (activeBatchDetail.items || [])
      .filter((i: any) => i.status === 'ELIGIBLE' && i.composerUrl)
      .slice(0, batchLimit);
    if (candidates.length === 0) {
      setNotice('No unopened eligible WhatsApp recipients remain in this batch.');
      return;
    }
    setWorking(true);
    setError(null);
    let opened = 0;
    try {
      for (const item of candidates) {
        window.open(item.composerUrl, '_blank', 'noopener,noreferrer');
        await api.recordManualDistributionAction(item.id, 'OPEN_COMPOSER');
        opened += 1;
        if (opened < candidates.length) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      const detail = await api.getCommunicationBatchDetail(activeBatchDetail.batch.id);
      setActiveBatchDetail({ batch: detail.batch, items: detail.items });
      setFocusedItemId(candidates[0].id);
      setNotice(
        `Opened ${opened} WhatsApp composer tab(s) (marked Composer Opened — NOT Sent). After sending in WhatsApp, click "Confirm Sent" or "Skip" for each customer.`
      );
      await loadBatches();
    } catch (err: any) {
      setError(err?.message || 'Controlled batch open stopped before completing all recipients.');
    } finally {
      setWorking(false);
    }
  };

  const interruptedManualBatches = useMemo(
    () =>
      batches.filter(
        b =>
          b.deliveryMode === 'MANUAL_ASSISTED' &&
          (b.status === 'READY' || b.status === 'IN_PROGRESS' || b.status === 'PAUSED') &&
          getBatchMetrics(b).eligible > 0 &&
          (getBatchMetrics(b).manuallyConfirmed + getBatchMetrics(b).skipped) < getBatchMetrics(b).eligible
      ),
    [batches]
  );

  const handlePauseOrResumeBatch = async (batch: any) => {
    setWorking(true);
    setError(null);
    try {
      if (batch.status === 'PAUSED') {
        await api.resumeCommunicationBatch(batch.id);
        setNotice('Batch resumed. Continue from the next remaining recipient without duplicating processed customers.');
      } else {
        await api.pauseCommunicationBatch(batch.id);
        setNotice('Batch paused safely. Already processed recipients are preserved; you can resume anytime.');
      }
      await openBatch(batch.id);
      await loadBatches();
    } catch (err: any) {
      setError(err?.message || 'Unable to update batch pause/resume state.');
    } finally {
      setWorking(false);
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
      setNotice(`Cancelled ${res.cancelledCount} pending recipient(s). Processed history preserved.`);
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

  const activeItems = activeBatchDetail?.items || [];
  const remainingAssistedItems = useMemo(
    () => activeItems.filter(i => i.status === 'ELIGIBLE' || i.status === 'MANUAL_COMPOSER_OPENED'),
    [activeItems]
  );
  const currentAssistedItem = useMemo(() => {
    if (!activeBatchDetail || activeBatchDetail.batch.deliveryMode !== 'MANUAL_ASSISTED') return null;
    if (focusedItemId) {
      const found = remainingAssistedItems.find(i => i.id === focusedItemId);
      if (found) return found;
    }
    return remainingAssistedItems[0] || null;
  }, [activeBatchDetail, focusedItemId, remainingAssistedItems]);

  const activeMetrics = activeBatchDetail ? getBatchMetrics(activeBatchDetail.batch) : null;

  const filteredBatches = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return batches.filter(b => {
      if (historyChannelFilter && b.channel !== historyChannelFilter) return false;
      if (historyStatusFilter && b.status !== historyStatusFilter) return false;
      if (q && !String(b.name || '').toLowerCase().includes(q) && !String(b.id || '').toLowerCase().includes(q)) return false;
      return true;
    });
  }, [batches, historySearch, historyChannelFilter, historyStatusFilter]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0 }}>
      {/* Communication Center Sub-Navigation (Separates Active Distribution from Dedicated Batch History) */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.55rem' }}>
        <div role="tablist" aria-label="Communication Center views" style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            role="tab"
            aria-selected={centerView === 'DISTRIBUTE'}
            className={`btn btn-sm ${centerView === 'DISTRIBUTE' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setCenterView('DISTRIBUTE')}
          >
            <Send size={13} /> Compose &amp; Distribute
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={centerView === 'HISTORY'}
            className={`btn btn-sm ${centerView === 'HISTORY' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => {
              setCenterView('HISTORY');
              void loadBatches();
            }}
          >
            <Users size={13} /> Distribution History ({batches.length})
          </button>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadBatches()}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>

      {/* Composer & Pre-Send Distribution Review Card */}
      {centerView === 'DISTRIBUTE' && (
      <div className="card" style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.08rem', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
              <Send size={16} color="#38bdf8" /> Send a Bulk WhatsApp Campaign
            </h3>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
              Follow the 5 simple steps below to send personalized messages and customer portal links safely.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadBatches()}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        {preselectedCustomerIds.length > 0 && (
          <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(56,189,248,0.10)', border: '1px solid rgba(56,189,248,0.35)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.82rem' }}>
            <span style={{ color: '#e2e8f0' }}>
              <Users size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              <strong>{preselectedCustomerIds.length}</strong> selected customer(s) loaded for personalized Relationship Link distribution.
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

        {waProviderStatus && (
          <div
            style={{
              padding: '0.6rem 0.85rem',
              borderRadius: 8,
              background: waProviderStatus.automatedDeliveryAvailable ? 'rgba(16,185,129,0.1)' : 'rgba(251,191,36,0.1)',
              border: waProviderStatus.automatedDeliveryAvailable ? '1px solid rgba(16,185,129,0.35)' : '1px solid rgba(251,191,36,0.35)',
              color: waProviderStatus.automatedDeliveryAvailable ? '#6ee7b7' : '#fde68a',
              fontSize: '0.78rem',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.5rem',
            }}
          >
            <div>
              <strong>WhatsApp Mode: {waProviderStatus.label}</strong>
              {!waProviderStatus.automatedDeliveryAvailable && (
                <span> — Free Manual Mode is active by default (zero API credentials required). Opening WhatsApp never auto-marks a message as sent.</span>
              )}
            </div>
            <span style={{ fontSize: '0.72rem', opacity: 0.9 }}>{waProviderStatus.displayName}</span>
          </div>
        )}

        {interruptedManualBatches.length > 0 && (!activeBatchDetail || activeBatchDetail.batch.id !== interruptedManualBatches[0].id) && (
          <div
            style={{
              padding: '0.65rem 0.85rem',
              borderRadius: 8,
              background: 'rgba(56,189,248,0.11)',
              border: '1px solid rgba(56,189,248,0.38)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.5rem',
              fontSize: '0.8rem',
            }}
          >
            <div style={{ color: '#e2e8f0' }}>
              <strong>Resume Interrupted Manual Session:</strong> &ldquo;{interruptedManualBatches[0].name}&rdquo; has unfinished WhatsApp recipients ready to continue without duplicates.
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={working}
              onClick={() => void openBatch(interruptedManualBatches[0].id)}
            >
              <Play size={12} /> Resume Session
            </button>
          </div>
        )}

        {/* STEP 1 — CHOOSE CUSTOMERS */}
        <div style={{ padding: '0.9rem 1rem', borderRadius: 10, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Step 1 — Choose Customers</strong>
            {preview && (
              <span style={{ fontSize: '0.76rem', fontWeight: 700, padding: '0.16rem 0.55rem', borderRadius: 999, background: 'rgba(16,185,129,0.16)', color: '#6ee7b7' }}>
                {preview.eligibleCount} ready to receive
              </span>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.6rem' }}>
            <input type="text" value={batchName} onChange={e => setBatchName(e.target.value)} placeholder="Campaign name *" />
            {preselectedCustomerIds.length === 0 && (
              <select value={audienceRule} onChange={e => setAudienceRule(e.target.value)}>
                <option value="ALL_ELIGIBLE">All active customers</option>
                <option value="PROJECT_INTEREST">Customers from a project</option>
                <option value="EXISTING_BUYERS">Existing buyers</option>
                <option value="OVERDUE_FOLLOWUPS">Customers with follow-ups due</option>
                <option value="LOCATION">Filter by city or location</option>
                {segments.length > 0 && <option value="SAVED_SEGMENT">Saved customer group</option>}
              </select>
            )}
            {preselectedCustomerIds.length === 0 && audienceRule === 'PROJECT_INTEREST' && (
              <select value={targetProjectId} onChange={e => setTargetProjectId(e.target.value)}>
                <option value="">Choose a project…</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            )}
            {preselectedCustomerIds.length === 0 && audienceRule === 'LOCATION' && (
              <input type="text" value={targetLocation} onChange={e => setTargetLocation(e.target.value)} placeholder="Enter city or area…" />
            )}
            {preselectedCustomerIds.length === 0 && audienceRule === 'SAVED_SEGMENT' && (
              <select value={segmentId} onChange={e => setSegmentId(e.target.value)}>
                <option value="">Choose a saved group…</option>
                {segments.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
          </div>
        </div>

        {/* STEP 2 — WRITE A MESSAGE */}
        <div style={{ padding: '0.9rem 1rem', borderRadius: 10, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Step 2 — Write a Message</strong>
            <select
              value={selectedTemplateId}
              onChange={e => {
                const id = e.target.value;
                setSelectedTemplateId(id);
                const found = savedTemplates.find(t => t.id === id);
                if (found) {
                  setBodyTemplate(found.body_template || bodyTemplate);
                  if (found.subject_template) setSubjectTemplate(found.subject_template);
                }
              }}
              aria-label="Choose a saved message"
              style={{ maxWidth: 280 }}
            >
              <option value="">Write a custom message (or pick saved)…</option>
              {savedTemplates.map(t => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
          {channel === 'EMAIL' && (
            <input
              type="text"
              value={subjectTemplate}
              onChange={e => setSubjectTemplate(e.target.value)}
              placeholder="Email subject"
            />
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
            <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
              {[
                { token: '{{customer_name}}', label: 'Customer Name' },
                { token: '{{company_name}}', label: 'Company Name' },
                { token: '{{project_name}}', label: 'Project Name' },
                { token: '{{customer_portal_url}}', label: 'Customer Portal Link' },
                { token: '{{booking_reference}}', label: 'Booking Ref' },
              ].map(v => (
                <button key={v.token} type="button" className="btn btn-secondary btn-sm" style={{ fontSize: '0.72rem', padding: '0.2rem 0.5rem' }} onClick={() => insertVariable(v.token)}>
                  + {v.label}
                </button>
              ))}
            </div>
            {smsMetrics && (
              <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                {smsMetrics.chars} characters · {smsMetrics.segments} SMS part(s)
              </span>
            )}
          </div>
          <textarea
            rows={5}
            value={bodyTemplate}
            onChange={e => setBodyTemplate(e.target.value)}
            style={{ width: '100%', padding: '0.65rem', borderRadius: 8, background: '#070b14', color: '#fff', border: '1px solid var(--border-medium)', fontSize: '0.85rem' }}
          />
        </div>

        {/* STEP 3 — CHOOSE WHATSAPP */}
        <div style={{ padding: '0.9rem 1rem', borderRadius: 10, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Step 3 — Choose How to Send</strong>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.55rem' }}>
            {[
              {
                id: 'WHATSAPP_CLOUD_API' as CommChannel,
                title: 'Official WhatsApp',
                sub: waProviderStatus?.metaConfigured ? 'Official WhatsApp connected' : 'Not connected yet (set up in Settings)',
                icon: Send,
              },
              {
                id: 'WHATSAPP_OPENWA' as CommChannel,
                title: 'OpenWA WhatsApp',
                sub: waProviderStatus?.openwaAccountConnected
                  ? 'OpenWA connected'
                  : waProviderStatus?.openwaGatewayConnected
                    ? 'Gateway online — scan QR in Settings'
                    : 'Not connected (unofficial gateway)',
                icon: AlertTriangle,
              },
              {
                id: 'WHATSAPP_MESSENGER' as CommChannel,
                title: 'Manual WhatsApp',
                sub: 'Manual WhatsApp available · You confirm each send',
                icon: MessageSquare,
              },
              { id: 'SMS' as CommChannel, title: 'SMS', sub: 'Text message', icon: Smartphone },
              { id: 'EMAIL' as CommChannel, title: 'Email', sub: 'Company email', icon: Mail },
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
                    background: active ? 'rgba(56,189,248,0.16)' : '#070b14',
                    border: active ? '1px solid rgba(56,189,248,0.7)' : '1px solid var(--border-subtle)',
                    color: '#fff',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700, fontSize: '0.84rem' }}>
                    <Icon size={14} color={active ? '#38bdf8' : '#94a3b8'} /> {ch.title}
                  </div>
                  <div style={{ fontSize: '0.73rem', color: '#94a3b8', marginTop: 3 }}>{ch.sub}</div>
                </button>
              );
            })}
          </div>
          {channel === 'WHATSAPP_OPENWA' && (
            <div style={{ padding: '0.55rem 0.8rem', borderRadius: 8, background: 'rgba(251,191,36,0.10)', border: '1px solid rgba(251,191,36,0.38)', color: '#fde68a', fontSize: '0.76rem' }}>
              OpenWA is an unofficial WhatsApp connection. Send only to opted-in customers at a safe pace.
            </div>
          )}
        </div>

        {/* Optional Advanced Options (Hidden by default so ordinary staff never see queue/speed controls) */}
        <div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowAdvancedOptions(v => !v)}
            style={{ fontSize: '0.76rem' }}
          >
            {showAdvancedOptions ? 'Hide Advanced Options' : 'Advanced Options (Schedule, Filters & Speed)'}
          </button>
          {showAdvancedOptions && (
            <div style={{ marginTop: '0.6rem', padding: '0.85rem', borderRadius: 10, background: '#070b14', border: '1px solid var(--border-subtle)', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.6rem' }}>
              <select value={purpose} onChange={e => setPurpose(e.target.value as any)}>
                <option value="RELATIONSHIP_URL_SHARE">Share Customer Portal Links</option>
                <option value="PROJECT_UPDATE">Project Update</option>
                <option value="FOLLOWUP">Customer Follow-up</option>
                <option value="GENERAL">General Notice</option>
                <option value="CAMPAIGN">Approved Campaign</option>
              </select>
              <select value={campaignType} onChange={e => setCampaignType(e.target.value as CampaignTypeOpt)} aria-label="Campaign category">
                <option value="PROJECT_UPDATE">Project Update</option>
                <option value="BOOKING_UPDATE">Booking Update</option>
                <option value="CUSTOMER_NOTIFICATION">Customer Update</option>
                <option value="TRANSACTIONAL">Service Update</option>
                <option value="APPROVED_MARKETING">Approved Promotion</option>
              </select>
              {(channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_OPENWA') && (
                <input
                  type="datetime-local"
                  value={scheduledFor}
                  onChange={e => setScheduledFor(e.target.value)}
                  aria-label="Optional send time"
                  title="Leave blank to send right away"
                />
              )}
              {(channel === 'SMS' || channel === 'EMAIL') && (
                <select value={deliveryMode} onChange={e => setDeliveryMode(e.target.value as DeliveryMode)}>
                  <option value="AUTOMATED_PROVIDER">Send Automatically</option>
                  <option value="MANUAL_ASSISTED">Prepare Manual Messages</option>
                </select>
              )}
              <input
                type="text"
                value={targetBookingId}
                onChange={e => setTargetBookingId(e.target.value)}
                placeholder="Booking / Plot Reference (optional)"
              />
              <input
                type="text"
                value={excludedIdsText}
                onChange={e => setExcludedIdsText(e.target.value)}
                placeholder="Skip specific Customer IDs (optional)"
              />
              <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <QuantityStepper
                  label="Group size:"
                  value={batchSize}
                  onChange={setBatchSize}
                  min={25}
                  max={250}
                  step={25}
                  ariaLabel="Campaign group size"
                />
                <QuantityStepper
                  label="Processing speed:"
                  value={concurrency}
                  onChange={setConcurrency}
                  min={1}
                  max={10}
                  step={1}
                  ariaLabel="Message processing speed"
                />
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.75rem', color: '#94a3b8', cursor: 'pointer' }}>
                <input type="checkbox" checked={allowLocalPreview} onChange={e => setAllowLocalPreview(e.target.checked)} />
                Allow local draft link preview
              </label>
            </div>
          )}
        </div>

        {/* STEP 4 — REVIEW & SEND CAMPAIGN */}
        <div style={{ padding: '0.9rem 1rem', borderRadius: 10, background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(56,189,248,0.3)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Step 4 — Review &amp; Send Campaign</strong>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.5rem', fontSize: '0.78rem' }}>
            <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
              <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Campaign Name</div>
              <strong style={{ color: '#fff' }}>{batchName.trim() || 'Untitled Campaign'}</strong>
            </div>
            <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
              <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Selected Customers</div>
              <strong style={{ color: '#34d399' }}>
                {preview ? `${preview.eligibleCount} ready (${preview.excludedCount} skipped)` : preselectedCustomerIds.length > 0 ? `${preselectedCustomerIds.length} selected` : 'Click Preview to count'}
              </strong>
            </div>
            <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
              <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>WhatsApp / Channel</div>
              <strong style={{ color: '#38bdf8' }}>{formatWhatsAppModeLabel(channel)}</strong>
            </div>
          </div>

          {(channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_OPENWA') && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>
              <input type="checkbox" checked={confirmAutomated} onChange={e => setConfirmAutomated(e.target.checked)} />
              I confirm this message is ready to send to these customers and respects opt-out preferences.
            </label>
          )}

          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" disabled={working} onClick={() => void handlePreview()}>
              <Eye size={13} /> Preview Customers &amp; Message
            </button>
            {(channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_OPENWA') && (
              <button type="button" className="btn btn-primary btn-sm" disabled={working || !confirmAutomated} onClick={() => void handleOneClickLaunchCampaign()}>
                <Send size={13} /> Send Campaign
              </button>
            )}
            <button type="button" className={channel === 'WHATSAPP_CLOUD_API' || channel === 'WHATSAPP_OPENWA' ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm'} disabled={working} onClick={() => void handleCreateBatch()}>
              <Users size={13} /> {channel === 'WHATSAPP_MESSENGER' || deliveryMode === 'MANUAL_ASSISTED' ? 'Prepare Manual WhatsApp List' : 'Save as Draft'}
            </button>
          </div>
        </div>

        {/* Distribution Review & Validation Screen */}
        {preview && (
          <div style={{ padding: '0.95rem', borderRadius: 10, background: '#0f172a', border: '1px solid rgba(56,189,248,0.34)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Distribution Review &amp; Recipient Validation</strong>
              <span style={{ fontSize: '0.72rem', color: '#34d399', fontWeight: 700 }}>
                1:1 Customer-to-URL Isolation Verified
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(125px, 1fr))', gap: '0.45rem', fontSize: '0.78rem' }}>
              <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
                <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Total Selected</div>
                <strong style={{ color: '#fff', fontSize: '1rem' }}>{preview.totalRequested}</strong>
              </div>
              <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
                <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Eligible Recipients</div>
                <strong style={{ color: '#34d399', fontSize: '1rem' }}>{preview.eligibleCount}</strong>
              </div>
              <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
                <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Excluded Recipients</div>
                <strong style={{ color: '#fbbf24', fontSize: '1rem' }}>{preview.excludedCount}</strong>
              </div>
              {preview.exclusionSummary && (
                <>
                  <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
                    <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Missing / Invalid Contact</div>
                    <strong style={{ color: '#fca5a5', fontSize: '1rem' }}>
                      {(preview.exclusionSummary.missingContact || 0) + (preview.exclusionSummary.invalidContact || 0)}
                    </strong>
                  </div>
                  <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
                    <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Missing / Opt-Out Consent</div>
                    <strong style={{ color: '#f97316', fontSize: '1rem' }}>{preview.exclusionSummary.missingConsent || 0}</strong>
                  </div>
                  <div style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14' }}>
                    <div style={{ color: '#94a3b8', fontSize: '0.68rem' }}>Revoked / Unavailable Link</div>
                    <strong style={{ color: '#fbbf24', fontSize: '1rem' }}>{preview.exclusionSummary.revokedOrUnavailableSpace || 0}</strong>
                  </div>
                </>
              )}
            </div>

            {preview.publicUrlWarning && (
              <div style={{ fontSize: '0.78rem', color: '#fbbf24', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <AlertTriangle size={14} /> {preview.publicUrlWarning}
              </div>
            )}

            {Array.isArray(preview.duplicateRecipientWarnings) && preview.duplicateRecipientWarnings.length > 0 && (
              <div style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: 'rgba(251,191,36,0.12)', border: '1px solid rgba(251,191,36,0.35)', fontSize: '0.76rem', color: '#fde68a' }}>
                <strong>Duplicate Recipient Contact Warning:</strong>{' '}
                {preview.duplicateRecipientWarnings
                  .map((w: any) => `${w.recipientAddress} is shared by ${w.customerNames.join(' & ')}`)
                  .join(' · ')}
                . Verify carefully so each customer receives only their own private link.
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', maxHeight: 280, overflowY: 'auto' }}>
              {(preview.recipients || []).slice(0, 20).map((r: any) => (
                <div key={r.customerId} style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', fontSize: '0.78rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <strong style={{ color: '#fff' }}>{r.customerName}</strong>
                    <span style={{ color: r.eligible ? '#34d399' : '#fca5a5', fontWeight: 700, fontSize: '0.72rem' }}>
                      {r.eligible ? `Eligible · ${r.displayAddress}` : `Excluded: ${r.exclusionReason}`}
                    </span>
                  </div>
                  {r.eligible && (
                    <>
                      <div style={{ color: '#7dd3fc', fontSize: '0.72rem', marginTop: 2, wordBreak: 'break-all' }}>
                        Unique Personal URL: {r.relationshipSpaceUrl}
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '0.74rem', marginTop: 3, whiteSpace: 'pre-wrap' }}>
                        {r.renderedBody}
                      </div>
                    </>
                  )}
                </div>
              ))}
              {(preview.recipients || []).length > 20 && (
                <div style={{ fontSize: '0.74rem', color: '#94a3b8', textAlign: 'center', padding: '0.25rem' }}>
                  Showing first 20 of {preview.recipients.length} validated recipients. All recipients are persisted when you create the batch.
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      )}

      {/* Active Batch Workspace (Step-by-Step Assisted Sender OR Automated Provider Monitor) */}
      {centerView === 'DISTRIBUTE' && activeBatchDetail && activeMetrics && (
        <div className="card" style={{ padding: '1.15rem 1.25rem', border: '1px solid rgba(56,189,248,0.45)', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.55rem' }}>
            <div>
              <span style={{ fontSize: '0.72rem', color: '#38bdf8', fontWeight: 700, textTransform: 'uppercase' }}>
                {activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' ? 'Bulk Assisted Sending Workspace' : 'Automated Provider Distribution Batch'}
              </span>
              <h4 style={{ margin: '0.2rem 0 0', color: '#fff', fontSize: '1.05rem' }}>{activeBatchDetail.batch.name}</h4>
              <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2 }}>
                Channel: {activeBatchDetail.batch.channel.replace(/_/g, ' ')} · Batch Status: <strong style={{ color: '#fff' }}>{activeBatchDetail.batch.status}</strong>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              {activeBatchDetail.batch.status !== 'COMPLETED' && activeBatchDetail.batch.status !== 'CANCELLED' && (
                <button type="button" className="btn btn-secondary btn-sm" disabled={working} onClick={() => void handlePauseOrResumeBatch(activeBatchDetail.batch)}>
                  {activeBatchDetail.batch.status === 'PAUSED' ? <><Play size={12} /> Resume Batch</> : <><Pause size={12} /> Pause Batch</>}
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={working}
                onClick={async () => {
                  try {
                    const { csv, filename } = await api.exportCommunicationBatchCsv(activeBatchDetail.batch.id);
                    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    URL.revokeObjectURL(url);
                    setNotice(`Exported ${filename} (formula-safe CSV; prepared messages are NOT marked sent).`);
                  } catch (err: any) {
                    setError(err?.message || 'Unable to export CSV.');
                  }
                }}
              >
                Export Safe CSV
              </button>
              {(activeMetrics.failed || 0) > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={working}
                  onClick={async () => {
                    try {
                      const res = await api.retryFailedCommunicationBatch(activeBatchDetail.batch.id);
                      setNotice(`Requeued ${res.requeuedCount} failed recipient(s).`);
                      await openBatch(activeBatchDetail.batch.id);
                    } catch (err: any) {
                      setError(err?.message || 'Unable to retry failed items.');
                    }
                  }}
                >
                  <RefreshCw size={12} /> Retry Failed
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openBatch(activeBatchDetail.batch.id)}>
                <RefreshCw size={12} /> Refresh
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCancelBatch(activeBatchDetail.batch.id)}>
                <XCircle size={12} /> Cancel Pending
              </button>
            </div>
          </div>

          {/* Step 5 — View Results (Clear Plain-Language Summary) */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.45rem', fontSize: '0.76rem' }}>
            {[
              { label: 'Total Customers', val: activeMetrics.totalRecipients, color: '#fff' },
              {
                label: activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' ? 'Confirmed Sent' : 'Successfully Sent',
                val: activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' ? activeMetrics.manuallyConfirmed : activeMetrics.providerAccepted,
                color: '#38bdf8',
              },
              { label: 'Delivered (Confirmed)', val: activeMetrics.delivered, color: '#34d399' },
              { label: 'Message Failed', val: activeMetrics.failed, color: '#f87171' },
              {
                label: 'Waiting',
                val:
                  activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED'
                    ? Math.max(0, activeMetrics.eligible - activeMetrics.manuallyConfirmed - activeMetrics.skipped)
                    : (activeMetrics.queued ?? 0) + (activeMetrics.retrying ?? 0),
                color: '#fbbf24',
              },
              { label: 'Skipped / Opted Out', val: (activeMetrics.excluded || 0) + (activeMetrics.skipped || 0), color: '#94a3b8' },
            ].map(m => (
              <div key={m.label} style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
                <div style={{ fontSize: '0.68rem', color: '#94a3b8' }}>{m.label}</div>
                <strong style={{ fontSize: '1rem', color: m.color }}>{m.val}</strong>
              </div>
            ))}
          </div>
          <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
            Status: <strong style={{ color: '#e2e8f0' }}>{formatDeliveryStatusLabel(activeBatchDetail.batch.status)}</strong> ·{' '}
            {formatWhatsAppModeLabel(activeBatchDetail.batch.channel)}
            {activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED'
              ? ` · Opened in WhatsApp (not sent yet): ${activeMetrics.composerOpened}`
              : ''}
          </div>

          {/* Automated Provider Dispatch Confirmation Controls */}
          {activeBatchDetail.batch.deliveryMode === 'AUTOMATED_PROVIDER' && (
            <div style={{ padding: '0.75rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>
                <input type="checkbox" checked={confirmAutomated} onChange={e => setConfirmAutomated(e.target.checked)} />
                I confirm recipient eligibility, consent rules, and individualized links for official automated sending.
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

          {/* Focused Step-by-Step Assisted Sender Card (WhatsApp Messenger / Manual SMS / Manual Email) */}
          {activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' && (
            <>
              <div style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(251,191,36,0.09)', border: '1px solid rgba(251,191,36,0.3)', fontSize: '0.77rem', color: '#fde68a' }}>
                Assisted sending mode: Opening WhatsApp marks the recipient <strong>Composer Opened (Not Sent)</strong>. Click <strong>Confirm Sent &amp; Next</strong> only after you send the message in WhatsApp.
              </div>

              {activeBatchDetail.batch.status === 'PAUSED' ? (
                <div style={{ padding: '0.9rem', borderRadius: 10, background: 'rgba(148,163,184,0.1)', border: '1px solid rgba(148,163,184,0.3)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                  <div style={{ fontSize: '0.82rem', color: '#e2e8f0' }}>
                    <strong>Batch is Paused.</strong> {remainingAssistedItems.length} eligible recipient(s) remaining. Click Resume Batch to continue without duplicating already processed customers.
                  </div>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void handlePauseOrResumeBatch(activeBatchDetail.batch)}>
                    <Play size={13} /> Resume Assisted Sending
                  </button>
                </div>
              ) : currentAssistedItem ? (
                <div style={{ padding: '0.95rem 1.05rem', borderRadius: 10, background: 'linear-gradient(135deg, rgba(16,185,129,0.10), rgba(56,189,248,0.08))', border: '1px solid rgba(52,211,153,0.4)', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <div>
                      <span style={{ fontSize: '0.7rem', fontWeight: 700, color: '#34d399', textTransform: 'uppercase' }}>
                        Current Recipient ({remainingAssistedItems.length} remaining)
                      </span>
                      <h5 style={{ margin: '0.15rem 0 0', fontSize: '1.02rem', color: '#fff' }}>
                        {currentAssistedItem.customerName}{' '}
                        <span style={{ fontSize: '0.84rem', color: '#7dd3fc', fontWeight: 500 }}>
                          ({currentAssistedItem.recipientAddress})
                        </span>
                      </h5>
                    </div>
                    <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.16rem 0.55rem', borderRadius: 999, color: (STATUS_STYLE[currentAssistedItem.status] || STATUS_STYLE.ELIGIBLE).color, background: (STATUS_STYLE[currentAssistedItem.status] || STATUS_STYLE.ELIGIBLE).bg }}>
                      {(STATUS_STYLE[currentAssistedItem.status] || STATUS_STYLE.ELIGIBLE).label}
                    </span>
                  </div>

                  {currentAssistedItem.relationshipSpaceUrl && (
                    <div style={{ fontSize: '0.74rem', color: '#7dd3fc', wordBreak: 'break-all' }}>
                      Unique Personal URL: <strong>{currentAssistedItem.relationshipSpaceUrl}</strong>
                    </div>
                  )}
                  <div style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', fontSize: '0.78rem', color: '#e2e8f0', whiteSpace: 'pre-wrap' }}>
                    {currentAssistedItem.renderedBody}
                  </div>

                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                    {currentAssistedItem.composerUrl && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleManualAction(currentAssistedItem, 'OPEN_COMPOSER', false)}
                      >
                        <ExternalLink size={13} /> {currentAssistedItem.status === 'MANUAL_COMPOSER_OPENED' ? 'Re-open WhatsApp / Composer' : 'Open WhatsApp / Composer'}
                      </button>
                    )}
                    {activeItems.some((i: any) => i.status === 'ELIGIBLE' && i.composerUrl) && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={working}
                        onClick={() => void handleControlledBatchOpen(5)}
                      >
                        <ExternalLink size={13} /> Open Next 5
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-outline-gold btn-sm"
                      onClick={() => void handleManualAction(currentAssistedItem, 'CONFIRM_SENT', true)}
                    >
                      <CheckCircle2 size={13} /> Confirm Sent &amp; Next
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleManualAction(currentAssistedItem, 'SKIP', true)}
                    >
                      <SkipForward size={13} /> Skip
                    </button>
                    {remainingAssistedItems.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setFocusedItemId(selectNextPendingItem(activeItems, currentAssistedItem.id))}
                      >
                        <ArrowRight size={13} /> Next Recipient
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        try {
                          navigator.clipboard.writeText(currentAssistedItem.renderedBody);
                          setNotice(`Copied personalized message for ${currentAssistedItem.customerName}.`);
                        } catch {}
                      }}
                    >
                      <Copy size={12} /> Copy
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.32)', fontSize: '0.82rem', color: '#6ee7b7' }}>
                  All eligible recipients in this batch have been processed ({activeMetrics.manuallyConfirmed} manually confirmed, {activeMetrics.skipped} skipped, {activeMetrics.excluded} excluded).
                </div>
              )}
            </>
          )}

          {/* Full Recipient-Level List */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: 380, overflowY: 'auto' }}>
            {activeItems.map(item => {
              const st = STATUS_STYLE[item.status] || { label: item.status, color: '#cbd5e1', bg: 'rgba(148,163,184,0.16)' };
              const isFocused = currentAssistedItem?.id === item.id;
              return (
                <div
                  key={item.id}
                  style={{
                    padding: '0.65rem 0.8rem',
                    borderRadius: 8,
                    background: isFocused ? 'rgba(56,189,248,0.09)' : '#0f172a',
                    border: isFocused ? '1px solid rgba(56,189,248,0.45)' : '1px solid var(--border-subtle)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    flexWrap: 'wrap',
                    gap: '0.6rem',
                  }}
                >
                  <div style={{ flex: '1 1 300px', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                      <strong style={{ color: '#fff', fontSize: '0.86rem' }}>{item.customerName}</strong>
                      <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>{item.recipientAddress || 'No contact'}</span>
                      <span style={{ fontSize: '0.69rem', fontWeight: 700, padding: '0.13rem 0.48rem', borderRadius: 999, color: st.color, background: st.bg }}>
                        {st.label}
                      </span>
                    </div>
                    {item.exclusionReason ? (
                      <div style={{ fontSize: '0.74rem', color: '#fca5a5', marginTop: 3 }}>{item.exclusionReason}</div>
                    ) : (
                      <>
                        {item.relationshipSpaceUrl && (
                          <div style={{ fontSize: '0.71rem', color: '#7dd3fc', marginTop: 2, wordBreak: 'break-all' }}>
                            Personal Link: {item.relationshipSpaceUrl}
                          </div>
                        )}
                        {item.errorMessage && (
                          <div style={{ fontSize: '0.72rem', color: '#fca5a5', marginTop: 2 }}>Error: {item.errorMessage}</div>
                        )}
                      </>
                    )}
                  </div>

                  {activeBatchDetail.batch.deliveryMode === 'MANUAL_ASSISTED' &&
                    item.status !== 'EXCLUDED' &&
                    item.status !== 'CANCELLED' &&
                    item.status !== 'MANUALLY_CONFIRMED_SENT' &&
                    item.status !== 'SKIPPED' &&
                    activeBatchDetail.batch.status !== 'PAUSED' && (
                      <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                        {item.composerUrl && (
                          <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleManualAction(item, 'OPEN_COMPOSER', false)}>
                            <ExternalLink size={12} /> Open
                          </button>
                        )}
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleManualAction(item, 'CONFIRM_SENT', true)}>
                          <CheckCircle2 size={12} /> Confirm Sent
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleManualAction(item, 'SKIP', true)}>
                          <SkipForward size={12} /> Skip
                        </button>
                      </div>
                    )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Dedicated Distribution History View (Searchable, Filterable, Resume & Cancel) */}
      {centerView === 'HISTORY' && (
      <div className="card" style={{ padding: '1.1rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h4 style={{ margin: 0, fontSize: '0.98rem', color: '#fff' }}>Distribution History ({filteredBatches.length} of {batches.length})</h4>
            <p style={{ margin: '0.18rem 0 0', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
              Search, filter, inspect recipient-level progress, resume unfinished batches, or cancel pending items.
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <input
            type="text"
            value={historySearch}
            onChange={e => setHistorySearch(e.target.value)}
            placeholder="Search batch name or ID..."
            style={{ flex: '1 1 200px', minWidth: 0 }}
          />
          <select value={historyChannelFilter} onChange={e => setHistoryChannelFilter(e.target.value)}>
            <option value="">All Channels</option>
            <option value="WHATSAPP_MESSENGER">WhatsApp Messenger</option>
            <option value="WHATSAPP_CLOUD_API">WhatsApp Cloud API</option>
            <option value="SMS">SMS</option>
            <option value="EMAIL">Email</option>
          </select>
          <select value={historyStatusFilter} onChange={e => setHistoryStatusFilter(e.target.value)}>
            <option value="">All Statuses</option>
            <option value="READY">Ready</option>
            <option value="IN_PROGRESS">In Progress</option>
            <option value="PAUSED">Paused</option>
            <option value="COMPLETED">Completed</option>
            <option value="CANCELLED">Cancelled</option>
          </select>
        </div>

        {filteredBatches.length === 0 ? (
          <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>No distribution batches match the current filters.</div>
        ) : (
          filteredBatches.map(b => {
            const m = getBatchMetrics(b);
            return (
              <div key={b.id} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{b.name}</strong>
                    <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.12rem 0.45rem', borderRadius: 999, background: b.status === 'COMPLETED' ? 'rgba(16,185,129,0.16)' : b.status === 'PAUSED' ? 'rgba(251,191,36,0.16)' : b.status === 'CANCELLED' ? 'rgba(148,163,184,0.18)' : 'rgba(56,189,248,0.16)', color: b.status === 'COMPLETED' ? '#34d399' : b.status === 'PAUSED' ? '#fbbf24' : b.status === 'CANCELLED' ? '#94a3b8' : '#7dd3fc' }}>
                      {b.status}
                    </span>
                    <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                      {b.createdAt ? new Date(b.createdAt).toLocaleString() : ''}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.73rem', color: '#94a3b8', marginTop: 4 }}>
                    {b.channel.replace(/_/g, ' ')} · Total: {m.totalRecipients} · Eligible: {m.eligible} · Excluded: {m.excluded} · Processed: {m.processed} · Opened: {m.composerOpened} · Confirmed: {m.manuallyConfirmed} · Accepted: {m.providerAccepted} · Delivered: {m.delivered} · Failed: {m.failed} · Skipped: {m.skipped}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      setCenterView('DISTRIBUTE');
                      void openBatch(b.id);
                    }}
                  >
                    Open / Resume
                  </button>
                  {b.status !== 'COMPLETED' && b.status !== 'CANCELLED' && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCancelBatch(b.id)}>
                      Cancel Pending
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
      )}
    </div>
  );
};
