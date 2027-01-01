import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  Image as ImageIcon,
  RefreshCw,
  RotateCcw,
  Send,
  Smartphone,
  Sparkles,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';

export type InstantAudienceMode =
  | 'THIS_CUSTOMER'
  | 'SELECTED_CUSTOMERS'
  | 'SEGMENT'
  | 'ALL_ELIGIBLE';

export const BUILTIN_DYNAMIC_SEGMENTS: Array<{
  rule: string;
  label: string;
  description: string;
}> = [
  { rule: 'EXISTING_BUYERS', label: 'Existing Buyers', description: 'Customers with at least one active recorded purchase' },
  { rule: 'REPEAT_BUYERS', label: 'Repeat Buyers', description: 'Customers with 2 or more active purchases' },
  { rule: 'LONG_TERM_BUYERS', label: 'Long-Term Buyers', description: 'Customers whose recorded purchase is over 1 year old' },
  { rule: 'IMPORTANT_RELATIONS', label: 'Important Relations', description: 'High-value, verified, or repeat buyer relationships' },
  { rule: 'FOLLOWUPS_DUE', label: 'Follow-ups Due', description: 'Customers with overdue or due-today follow-ups' },
  { rule: 'NO_INTERACTION', label: 'No Interaction', description: 'Active customers with no recorded activity or outreach yet' },
];

export interface InstantSendUpdateInitialTarget {
  mode: InstantAudienceMode;
  customerId?: string | null;
  customerName?: string | null;
  selectedCustomerIds?: string[];
  dynamicSegmentRule?: string | null;
  savedSegmentId?: string | null;
  segmentLabel?: string | null;
  openHistoryTab?: boolean;
}

interface InstantSendUpdateModalProps {
  open: boolean;
  onClose: () => void;
  initialTarget: InstantSendUpdateInitialTarget;
  savedSegments?: Array<{ id: string; name: string; last_member_count?: number }>;
  onSent?: (result: { updateId: string; recipientsSelected: number }) => void;
}

