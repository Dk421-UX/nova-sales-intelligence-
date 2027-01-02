import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Image as ImageIcon,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Shield,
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

export type SimpleAudienceChoice =
  | 'ONE_CUSTOMER'
  | 'SELECTED_CUSTOMERS'
  | 'EXISTING_BUYERS'
  | 'REPEAT_BUYERS'
  | 'LONG_TERM_BUYERS'
  | 'IMPORTANT_RELATIONS'
  | 'FOLLOWUPS_DUE'
  | 'NO_INTERACTION'
  | 'CUSTOM_SEGMENT'
  | 'ALL_ELIGIBLE';

export const BUILTIN_DYNAMIC_SEGMENTS: Array<{
  rule: string;
  label: string;
  description: string;
}> = [
  { rule: 'EXISTING_BUYERS', label: 'Existing Buyers', description: 'Customers with at least one active purchase' },
  { rule: 'REPEAT_BUYERS', label: 'Repeat Buyers', description: 'Customers with 2 or more active purchases' },
  { rule: 'LONG_TERM_BUYERS', label: 'Long-Term Buyers', description: 'Customers whose purchase is over 1 year old' },
  { rule: 'IMPORTANT_RELATIONS', label: 'Important Relations', description: 'High-value, verified, or repeat customers' },
  { rule: 'FOLLOWUPS_DUE', label: 'Follow-ups Due', description: 'Customers with follow-ups due today or overdue' },
  { rule: 'NO_INTERACTION', label: 'No Interaction', description: 'Active customers with no recent outreach yet' },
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

interface SimpleDeliveryStatusPayload {
  updateId: string;
  title: string;
  publishedAt: string | null;
  simpleStatus:
    | 'PUBLISHING'
    | 'SENDING'
    | 'DELIVERED_TO_PROVIDER'
    | 'PARTIALLY_DELIVERED'
    | 'COMPLETED'
    | 'COULD_NOT_SEND';
  simpleStatusLabel:
    | 'Publishing'
    | 'Sending'
    | 'Delivered to push provider'
    | 'Partially delivered'
    | 'Completed'
    | 'Could not send';
  simpleStatusDescription: string;
  counts: {
    totalCustomersSelected: number;
    customersEligibleForPush: number;
    successfullyAccepted: number;
    stillSending: number;
    failed: number;
    customersWithoutNotificationsEnabled: number;
  };
  plainLanguageFailures: Array<{ reason: string; hint: string; count: number }>;
  recipientDetails: Array<{
    customerId: string;
    customerName: string;
    statusLabel: string;
    plainReason: string | null;
    updatedAt: string;
  }>;
  canRetryFailed: boolean;
  adminDiagnostics?: {
    updateStatus: string;
    materializationStatus: string;
    materializationCursor: number;
    materializationTotal: number;
    providerAccepted: number;
    displayConfirmed: number;
    clicked: number;
    expired: number;
    retrying: number;
    suppressed: number;
    rawFailureCodes: Array<{ code: string; count: number }>;
    workerStatus: string;
    activeWorkers: number;
    workerDiagnostic: string | null;
  };
}

interface InstantSendUpdateModalProps {
  open: boolean;
  onClose: () => void;
  initialTarget: InstantSendUpdateInitialTarget;
  savedSegments?: Array<{ id: string; name: string; last_member_count?: number }>;
  isAdmin?: boolean;
  onSent?: (result: { updateId: string; recipientsSelected: number }) => void;
}

function resolveInitialAudienceChoice(target: InstantSendUpdateInitialTarget): SimpleAudienceChoice {
  if (target.mode === 'THIS_CUSTOMER') return 'ONE_CUSTOMER';
  if (target.mode === 'SELECTED_CUSTOMERS' && (target.selectedCustomerIds?.length || 0) > 0) {
    return 'SELECTED_CUSTOMERS';
  }
  if (target.mode === 'SEGMENT') {
    if (target.savedSegmentId) return 'CUSTOM_SEGMENT';
    const rule = String(target.dynamicSegmentRule || '').toUpperCase();
    if (
      rule === 'EXISTING_BUYERS' ||
      rule === 'REPEAT_BUYERS' ||
      rule === 'LONG_TERM_BUYERS' ||
      rule === 'IMPORTANT_RELATIONS' ||
      rule === 'FOLLOWUPS_DUE' ||
      rule === 'NO_INTERACTION'
    ) {
      return rule;
    }
    return 'EXISTING_BUYERS';
  }
  return 'ALL_ELIGIBLE';
}

function mapHistoryItemSimpleLabel(item: any): {
  label: string;
  color: string;
  bg: string;
} {
  const mat = String(item.materializationStatus || 'COMPLETED').toUpperCase();
  const fn = item.analytics;
  if (mat === 'QUEUED' || mat === 'MATERIALIZING') {
    return { label: 'Publishing', color: '#7dd3fc', bg: 'rgba(56,189,248,0.16)' };
  }
  if (mat === 'PARTIALLY_COMPLETED') {
    return { label: 'Partially completed', color: '#fdba74', bg: 'rgba(249,115,22,0.18)' };
  }
  if (fn && Number(fn.queued || 0) > 0) {
    return { label: 'Sending', color: '#fcd34d', bg: 'rgba(251,191,36,0.16)' };
  }
  const accepted = Number(fn?.providerAccepted || 0);
  const failed = Number(fn?.failed || 0) + Number(fn?.expired || 0);
  if (failed > 0 && accepted === 0) {
    return { label: 'Could not send', color: '#fca5a5', bg: 'rgba(239,68,68,0.16)' };
  }
  if (failed > 0 && accepted > 0) {
    return { label: 'Partially delivered', color: '#fdba74', bg: 'rgba(249,115,22,0.18)' };
  }
  if (accepted > 0 && Number(fn?.pushDisplayRequestSucceeded || 0) === 0) {
    return { label: 'Delivered to push provider', color: '#6ee7b7', bg: 'rgba(16,185,129,0.16)' };
  }
  return { label: 'Completed', color: '#6ee7b7', bg: 'rgba(16,185,129,0.16)' };
}

function statusPillColors(status: SimpleDeliveryStatusPayload['simpleStatus']): {
  color: string;
  bg: string;
  border: string;
} {
  switch (status) {
    case 'PUBLISHING':
      return { color: '#7dd3fc', bg: 'rgba(56,189,248,0.14)', border: 'rgba(56,189,248,0.36)' };
    case 'SENDING':
      return { color: '#fcd34d', bg: 'rgba(251,191,36,0.14)', border: 'rgba(251,191,36,0.36)' };
    case 'DELIVERED_TO_PROVIDER':
    case 'COMPLETED':
      return { color: '#6ee7b7', bg: 'rgba(16,185,129,0.14)', border: 'rgba(16,185,129,0.36)' };
    case 'PARTIALLY_DELIVERED':
      return { color: '#fdba74', bg: 'rgba(249,115,22,0.16)', border: 'rgba(249,115,22,0.38)' };
    case 'COULD_NOT_SEND':
      return { color: '#fca5a5', bg: 'rgba(239,68,68,0.14)', border: 'rgba(239,68,68,0.38)' };
  }
}

export const PublishCustomerUpdateModal: React.FC<InstantSendUpdateModalProps> = ({
  open,
  onClose,
  initialTarget,
  savedSegments = [],
  isAdmin = false,
  onSent,
}) => {
  const [activeView, setActiveView] = useState<'PUBLISH' | 'RECENT'>(
    initialTarget.openHistoryTab ? 'RECENT' : 'PUBLISH'
  );
  const [audienceChoice, setAudienceChoice] = useState<SimpleAudienceChoice>(() =>
    resolveInitialAudienceChoice(initialTarget)
  );
  const [singleCustomerId, setSingleCustomerId] = useState<string>(initialTarget.customerId || '');
  const [singleCustomerName, setSingleCustomerName] = useState<string>(initialTarget.customerName || '');
  const [customerSearchText, setCustomerSearchText] = useState<string>('');
  const [customerSearchResults, setCustomerSearchResults] = useState<Array<{ id: string; customer_name: string }>>([]);
  const [customerSearching, setCustomerSearching] = useState(false);
  const [savedSegmentId, setSavedSegmentId] = useState<string>(
    initialTarget.savedSegmentId || savedSegments[0]?.id || ''
  );

  // ONLY 5 core inputs: Title, Message, Optional Image, Audience, Publish button
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [showImageLinkInput, setShowImageLinkInput] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);

  const [countLoading, setCountLoading] = useState(false);
  const [recipientPreview, setRecipientPreview] = useState<{
    totalMatched: number;
    pushReadyCount: number;
    withoutActivePushCount: number;
  } | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Simple Result Screen state
  const [publishedResult, setPublishedResult] = useState<{
    updateId: string;
    initialRecipients: number;
    status: SimpleDeliveryStatusPayload | null;
    retrying: boolean;
  } | null>(null);
  const [showDeliveryDetails, setShowDeliveryDetails] = useState(false);
  const [showAdminDiagnostics, setShowAdminDiagnostics] = useState(false);

  // Recent updates state
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentItems, setRecentItems] = useState<any[]>([]);
  const [inspectingHistoryId, setInspectingHistoryId] = useState<string | null>(null);

  const pollTimerRef = useRef<number | null>(null);
  const idempotencyRef = useRef<string>('');

  useEffect(() => {
    if (!open) return;
    setActiveView(initialTarget.openHistoryTab ? 'RECENT' : 'PUBLISH');
    setAudienceChoice(resolveInitialAudienceChoice(initialTarget));
    setSingleCustomerId(initialTarget.customerId || '');
    setSingleCustomerName(initialTarget.customerName || '');
    setCustomerSearchText('');
    setCustomerSearchResults([]);
    setSavedSegmentId(initialTarget.savedSegmentId || savedSegments[0]?.id || '');
    setErrorMsg(null);
    setPublishedResult(null);
    setShowDeliveryDetails(false);
    setShowAdminDiagnostics(false);
    idempotencyRef.current = `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }, [open, initialTarget]);

  const selectedIds = initialTarget.selectedCustomerIds || [];

  const resolvedAudiencePayload = useMemo(() => {
    if (audienceChoice === 'ONE_CUSTOMER') {
      return {
        audienceRule: 'INDIVIDUAL',
        targetCustomerId: singleCustomerId || null,
      };
    }
    if (audienceChoice === 'SELECTED_CUSTOMERS') {
      return {
        audienceRule: 'SELECTED_CUSTOMERS',
        targetCustomerIds: selectedIds,
      };
    }
    if (audienceChoice === 'CUSTOM_SEGMENT') {
      return {
        audienceRule: 'SEGMENT',
        targetSegmentId: savedSegmentId || null,
      };
    }
    return { audienceRule: audienceChoice };
  }, [audienceChoice, singleCustomerId, selectedIds, savedSegmentId]);

  // Search customers when user chooses "One customer" without a pre-selected customer
  useEffect(() => {
    if (!open || activeView !== 'PUBLISH' || audienceChoice !== 'ONE_CUSTOMER') return;
    if (singleCustomerId && !customerSearchText.trim()) return;
    const timer = window.setTimeout(async () => {
      setCustomerSearching(true);
      try {
        const res = await api.listCustomers({
          q: customerSearchText.trim() || undefined,
          limit: 15,
        });
        const list = (res?.customers || []).map((c: any) => ({
          id: String(c.id),
          customer_name: String(c.customer_name || c.name || 'Customer'),
        }));
        setCustomerSearchResults(list);
      } catch {
        setCustomerSearchResults([]);
      } finally {
        setCustomerSearching(false);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [open, activeView, audienceChoice, customerSearchText, singleCustomerId]);

  // Automatically calculate live recipient count whenever audience changes
  useEffect(() => {
    if (!open || activeView !== 'PUBLISH' || publishedResult) return;
    if (audienceChoice === 'ONE_CUSTOMER' && !singleCustomerId) {
      setRecipientPreview({ totalMatched: 0, pushReadyCount: 0, withoutActivePushCount: 0 });
      return;
    }
    if (audienceChoice === 'SELECTED_CUSTOMERS' && selectedIds.length === 0) {
      setRecipientPreview({ totalMatched: 0, pushReadyCount: 0, withoutActivePushCount: 0 });
      return;
    }
    if (audienceChoice === 'CUSTOM_SEGMENT' && !savedSegmentId) {
      setRecipientPreview({ totalMatched: 0, pushReadyCount: 0, withoutActivePushCount: 0 });
      return;
    }

    const timer = window.setTimeout(async () => {
      setCountLoading(true);
      try {
        const res = await api.previewInstantCustomerUpdate({
          title: title.trim() || 'Customer update',
          message: message.trim() || 'Hello {{customer_name}}, you have a new update.',
          channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
          ...resolvedAudiencePayload,
        });
        const pv = res?.preview;
        const total = Number(pv?.totalMatched ?? 0);
        const pushReady = Number(pv?.pushReadyCount ?? pv?.pushEligibleCount ?? 0);
        setRecipientPreview({
          totalMatched: total,
          pushReadyCount: pushReady,
          withoutActivePushCount: Math.max(0, total - pushReady),
        });
      } catch {
        setRecipientPreview(null);
      } finally {
        setCountLoading(false);
      }
    }, 240);
    return () => window.clearTimeout(timer);
  }, [open, activeView, publishedResult, audienceChoice, singleCustomerId, selectedIds.length, savedSegmentId, resolvedAudiencePayload]);

  // Poll plain-language delivery status live after publish
  useEffect(() => {
    if (!open || !publishedResult?.updateId) {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
      return;
    }
    let cancelled = false;
    const fetchStatus = async () => {
      try {
        const res = await api.getInstantUpdateDeliveryStatus(publishedResult.updateId);
        if (!cancelled && res?.deliveryStatus) {
          setPublishedResult(prev => (prev ? { ...prev, status: res.deliveryStatus } : prev));
          // Stop automatic polling once processing reaches a final state
          const st = res.deliveryStatus.simpleStatus;
          if (st !== 'PUBLISHING' && st !== 'SENDING' && pollTimerRef.current) {
            window.clearInterval(pollTimerRef.current);
            pollTimerRef.current = null;
          }
        }
      } catch {
        // Retain latest status cleanly
      }
    };
    void fetchStatus();
    pollTimerRef.current = window.setInterval(fetchStatus, 2000);
    return () => {
      cancelled = true;
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [open, publishedResult?.updateId]);

  const loadRecentUpdates = async () => {
    setRecentLoading(true);
    try {
      const res = await api.listInstantCustomerUpdates(20);
      setRecentItems(res.updates || []);
    } catch {
      setRecentItems([]);
    } finally {
      setRecentLoading(false);
    }
  };

  useEffect(() => {
    if (open && activeView === 'RECENT') {
      void loadRecentUpdates();
    }
  }, [open, activeView]);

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
      setErrorMsg(err?.message || 'Could not upload the image. Please try a smaller PNG, JPG, or WebP file.');
    } finally {
      setUploadingImage(false);
      e.target.value = '';
    }
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !message.trim()) {
      setErrorMsg('Please enter an update title and message.');
      return;
    }
    if (audienceChoice === 'ONE_CUSTOMER' && !singleCustomerId) {
      setErrorMsg('Please choose a customer to send this update to.');
      return;
    }
    if (audienceChoice === 'SELECTED_CUSTOMERS' && selectedIds.length === 0) {
      setErrorMsg('Please select at least one customer first.');
      return;
    }
    if (audienceChoice === 'CUSTOM_SEGMENT' && !savedSegmentId) {
      setErrorMsg('Please select a custom segment.');
      return;
    }

    setPublishing(true);
    setErrorMsg(null);
    try {
      const res = await api.sendInstantCustomerUpdate({
        title: title.trim(),
        message: message.trim(),
        category: 'CUSTOMER_UPDATE',
        imageUrl: imageUrl.trim() || null,
        channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
        idempotencyKey: idempotencyRef.current,
        ...resolvedAudiencePayload,
      });

      setPublishedResult({
        updateId: res.updateId,
        initialRecipients: res.recipientsSelected,
        status: null,
        retrying: false,
      });
      setShowDeliveryDetails(false);
      setShowAdminDiagnostics(false);
      idempotencyRef.current = `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      onSent?.({ updateId: res.updateId, recipientsSelected: res.recipientsSelected });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not publish this update right now. Please try again.');
    } finally {
      setPublishing(false);
    }
  };

  const handleRetryFailed = async () => {
    if (!publishedResult?.updateId) return;
    setErrorMsg(null);
    setPublishedResult(prev => (prev ? { ...prev, retrying: true } : prev));
    try {
      await api.retryFailedBusinessUpdate(publishedResult.updateId);
      const res = await api.getInstantUpdateDeliveryStatus(publishedResult.updateId);
      setPublishedResult(prev =>
        prev ? { ...prev, status: res?.deliveryStatus || prev.status, retrying: false } : prev
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not retry failed notifications right now.');
      setPublishedResult(prev => (prev ? { ...prev, retrying: false } : prev));
    }
  };

  const handleOpenHistoryItem = async (item: any) => {
    setInspectingHistoryId(item.id);
    setErrorMsg(null);
    try {
      const res = await api.getInstantUpdateDeliveryStatus(item.id);
      setPublishedResult({
        updateId: item.id,
        initialRecipients: res?.deliveryStatus?.counts?.totalCustomersSelected ?? 0,
        status: res?.deliveryStatus || null,
        retrying: false,
      });
      setShowDeliveryDetails(true);
      setActiveView('PUBLISH');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not load delivery details for this update.');
    } finally {
      setInspectingHistoryId(null);
    }
  };

  const matchedCount = recipientPreview?.totalMatched ?? (audienceChoice === 'ONE_CUSTOMER' && singleCustomerId ? 1 : audienceChoice === 'SELECTED_CUSTOMERS' ? selectedIds.length : 0);
  const pushReadyCount = recipientPreview?.pushReadyCount ?? 0;
  const withoutPushCount = recipientPreview?.withoutActivePushCount ?? 0;

  const currentStatus = publishedResult?.status;
  const activeSimpleStatus = currentStatus?.simpleStatus || 'PUBLISHING';
  const activeSimpleLabel = currentStatus?.simpleStatusLabel || 'Publishing';
  const activeSimpleDesc =
    currentStatus?.simpleStatusDescription ||
    'Preparing your update for each selected customer and starting notification delivery.';
  const pillStyle = statusPillColors(activeSimpleStatus);
  const resultHeadline =
    activeSimpleStatus === 'PUBLISHING'
      ? 'Publishing update…'
      : activeSimpleStatus === 'SENDING'
        ? 'Sending notifications…'
        : activeSimpleStatus === 'PARTIALLY_DELIVERED'
          ? 'Update available; some notifications need attention'
          : activeSimpleStatus === 'COULD_NOT_SEND'
            ? 'Update available; notifications could not be sent'
            : 'Your update is available to customers';
  const counts = currentStatus?.counts || {
    totalCustomersSelected: publishedResult?.initialRecipients ?? matchedCount,
    customersEligibleForPush: pushReadyCount,
    successfullyAccepted: 0,
    stillSending: publishedResult?.initialRecipients ?? matchedCount,
    failed: 0,
    customersWithoutNotificationsEnabled: withoutPushCount,
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Publish Customer Update"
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
          maxWidth: 640,
          maxHeight: '92vh',
          overflowY: 'auto',
          background: '#0b1220',
          border: '1px solid rgba(56,189,248,0.28)',
          borderRadius: 16,
          boxShadow: '0 24px 64px rgba(0,0,0,0.65)',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {/* Clean Header */}
        <div
          style={{
            padding: '1rem 1.25rem',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                background: 'rgba(56,189,248,0.14)',
                border: '1px solid rgba(56,189,248,0.32)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#38bdf8',
              }}
            >
              <Bell size={17} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 700, color: '#fff' }}>
                Publish Customer Update
              </h3>
              <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                Write your update, choose your customers, and publish in one click.
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
            <button
              type="button"
              className={`btn btn-sm ${activeView === 'RECENT' ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setActiveView(activeView === 'RECENT' ? 'PUBLISH' : 'RECENT')}
              title="View recently published updates"
            >
              <Clock size={13} /> {activeView === 'RECENT' ? 'Back' : 'Recent'}
            </button>
            <button
              type="button"
              aria-label="Close Publish Customer Update"
              className="btn btn-secondary btn-sm"
              onClick={onClose}
              style={{ padding: '0.35rem 0.5rem' }}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div style={{ padding: '1.2rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {errorMsg && (
            <div
              role="alert"
              style={{
                padding: '0.72rem 0.9rem',
                borderRadius: 10,
                background: 'rgba(239,68,68,0.14)',
                border: '1px solid rgba(239,68,68,0.38)',
                color: '#fca5a5',
                fontSize: '0.84rem',
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
              }}
            >
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>{errorMsg}</span>
            </div>
          )}

          {activeView === 'RECENT' ? (
            /* RECENT PUBLISHED UPDATES (PLAIN LANGUAGE ONLY) */
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.84rem', color: '#94a3b8' }}>
                  Recently published customer updates
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void loadRecentUpdates()}
                  disabled={recentLoading}
                >
                  <RefreshCw size={13} /> Refresh
                </button>
              </div>

              {recentLoading ? (
                <div style={{ padding: '1.5rem', textAlign: 'center', color: '#94a3b8', fontSize: '0.86rem' }}>
                  Loading recent updates…
                </div>
              ) : recentItems.length === 0 ? (
                <div
                  style={{
                    padding: '1.5rem',
                    textAlign: 'center',
                    color: '#94a3b8',
                    fontSize: '0.86rem',
                    background: 'rgba(15,23,42,0.5)',
                    borderRadius: 10,
                  }}
                >
                  No customer updates have been published yet.
                </div>
              ) : (
                recentItems.map((item: any) => {
                  const badge = mapHistoryItemSimpleLabel(item);
                  const fn = item.analytics;
                  return (
                    <div
                      key={item.id}
                      style={{
                        padding: '0.85rem 1rem',
                        borderRadius: 10,
                        background: 'rgba(15,23,42,0.58)',
                        border: '1px solid var(--border-subtle)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.5rem',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.6rem', flexWrap: 'wrap' }}>
                        <div>
                          <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.92rem' }}>{item.title}</div>
                          <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: 2 }}>
                            {new Date(item.createdAt).toLocaleString()}
                          </div>
                        </div>
                        <span
                          style={{
                            fontSize: '0.72rem',
                            fontWeight: 700,
                            padding: '0.2rem 0.6rem',
                            borderRadius: 999,
                            background: badge.bg,
                            color: badge.color,
                          }}
                        >
                          {badge.label}
                        </span>
                      </div>
                      {fn && (
                        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', fontSize: '0.77rem', color: '#cbd5e1' }}>
                          <span>Selected: <strong>{fn.audienceMatched}</strong></span>
                          <span>Accepted: <strong style={{ color: '#6ee7b7' }}>{fn.providerAccepted}</strong></span>
                          {Number(fn.queued || 0) > 0 && (
                            <span>Still sending: <strong style={{ color: '#fcd34d' }}>{fn.queued}</strong></span>
                          )}
                          {(Number(fn.failed || 0) + Number(fn.expired || 0)) > 0 && (
                            <span>Failed: <strong style={{ color: '#fca5a5' }}>{Number(fn.failed || 0) + Number(fn.expired || 0)}</strong></span>
                          )}
                        </div>
                      )}
                      <div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={inspectingHistoryId === item.id}
                          onClick={() => void handleOpenHistoryItem(item)}
                        >
                          {inspectingHistoryId === item.id ? 'Loading…' : 'View Delivery Details'}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : publishedResult ? (
            /* SIMPLE RESULT SCREEN (SECTION 7) */
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div
                style={{
                  padding: '1.05rem 1.15rem',
                  borderRadius: 12,
                  background: pillStyle.bg,
                  border: `1px solid ${pillStyle.border}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.45rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                    <CheckCircle2 size={21} color={pillStyle.color} />
                    <h4 style={{ margin: 0, fontSize: '1.04rem', fontWeight: 700, color: '#fff' }}>
                      {resultHeadline}
                    </h4>
                  </div>
                  <span
                    style={{
                      fontSize: '0.76rem',
                      fontWeight: 700,
                      padding: '0.24rem 0.68rem',
                      borderRadius: 999,
                      background: 'rgba(2,6,23,0.45)',
                      border: `1px solid ${pillStyle.border}`,
                      color: pillStyle.color,
                    }}
                  >
                    {activeSimpleLabel}
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: '0.84rem', color: '#e2e8f0', lineHeight: 1.45 }}>
                  {activeSimpleDesc}
                </p>
              </div>

              {/* Exact 6 Clean Metrics */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.65rem' }}>
                {[
                  { label: 'Total customers selected', value: counts.totalCustomersSelected, color: '#ffffff' },
                  { label: 'Customers eligible for push', value: counts.customersEligibleForPush, color: '#38bdf8' },
                  { label: 'Successfully accepted', value: counts.successfullyAccepted, color: '#34d399' },
                  { label: 'Still sending', value: counts.stillSending, color: counts.stillSending > 0 ? '#fbbf24' : '#94a3b8' },
                  { label: 'Failed', value: counts.failed, color: counts.failed > 0 ? '#f87171' : '#94a3b8' },
                  { label: 'Customers without notifications enabled', value: counts.customersWithoutNotificationsEnabled, color: '#cbd5e1' },
                ].map(card => (
                  <div
                    key={card.label}
                    style={{
                      padding: '0.78rem 0.88rem',
                      borderRadius: 10,
                      background: 'rgba(15,23,42,0.65)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div style={{ fontSize: '0.74rem', color: '#94a3b8', lineHeight: 1.3 }}>{card.label}</div>
                    <div style={{ fontSize: '1.3rem', fontWeight: 700, color: card.color, marginTop: '0.2rem' }}>
                      {card.value.toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>

              {/* Plain-Language Failure Explanations */}
              {currentStatus && currentStatus.plainLanguageFailures.length > 0 && (
                <div
                  style={{
                    padding: '0.85rem 0.95rem',
                    borderRadius: 10,
                    background: 'rgba(239,68,68,0.09)',
                    border: '1px solid rgba(239,68,68,0.28)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.5rem',
                  }}
                >
                  <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#fecaca' }}>
                    Why some notifications could not be sent
                  </div>
                  {currentStatus.plainLanguageFailures.map((f, idx) => (
                    <div key={idx} style={{ fontSize: '0.8rem', color: '#e2e8f0', lineHeight: 1.4 }}>
                      <strong>{f.reason}</strong> ({f.count}) — <span style={{ color: '#cbd5e1' }}>{f.hint}</span>
                    </div>
                  ))}
                  {currentStatus.canRetryFailed && (
                    <div style={{ paddingTop: '0.2rem' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={publishedResult.retrying}
                        onClick={() => void handleRetryFailed()}
                      >
                        <RotateCcw size={13} /> {publishedResult.retrying ? 'Retrying…' : 'Try Sending Failed Again'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Optional View Delivery Details Button */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowDeliveryDetails(v => !v)}
                >
                  {showDeliveryDetails ? <ChevronUp size={14} /> : <ChevronDown size={14} />} View Delivery Details
                </button>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      const res = await api.getInstantUpdateDeliveryStatus(publishedResult.updateId).catch(() => null);
                      if (res?.deliveryStatus) {
                        setPublishedResult(prev => (prev ? { ...prev, status: res.deliveryStatus } : prev));
                      }
                    }}
                  >
                    <RefreshCw size={13} /> Refresh
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setPublishedResult(null);
                      setTitle('');
                      setMessage('');
                      setImageUrl('');
                      setShowDeliveryDetails(false);
                    }}
                  >
                    Publish Another
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
                    Done
                  </button>
                </div>
              </div>

              {/* Clean Expandable Delivery Details */}
              {showDeliveryDetails && currentStatus && (
                <div
                  style={{
                    borderRadius: 10,
                    background: 'rgba(15,23,42,0.55)',
                    border: '1px solid var(--border-subtle)',
                    padding: '0.85rem 0.95rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.7rem',
                  }}
                >
                  <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#e2e8f0' }}>
                    Customer Delivery Details ({currentStatus.recipientDetails.length})
                  </div>

                  {currentStatus.recipientDetails.length === 0 ? (
                    <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                      Delivery details will appear here as each customer is processed.
                    </div>
                  ) : (
                    <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                      {currentStatus.recipientDetails.map(rec => (
                        <div
                          key={rec.customerId}
                          style={{
                            padding: '0.52rem 0.7rem',
                            borderRadius: 8,
                            background: 'rgba(2,6,23,0.48)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '0.6rem',
                            flexWrap: 'wrap',
                            fontSize: '0.8rem',
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 600, color: '#f8fafc' }}>{rec.customerName}</div>
                            {rec.plainReason && (
                              <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 1 }}>{rec.plainReason}</div>
                            )}
                          </div>
                          <span style={{ fontSize: '0.73rem', fontWeight: 600, color: '#cbd5e1' }}>
                            {rec.statusLabel}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Administrator-Only Technical Diagnostics */}
                  {isAdmin && currentStatus.adminDiagnostics && (
                    <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: '0.65rem' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setShowAdminDiagnostics(v => !v)}
                        style={{ fontSize: '0.74rem' }}
                      >
                        <Shield size={12} /> {showAdminDiagnostics ? 'Hide' : 'Show'} Administrator Technical View
                      </button>

                      {showAdminDiagnostics && (
                        <div
                          style={{
                            marginTop: '0.6rem',
                            padding: '0.75rem',
                            borderRadius: 8,
                            background: 'rgba(2,6,23,0.72)',
                            border: '1px solid rgba(148,163,184,0.22)',
                            fontSize: '0.75rem',
                            color: '#cbd5e1',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '0.35rem',
                          }}
                        >
                          <div>Update ID: <code>{currentStatus.updateId}</code></div>
                          <div>
                            Processing State: <strong>{currentStatus.adminDiagnostics.materializationStatus}</strong> (
                            {currentStatus.adminDiagnostics.materializationCursor}/
                            {currentStatus.adminDiagnostics.materializationTotal})
                          </div>
                          <div>
                            Service Status: <strong>{currentStatus.adminDiagnostics.workerStatus}</strong> (Active processes:{' '}
                            {currentStatus.adminDiagnostics.activeWorkers})
                          </div>
                          <div>
                            Telemetry: Provider Accepted {currentStatus.adminDiagnostics.providerAccepted} · Display Confirmed{' '}
                            {currentStatus.adminDiagnostics.displayConfirmed} · Clicked {currentStatus.adminDiagnostics.clicked} · Expired{' '}
                            {currentStatus.adminDiagnostics.expired}
                          </div>
                          {currentStatus.adminDiagnostics.workerDiagnostic && (
                            <div style={{ color: '#fcd34d' }}>{currentStatus.adminDiagnostics.workerDiagnostic}</div>
                          )}
                          {currentStatus.adminDiagnostics.rawFailureCodes.length > 0 && (
                            <div>
                              Provider Codes:{' '}
                              {currentStatus.adminDiagnostics.rawFailureCodes
                                .map(fc => `${fc.code} (${fc.count})`)
                                .join(', ')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            /* ONE SIMPLE PUBLISH SCREEN (SECTION 1 & 2): ONLY 5 ELEMENTS */
            <form onSubmit={handlePublish} style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
              {/* 1. Update title */}
              <div>
                <label
                  htmlFor="publish-update-title"
                  style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0', marginBottom: '0.3rem' }}
                >
                  Update title
                </label>
                <input
                  id="publish-update-title"
                  type="text"
                  required
                  maxLength={200}
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder="Write a clear headline for your customers"
                />
              </div>

              {/* 2. Update message */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.3rem', flexWrap: 'wrap', gap: '0.4rem' }}>
                  <label
                    htmlFor="publish-update-message"
                    style={{ fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0' }}
                  >
                    Update message
                  </label>
                  <button
                    type="button"
                    onClick={() => setMessage(prev => (prev ? `${prev} {{customer_name}}` : 'Hello {{customer_name}}, '))}
                    style={{
                      fontSize: '0.72rem',
                      padding: '0.16rem 0.5rem',
                      borderRadius: 6,
                      background: 'rgba(56,189,248,0.12)',
                      border: '1px solid rgba(56,189,248,0.3)',
                      color: '#7dd3fc',
                      cursor: 'pointer',
                    }}
                  >
                    + Personalize with customer name
                  </button>
                </div>
                <textarea
                  id="publish-update-message"
                  required
                  rows={4}
                  maxLength={4000}
                  value={message}
                  onChange={e => setMessage(e.target.value)}
                  placeholder="Share your news, offer, appointment update, or announcement..."
                  style={{ resize: 'vertical' }}
                />
              </div>

              {/* 3. Optional image */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <span style={{ fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                    <ImageIcon size={14} color="#38bdf8" /> Optional image
                  </span>
                  <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center' }}>
                    <label
                      className="btn btn-secondary btn-sm"
                      style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <Upload size={13} /> {uploadingImage ? 'Uploading…' : 'Upload Photo'}
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        hidden
                        onChange={handleImageFileChange}
                        disabled={uploadingImage}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setShowImageLinkInput(v => !v)}
                    >
                      {showImageLinkInput ? 'Hide Link' : 'Paste Image Link'}
                    </button>
                  </div>
                </div>

                {showImageLinkInput && (
                  <input
                    type="url"
                    aria-label="Optional image URL"
                    value={imageUrl}
                    onChange={e => setImageUrl(e.target.value)}
                    placeholder="https://example.com/your-image.jpg"
                  />
                )}

                {imageUrl.trim() && (
                  <div style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', border: '1px solid var(--border-subtle)' }}>
                    <img
                      src={imageUrl.trim()}
                      alt="Attached update image"
                      style={{ width: '100%', maxHeight: 160, objectFit: 'cover', display: 'block' }}
                    />
                    <button
                      type="button"
                      aria-label="Remove image"
                      onClick={() => setImageUrl('')}
                      style={{
                        position: 'absolute',
                        top: 8,
                        right: 8,
                        background: 'rgba(2,6,23,0.82)',
                        color: '#fff',
                        border: '1px solid rgba(255,255,255,0.2)',
                        borderRadius: 999,
                        width: 26,
                        height: 26,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                      }}
                    >
                      <X size={13} />
                    </button>
                  </div>
                )}
              </div>

              {/* 4. Select audience (with automatic recipient count) */}
              <div
                style={{
                  padding: '0.9rem 1rem',
                  borderRadius: 12,
                  background: 'rgba(15,23,42,0.58)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.65rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <label
                    htmlFor="publish-update-audience"
                    style={{ fontSize: '0.82rem', fontWeight: 600, color: '#e2e8f0', display: 'inline-flex', alignItems: 'center', gap: '0.38rem' }}
                  >
                    <Users size={14} color="#38bdf8" /> Select audience
                  </label>
                  <span
                    style={{
                      fontSize: '0.78rem',
                      fontWeight: 700,
                      padding: '0.22rem 0.65rem',
                      borderRadius: 999,
                      background: 'rgba(56,189,248,0.16)',
                      color: '#7dd3fc',
                    }}
                  >
                    {countLoading
                      ? 'Counting customers…'
                      : `${matchedCount.toLocaleString()} customer${matchedCount === 1 ? '' : 's'}`}
                  </span>
                </div>

                <select
                  id="publish-update-audience"
                  aria-label="Select audience"
                  value={audienceChoice}
                  onChange={e => setAudienceChoice(e.target.value as SimpleAudienceChoice)}
                >
                  <option value="ONE_CUSTOMER">
                    One customer{singleCustomerName ? ` (${singleCustomerName})` : ''}
                  </option>
                  {selectedIds.length > 0 && (
                    <option value="SELECTED_CUSTOMERS">
                      Selected customers ({selectedIds.length.toLocaleString()})
                    </option>
                  )}
                  <option value="EXISTING_BUYERS">Existing Buyers</option>
                  <option value="REPEAT_BUYERS">Repeat Buyers</option>
                  <option value="LONG_TERM_BUYERS">Long-Term Buyers</option>
                  <option value="IMPORTANT_RELATIONS">Important Relations</option>
                  <option value="FOLLOWUPS_DUE">Follow-ups Due</option>
                  <option value="NO_INTERACTION">No Interaction</option>
                  <option value="CUSTOM_SEGMENT">
                    Custom Segment{savedSegments.length > 0 ? ` (${savedSegments.length})` : ''}
                  </option>
                  <option value="ALL_ELIGIBLE">All eligible customers</option>
                </select>

                {/* Inline Customer Picker when "One customer" is chosen */}
                {audienceChoice === 'ONE_CUSTOMER' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                    {singleCustomerId && singleCustomerName && !customerSearchText.trim() ? (
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '0.5rem 0.7rem',
                          borderRadius: 8,
                          background: 'rgba(56,189,248,0.10)',
                          border: '1px solid rgba(56,189,248,0.28)',
                          fontSize: '0.82rem',
                          color: '#e2e8f0',
                        }}
                      >
                        <span>
                          Sending to: <strong>{singleCustomerName}</strong>
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setSingleCustomerId('');
                            setSingleCustomerName('');
                          }}
                          style={{ padding: '0.18rem 0.5rem', fontSize: '0.72rem' }}
                        >
                          Change
                        </button>
                      </div>
                    ) : (
                      <>
                        <div style={{ position: 'relative' }}>
                          <Search
                            size={14}
                            style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: '#94a3b8' }}
                          />
                          <input
                            type="text"
                            aria-label="Find a customer"
                            value={customerSearchText}
                            onChange={e => setCustomerSearchText(e.target.value)}
                            placeholder="Search customer by name…"
                            style={{ paddingLeft: '2.1rem' }}
                          />
                        </div>
                        <div style={{ maxHeight: 130, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                          {customerSearching ? (
                            <div style={{ fontSize: '0.76rem', color: '#94a3b8', padding: '0.35rem' }}>Searching…</div>
                          ) : customerSearchResults.length === 0 ? (
                            <div style={{ fontSize: '0.76rem', color: '#94a3b8', padding: '0.35rem' }}>No matching customers found.</div>
                          ) : (
                            customerSearchResults.map(c => (
                              <button
                                key={c.id}
                                type="button"
                                onClick={() => {
                                  setSingleCustomerId(c.id);
                                  setSingleCustomerName(c.customer_name);
                                  setCustomerSearchText('');
                                }}
                                style={{
                                  textAlign: 'left',
                                  padding: '0.42rem 0.65rem',
                                  borderRadius: 7,
                                  background: singleCustomerId === c.id ? 'rgba(56,189,248,0.2)' : 'rgba(2,6,23,0.45)',
                                  border: '1px solid var(--border-subtle)',
                                  color: '#f8fafc',
                                  fontSize: '0.82rem',
                                  cursor: 'pointer',
                                }}
                              >
                                {c.customer_name}
                              </button>
                            ))
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* Inline Custom Segment Picker */}
                {audienceChoice === 'CUSTOM_SEGMENT' && (
                  savedSegments.length > 0 ? (
                    <select
                      aria-label="Choose custom segment"
                      value={savedSegmentId}
                      onChange={e => setSavedSegmentId(e.target.value)}
                    >
                      {savedSegments.map(seg => (
                        <option key={seg.id} value={seg.id}>
                          {seg.name}
                          {typeof seg.last_member_count === 'number' ? ` (${seg.last_member_count})` : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                      No custom segments created yet. Choose one of the customer groups above instead.
                    </div>
                  )
                )}

                {!countLoading && matchedCount > 0 && (
                  <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                    {pushReadyCount.toLocaleString()} with browser notifications enabled
                    {withoutPushCount > 0
                      ? ` · ${withoutPushCount.toLocaleString()} will receive it inside their personal Relationship Space`
                      : ''}
                  </div>
                )}
              </div>

              {/* 5. Primary Publish button */}
              <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '0.6rem', paddingTop: '0.2rem' }}>
                <button type="button" className="btn btn-secondary" onClick={onClose}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={publishing || matchedCount === 0 || !title.trim() || !message.trim()}
                  style={{
                    fontWeight: 700,
                    letterSpacing: '0.03em',
                    padding: '0.6rem 1.35rem',
                  }}
                >
                  <Send size={15} /> {publishing ? 'Publishing…' : 'PUBLISH UPDATE'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};

// Backward-compatible export preserving all existing CRM imports
export const InstantSendUpdateModal = PublishCustomerUpdateModal;