export const InstantSendUpdateModal: React.FC<InstantSendUpdateModalProps> = ({
  open,
  onClose,
  initialTarget,
  savedSegments = [],
  onSent,
}) => {
  const [activeView, setActiveView] = useState<'COMPOSE' | 'HISTORY'>(
    initialTarget.openHistoryTab ? 'HISTORY' : 'COMPOSE'
  );
  const [audienceMode, setAudienceMode] = useState<InstantAudienceMode>(initialTarget.mode);
  const [dynamicRule, setDynamicRule] = useState<string>(initialTarget.dynamicSegmentRule || 'EXISTING_BUYERS');
  const [savedSegmentId, setSavedSegmentId] = useState<string>(initialTarget.savedSegmentId || '');
  const [segmentChoiceType, setSegmentChoiceType] = useState<'BUILTIN' | 'CUSTOM'>(
    initialTarget.savedSegmentId ? 'CUSTOM' : 'BUILTIN'
  );

  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [uploadingImage, setUploadingImage] = useState(false);
  const [destinationMode, setDestinationMode] = useState<'RELATIONSHIP_SPACE' | 'CUSTOM_URL'>('RELATIONSHIP_SPACE');
  const [customDestination, setCustomDestination] = useState('');
  const [deliveryMethod, setDeliveryMethod] = useState<'PUSH_AND_SPACE' | 'SPACE_ONLY' | 'PUSH_SPACE_EMAIL'>('PUSH_AND_SPACE');
  const [priority, setPriority] = useState<'NORMAL' | 'URGENT'>('NORMAL');

  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<any | null>(null);
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [activeDelivery, setActiveDelivery] = useState<{
    updateId: string;
    recipientsSelected: number;
    materializationStatus: string;
    analytics: any | null;
    retrying: boolean;
  } | null>(null);

  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyItems, setHistoryItems] = useState<any[]>([]);
  const [retryingHistoryId, setRetryingHistoryId] = useState<string | null>(null);

  const pollTimerRef = useRef<number | null>(null);
  const idempotencyRef = useRef<string>('');

  // Reset state whenever modal opens with new initialTarget
  useEffect(() => {
    if (!open) return;
    setActiveView(initialTarget.openHistoryTab ? 'HISTORY' : 'COMPOSE');
    setAudienceMode(initialTarget.mode);
    if (initialTarget.savedSegmentId) {
      setSegmentChoiceType('CUSTOM');
      setSavedSegmentId(initialTarget.savedSegmentId);
    } else {
      setSegmentChoiceType('BUILTIN');
      setDynamicRule(initialTarget.dynamicSegmentRule || 'EXISTING_BUYERS');
      setSavedSegmentId(savedSegments[0]?.id || '');
    }
    setErrorMsg(null);
    setActiveDelivery(null);
    idempotencyRef.current = `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }, [open, initialTarget]);

  const resolvedAudiencePayload = useMemo(() => {
    if (audienceMode === 'THIS_CUSTOMER' && initialTarget.customerId) {
      return { audienceRule: 'INDIVIDUAL', targetCustomerId: initialTarget.customerId };
    }
    if (audienceMode === 'SELECTED_CUSTOMERS') {
      return {
        audienceRule: 'SELECTED_CUSTOMERS',
        targetCustomerIds: initialTarget.selectedCustomerIds || [],
      };
    }
    if (audienceMode === 'SEGMENT') {
      if (segmentChoiceType === 'CUSTOM' && savedSegmentId) {
        return { audienceRule: 'SEGMENT', targetSegmentId: savedSegmentId };
      }
      return { audienceRule: dynamicRule || 'EXISTING_BUYERS' };
    }
    return { audienceRule: 'ALL_ELIGIBLE' };
  }, [audienceMode, initialTarget.customerId, initialTarget.selectedCustomerIds, segmentChoiceType, savedSegmentId, dynamicRule]);

  const resolvedChannels = useMemo(() => {
    if (deliveryMethod === 'SPACE_ONLY') return ['PERSONAL_SPACE'];
    if (deliveryMethod === 'PUSH_SPACE_EMAIL') return ['PERSONAL_SPACE', 'WEB_PUSH', 'EMAIL'];
    return ['PERSONAL_SPACE', 'WEB_PUSH'];
  }, [deliveryMethod]);

  // Live recipient count & preview debounce
  useEffect(() => {
    if (!open || activeView !== 'COMPOSE') return;
    const timer = window.setTimeout(async () => {
      setPreviewLoading(true);
      try {
        const res = await api.previewInstantCustomerUpdate({
          title: title.trim() || 'Important update from your team',
          message: message.trim() || 'Hello {{customer_name}}, open your personal Relationship Space to view your latest update.',
          imageUrl: imageUrl.trim() || null,
          destinationUrl: destinationMode === 'CUSTOM_URL' && customDestination.trim() ? customDestination.trim() : null,
          channels: resolvedChannels,
          ...resolvedAudiencePayload,
        });
        setPreviewData(res.preview || null);
      } catch {
        setPreviewData(null);
      } finally {
        setPreviewLoading(false);
      }
    }, 260);
    return () => window.clearTimeout(timer);
  }, [open, activeView, resolvedAudiencePayload, resolvedChannels, title, message, imageUrl, destinationMode, customDestination]);

  // Load recent instant updates history
  const loadHistory = async () => {
    setHistoryLoading(true);
    try {
      const res = await api.listInstantCustomerUpdates(20);
      setHistoryItems(res.updates || []);
    } catch {
      setHistoryItems([]);
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (open && activeView === 'HISTORY') {
      void loadHistory();
    }
  }, [open, activeView]);

  // Poll live delivery progress after sending
  useEffect(() => {
    if (!open || !activeDelivery?.updateId) {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
      return;
    }
    const fetchProgress = async () => {
      try {
        const res = await api.getBusinessUpdateAnalytics(activeDelivery.updateId);
        if (res?.analytics) {
          setActiveDelivery(prev => (prev ? { ...prev, analytics: res.analytics } : prev));
        }
      } catch {
        // Keep last snapshot cleanly
      }
    };
    void fetchProgress();
    pollTimerRef.current = window.setInterval(fetchProgress, 2500);
    return () => {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    };
  }, [open, activeDelivery?.updateId]);

  if (!open) return null;

  const handleImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingImage(true);
    setErrorMsg(null);
    try {
      const res = await api.uploadBusinessUpdateNotificationImage(file);
      if (res?.imageUrl) setImageUrl(res.imageUrl);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to upload notification image.');
    } finally {
      setUploadingImage(false);
      e.target.value = '';
    }
  };

  const handleSendNow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !message.trim()) {
      setErrorMsg('Please enter both a message title and message body.');
      return;
    }
    if (audienceMode === 'SELECTED_CUSTOMERS' && (!initialTarget.selectedCustomerIds || initialTarget.selectedCustomerIds.length === 0)) {
      setErrorMsg('No customers are currently selected.');
      return;
    }
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await api.sendInstantCustomerUpdate({
        title: title.trim(),
        message: message.trim(),
        category: 'CUSTOMER_UPDATE',
        priority,
        imageUrl: imageUrl.trim() || null,
        destinationUrl: destinationMode === 'CUSTOM_URL' && customDestination.trim() ? customDestination.trim() : null,
        channels: resolvedChannels,
        idempotencyKey: idempotencyRef.current,
        ...resolvedAudiencePayload,
      });
      setActiveDelivery({
        updateId: res.updateId,
        recipientsSelected: res.recipientsSelected,
        materializationStatus: res.materializationStatus,
        analytics: null,
        retrying: false,
      });
      // Generate fresh idempotency key for any subsequent new message
      idempotencyRef.current = `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      onSent?.({ updateId: res.updateId, recipientsSelected: res.recipientsSelected });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to send customer update.');
    } finally {
      setSending(false);
    }
  };

  const handleRetryFailed = async (updateId: string, fromHistory = false) => {
    setErrorMsg(null);
    if (fromHistory) setRetryingHistoryId(updateId);
    else setActiveDelivery(prev => (prev ? { ...prev, retrying: true } : prev));
    try {
      await api.retryFailedBusinessUpdate(updateId);
      if (fromHistory) {
        await loadHistory();
      } else {
        const res = await api.getBusinessUpdateAnalytics(updateId);
        setActiveDelivery(prev => (prev ? { ...prev, analytics: res.analytics || prev.analytics, retrying: false } : prev));
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to retry failed deliveries.');
      if (!fromHistory) setActiveDelivery(prev => (prev ? { ...prev, retrying: false } : prev));
    } finally {
      if (fromHistory) setRetryingHistoryId(null);
    }
  };

  const samplePreview = previewData?.samplePreviews?.[0];
  const matchedCount = Number(previewData?.totalMatched ?? (audienceMode === 'THIS_CUSTOMER' ? 1 : initialTarget.selectedCustomerIds?.length || 0));
  const pushReadyCount = Number(previewData?.pushReadyCount ?? previewData?.channelBreakdown?.WEB_PUSH?.eligible ?? 0);
  const withoutPushCount = Math.max(0, matchedCount - pushReadyCount);
  const funnel = activeDelivery?.analytics?.funnel;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Send Customer Update"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(2,6,23,0.78)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '0.75rem',
      }}
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 740,
          maxHeight: '92vh',
          overflowY: 'auto',
          background: '#0b1220',
          border: '1px solid rgba(56,189,248,0.3)',
          borderRadius: 14,
          boxShadow: '0 24px 64px rgba(0,0,0,0.65)',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '1rem 1.2rem',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem',
            flexWrap: 'wrap',
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: '#38bdf8', fontSize: '0.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              <Bell size={13} /> Instant Customer Update
            </div>
            <h3 style={{ margin: '0.15rem 0 0', fontSize: '1.08rem', color: '#fff' }}>
              Send Update Directly — No Campaign Setup Required
            </h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <button
              type="button"
              className={`btn btn-sm ${activeView === 'COMPOSE' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setActiveView('COMPOSE')}
            >
              <Send size={13} /> Compose
            </button>
            <button
              type="button"
              className={`btn btn-sm ${activeView === 'HISTORY' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setActiveView('HISTORY')}
            >
              <Clock size={13} /> Recent Sent
            </button>
            <button
              type="button"
              aria-label="Close Send Update modal"
              className="btn btn-secondary btn-sm"
              onClick={onClose}
              style={{ padding: '0.35rem 0.5rem' }}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div style={{ padding: '1.1rem 1.2rem', display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
          {errorMsg && (
            <div role="alert" style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.38)', color: '#fca5a5', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>{errorMsg}</span>
            </div>
          )}

          {activeView === 'HISTORY' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.84rem', color: '#94a3b8' }}>
                  Lightweight operational update log with honest delivery counts.
                </span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadHistory()} disabled={historyLoading}>
                  <RefreshCw size={13} /> Refresh
                </button>
              </div>

              {historyLoading ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: '#94a3b8', fontSize: '0.85rem' }}>Loading recent sent updates…</div>
              ) : historyItems.length === 0 ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: '#94a3b8', fontSize: '0.85rem', background: 'rgba(15,23,42,0.45)', borderRadius: 10 }}>
                  No instant updates sent yet.
                </div>
              ) : (
                historyItems.map((item: any) => {
                  const fn = item.analytics;
                  return (
                    <div key={item.id} style={{ padding: '0.85rem 1rem', borderRadius: 10, background: 'rgba(15,23,42,0.6)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.6rem', flexWrap: 'wrap' }}>
                        <div>
                          <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.92rem' }}>{item.title}</div>
                          <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: 2 }}>
                            Audience: {String(item.audienceRule || '').replace(/_/g, ' ')} · {new Date(item.createdAt).toLocaleString()}
                          </div>
                        </div>
                        <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.18rem 0.55rem', borderRadius: 999, background: 'rgba(56,189,248,0.16)', color: '#7dd3fc' }}>
                          {item.materializationStatus || item.status}
                        </span>
                      </div>
                      {fn && (
                        <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap', fontSize: '0.75rem', color: '#cbd5e1' }}>
                          <span>Selected: <strong>{fn.audienceMatched}</strong></span>
                          <span>Queued: <strong>{fn.queued}</strong></span>
                          <span>Provider Accepted: <strong style={{ color: '#34d399' }}>{fn.providerAccepted}</strong></span>
                          <span>Failed: <strong style={{ color: fn.failed > 0 ? '#f87171' : '#94a3b8' }}>{fn.failed}</strong></span>
                          <span>Retrying: <strong>{fn.retrying}</strong></span>
                          <span>No Push Sub: <strong>{fn.withoutActivePush ?? 0}</strong></span>
                          {fn.pushDisplayRequestSucceeded > 0 && (
                            <span>Displayed: <strong style={{ color: '#38bdf8' }}>{fn.pushDisplayRequestSucceeded}</strong></span>
                          )}
                        </div>
                      )}
                      {fn && fn.failed > 0 && (
                        <div>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={retryingHistoryId === item.id}
                            onClick={() => void handleRetryFailed(item.id, true)}
                          >
                            <RotateCcw size={12} /> {retryingHistoryId === item.id ? 'Retrying…' : 'Retry Failed Deliveries'}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          ) : activeDelivery ? (
            /* DELIVERY PROGRESS & RESULTS PANEL */
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div style={{ padding: '0.95rem 1.05rem', borderRadius: 10, background: 'rgba(16,185,129,0.10)', border: '1px solid rgba(16,185,129,0.38)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <CheckCircle2 size={20} color="#34d399" />
                  <div>
                    <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.95rem' }}>
                      Update Queued &amp; Processing Asynchronously
                    </div>
                    <div style={{ fontSize: '0.78rem', color: '#a7f3d0' }}>
                      Delivery ID: <code>{activeDelivery.updateId}</code> · Each recipient receives their own private Relationship Space link.
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    const res = await api.getBusinessUpdateAnalytics(activeDelivery.updateId).catch(() => null);
                    if (res?.analytics) setActiveDelivery(prev => (prev ? { ...prev, analytics: res.analytics } : prev));
                  }}
                >
                  <RefreshCw size={13} /> Refresh Status
                </button>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.55rem' }}>
                {[
                  { label: 'Recipients Selected', value: funnel?.audienceMatched ?? activeDelivery.recipientsSelected, color: '#fff' },
                  { label: 'Eligible Recipients', value: funnel?.eligibleCustomers ?? activeDelivery.recipientsSelected, color: '#38bdf8' },
                  { label: 'Queued', value: funnel?.queued ?? 0, color: '#fbbf24' },
                  { label: 'Accepted by Push Provider', value: funnel?.providerAccepted ?? 0, color: '#34d399' },
                  { label: 'Failed', value: funnel?.failed ?? 0, color: (funnel?.failed || 0) > 0 ? '#f87171' : '#94a3b8' },
                  { label: 'Retrying', value: funnel?.retrying ?? 0, color: '#a78bfa' },
                  { label: 'Without Active Push', value: funnel?.withoutActivePush ?? 0, color: '#94a3b8' },
                ].map(m => (
                  <div key={m.label} style={{ padding: '0.65rem 0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.65)', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>{m.label}</div>
                    <div style={{ fontSize: '1.15rem', fontWeight: 700, color: m.color, marginTop: 2 }}>{m.value}</div>
                  </div>
                ))}
              </div>

              {funnel && (funnel.pushDisplayRequestSucceeded > 0 || funnel.notificationClicked > 0) && (
                <div style={{ fontSize: '0.78rem', color: '#7dd3fc', padding: '0.55rem 0.75rem', borderRadius: 8, background: 'rgba(56,189,248,0.10)', border: '1px solid rgba(56,189,248,0.28)' }}>
                  Verified device telemetry: <strong>{funnel.pushDisplayRequestSucceeded}</strong> display receipt(s), <strong>{funnel.notificationClicked}</strong> notification click(s).
                </div>
              )}

              <p style={{ margin: 0, fontSize: '0.74rem', color: '#94a3b8' }}>
                Note: “Accepted by Push Provider” means the browser push service accepted the encrypted notification. Device display is only counted when the customer&apos;s service worker reports display confirmation. Customers without active push subscriptions still receive the update inside their personal Relationship Space.
              </p>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.55rem', paddingTop: '0.35rem' }}>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  {(funnel?.failed || 0) > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={activeDelivery.retrying}
                      onClick={() => void handleRetryFailed(activeDelivery.updateId)}
                    >
                      <RotateCcw size={13} /> {activeDelivery.retrying ? 'Retrying…' : 'Retry Failed Deliveries'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setActiveDelivery(null);
                      setTitle('');
                      setMessage('');
                    }}
                  >
                    Send Another Update
                  </button>
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
                  Done
                </button>
              </div>
            </div>
          ) : (
            /* MINIMAL COMPOSE FORM */
            <form onSubmit={handleSendNow} style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              {/* Audience Selector */}
              <div style={{ padding: '0.85rem 0.95rem', borderRadius: 10, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <span style={{ fontSize: '0.8rem', fontWeight: 700, color: '#e2e8f0', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                    <Users size={14} color="#38bdf8" /> Recipients
                  </span>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, padding: '0.2rem 0.6rem', borderRadius: 999, background: 'rgba(56,189,248,0.16)', color: '#7dd3fc' }}>
                    {previewLoading ? 'Calculating…' : `${matchedCount.toLocaleString()} recipient(s)`}
                    {!previewLoading && deliveryMethod !== 'SPACE_ONLY' && (
                      <> · {pushReadyCount.toLocaleString()} push-ready · {withoutPushCount.toLocaleString()} without push</>
                    )}
                  </span>
                </div>

                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  {initialTarget.customerId && (
                    <button
                      type="button"
                      className={`btn btn-sm ${audienceMode === 'THIS_CUSTOMER' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setAudienceMode('THIS_CUSTOMER')}
                    >
                      This Customer ({initialTarget.customerName || 'Selected'})
                    </button>
                  )}
                  {(initialTarget.selectedCustomerIds?.length || 0) > 0 && (
                    <button
                      type="button"
                      className={`btn btn-sm ${audienceMode === 'SELECTED_CUSTOMERS' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setAudienceMode('SELECTED_CUSTOMERS')}
                    >
                      Selected Customers ({initialTarget.selectedCustomerIds!.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className={`btn btn-sm ${audienceMode === 'SEGMENT' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setAudienceMode('SEGMENT')}
                  >
                    Customer Segment
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${audienceMode === 'ALL_ELIGIBLE' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setAudienceMode('ALL_ELIGIBLE')}
                  >
                    All Eligible Customers
                  </button>
                </div>

                {audienceMode === 'SEGMENT' && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.55rem' }}>
                    <select
                      aria-label="Segment category"
                      value={segmentChoiceType}
                      onChange={e => setSegmentChoiceType(e.target.value as 'BUILTIN' | 'CUSTOM')}
                    >
                      <option value="BUILTIN">Smart Customer Segment</option>
                      {savedSegments.length > 0 && <option value="CUSTOM">Custom Saved Segment ({savedSegments.length})</option>}
                    </select>

                    {segmentChoiceType === 'BUILTIN' ? (
                      <select
                        aria-label="Choose customer segment"
                        value={dynamicRule}
                        onChange={e => setDynamicRule(e.target.value)}
                      >
                        {BUILTIN_DYNAMIC_SEGMENTS.map(seg => (
                          <option key={seg.rule} value={seg.rule}>
                            {seg.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <select
                        aria-label="Choose custom segment"
                        value={savedSegmentId}
                        onChange={e => setSavedSegmentId(e.target.value)}
                      >
                        {savedSegments.map(seg => (
                          <option key={seg.id} value={seg.id}>
                            {seg.name} {typeof seg.last_member_count === 'number' ? `(${seg.last_member_count})` : ''}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </div>

              {/* Message Title & Body */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#cbd5e1', marginBottom: '0.25rem' }}>
                    Message Title *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={200}
                    value={title}
                    onChange={e => setTitle(e.target.value)}
                    placeholder="e.g., Important update for {{customer_name}}"
                  />
                </div>
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem', flexWrap: 'wrap', gap: '0.35rem' }}>
                    <label style={{ fontSize: '0.78rem', fontWeight: 600, color: '#cbd5e1' }}>
                      Message *
                    </label>
                    <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                      {['{{customer_name}}', '{{company_name}}', '{{relationship_url}}'].map(tok => (
                        <button
                          key={tok}
                          type="button"
                          onClick={() => setMessage(prev => (prev ? `${prev} ${tok}` : tok))}
                          style={{
                            fontSize: '0.68rem',
                            padding: '0.14rem 0.45rem',
                            borderRadius: 6,
                            background: 'rgba(56,189,248,0.14)',
                            border: '1px solid rgba(56,189,248,0.32)',
                            color: '#7dd3fc',
                            cursor: 'pointer',
                          }}
                        >
                          + {tok}
                        </button>
                      ))}
                    </div>
                  </div>
                  <textarea
                    required
                    rows={3}
                    maxLength={4000}
                    value={message}
                    onChange={e => setMessage(e.target.value)}
                    placeholder="Write a clear, helpful update for your customers..."
                    style={{ resize: 'vertical' }}
                  />
                </div>
              </div>

              {/* Optional Image, Destination & Delivery Method */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.65rem' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#cbd5e1', marginBottom: '0.25rem' }}>
                    Delivery Method
                  </label>
                  <select
                    aria-label="Delivery method"
                    value={deliveryMethod}
                    onChange={e => setDeliveryMethod(e.target.value as any)}
                  >
                    <option value="PUSH_AND_SPACE">Browser Push + Personal Space (Recommended)</option>
                    <option value="SPACE_ONLY">Personal Relationship Space Only</option>
                    <option value="PUSH_SPACE_EMAIL">Browser Push + Personal Space + Email</option>
                  </select>
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#cbd5e1', marginBottom: '0.25rem' }}>
                    Notification Destination
                  </label>
                  <select
                    aria-label="Notification destination"
                    value={destinationMode}
                    onChange={e => setDestinationMode(e.target.value as any)}
                  >
                    <option value="RELATIONSHIP_SPACE">Each Customer&apos;s Personal Space (Private URL)</option>
                    <option value="CUSTOM_URL">Custom Public Link</option>
                  </select>
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#cbd5e1', marginBottom: '0.25rem' }}>
                    Priority
                  </label>
                  <select aria-label="Notification priority" value={priority} onChange={e => setPriority(e.target.value as any)}>
                    <option value="NORMAL">Standard (Respects Quiet Hours)</option>
                    <option value="URGENT">Urgent (Immediate Operational Alert)</option>
                  </select>
                </div>
              </div>

              {destinationMode === 'CUSTOM_URL' && (
                <div>
                  <input
                    type="url"
                    value={customDestination}
                    onChange={e => setCustomDestination(e.target.value)}
                    placeholder="https://example.com/your-update-page"
                  />
                </div>
              )}

              {/* Optional Image */}
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 220px', position: 'relative' }}>
                  <ImageIcon size={14} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }} />
                  <input
                    type="text"
                    value={imageUrl}
                    onChange={e => setImageUrl(e.target.value)}
                    placeholder="Optional image URL (public HTTPS) or upload..."
                    style={{ paddingLeft: '2.1rem' }}
                  />
                </div>
                <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                  <Upload size={13} /> {uploadingImage ? 'Uploading…' : 'Upload Image'}
                  <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={handleImageFileChange} disabled={uploadingImage} />
                </label>
              </div>

              {/* Lightweight Notification Preview */}
              <div style={{ padding: '0.8rem 0.95rem', borderRadius: 10, background: 'rgba(2,6,23,0.75)', border: '1px solid rgba(148,163,184,0.25)' }}>
                <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#94a3b8', marginBottom: '0.45rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <Smartphone size={13} color="#38bdf8" /> Notification Preview {samplePreview?.customerName ? `(${samplePreview.customerName})` : ''}
                </div>
                <div style={{ padding: '0.75rem 0.85rem', borderRadius: 10, background: '#111c33', border: '1px solid rgba(56,189,248,0.22)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.7rem', color: '#94a3b8' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontWeight: 600, color: '#cbd5e1' }}>
                      <Sparkles size={11} color="#38bdf8" /> {previewData?.companyName || 'Your Company'}
                    </span>
                    <span>now</span>
                  </div>
                  <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.88rem', marginTop: '0.25rem' }}>
                    {samplePreview?.renderedTitle || title.trim() || 'Your update title appears here'}
                  </div>
                  <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: '0.2rem', whiteSpace: 'pre-wrap' }}>
                    {samplePreview?.renderedBody || message.trim() || 'Your personalized customer message appears here.'}
                  </div>
                  {imageUrl.trim() && (
                    <img
                      src={imageUrl.trim()}
                      alt="Notification preview"
                      style={{ marginTop: '0.5rem', width: '100%', maxHeight: 140, objectFit: 'cover', borderRadius: 8 }}
                    />
                  )}
                </div>
              </div>

              {/* Submit Actions */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', paddingTop: '0.25rem' }}>
                <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                  Sends asynchronously via durable outbox workers. Each customer gets their own private link.
                </span>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={sending || matchedCount === 0 || !title.trim() || !message.trim()}
                  >
                    <Send size={14} /> {sending ? 'Sending…' : `Send Update Now (${matchedCount.toLocaleString()})`}
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
