import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Bell,
  Building2,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  FileText,
  Link2,
  Mail,
  MapPin,
  Megaphone,
  MessageCircle,
  MessageSquarePlus,
  MoreHorizontal,
  Phone,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import { Project } from '../../types/models.ts';
import { api } from '../../services/api.ts';
import { CustomerSpace2ManagerPanel, WorkerAndPushPipelineBadge } from './CustomerSpace2ManagerPanel.tsx';
import {
  buildWhatsAppClickToChatUrl,
  hasRelationshipUrlInMessage,
  insertRelationshipUrlIntoMessage,
  normalizePhoneForWhatsApp,
} from '../../utils/whatsappHelper.ts';

function humanizeCompleteness(score: number): string {
  if (score >= 95) return 'All key customer details are available';
  if (score >= 75) return 'Most customer details are available';
  if (score >= 45) return 'Some customer details are missing';
  return 'Basic details recorded — more information needed';
}

function humanizeTrustStatus(raw?: string | null): string {
  const s = String(raw || '').toUpperCase();
  if (s === 'VERIFIED') return 'Verified information';
  if (s === 'SOURCE_BACKED') return 'Information from company records';
  if (s === 'CONFLICTING') return 'Conflicting details need review';
  return 'Not yet verified';
}

function humanizeActivityState(raw?: string | null): string {
  const s = String(raw || '').toUpperCase();
  if (s === 'NO_RECORDED_INTERACTION' || s === 'INSUFFICIENT_DATA') return 'No previous conversations recorded';
  if (s === 'ACTIVE_RECENT') return 'Recently active';
  if (s === 'INACTIVE_OVERDUE' || s === 'DORMANT') return 'No recent conversation';
  return s ? s.toLowerCase().replace(/_/g, ' ') : 'No previous conversations recorded';
}

function humanizeVerificationLabel(raw?: string | null): string {
  const s = String(raw || '').toUpperCase();
  if (s === 'VERIFIED') return 'Verified';
  if (s === 'SOURCE_BACKED') return 'From company records';
  if (s === 'CONFLICTING') return 'Needs review';
  return 'Not yet verified';
}

function humanizeCohortLabel(raw?: string | null): string {
  const s = String(raw || '').trim();
  if (!s || /INSUFFICIENT_DATA|NO_RECORDED_PURCHASES/i.test(s)) return 'No purchases recorded yet';
  return s.replace(/_/g, ' ');
}

function initialsOf(name?: string | null): string {
  const parts = String(name || 'C').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'C';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

const COMM_STATUS_STYLE: Record<string, { label: string; color: string; bg: string }> = {
  MANUAL_COMPOSER_OPENED: { label: 'WhatsApp Composer Opened (Not Sent)', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  MANUALLY_CONFIRMED_SENT: { label: 'Employee Confirmed Sent', color: '#34d399', bg: 'rgba(16,185,129,0.16)' },
  PROVIDER_ACCEPTED: { label: 'Provider Accepted', color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  SENT: { label: 'Provider Accepted', color: '#38bdf8', bg: 'rgba(56,189,248,0.16)' },
  DELIVERED: { label: 'Delivered', color: '#34d399', bg: 'rgba(16,185,129,0.22)' },
  READ: { label: 'Read', color: '#22c55e', bg: 'rgba(34,197,94,0.22)' },
  SKIPPED: { label: 'Skipped', color: '#94a3b8', bg: 'rgba(148,163,184,0.18)' },
  SUPPRESSED: { label: 'Suppressed', color: '#f97316', bg: 'rgba(249,115,22,0.16)' },
  FAILED: { label: 'Failed', color: '#f87171', bg: 'rgba(248,113,113,0.16)' },
  EXCLUDED: { label: 'Excluded', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
  CANCELLED: { label: 'Cancelled', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
  QUEUED: { label: 'Queued', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  ELIGIBLE: { label: 'Ready', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
};

const SPACE_EVENT_LABELS: Record<string, string> = {
  SPACE_CREATED: 'Personal Relationship Space created',
  TOKEN_ROTATED: 'Personal Relationship link rotated',
  SPACE_REVOKED: 'Relationship Space access revoked',
  TOKEN_REVOKED: 'Relationship Space access revoked',
  LINK_SHARED: 'Personal Relationship link shared',
  SPACE_ACCESSED: 'Customer opened their personal space',
  SHORT_LINK_ISSUED: "Customer's personal link was prepared for sharing",
};

function formatHumanDateTime(iso?: string | null): string {
  if (!iso) return 'Unknown date';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) +
    ' · ' +
    d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

type TimelineFilterKey = 'ALL' | 'UPDATES' | 'PURCHASES' | 'FOLLOWUPS' | 'COMMUNICATIONS' | 'SPACE';

export interface Customer360PanelProps {
  selectedProfile: any;
  profileLoading?: boolean;
  hasPrevCustomer?: boolean;
  hasNextCustomer?: boolean;
  customerPositionLabel?: string;
  onNavigatePrevCustomer?: () => void;
  onNavigateNextCustomer?: () => void;
  projects: Project[];
  propertiesEnabled: boolean;
  noticeMsg: string | null;
  profileTab: 'OVERVIEW' | 'DOCUMENTS' | 'PROJECTS' | 'QR' | 'FOLLOWUPS' | 'COMMUNICATIONS' | 'SPACE' | 'TIMELINE';
  setProfileTab: (tab: 'OVERVIEW' | 'DOCUMENTS' | 'PROJECTS' | 'QR' | 'FOLLOWUPS' | 'COMMUNICATIONS' | 'SPACE' | 'TIMELINE') => void;
  moreMenuOpen: boolean;
  setMoreMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  personalSpace: {
    customerId?: string;
    status: string;
    shortRelationshipPath: string | null;
    shareUrl: string | null;
    localPreviewUrl?: string | null;
    effectiveUrl?: string | null;
    urlMode?: 'PUBLIC_HTTPS' | 'LOCAL_DEVELOPMENT' | 'UNCONFIGURED';
    publicOriginStatus?: string;
    externalShareSafe?: boolean;
    diagnosticCode?: string | null;
    shareWarning: string | null;
    lastAccessedAt: string | null;
    lastSharedAt: string | null;
    loading: boolean;
  } | null;
  commHistory: any[];
  commHistoryLoading: boolean;
  waComposer: any | null;
  setWaComposer: React.Dispatch<React.SetStateAction<any | null>>;
  waManualItemId: string | null;
  showSendUpdate: boolean;
  setShowSendUpdate: React.Dispatch<React.SetStateAction<boolean>>;
  updCategory: 'CUSTOMER_UPDATE' | 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'APPOINTMENT_REMINDER';
  setUpdCategory: (v: 'CUSTOMER_UPDATE' | 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'APPOINTMENT_REMINDER') => void;
  updTitle: string;
  setUpdTitle: (v: string) => void;
  updMessage: string;
  setUpdMessage: (v: string) => void;
  updImageUrl?: string;
  setUpdImageUrl?: (v: string) => void;
  updImageUploading?: boolean;
  onUploadUpdateImage?: (file: File) => void;
  updSending: boolean;
  updPublishFeedback?: {
    customerId: string;
    status: 'IDLE' | 'PUBLISHING' | 'PUBLISHED' | 'FAILED';
    message: string | null;
    code?: string | null;
    correlationId?: string | null;
    retryable?: boolean;
    updateId?: string | null;
    notificationId?: string | null;
    deliveryState?: string | null;
    webPushQueued?: number;
    fallbackReason?: string | null;
  } | null;
  onResetIndividualUpdateFeedback?: () => void;
  showLogInteraction: boolean;
  setShowLogInteraction: React.Dispatch<React.SetStateAction<boolean>>;
  interactionType: string;
  setInteractionType: (v: string) => void;
  interactionTitle: string;
  setInteractionTitle: (v: string) => void;
  showScheduleFollowup: boolean;
  setShowScheduleFollowup: React.Dispatch<React.SetStateAction<boolean>>;
  quickFupTitle: string;
  setQuickFupTitle: (v: string) => void;
  quickFupDueAt: string;
  setQuickFupDueAt: (v: string) => void;
  quickFupNotes: string;
  setQuickFupNotes: (v: string) => void;
  isEditingCustomer: boolean;
  setIsEditingCustomer: React.Dispatch<React.SetStateAction<boolean>>;
  editName: string;
  setEditName: (v: string) => void;
  editCity: string;
  setEditCity: (v: string) => void;
  editAddress: string;
  setEditAddress: (v: string) => void;
  editNotes: string;
  setEditNotes: (v: string) => void;
  showAddContactForm: boolean;
  setShowAddContactForm: React.Dispatch<React.SetStateAction<boolean>>;
  contactType: 'PHONE' | 'ALTERNATE_PHONE' | 'EMAIL' | 'ALTERNATE_EMAIL';
  setContactType: (v: 'PHONE' | 'ALTERNATE_PHONE' | 'EMAIL' | 'ALTERNATE_EMAIL') => void;
  contactValue: string;
  setContactValue: (v: string) => void;
  editingContactId: string | null;
  setEditingContactId: (v: string | null) => void;
  editingContactValue: string;
  setEditingContactValue: (v: string) => void;
  editingContactVer: 'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED';
  setEditingContactVer: (v: 'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED') => void;
  showEditPrefsForm: boolean;
  setShowEditPrefsForm: React.Dispatch<React.SetStateAction<boolean>>;
  prefCities: string;
  setPrefCities: (v: string) => void;
  prefBudgetMax: string;
  setPrefBudgetMax: (v: string) => void;
  prefAreaMin: string;
  setPrefAreaMin: (v: string) => void;
  prefFacing: string;
  setPrefFacing: (v: string) => void;
  prefNotes: string;
  setPrefNotes: (v: string) => void;
  showRecordPurchaseForm: boolean;
  setShowRecordPurchaseForm: React.Dispatch<React.SetStateAction<boolean>>;
  purchProjectId: string;
  setPurchProjectId: (v: string) => void;
  purchAmount: string;
  setPurchAmount: (v: string) => void;
  purchDate: string;
  setPurchDate: (v: string) => void;
  purchRef: string;
  setPurchRef: (v: string) => void;
  idType: 'EXTERNAL_CODE' | 'ALTERNATE_NAME';
  setIdType: (v: 'EXTERNAL_CODE' | 'ALTERNATE_NAME') => void;
  idValue: string;
  setIdValue: (v: string) => void;
  idSystem: string;
  setIdSystem: (v: string) => void;
  deleteModal: {
    open: boolean;
    loading: boolean;
    impact: any | null;
    confirmName: string;
    reason: string;
    permanent: boolean;
    submitting: boolean;
    error: string | null;
  };
  setDeleteModal: React.Dispatch<React.SetStateAction<any>>;
  onClose: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onAskAi?: (prompt: string, context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }) => void;
  onFindMatchingProperties?: (customerId: string) => void;
  onOpenCampaigns?: () => void;
  onOpenCommunicationCenter?: (
    customerIds: string[],
    channel?: 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'SMS' | 'EMAIL'
  ) => void;
  onOpenPrimaryWhatsApp: () => void;
  onOpenTrackedWhatsApp: (customerId: string, customerName: string, rawPhone: string, message: string, urlForMessage: string | null) => Promise<void>;
  onConfirmManualWhatsAppSent: () => Promise<void>;
  onIssueShortLink: (customerId: string, rotateIfExists?: boolean) => Promise<any>;
  onLoadPersonalSpace: (customerId: string, rotateIfExists?: boolean) => Promise<void>;
  onRevokePersonalSpace: () => Promise<void>;
  onLogUrlCopied: (customerId: string) => Promise<void>;
  onRefreshCommHistory: (customerId: string) => Promise<void>;
  onSendIndividualUpdate: (e: React.FormEvent) => Promise<void>;
  onLogQuickInteraction: (e: React.FormEvent) => Promise<void>;
  onScheduleQuickFollowup: (e: React.FormEvent) => Promise<void>;
  onCompleteInlineFollowup: (followupId: string) => Promise<void>;
  onSaveCustomerEdit: (e: React.FormEvent) => Promise<void>;
  onToggleArchiveCustomer: () => Promise<void>;
  onOpenDeleteModal: () => Promise<void>;
  onConfirmDeleteCustomer: (e: React.FormEvent) => Promise<void>;
  onRestoreDeletedCustomer: () => Promise<void>;
  onAddContact: (e: React.FormEvent) => Promise<void>;
  onSaveContactEdit: (contactId: string) => Promise<void>;
  onRecordPurchase: (e: React.FormEvent) => Promise<void>;
  onEditPurchase?: (purchase: any) => void;
  onDeletePurchase?: (purchase: any) => Promise<void>;
  onClearCustomerPurchases?: (customerId: string, customerName: string) => Promise<void>;
  onOpenInstantUpdate?: (customerId: string, customerName: string) => void;
  onSavePreferences: (e: React.FormEvent) => Promise<void>;
  onAddIdentifier: (e: React.FormEvent) => Promise<void>;
}

export const Customer360Panel = React.memo<Customer360PanelProps>(props => {
  const {
    selectedProfile,
    projects,
    propertiesEnabled,
    noticeMsg,
    profileTab,
    setProfileTab,
    moreMenuOpen,
    setMoreMenuOpen,
    personalSpace,
    commHistory,
    commHistoryLoading,
    waComposer,
    setWaComposer,
    waManualItemId,
    showSendUpdate,
    setShowSendUpdate,
    updCategory,
    setUpdCategory,
    updTitle,
    setUpdTitle,
    updMessage,
    setUpdMessage,
    updImageUrl = '',
    setUpdImageUrl,
    updImageUploading = false,
    onUploadUpdateImage,
    updSending,
    updPublishFeedback,
    onResetIndividualUpdateFeedback,
    showLogInteraction,
    setShowLogInteraction,
    interactionType,
    setInteractionType,
    interactionTitle,
    setInteractionTitle,
    showScheduleFollowup,
    setShowScheduleFollowup,
    quickFupTitle,
    setQuickFupTitle,
    quickFupDueAt,
    setQuickFupDueAt,
    quickFupNotes,
    setQuickFupNotes,
    isEditingCustomer,
    setIsEditingCustomer,
    editName,
    setEditName,
    editCity,
    setEditCity,
    editAddress,
    setEditAddress,
    editNotes,
    setEditNotes,
    showAddContactForm,
    setShowAddContactForm,
    contactType,
    setContactType,
    contactValue,
    setContactValue,
    editingContactId,
    setEditingContactId,
    editingContactValue,
    setEditingContactValue,
    editingContactVer,
    setEditingContactVer,
    showEditPrefsForm,
    setShowEditPrefsForm,
    prefCities,
    setPrefCities,
    prefBudgetMax,
    setPrefBudgetMax,
    prefAreaMin,
    setPrefAreaMin,
    prefFacing,
    setPrefFacing,
    prefNotes,
    setPrefNotes,
    showRecordPurchaseForm,
    setShowRecordPurchaseForm,
    purchProjectId,
    setPurchProjectId,
    purchAmount,
    setPurchAmount,
    purchDate,
    setPurchDate,
    purchRef,
    setPurchRef,
    idType,
    setIdType,
    idValue,
    setIdValue,
    idSystem,
    setIdSystem,
    deleteModal,
    setDeleteModal,
  } = props;

  const customer = selectedProfile.customer;
  const isDeleted = String(customer.customer_status || '').toUpperCase() === 'DELETED' || Boolean(customer.deleted_at);
  const isArchived = String(customer.customer_status || '').toUpperCase() === 'ARCHIVED';

  const primaryPhone = useMemo(() => {
    const p = (selectedProfile.contacts || []).find((ct: any) => !String(ct.contact_type || '').toUpperCase().includes('EMAIL'));
    return p ? String(p.normalized_value || p.raw_value) : null;
  }, [selectedProfile.contacts]);

  const primaryEmail = useMemo(() => {
    const e = (selectedProfile.contacts || []).find((ct: any) => String(ct.contact_type || '').toUpperCase().includes('EMAIL'));
    return e ? String(e.normalized_value || e.raw_value) : null;
  }, [selectedProfile.contacts]);

  const lastInteractionDate = useMemo(() => {
    const candidate =
      customer.last_interaction_at ||
      selectedProfile.activities?.[0]?.occurred_at ||
      commHistory?.[0]?.timestamp ||
      null;
    return candidate ? new Date(candidate).toLocaleDateString() : 'None recorded';
  }, [customer.last_interaction_at, selectedProfile.activities, commHistory]);

  const openFollowupsCount = useMemo(
    () => (selectedProfile.followups || []).filter((f: any) => ['OPEN', 'PENDING'].includes(String(f.status || '').toUpperCase())).length,
    [selectedProfile.followups]
  );

  const consentForChannel = (isEmail: boolean): { status: string; label: string; color: string } => {
    const list = selectedProfile.consents || [];
    const match = list.find((c: any) => {
      const ch = String(c.channel_type || '').toUpperCase();
      return isEmail ? ch.includes('EMAIL') : ch.includes('WHATSAPP') || ch.includes('SMS');
    });
    const st = String(match?.consent_status || '').toUpperCase();
    if (st === 'OPTED_IN') return { status: 'OPTED_IN', label: 'Consent: Opted In', color: '#34d399' };
    if (st === 'OPTED_OUT' || st === 'SUPPRESSED') return { status: st, label: 'Consent: Opted Out', color: '#f87171' };
    return { status: 'UNCONFIRMED', label: 'Marketing Consent Missing', color: '#fbbf24' };
  };

  const [timelineFilter, setTimelineFilter] = useState<TimelineFilterKey>('ALL');
  const [timelineLimit, setTimelineLimit] = useState<number>(15);
  const [updPreviewOpen, setUpdPreviewOpen] = useState<boolean>(false);
  const [pushDiagnostics, setPushDiagnostics] = useState<any | null>(null);

  useEffect(() => {
    setPushDiagnostics(null);
    if (profileTab !== 'SPACE' || !customer?.id) return;
    let cancelled = false;
    api
      .getCustomerNotificationDiagnostics(customer.id)
      .then(res => {
        if (!cancelled) setPushDiagnostics(res?.diagnostics || null);
      })
      .catch(() => {
        if (!cancelled) setPushDiagnostics(null);
      });
    return () => {
      cancelled = true;
    };
  }, [profileTab, customer?.id]);

  // Portal-based collision-aware More Actions dropdown (prevents clipping on all viewports)
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; maxHeight: number }>({ top: 0, left: 0, maxHeight: 380 });

  useEffect(() => {
    if (!moreMenuOpen) return;
    const updatePosition = () => {
      const btn = moreBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const menuW = Math.min(248, window.innerWidth - 24);
      const estimatedH = 340;
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
      const top = openUpward
        ? Math.max(12, rect.top - Math.min(estimatedH, spaceAbove) - 6)
        : Math.min(window.innerHeight - 120, rect.bottom + 6);
      const maxHeight = Math.max(180, openUpward ? spaceAbove - 8 : spaceBelow - 8);
      const desiredLeft = rect.right - menuW;
      const left = Math.max(12, Math.min(desiredLeft, window.innerWidth - menuW - 12));
      setMenuPos({ top, left, maxHeight });
    };
    updatePosition();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMoreMenuOpen(false);
        moreBtnRef.current?.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = Array.from(moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') || []);
        if (items.length === 0) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        const nextIdx = e.key === 'ArrowDown' ? (curIdx + 1) % items.length : (curIdx - 1 + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (moreBtnRef.current?.contains(target) || moreMenuRef.current?.contains(target)) return;
      setMoreMenuOpen(false);
    };
    const handleDismiss = () => setMoreMenuOpen(false);

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', handleDismiss, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', handleDismiss, true);
    };
  }, [moreMenuOpen, setMoreMenuOpen]);

  const actorNames: Record<string, string> = selectedProfile.actorDisplayNames || {};
  const formatActorName = (actorId?: string | null, actorType?: string | null): string | null => {
    if (actorId && actorNames[actorId]) return actorNames[actorId];
    if (actorType && String(actorType).toUpperCase() === 'CUSTOMER') return customer.customer_name || 'Customer';
    if (actorId && !/^[0-9a-f-]{32,}$/i.test(actorId) && actorId !== 'system' && actorId !== 'staff') return actorId;
    return null;
  };

  // Clean business-focused chronological timeline:
  // - Excludes repetitive technical lookup events (kept in internal audit logs)
  // - Uses natural business descriptions & resolved employee attribution
  // - Groups related distribution steps per batch while preserving delivery/failure distinctions
  const chronologicalTimeline = useMemo(() => {
    type TimelineEntry = {
      id: string;
      title: string;
      subtitle: string;
      category: TimelineFilterKey;
      categoryLabel: string;
      badge?: { label: string; color: string; bg: string };
      steps?: Array<{ label: string; timestamp: string }>;
      timestamp: string;
    };

    const items: TimelineEntry[] = [];
    const seen = new Set<string>();

    if (customer.created_at) {
      items.push({
        id: `created_${customer.id}`,
        title: 'Customer profile created',
        subtitle: `Status: ${customer.customer_status || 'ACTIVE'}`,
        category: 'UPDATES',
        categoryLabel: 'Customer Updates',
        timestamp: String(customer.created_at),
      });
    }

    const humanizeBusinessEvent = (ev: any): { title: string; category: TimelineFilterKey; categoryLabel: string } | null => {
      const rawTitle = String(ev.title || '');
      const mod = String(ev.sourceModule || '').toUpperCase();
      const rawType = String(ev.eventType || ev.activityType || '').toUpperCase();

      // Suppress internal technical/API noise from business timeline
      if (
        /permanent relationship link resolved|token lookup|api_read|short_link_issued/i.test(rawTitle) ||
        ['TOKEN_LOOKUP', 'API_READ', 'COMM_QUEUED'].includes(rawType)
      ) {
        return null;
      }
      // Manual/batch communication states are represented cleanly from commHistory below to avoid duplicates
      if (['MANUAL_COMPOSER_OPENED', 'MANUALLY_CONFIRMED_SENT', 'COMM_RECIPIENT_SKIPPED', 'COMM_SUPPRESSED'].includes(rawType)) {
        return null;
      }

      if (rawType === 'PUSH_SUBSCRIBED' || /enabled browser notifications/i.test(rawTitle)) {
        return { title: 'Customer enabled notifications for future updates', category: 'SPACE', categoryLabel: 'Relationship Space' };
      }
      if (rawType === 'RELATIONSHIP_URL_COPIED') {
        return { title: "Customer's personal link copied for sharing", category: 'SPACE', categoryLabel: 'Relationship Space' };
      }
      if (mod.includes('PURCHASE') || rawType.includes('PURCHASE')) {
        return { title: rawTitle || 'Purchase recorded', category: 'PURCHASES', categoryLabel: 'Purchases' };
      }
      if (mod.includes('FOLLOWUP') || rawType.includes('FOLLOWUP')) {
        return { title: rawTitle || 'Follow-up activity', category: 'FOLLOWUPS', categoryLabel: 'Follow-ups' };
      }
      if (mod.includes('COMM') || mod.includes('CAMPAIGN') || mod.includes('CONNECT')) {
        return { title: rawTitle || 'Customer communication', category: 'COMMUNICATIONS', categoryLabel: 'Communications' };
      }
      return { title: rawTitle || 'Customer profile updated', category: 'UPDATES', categoryLabel: 'Customer Updates' };
    };

    for (const ev of selectedProfile.relationshipTimeline?.events || []) {
      const key = `rt_${ev.eventId}`;
      if (seen.has(key)) continue;
      const mapped = humanizeBusinessEvent(ev);
      if (!mapped) continue;
      seen.add(key);
      const actor = formatActorName(ev.performedBy || ev.actorId, ev.actorType);
      const summaryPart = ev.summary && ev.summary !== ev.sourceModule ? String(ev.summary) : '';
      items.push({
        id: key,
        title: mapped.title,
        subtitle: [summaryPart, actor ? `by ${actor}` : ''].filter(Boolean).join(' · '),
        category: mapped.category,
        categoryLabel: mapped.categoryLabel,
        timestamp: String(ev.occurredAt || ''),
      });
    }

    // Group related communication distribution events by batchId when present, keeping failures/delivery distinct
    const commByBatch = new Map<string, any[]>();
    const standaloneComms: any[] = [];
    for (const ev of commHistory || []) {
      if (ev.batchId) {
        const list = commByBatch.get(String(ev.batchId)) || [];
        list.push(ev);
        commByBatch.set(String(ev.batchId), list);
      } else {
        standaloneComms.push(ev);
      }
    }

    for (const [bId, group] of commByBatch.entries()) {
      const latest = group[0];
      const st = COMM_STATUS_STYLE[latest.status] || { label: String(latest.status).replace(/_/g, ' '), color: '#7dd3fc', bg: 'rgba(56,189,248,0.14)' };
      const steps: Array<{ label: string; timestamp: string }> = [];
      for (const item of [...group].reverse()) {
        if (item.status === 'MANUAL_COMPOSER_OPENED') {
          steps.push({ label: 'Personal link prepared & WhatsApp conversation opened', timestamp: item.timestamp });
        } else if (item.status === 'MANUALLY_CONFIRMED_SENT') {
          steps.push({ label: 'Personal link prepared & WhatsApp conversation opened', timestamp: item.timestamp });
          steps.push({ label: 'Employee confirmed message sent', timestamp: item.timestamp });
        } else if (item.status === 'PROVIDER_ACCEPTED' || item.status === 'SENT') {
          steps.push({ label: 'Message accepted by communication provider', timestamp: item.timestamp });
        } else if (item.status === 'DELIVERED') {
          steps.push({ label: 'Message delivered (provider confirmed)', timestamp: item.timestamp });
        } else if (item.status === 'READ') {
          steps.push({ label: 'Message read by customer', timestamp: item.timestamp });
        } else if (item.status === 'FAILED') {
          steps.push({ label: `Delivery failed${item.errorMessage ? `: ${item.errorMessage}` : ''}`, timestamp: item.timestamp });
        } else if (item.status === 'SKIPPED') {
          steps.push({ label: 'Recipient skipped during assisted sending', timestamp: item.timestamp });
        } else {
          steps.push({ label: COMM_STATUS_STYLE[item.status]?.label || String(item.status).replace(/_/g, ' '), timestamp: item.timestamp });
        }
      }
      items.push({
        id: `batch_grp_${bId}_${latest.id}`,
        title: /link|relationship|space/i.test(String(latest.title || '')) ? 'Relationship link distribution' : String(latest.title || 'Customer communication'),
        subtitle: `${String(latest.channel).replace(/_/g, ' ')} · ${latest.deliveryMode === 'MANUAL_ASSISTED' ? 'Manual Assisted' : 'Automated Provider'}${latest.recipientAddress ? ` · ${latest.recipientAddress}` : ''}`,
        category: 'COMMUNICATIONS',
        categoryLabel: 'Communications',
        badge: st,
        steps,
        timestamp: String(latest.timestamp || ''),
      });
    }

    for (const ev of standaloneComms) {
      const st = COMM_STATUS_STYLE[ev.status] || { label: String(ev.status).replace(/_/g, ' '), color: '#7dd3fc', bg: 'rgba(56,189,248,0.14)' };
      items.push({
        id: `cm_${ev.id}`,
        title: String(ev.title || 'Customer communication'),
        subtitle: `${String(ev.channel).replace(/_/g, ' ')}${ev.recipientAddress ? ` · ${ev.recipientAddress}` : ''}`,
        category: 'COMMUNICATIONS',
        categoryLabel: 'Communications',
        badge: st,
        timestamp: String(ev.timestamp || ''),
      });
    }

    for (const se of selectedProfile.relationshipSpace?.sharingHistory || []) {
      if (se.eventType === 'SHORT_LINK_ISSUED' && se.metadata?.reused === true) continue;
      const key = `rs_${se.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const actor = formatActorName(se.actorId, se.actorType);
      items.push({
        id: key,
        title: SPACE_EVENT_LABELS[se.eventType] || String(se.eventType).replace(/_/g, ' '),
        subtitle: actor ? `Prepared by ${actor}` : se.actorType === 'CUSTOMER' ? 'Customer activity' : 'Team action',
        category: 'SPACE',
        categoryLabel: 'Relationship Space',
        timestamp: String(se.createdAt || ''),
      });
    }

    items.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
    return items;
  }, [customer, selectedProfile.relationshipTimeline, selectedProfile.actorDisplayNames, commHistory, selectedProfile.relationshipSpace]);

  const filteredTimeline = useMemo(() => {
    if (timelineFilter === 'ALL') return chronologicalTimeline;
    return chronologicalTimeline.filter(ev => ev.category === timelineFilter);
  }, [chronologicalTimeline, timelineFilter]);

  const spaceStatusColor =
    personalSpace?.status === 'ACTIVE'
      ? { label: 'Active', color: '#34d399', bg: 'rgba(16,185,129,0.18)' }
      : personalSpace?.status === 'REVOKED'
      ? { label: 'Revoked', color: '#fca5a5', bg: 'rgba(248,113,113,0.18)' }
      : personalSpace?.status === 'EXPIRED'
      ? { label: 'Expired', color: '#fbbf24', bg: 'rgba(251,191,36,0.18)' }
      : { label: personalSpace?.loading ? 'Loading…' : 'Ready', color: '#7dd3fc', bg: 'rgba(56,189,248,0.16)' };

  const locationStr = [customer.city, customer.state, customer.country].filter(Boolean).join(', ') || 'Location not set';
  const confirmNameMatches =
    deleteModal.confirmName.trim().length > 0 &&
    deleteModal.confirmName.trim().toLowerCase() === String(customer.customer_name || '').trim().toLowerCase();

  return (
    <div className="c360-shell" aria-label="Customer 360 Workspace">
      {/* A. CUSTOMER IDENTITY HEADER */}
      <div className="c360-header">
        <div className="c360-mobile-back-row">
          <button type="button" className="btn btn-secondary btn-sm" onClick={props.onClose}>
            <ArrowLeft size={13} /> Back to Customers
          </button>
          {props.profileLoading && <span style={{ fontSize: '0.74rem', color: '#38bdf8' }}>Switching customer…</span>}
        </div>
        <div className="c360-identity-row">
          <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'flex-start', minWidth: 0 }}>
            <div className="c360-avatar" aria-hidden="true">{initialsOf(customer.customer_name)}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                <h4 style={{ margin: 0, color: '#fff', fontSize: '1.12rem', lineHeight: 1.25, wordBreak: 'break-word' }}>
                  {customer.customer_name}
                </h4>
                <span
                  style={{
                    fontSize: '0.68rem',
                    fontWeight: 700,
                    padding: '0.14rem 0.5rem',
                    borderRadius: 999,
                    background: isDeleted ? 'rgba(239,68,68,0.2)' : isArchived ? 'rgba(148,163,184,0.2)' : 'rgba(16,185,129,0.18)',
                    color: isDeleted ? '#fca5a5' : isArchived ? '#cbd5e1' : '#34d399',
                  }}
                >
                  {customer.customer_status || 'ACTIVE'}
                </span>
                <span
                  style={{
                    fontSize: '0.68rem',
                    fontWeight: 700,
                    padding: '0.14rem 0.5rem',
                    borderRadius: 999,
                    background: 'rgba(56,189,248,0.14)',
                    color: '#7dd3fc',
                  }}
                >
                  {String(customer.lifecycle_stage || 'NEW_CUSTOMER').replace(/_/g, ' ')}
                </span>
              </div>
              <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 3, display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
                <span>ID: <strong style={{ color: '#cbd5e1' }}>{customer.external_customer_code || customer.id}</strong></span>
                <span>·</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  <MapPin size={11} /> {locationStr}
                </span>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexShrink: 0 }}>
            {(props.onNavigatePrevCustomer || props.onNavigateNextCustomer || props.customerPositionLabel) && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', marginRight: '0.2rem' }}>
                {props.customerPositionLabel && (
                  <span style={{ fontSize: '0.7rem', color: '#94a3b8', marginRight: 2 }}>{props.customerPositionLabel}</span>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!props.hasPrevCustomer || props.profileLoading}
                  onClick={props.onNavigatePrevCustomer}
                  aria-label="Previous customer"
                  title="Previous customer"
                  style={{ padding: '0.28rem 0.4rem' }}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!props.hasNextCustomer || props.profileLoading}
                  onClick={props.onNavigateNextCustomer}
                  aria-label="Next customer"
                  title="Next customer"
                  style={{ padding: '0.28rem 0.4rem' }}
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={props.onClose} aria-label="Close Customer 360">
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Compact Identity Metadata Strip */}
        <div className="c360-meta-grid">
          <div>
            <div style={{ color: '#64748b', fontSize: '0.67rem', textTransform: 'uppercase' }}>Primary Phone</div>
            <div style={{ color: '#e2e8f0', fontWeight: 600, marginTop: 2 }}>{primaryPhone || 'Not recorded'}</div>
          </div>
          <div>
            <div style={{ color: '#64748b', fontSize: '0.67rem', textTransform: 'uppercase' }}>Primary Email</div>
            <div style={{ color: '#e2e8f0', fontWeight: 600, marginTop: 2, wordBreak: 'break-all' }}>{primaryEmail || 'Not recorded'}</div>
          </div>
          <div>
            <div style={{ color: '#64748b', fontSize: '0.67rem', textTransform: 'uppercase' }}>Assigned Employee</div>
            <div style={{ color: '#e2e8f0', fontWeight: 600, marginTop: 2, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <UserCheck size={11} color="#38bdf8" /> {selectedProfile.assignedEmployee?.displayName || 'Unassigned'}
            </div>
          </div>
          <div>
            <div style={{ color: '#64748b', fontSize: '0.67rem', textTransform: 'uppercase' }}>Last Interaction</div>
            <div style={{ color: '#e2e8f0', fontWeight: 600, marginTop: 2, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Clock size={11} color="#94a3b8" /> {lastInteractionDate}
            </div>
          </div>
          <div>
            <div style={{ color: '#64748b', fontSize: '0.67rem', textTransform: 'uppercase' }}>Relationship Space</div>
            <div style={{ marginTop: 2 }}>
              <span style={{ fontSize: '0.69rem', fontWeight: 700, padding: '0.12rem 0.45rem', borderRadius: 999, background: spaceStatusColor.bg, color: spaceStatusColor.color }}>
                {spaceStatusColor.label}
              </span>
            </div>
          </div>
        </div>

        {isDeleted && (
          <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(248,113,113,0.4)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.78rem', color: '#fecaca' }}>
            <span>
              <strong>Soft-deleted record</strong> — excluded from active CRM, campaigns, and Relationship Space access.
              {customer.delete_reason ? ` Reason: ${customer.delete_reason}` : ''}
            </span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void props.onRestoreDeletedCustomer()}>
              <RotateCcw size={12} /> Restore Customer
            </button>
          </div>
        )}

        {/* B. GROUPED ACTION TOOLBAR */}
        <div className="c360-toolbar">
          <div className="c360-primary-actions">
            {props.onAskAi && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() =>
                  props.onAskAi!(`Summarize ${customer.customer_name}'s relationship history and suggest the next follow-up.`, {
                    customerId: customer.id,
                    contextLabel: `Customer: ${customer.customer_name}`,
                  })
                }
              >
                <Sparkles size={13} /> Ask AI
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isDeleted}
              onClick={() => {
                setShowSendUpdate(v => !v);
                setShowLogInteraction(false);
                setShowScheduleFollowup(false);
                setIsEditingCustomer(false);
                setMoreMenuOpen(false);
              }}
            >
              <Send size={13} /> Send Update
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={isDeleted}
              style={{ borderColor: 'rgba(52,211,153,0.45)', color: '#6ee7b7' }}
              onClick={props.onOpenPrimaryWhatsApp}
            >
              <MessageCircle size={13} /> WhatsApp
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={isDeleted}
              onClick={() => {
                setShowLogInteraction(v => !v);
                setShowSendUpdate(false);
                setShowScheduleFollowup(false);
                setIsEditingCustomer(false);
                setMoreMenuOpen(false);
              }}
            >
              <MessageSquarePlus size={13} /> Record Interaction
            </button>
          </div>

          {/* Secondary & Administrative Actions Menu (Portal-rendered for zero viewport/container clipping) */}
          <div className="c360-menu-wrap">
            <button
              ref={moreBtnRef}
              type="button"
              className="btn btn-secondary btn-sm"
              aria-expanded={moreMenuOpen}
              aria-haspopup="menu"
              onClick={() => setMoreMenuOpen(v => !v)}
            >
              <MoreHorizontal size={14} /> More Actions <ChevronDown size={12} />
            </button>

            {moreMenuOpen &&
              typeof document !== 'undefined' &&
              createPortal(
                <div
                  ref={moreMenuRef}
                  className="c360-dropdown-portal"
                  role="menu"
                  aria-label="Secondary and administrative customer actions"
                  style={{ top: menuPos.top, left: menuPos.left, maxHeight: menuPos.maxHeight }}
                >
                  <div className="c360-dropdown-group-label">Communication</div>
                  <button
                    type="button"
                    role="menuitem"
                    className="c360-dropdown-item"
                    disabled={isDeleted}
                    onClick={() => {
                      setShowScheduleFollowup(true);
                      setShowSendUpdate(false);
                      setShowLogInteraction(false);
                      setMoreMenuOpen(false);
                    }}
                  >
                    <CalendarClock size={13} /> Schedule Follow-up
                  </button>
                  {props.onOpenCommunicationCenter && !isDeleted && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="c360-dropdown-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          props.onOpenCommunicationCenter!([customer.id], 'SMS');
                        }}
                      >
                        <Phone size={13} /> Send SMS
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="c360-dropdown-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          props.onOpenCommunicationCenter!([customer.id], 'EMAIL');
                        }}
                      >
                        <Mail size={13} /> Send Email
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="c360-dropdown-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          props.onOpenCommunicationCenter!([customer.id], 'WHATSAPP_MESSENGER');
                        }}
                      >
                        <Link2 size={13} /> Share Relationship Link
                      </button>
                    </>
                  )}
                  {propertiesEnabled && props.onFindMatchingProperties && !isDeleted && (
                    <button
                      type="button"
                      role="menuitem"
                      className="c360-dropdown-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        props.onFindMatchingProperties!(customer.id);
                      }}
                    >
                      <Building2 size={13} /> Find Matching Properties
                    </button>
                  )}
                  {props.onOpenCampaigns && (
                    <button
                      type="button"
                      role="menuitem"
                      className="c360-dropdown-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        props.onOpenCampaigns!();
                      }}
                    >
                      <Megaphone size={13} /> Campaign Audience
                    </button>
                  )}

                  <div className="c360-dropdown-sep" />
                  <div className="c360-dropdown-group-label">Customer Management</div>

                  <button
                    type="button"
                    role="menuitem"
                    className="c360-dropdown-item"
                    onClick={() => {
                      setIsEditingCustomer(v => !v);
                      setShowSendUpdate(false);
                      setShowLogInteraction(false);
                      setShowScheduleFollowup(false);
                      setMoreMenuOpen(false);
                    }}
                  >
                    <Edit3 size={13} /> {isEditingCustomer ? 'Cancel Edit' : 'Edit Customer'}
                  </button>
                  {!isDeleted && (
                    <button
                      type="button"
                      role="menuitem"
                      className="c360-dropdown-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void props.onToggleArchiveCustomer();
                      }}
                    >
                      {isArchived ? <><RotateCcw size={13} /> Restore from Archive</> : <><Archive size={13} /> Archive Customer</>}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="c360-dropdown-item danger"
                    onClick={() => void props.onOpenDeleteModal()}
                  >
                    <Trash2 size={13} /> Delete Customer…
                  </button>
                </div>,
                document.body
              )}
          </div>
        </div>
      </div>

      {/* CLEAN SINGLE-ROW SCROLLABLE SECTION TABS */}
      <div className="c360-tabs" role="tablist" aria-label="Customer 360 sections">
        {[
          { id: 'OVERVIEW' as const, label: 'Overview' },
          { id: 'DOCUMENTS' as const, label: 'Documents' },
          { id: 'PROJECTS' as const, label: `Projects & Bookings (${selectedProfile.purchases?.length || 0})` },
          { id: 'QR' as const, label: 'Personal QR' },
          { id: 'FOLLOWUPS' as const, label: `Follow-ups (${openFollowupsCount})` },
          { id: 'COMMUNICATIONS' as const, label: `Communications (${commHistory.length})` },
          { id: 'SPACE' as const, label: 'Relationship Space' },
          { id: 'TIMELINE' as const, label: `Timeline (${chronologicalTimeline.length})` },
        ].map(t => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={profileTab === t.id}
            className={`c360-tab ${profileTab === t.id ? 'active' : ''}`}
            onClick={() => setProfileTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* MAIN WORKSPACE BODY */}
      <div className="c360-body">
        {noticeMsg && (
          <div style={{ padding: '0.55rem 0.8rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.32)', color: '#6ee7b7', fontSize: '0.78rem' }}>
            {noticeMsg}
          </div>
        )}

        {/* Contextual Action Drawers (appear cleanly at top when triggered) */}
        {showSendUpdate && (() => {
          const publishStatus = updSending
            ? 'PUBLISHING'
            : updPublishFeedback?.status || 'IDLE';
          const statusMeta =
            publishStatus === 'PUBLISHING'
              ? { label: 'Publishing…', bg: 'rgba(56,189,248,0.16)', color: '#7dd3fc', border: 'rgba(56,189,248,0.35)' }
              : publishStatus === 'PUBLISHED'
                ? { label: 'Published', bg: 'rgba(16,185,129,0.16)', color: '#6ee7b7', border: 'rgba(16,185,129,0.35)' }
                : publishStatus === 'FAILED'
                  ? { label: 'Failed', bg: 'rgba(239,68,68,0.16)', color: '#fca5a5', border: 'rgba(239,68,68,0.35)' }
                  : { label: 'Draft', bg: 'rgba(148,163,184,0.14)', color: '#cbd5e1', border: 'rgba(148,163,184,0.3)' };
          const categoryLabel =
            updCategory === 'PROJECT_UPDATE'
              ? 'Project Update'
              : updCategory === 'BOOKING_UPDATE'
                ? 'Booking Update'
                : updCategory === 'APPOINTMENT_REMINDER'
                  ? 'Appointment Reminder'
                  : 'Personal Update';

          return (
            <form onSubmit={props.onSendIndividualUpdate} className="c360-section" style={{ borderColor: 'rgba(56,189,248,0.4)' }}>
              <div className="c360-section-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <strong className="c360-section-title" style={{ color: '#7dd3fc' }}>
                    <Bell size={14} /> Publish Update to {customer.customer_name}&apos;s Personal Space
                  </strong>
                  <span
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 600,
                      padding: '0.14rem 0.48rem',
                      borderRadius: 999,
                      background: statusMeta.bg,
                      color: statusMeta.color,
                      border: `1px solid ${statusMeta.border}`,
                    }}
                  >
                    {statusMeta.label}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setUpdPreviewOpen(prev => !prev)}
                    disabled={updSending}
                  >
                    <Eye size={13} /> {updPreviewOpen ? 'Hide Preview' : 'Preview'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setShowSendUpdate(false);
                      setUpdPreviewOpen(false);
                      onResetIndividualUpdateFeedback?.();
                    }}
                  >
                    Close
                  </button>
                </div>
              </div>

              {publishStatus === 'PUBLISHED' && updPublishFeedback && (
                <div
                  role="status"
                  style={{
                    padding: '0.6rem 0.75rem',
                    borderRadius: 8,
                    background: 'rgba(16,185,129,0.12)',
                    border: '1px solid rgba(16,185,129,0.32)',
                    color: '#a7f3d0',
                    fontSize: '0.78rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.35rem',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontWeight: 600 }}>
                      <CheckCircle2 size={14} /> {updPublishFeedback.message}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onResetIndividualUpdateFeedback?.()}
                    >
                      Write Another
                    </button>
                  </div>
                  <div style={{ fontSize: '0.72rem', color: '#6ee7b7', display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <span>Delivery: {updPublishFeedback.deliveryState || 'PERSONAL_SPACE_DELIVERED'}</span>
                    {updPublishFeedback.webPushQueued ? <span>Push Queued: {updPublishFeedback.webPushQueued}</span> : null}
                    {updPublishFeedback.correlationId ? <span>Ref: {updPublishFeedback.correlationId}</span> : null}
                  </div>
                </div>
              )}

              {publishStatus === 'FAILED' && updPublishFeedback && (
                <div
                  role="alert"
                  style={{
                    padding: '0.6rem 0.75rem',
                    borderRadius: 8,
                    background: 'rgba(239,68,68,0.14)',
                    border: '1px solid rgba(239,68,68,0.38)',
                    color: '#fecaca',
                    fontSize: '0.78rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.4rem',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontWeight: 600 }}>
                      <AlertTriangle size={14} /> {updPublishFeedback.message}
                    </span>
                    {updPublishFeedback.retryable !== false && (
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm"
                        disabled={updSending || !updTitle.trim() || !updMessage.trim()}
                      >
                        <RefreshCw size={12} /> {updSending ? 'Retrying…' : 'Retry Publish'}
                      </button>
                    )}
                  </div>
                  {(updPublishFeedback.code || updPublishFeedback.correlationId) && (
                    <div style={{ fontSize: '0.71rem', color: '#fca5a5', display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                      {updPublishFeedback.code ? <span>Code: {updPublishFeedback.code}</span> : null}
                      {updPublishFeedback.correlationId ? <span>Ref: {updPublishFeedback.correlationId}</span> : null}
                    </div>
                  )}
                </div>
              )}

              <select value={updCategory} onChange={e => setUpdCategory(e.target.value as any)} disabled={updSending}>
                <option value="CUSTOMER_UPDATE">Personal Update</option>
                <option value="PROJECT_UPDATE">Project Update</option>
                <option value="BOOKING_UPDATE">Booking Update</option>
                <option value="APPOINTMENT_REMINDER">Appointment Reminder</option>
              </select>
              <input
                type="text"
                required
                disabled={updSending}
                value={updTitle}
                onChange={e => setUpdTitle(e.target.value)}
                placeholder="Update headline * (e.g. VIYAAN AI — Important Update 🔔)"
              />
              <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>Quick Emojis:</span>
                {['🔔', '🎉', '📄', '🏡', '✅', '📅', '⭐'].map(em => (
                  <button
                    key={em}
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={updSending}
                    onClick={() => setUpdTitle(`${updTitle}${updTitle && !updTitle.endsWith(' ') ? ' ' : ''}${em}`)}
                    style={{ fontSize: '0.75rem', padding: '0.12rem 0.4rem' }}
                  >
                    {em}
                  </button>
                ))}
              </div>
              <textarea
                rows={3}
                required
                disabled={updSending}
                value={updMessage}
                onChange={e => setUpdMessage(e.target.value)}
                placeholder="Write the update message for this customer…"
                style={{ padding: '0.55rem', borderRadius: 6, background: '#070b14', color: '#fff', border: '1px solid var(--border-medium)' }}
              />

              {/* Optional Rich Android Notification Banner Image */}
              {setUpdImageUrl && (
                <div
                  style={{
                    padding: '0.6rem 0.7rem',
                    borderRadius: 8,
                    background: 'rgba(15,23,42,0.55)',
                    border: '1px solid rgba(148,163,184,0.2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.45rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.74rem', color: '#e2e8f0', fontWeight: 600 }}>
                      Optional Rich Notification Image (Android Big-Picture Banner)
                    </span>
                    <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                      {onUploadUpdateImage && (
                        <label
                          className="btn btn-secondary btn-sm"
                          style={{ cursor: updImageUploading || updSending ? 'not-allowed' : 'pointer', fontSize: '0.72rem' }}
                        >
                          {updImageUploading ? 'Uploading…' : 'Upload PNG/JPG/WebP'}
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            disabled={updImageUploading || updSending}
                            style={{ display: 'none' }}
                            onChange={e => {
                              const f = e.target.files?.[0];
                              e.currentTarget.value = '';
                              if (f) onUploadUpdateImage(f);
                            }}
                          />
                        </label>
                      )}
                      {updImageUrl && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={updSending}
                          onClick={() => setUpdImageUrl('')}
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
                    disabled={updSending || updImageUploading}
                    value={updImageUrl}
                    onChange={e => setUpdImageUrl(e.target.value)}
                    placeholder="Or paste an approved public HTTPS banner image URL (recommended 1200x600, <= 1 MB)"
                  />
                  <span style={{ fontSize: '0.68rem', color: '#94a3b8' }}>
                    Public banner images only (announcements, offers, project views). Never upload private customer documents or confidential data.
                  </span>
                  {updImageUrl.trim() && (
                    <img
                      src={updImageUrl.trim()}
                      alt="Notification banner preview"
                      onError={e => {
                        (e.currentTarget as HTMLImageElement).style.display = 'none';
                      }}
                      style={{
                        width: '100%',
                        maxHeight: 150,
                        objectFit: 'cover',
                        borderRadius: 8,
                        border: '1px solid rgba(56,189,248,0.28)',
                      }}
                    />
                  )}
                </div>
              )}

              {updPreviewOpen && (
                <div
                  style={{
                    padding: '0.7rem 0.85rem',
                    borderRadius: 8,
                    background: 'rgba(15,23,42,0.85)',
                    border: '1px solid rgba(56,189,248,0.28)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.35rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.7rem', color: '#94a3b8' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                      <img src="/viyaan-ai-logo.png" alt="VIYAAN AI" style={{ width: 16, height: 16, borderRadius: 4 }} />
                      <strong style={{ color: '#e2e8f0' }}>VIYAAN AI</strong> • Android Notification Preview
                    </span>
                    <span style={{ color: '#38bdf8', fontWeight: 600 }}>{categoryLabel}</span>
                  </div>
                  <div style={{ fontSize: '0.86rem', fontWeight: 600, color: '#f8fafc' }}>
                    {updTitle.trim() || '(Enter a headline to preview)'}
                  </div>
                  <div style={{ fontSize: '0.8rem', color: '#cbd5e1', whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
                    {updMessage.trim() || '(Write the customer update message to preview)'}
                  </div>
                  {updImageUrl.trim() && (
                    <img
                      src={updImageUrl.trim()}
                      alt="Expanded Android notification image preview"
                      onError={e => {
                        (e.currentTarget as HTMLImageElement).style.display = 'none';
                      }}
                      style={{
                        marginTop: '0.25rem',
                        width: '100%',
                        maxHeight: 165,
                        objectFit: 'cover',
                        borderRadius: 8,
                        border: '1px solid rgba(148,163,184,0.25)',
                      }}
                    />
                  )}
                  <div style={{ fontSize: '0.71rem', color: '#94a3b8', marginTop: '0.15rem' }}>
                    Destination: {personalSpace?.effectiveUrl || `${customer.customer_name}'s Personal Relationship Space`}
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                  Delivers immediately to Personal Space + live notification tray, and queues Web Push if subscribed.
                </span>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={updSending || !updTitle.trim() || !updMessage.trim()}
                >
                  <Send size={13} /> {updSending ? 'Publishing…' : 'Publish Update & Queue Notification'}
                </button>
              </div>
            </form>
          );
        })()}

        {showLogInteraction && (
          <form onSubmit={props.onLogQuickInteraction} className="c360-section">
            <div className="c360-section-head">
              <strong className="c360-section-title"><MessageSquarePlus size={14} color="#38bdf8" /> Record Customer Interaction</strong>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowLogInteraction(false)}>Close</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.5rem' }}>
              <select value={interactionType} onChange={e => setInteractionType(e.target.value)}>
                <option value="FOLLOWUP_CALL">Phone Call</option>
                <option value="SITE_VISIT">Site Visit</option>
                <option value="MEETING">Meeting</option>
                <option value="NOTE">Relationship Note</option>
              </select>
              <input type="text" required value={interactionTitle} onChange={e => setInteractionTitle(e.target.value)} placeholder="Interaction summary *" />
            </div>
            <button type="submit" className="btn btn-primary btn-sm">Save Interaction</button>
          </form>
        )}

        {showScheduleFollowup && (
          <form onSubmit={props.onScheduleQuickFollowup} className="c360-section">
            <div className="c360-section-head">
              <strong className="c360-section-title"><CalendarClock size={14} color="#38bdf8" /> Schedule Follow-up</strong>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowScheduleFollowup(false)}>Close</button>
            </div>
            <input type="text" required value={quickFupTitle} onChange={e => setQuickFupTitle(e.target.value)} placeholder="Follow-up purpose *" />
            <input type="datetime-local" required value={quickFupDueAt} onChange={e => setQuickFupDueAt(e.target.value)} />
            <input type="text" value={quickFupNotes} onChange={e => setQuickFupNotes(e.target.value)} placeholder="Notes (optional)" />
            <button type="submit" className="btn btn-primary btn-sm">Save Follow-up</button>
          </form>
        )}

        {isEditingCustomer && (
          <form onSubmit={props.onSaveCustomerEdit} className="c360-section">
            <div className="c360-section-head">
              <strong className="c360-section-title"><Edit3 size={14} color="#38bdf8" /> Edit Customer Details</strong>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setIsEditingCustomer(false)}>Cancel</button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.5rem' }}>
              <input type="text" value={editName} onChange={e => setEditName(e.target.value)} placeholder="Customer Name *" required />
              <input type="text" value={editCity} onChange={e => setEditCity(e.target.value)} placeholder="City" />
              <input type="text" value={editAddress} onChange={e => setEditAddress(e.target.value)} placeholder="Address" style={{ gridColumn: '1 / -1' }} />
              <input type="text" value={editNotes} onChange={e => setEditNotes(e.target.value)} placeholder="Notes" style={{ gridColumn: '1 / -1' }} />
            </div>
            <button type="submit" className="btn btn-primary btn-sm">Save Changes</button>
          </form>
        )}

        {/* Tracked WhatsApp Click-to-Chat Composer (Strictly isolated to selected customer) */}
        {waComposer && waComposer.customerId === customer.id && (
          <div className="c360-section" style={{ background: 'rgba(16,185,129,0.08)', borderColor: 'rgba(52,211,153,0.4)' }}>
            <div className="c360-section-head">
              <div>
                <strong className="c360-section-title" style={{ color: '#6ee7b7' }}>
                  <MessageCircle size={14} /> WhatsApp Message to {waComposer.customerName}
                </strong>
                <div style={{ fontSize: '0.73rem', color: '#94a3b8', marginTop: 2 }}>
                  Recipient Phone: <strong style={{ color: '#e2e8f0' }}>{waComposer.displayE164}</strong> · {waComposer.message.length} characters
                  {hasRelationshipUrlInMessage(waComposer.message, waComposer.shortUrl) && (
                    <span style={{ color: '#34d399', marginLeft: 8, fontWeight: 600 }}>• Personal Link Inserted</span>
                  )}
                </div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setWaComposer(null)}>
                <X size={12} /> Close
              </button>
            </div>

            {waComposer.optedOut && (
              <div role="alert" style={{ padding: '0.55rem 0.7rem', borderRadius: 6, background: 'rgba(239,68,68,0.14)', color: '#fca5a5', fontSize: '0.78rem' }}>
                This customer has opted out of WhatsApp messages. Respect their consent preference before contacting them.
              </div>
            )}

            {waComposer.inlineError && (
              <div role="alert" style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(248,113,113,0.38)', color: '#fecaca', fontSize: '0.77rem', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700 }}>
                  <AlertTriangle size={14} /> {waComposer.inlineError}
                </div>
                {waComposer.localPreviewUrl && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.45rem', paddingTop: '0.2rem' }}>
                    <span style={{ fontSize: '0.73rem', color: '#fde68a' }}>
                      Preview link available for internal review before your company&apos;s live HTTPS domain is enabled.
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        const localUrl = waComposer.localPreviewUrl!;
                        setWaComposer((prev: any) => {
                          if (!prev || prev.customerId !== customer.id) return prev;
                          const inserted = insertRelationshipUrlIntoMessage(prev.message, localUrl, prev.customerName);
                          return {
                            ...prev,
                            shortUrl: localUrl,
                            isLocalTestUrl: true,
                            message: inserted.message,
                            inlineError: null,
                            inlineNotice: 'Preview link inserted for internal review. Enable your live HTTPS domain before sending to customers.',
                          };
                        });
                      }}
                    >
                      <Link2 size={12} /> Insert Preview Link
                    </button>
                  </div>
                )}
              </div>
            )}

            {waComposer.inlineNotice && (
              <div style={{ padding: '0.5rem 0.7rem', borderRadius: 6, background: waComposer.isLocalTestUrl ? 'rgba(251,191,36,0.12)' : 'rgba(16,185,129,0.14)', border: waComposer.isLocalTestUrl ? '1px solid rgba(251,191,36,0.35)' : '1px solid rgba(52,211,153,0.35)', color: waComposer.isLocalTestUrl ? '#fde68a' : '#6ee7b7', fontSize: '0.75rem' }}>
                {waComposer.inlineNotice}
              </div>
            )}

            <textarea
              rows={4}
              aria-label="WhatsApp personalized message"
              value={waComposer.message}
              onChange={e => setWaComposer((prev: any) => (prev ? { ...prev, message: e.target.value } : null))}
              style={{ width: '100%', padding: '0.6rem', borderRadius: 8, background: '#070b14', color: '#fff', border: '1px solid rgba(148,163,184,0.28)', fontSize: '0.81rem', lineHeight: 1.45 }}
            />

            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={waComposer.loadingLink}
                onClick={async () => {
                  const targetCustomerId = customer.id;
                  setWaComposer((prev: any) => (prev ? { ...prev, loadingLink: true, inlineError: null, inlineNotice: null } : null));
                  try {
                    const res = await props.onIssueShortLink(targetCustomerId, false);
                    const publicUrl = res.shareUrl || null;
                    const localUrl = res.localPreviewUrl || (res.urlMode === 'LOCAL_DEVELOPMENT' ? res.effectiveUrl : null) || null;
                    const resolvedUrl = publicUrl || localUrl;
                    if (!resolvedUrl) {
                      setWaComposer((prev: any) => {
                        if (!prev || prev.customerId !== targetCustomerId) return prev;
                        return {
                          ...prev,
                          loadingLink: false,
                          diagnosticCode: res.diagnosticCode || 'PUBLIC_DOMAIN_MISSING',
                          localPreviewUrl: null,
                          inlineError:
                            res.shareWarning ||
                            'Customer portal links are unavailable until your workspace administrator configures the company HTTPS domain.',
                        };
                      });
                      return;
                    }
                    const isLocalMode = !publicUrl && Boolean(localUrl);
                    setWaComposer((prev: any) => {
                      if (!prev || prev.customerId !== targetCustomerId) return prev;
                      const inserted = insertRelationshipUrlIntoMessage(prev.message, resolvedUrl, prev.customerName);
                      return {
                        ...prev,
                        shortUrl: resolvedUrl,
                        isLocalTestUrl: isLocalMode,
                        message: inserted.message,
                        loadingLink: false,
                        inlineError: null,
                        inlineNotice: isLocalMode
                          ? `Preview link inserted (${resolvedUrl}) — internal preview only. Enable your company HTTPS domain before sending to external customers.`
                          : inserted.alreadyPresent
                          ? 'Permanent Relationship Space URL is already present in this message.'
                          : inserted.replacedExisting
                          ? 'Updated the permanent Relationship Space URL in your message.'
                          : 'Permanent Relationship Space URL inserted cleanly while preserving your message.',
                      };
                    });
                  } catch (err: any) {
                    const msg = err?.message || 'Unable to resolve customer Relationship Space URL.';
                    setWaComposer((prev: any) =>
                      prev && prev.customerId === targetCustomerId
                        ? { ...prev, loadingLink: false, inlineError: msg, inlineNotice: null }
                        : prev
                    );
                  }
                }}
              >
                <Link2 size={12} /> {waComposer.loadingLink ? 'Resolving Permanent Link…' : 'Insert Permanent Customer Link'}
              </button>

              {!waComposer.optedOut && buildWhatsAppClickToChatUrl(waComposer.rawPhone, waComposer.message) && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() =>
                    void props.onOpenTrackedWhatsApp(
                      waComposer.customerId,
                      waComposer.customerName,
                      waComposer.rawPhone,
                      waComposer.message,
                      waComposer.isLocalTestUrl ? null : waComposer.shortUrl
                    )
                  }
                >
                  <ExternalLink size={12} /> Open in WhatsApp (Review &amp; Send)
                </button>
              )}

              {waManualItemId && (
                <button type="button" className="btn btn-outline-gold btn-sm" onClick={() => void props.onConfirmManualWhatsAppSent()}>
                  <CheckCircle2 size={12} /> Confirm Manually Sent
                </button>
              )}

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  try {
                    navigator.clipboard.writeText(waComposer.message);
                    setWaComposer((prev: any) => (prev ? { ...prev, inlineNotice: 'WhatsApp message copied to clipboard.' } : null));
                  } catch {}
                }}
              >
                <Copy size={12} /> Copy Message
              </button>

              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setWaComposer(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* ==================== TAB 1: OVERVIEW ==================== */}
        {profileTab === 'OVERVIEW' && (
          <>
            {/* 1. Relationship Overview */}
            <section className="c360-section" aria-label="Relationship Overview">
              <div className="c360-section-head">
                <h5 className="c360-section-title"><ShieldCheck size={14} color="#34d399" /> Relationship Overview</h5>
                {selectedProfile.dataReliability && (
                  <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#38bdf8' }}>
                    {humanizeTrustStatus(selectedProfile.dataReliability.overallTrustStatus)}
                  </span>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: '0.5rem' }}>
                {[
                  { label: 'Purchases', value: selectedProfile.purchases?.length || 0 },
                  { label: 'Open Follow-ups', value: openFollowupsCount },
                  { label: 'Communications', value: commHistory.length },
                  { label: 'Personal Space', value: spaceStatusColor.label },
                ].map(kpi => (
                  <div key={kpi.label} style={{ padding: '0.55rem 0.7rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.68rem', color: '#94a3b8' }}>{kpi.label}</div>
                    <div style={{ fontSize: '0.98rem', fontWeight: 700, color: '#fff', marginTop: 2 }}>{kpi.value}</div>
                  </div>
                ))}
              </div>
              {selectedProfile.dataReliability && (
                <div style={{ fontSize: '0.78rem', color: '#cbd5e1', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                  <div>
                    {humanizeCompleteness(Number(selectedProfile.dataReliability.completenessScore || 0))} ·{' '}
                    {humanizeActivityState(selectedProfile.inactivityState?.classification)}
                  </div>
                  {selectedProfile.purchaseCohort && (
                    <div style={{ color: '#94a3b8', fontSize: '0.75rem' }}>
                      <strong style={{ color: '#e2e8f0' }}>Purchase Cohort:</strong> {humanizeCohortLabel(selectedProfile.purchaseCohort.cohortLabel)}
                    </div>
                  )}
                  {selectedProfile.relationshipPriority?.recommendedNextAction && (
                    <div style={{ color: '#7dd3fc', fontSize: '0.76rem' }}>
                      <strong>Recommended Next Action:</strong> {selectedProfile.relationshipPriority.recommendedNextAction}
                    </div>
                  )}
                  {customer.notes && (
                    <div style={{ color: '#94a3b8', fontSize: '0.75rem', marginTop: 2 }}>
                      <strong style={{ color: '#cbd5e1' }}>Notes:</strong> {customer.notes}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* 2. Contact Information (Enhanced Contact Channels) */}
            <section className="c360-section" aria-label="Contact Information">
              <div className="c360-section-head">
                <h5 className="c360-section-title"><Phone size={14} color="#38bdf8" /> Contact Information ({selectedProfile.contacts?.length || 0})</h5>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAddContactForm(v => !v)}>
                  <Plus size={12} /> {showAddContactForm ? 'Close' : 'Add Contact'}
                </button>
              </div>

              {(!selectedProfile.contacts || selectedProfile.contacts.length === 0) ? (
                <div style={{ fontSize: '0.78rem', color: '#fbbf24' }}>
                  No phone number or email recorded yet. Add a contact channel to enable WhatsApp, SMS, or Email outreach.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  {selectedProfile.contacts.map((ct: any) => {
                    const isEmail = String(ct.contact_type || '').toUpperCase().includes('EMAIL');
                    const phoneNorm = !isEmail ? normalizePhoneForWhatsApp(ct.normalized_value || ct.raw_value) : null;
                    const isVerified = String(ct.verification_status || '').toUpperCase() === 'VERIFIED';
                    const consentInfo = consentForChannel(isEmail);
                    const isEditing = editingContactId === ct.id;

                    return (
                      <div key={ct.id} style={{ padding: '0.65rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                        {isEditing ? (
                          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
                            <input
                              type="text"
                              value={editingContactValue}
                              onChange={e => setEditingContactValue(e.target.value)}
                              style={{ flex: '1 1 180px' }}
                            />
                            <select value={editingContactVer} onChange={e => setEditingContactVer(e.target.value as any)}>
                              <option value="UNVERIFIED">Not Verified</option>
                              <option value="PENDING_REVIEW">Pending Review</option>
                              <option value="VERIFIED">Verified</option>
                              <option value="DISPUTED">Disputed</option>
                            </select>
                            <button type="button" className="btn btn-primary btn-sm" onClick={() => void props.onSaveContactEdit(ct.id)}>Save</button>
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditingContactId(null)}>Cancel</button>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.5rem' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                {isEmail ? <Mail size={13} color="#38bdf8" /> : <Phone size={13} color="#34d399" />}
                                <strong style={{ color: '#fff', fontSize: '0.84rem', wordBreak: 'break-all' }}>
                                  {!isEmail && phoneNorm?.valid ? phoneNorm.displayE164 : (ct.normalized_value || ct.raw_value)}
                                </strong>
                                <span style={{ fontSize: '0.67rem', color: '#94a3b8', textTransform: 'uppercase' }}>
                                  {String(ct.contact_type).replace(/_/g, ' ')}
                                </span>
                                {ct.is_primary ? (
                                  <span style={{ fontSize: '0.66rem', fontWeight: 700, padding: '0.1rem 0.4rem', borderRadius: 999, background: 'rgba(56,189,248,0.16)', color: '#7dd3fc' }}>
                                    Primary
                                  </span>
                                ) : null}
                              </div>
                              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', fontSize: '0.7rem' }}>
                                <span style={{ padding: '0.1rem 0.45rem', borderRadius: 999, background: isVerified ? 'rgba(16,185,129,0.16)' : 'rgba(251,191,36,0.14)', color: isVerified ? '#34d399' : '#fbbf24', fontWeight: 600 }}>
                                  {isVerified ? 'Verified' : 'Verification Missing'}
                                </span>
                                <span style={{ padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(148,163,184,0.14)', color: !isEmail && !phoneNorm?.valid ? '#fca5a5' : '#cbd5e1' }}>
                                  {isEmail ? 'Channel: Email' : phoneNorm?.valid ? 'Channels: WhatsApp · SMS · Call' : 'Invalid phone format'}
                                </span>
                                <span style={{ padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(15,23,42,0.9)', border: `1px solid ${consentInfo.color}44`, color: consentInfo.color, fontWeight: 600 }}>
                                  {consentInfo.label}
                                </span>
                              </div>
                            </div>

                            <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                              {!isEmail && phoneNorm?.valid && (
                                <a href={`tel:${phoneNorm.displayE164}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                                  Call
                                </a>
                              )}
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  try {
                                    navigator.clipboard.writeText(String(ct.normalized_value || ct.raw_value));
                                    props.onNotice(`${isEmail ? 'Email' : 'Phone'} copied.`);
                                  } catch {}
                                }}
                              >
                                <Copy size={11} /> Copy
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  setEditingContactId(ct.id);
                                  setEditingContactValue(String(ct.raw_value || ct.normalized_value || ''));
                                  setEditingContactVer((ct.verification_status || 'UNVERIFIED') as any);
                                }}
                              >
                                <Edit3 size={11} /> Edit
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {showAddContactForm && (
                <form onSubmit={props.onAddContact} style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', marginTop: '0.25rem' }}>
                  <select value={contactType} onChange={e => setContactType(e.target.value as any)}>
                    <option value="PHONE">Phone</option>
                    <option value="ALTERNATE_PHONE">Alt Phone</option>
                    <option value="EMAIL">Email</option>
                    <option value="ALTERNATE_EMAIL">Alt Email</option>
                  </select>
                  <input type="text" required value={contactValue} onChange={e => setContactValue(e.target.value)} placeholder="Add phone or email" style={{ flex: '1 1 180px' }} />
                  <button type="submit" className="btn btn-primary btn-sm">Add Contact</button>
                </form>
              )}
            </section>

            {/* 3. Customer Interests */}
            <section className="c360-section" aria-label="Customer Interests">
              <div className="c360-section-head">
                <h5 className="c360-section-title"><Building2 size={14} color="#38bdf8" /> Customer Interests &amp; Preferences</h5>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowEditPrefsForm(v => !v)}>
                  <Edit3 size={12} /> {showEditPrefsForm ? 'Close' : 'Edit Interests'}
                </button>
              </div>
              {!showEditPrefsForm ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0.5rem', fontSize: '0.76rem' }}>
                  <div>
                    <div style={{ color: '#64748b', fontSize: '0.68rem' }}>Preferred Locations</div>
                    <div style={{ color: '#e2e8f0', marginTop: 2 }}>{prefCities || 'Not recorded'}</div>
                  </div>
                  <div>
                    <div style={{ color: '#64748b', fontSize: '0.68rem' }}>Max Budget</div>
                    <div style={{ color: '#e2e8f0', marginTop: 2 }}>{prefBudgetMax ? `₹${Number(prefBudgetMax).toLocaleString()}` : 'Not recorded'}</div>
                  </div>
                  <div>
                    <div style={{ color: '#64748b', fontSize: '0.68rem' }}>Min Area (Sq.Ft)</div>
                    <div style={{ color: '#e2e8f0', marginTop: 2 }}>{prefAreaMin || 'Not recorded'}</div>
                  </div>
                  <div>
                    <div style={{ color: '#64748b', fontSize: '0.68rem' }}>Preferred Facing</div>
                    <div style={{ color: '#e2e8f0', marginTop: 2 }}>{prefFacing || 'Not recorded'}</div>
                  </div>
                  {prefNotes && (
                    <div style={{ gridColumn: '1 / -1', color: '#94a3b8' }}>
                      <strong style={{ color: '#cbd5e1' }}>Notes:</strong> {prefNotes}
                    </div>
                  )}
                </div>
              ) : (
                <form onSubmit={props.onSavePreferences} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.45rem' }}>
                  <input type="text" value={prefCities} onChange={e => setPrefCities(e.target.value)} placeholder="Preferred Cities (comma separated)" />
                  <input type="text" value={prefFacing} onChange={e => setPrefFacing(e.target.value)} placeholder="Preferred Facing (e.g., East)" />
                  <input type="number" value={prefBudgetMax} onChange={e => setPrefBudgetMax(e.target.value)} placeholder="Max Budget (INR)" />
                  <input type="number" value={prefAreaMin} onChange={e => setPrefAreaMin(e.target.value)} placeholder="Min Area (Sq.Ft)" />
                  <input type="text" value={prefNotes} onChange={e => setPrefNotes(e.target.value)} placeholder="Preference notes" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-primary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Customer Interests</button>
                </form>
              )}
            </section>

            {/* 4. Unified Explainable Retention, Reply Understanding & Customer Insights */}
            <section className="c360-section" aria-label="AI-generated Customer Insights">
              <div className="c360-section-head">
                <h5 className="c360-section-title"><Sparkles size={14} color="#38bdf8" /> Explainable Retention &amp; Customer Insights</h5>
                {selectedProfile.explainableRetention?.churnRiskBand && (
                  <span style={{ fontSize: '0.7rem', padding: '0.16rem 0.5rem', borderRadius: 999, background: selectedProfile.explainableRetention.churnRiskBand === 'HIGH' ? 'rgba(239,68,68,0.16)' : selectedProfile.explainableRetention.churnRiskBand === 'INSUFFICIENT_DATA' ? 'rgba(148,163,184,0.16)' : 'rgba(56,189,248,0.16)', color: selectedProfile.explainableRetention.churnRiskBand === 'HIGH' ? '#fca5a5' : selectedProfile.explainableRetention.churnRiskBand === 'INSUFFICIENT_DATA' ? '#cbd5e1' : '#7dd3fc' }}>
                    {String(selectedProfile.explainableRetention.churnRiskBand).replace(/_/g, ' ')}
                  </span>
                )}
              </div>
              {selectedProfile.explainableRetention && (
                <div style={{ padding: '0.65rem 0.75rem', background: 'rgba(15,23,42,0.75)', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 8, fontSize: '0.76rem', color: '#e2e8f0', display: 'flex', flexDirection: 'column', gap: '0.35rem', marginBottom: '0.45rem' }}>
                  <div>{selectedProfile.explainableRetention.humanSummary}</div>
                  {selectedProfile.explainableRetention.recommendations?.[0] && (
                    <div style={{ fontSize: '0.73rem', color: '#cbd5e1', display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                      <div><strong style={{ color: '#94a3b8' }}>What we noticed:</strong> {selectedProfile.explainableRetention.recommendations[0].whatWeNoticed}</div>
                      <div><strong style={{ color: '#94a3b8' }}>Why it matters:</strong> {selectedProfile.explainableRetention.recommendations[0].whyItMatters}</div>
                      <div><strong style={{ color: '#34d399' }}>Recommended next action:</strong> {selectedProfile.explainableRetention.recommendations[0].recommendedAction}</div>
                      <div style={{ color: '#94a3b8' }}>Confidence: {selectedProfile.explainableRetention.recommendations[0].confidence} — {selectedProfile.explainableRetention.recommendations[0].confidenceReason}</div>
                    </div>
                  )}
                  {selectedProfile.explainableRetention.uncertaintyNotice && (
                    <div style={{ fontSize: '0.72rem', color: '#fde68a' }}>{selectedProfile.explainableRetention.uncertaintyNotice}</div>
                  )}
                </div>
              )}
              {Array.isArray(selectedProfile.replyClassifications) && selectedProfile.replyClassifications.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', marginBottom: '0.45rem' }}>
                  <div style={{ fontSize: '0.7rem', color: '#94a3b8', fontWeight: 600 }}>Classified Customer Replies ({selectedProfile.replyClassifications.length})</div>
                  {selectedProfile.replyClassifications.slice(0, 3).map((rc: any) => (
                    <div key={rc.id} style={{ padding: '0.45rem 0.65rem', background: '#070b14', border: '1px solid var(--border-subtle)', borderRadius: 6, fontSize: '0.73rem', color: '#cbd5e1' }}>
                      <strong style={{ color: '#7dd3fc' }}>{String(rc.reviewed_intent || rc.intent).replace(/_/g, ' ')}</strong> ({rc.channel}, {Math.round(Number(rc.confidence || 0) * 100)}%){rc.requires_human_review && rc.review_status === 'PENDING_REVIEW' ? ' · Needs Review' : ''} — “{String(rc.message_text || '').slice(0, 120)}”
                    </div>
                  ))}
                </div>
              )}
              {Array.isArray(selectedProfile.relationshipInsights) && selectedProfile.relationshipInsights.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                  {selectedProfile.relationshipInsights.slice(0, 5).map((ins: any, idx: number) => (
                    <div key={idx} style={{ padding: '0.55rem 0.7rem', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 8, fontSize: '0.76rem', color: '#cbd5e1' }}>
                      <strong style={{ color: '#7dd3fc' }}>{String(ins.insightType).replace(/_/g, ' ')}:</strong> {ins.explanation}
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>No automated relationship insights generated yet. Use Ask AI above for a live summary.</div>
              )}
              {Array.isArray(selectedProfile.recommendations) && selectedProfile.recommendations.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', marginTop: '0.25rem' }}>
                  {selectedProfile.recommendations.slice(0, 4).map((rec: any) => (
                    <div key={rec.id} style={{ padding: '0.5rem 0.7rem', background: '#070b14', border: '1px solid var(--border-subtle)', borderRadius: 8, fontSize: '0.75rem', color: '#cbd5e1' }}>
                      <strong style={{ color: '#34d399' }}>{rec.title}</strong> — {rec.explanation}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {/* ==================== TAB: DOCUMENTS ==================== */}
        {profileTab === 'DOCUMENTS' && (
          <CustomerSpace2ManagerPanel
            customerId={customer.id}
            customerName={customer.customer_name || 'Customer'}
            mode="DOCUMENTS"
            catalogProjects={projects}
          />
        )}

        {/* ==================== TAB: PERSONAL QR ==================== */}
        {profileTab === 'QR' && (
          <CustomerSpace2ManagerPanel
            customerId={customer.id}
            customerName={customer.customer_name || 'Customer'}
            mode="QR"
            catalogProjects={projects}
            onRotateSpaceToken={async () => {
              await props.onLoadPersonalSpace(customer.id, true);
            }}
            onRevokeSpaceToken={async () => {
              await props.onRevokePersonalSpace();
            }}
          />
        )}

        {/* ==================== TAB 2: PROJECTS & BOOKINGS ==================== */}
        {profileTab === 'PROJECTS' && (
          <>
            <CustomerSpace2ManagerPanel
              customerId={customer.id}
              customerName={customer.customer_name || 'Customer'}
              mode="PROJECTS"
              catalogProjects={projects}
            />
            <CustomerSpace2ManagerPanel
              customerId={customer.id}
              customerName={customer.customer_name || 'Customer'}
              mode="BOOKINGS"
              catalogProjects={projects}
            />
            <section className="c360-section" aria-label="Projects and Purchases">
              <div className="c360-section-head" style={{ flexWrap: 'wrap', gap: '0.45rem' }}>
                <h5 className="c360-section-title"><ShoppingBag size={14} color="#38bdf8" /> Projects &amp; Purchases ({selectedProfile.purchases?.length || 0})</h5>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowRecordPurchaseForm(v => !v)}>
                    <Plus size={12} /> {showRecordPurchaseForm ? 'Close' : 'Record Purchase'}
                  </button>
                  {props.onClearCustomerPurchases && (selectedProfile.purchases?.length || 0) > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.4)' }}
                      onClick={() => void props.onClearCustomerPurchases!(customer.id, customer.customer_name || 'Customer')}
                    >
                      <Trash2 size={12} /> Clear This Customer&apos;s Purchase History
                    </button>
                  )}
                </div>
              </div>
              {(!selectedProfile.purchases || selectedProfile.purchases.length === 0) ? (
                <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>No purchases have been recorded for this customer yet.</div>
              ) : (
                selectedProfile.purchases.map((p: any) => (
                  <div key={p.id} style={{ padding: '0.65rem 0.75rem', background: '#070b14', border: '1px solid var(--border-subtle)', borderRadius: 8, fontSize: '0.79rem', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.55rem' }}>
                    <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                      <div style={{ fontWeight: 700, color: '#fff', wordBreak: 'break-word' }}>
                        {p.project_name || p.project_name_raw || 'Unlinked Project'}
                        {p.property_number || p.property_number_raw ? ` · Unit ${p.property_number || p.property_number_raw}` : ''}
                      </div>
                      <div style={{ color: '#94a3b8', marginTop: 3 }}>
                        Amount: <strong style={{ color: '#e2e8f0' }}>{p.amount !== null ? `${p.currency} ${Number(p.amount).toLocaleString()}` : '—'}</strong> · Date: {p.purchase_date || '—'} · {p.transaction_status} ({humanizeVerificationLabel(p.verification_status)})
                      </div>
                    </div>
                    {(props.onEditPurchase || props.onDeletePurchase) && (
                      <div style={{ display: 'flex', gap: '0.35rem', flexShrink: 0 }}>
                        {props.onEditPurchase && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            style={{ fontSize: '0.72rem', padding: '0.2rem 0.5rem' }}
                            onClick={() => props.onEditPurchase!(p)}
                          >
                            Edit
                          </button>
                        )}
                        {props.onDeletePurchase && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            style={{ fontSize: '0.72rem', padding: '0.2rem 0.5rem', color: '#fca5a5', borderColor: 'rgba(248,113,113,0.35)' }}
                            onClick={() => void props.onDeletePurchase!(p)}
                          >
                            <Trash2 size={11} /> Delete
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ))
              )}

              {showRecordPurchaseForm && (
                <form onSubmit={props.onRecordPurchase} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.45rem', marginTop: '0.35rem' }}>
                  <select value={purchProjectId} onChange={e => setPurchProjectId(e.target.value)}>
                    <option value="">Project (Optional)</option>
                    {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <input type="number" step="0.01" value={purchAmount} onChange={e => setPurchAmount(e.target.value)} placeholder="Amount (INR)" />
                  <input type="date" value={purchDate} onChange={e => setPurchDate(e.target.value)} />
                  <input type="text" value={purchRef} onChange={e => setPurchRef(e.target.value)} placeholder="Reference #" />
                  <button type="submit" className="btn btn-primary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Purchase</button>
                </form>
              )}
            </section>

            <section className="c360-section" aria-label="Property Matching History">
              <h5 className="c360-section-title"><Building2 size={14} color="#38bdf8" /> Property Matching History ({selectedProfile.matchingHistory?.length || 0})</h5>
              {Array.isArray(selectedProfile.matchingHistory) && selectedProfile.matchingHistory.length > 0 ? (
                selectedProfile.matchingHistory.slice(0, 6).map((run: any) => (
                  <div key={run.id} style={{ padding: '0.55rem 0.7rem', background: '#070b14', borderRadius: 8, border: '1px solid var(--border-subtle)', fontSize: '0.76rem', color: '#94a3b8' }}>
                    <strong style={{ color: '#e2e8f0' }}>{run.matchedCount} matched</strong> / {run.candidateCount} evaluated · {run.algorithmVersion} (v{run.configVersion}) · {run.createdAt ? new Date(run.createdAt).toLocaleDateString() : ''}
                  </div>
                ))
              ) : (
                <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>No property matching runs recorded for this customer yet.</div>
              )}
            </section>
          </>
        )}

        {/* ==================== TAB 3: FOLLOW-UPS ==================== */}
        {profileTab === 'FOLLOWUPS' && (
          <section className="c360-section" aria-label="Follow-ups">
            <div className="c360-section-head">
              <h5 className="c360-section-title"><CalendarClock size={14} color="#38bdf8" /> Scheduled Follow-ups ({selectedProfile.followups?.length || 0})</h5>
              <button type="button" className="btn btn-primary btn-sm" disabled={isDeleted} onClick={() => setShowScheduleFollowup(true)}>
                <Plus size={12} /> Schedule Follow-up
              </button>
            </div>
            {(!selectedProfile.followups || selectedProfile.followups.length === 0) ? (
              <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>No follow-ups scheduled for this customer yet.</div>
            ) : (
              selectedProfile.followups.map((f: any) => {
                const isOpen = ['OPEN', 'PENDING'].includes(String(f.status || '').toUpperCase());
                return (
                  <div key={f.id} style={{ padding: '0.6rem 0.75rem', background: '#070b14', border: '1px solid var(--border-subtle)', borderRadius: 8, fontSize: '0.78rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <div>
                      <strong style={{ color: '#f8fafc' }}>{f.title}</strong>
                      <div style={{ color: '#94a3b8', fontSize: '0.73rem', marginTop: 2 }}>
                        Status: <strong style={{ color: isOpen ? '#fbbf24' : '#34d399' }}>{f.status}</strong> · Due {new Date(f.due_at).toLocaleString()}
                      </div>
                    </div>
                    {isOpen && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void props.onCompleteInlineFollowup(f.id)}>
                        <CheckCircle2 size={12} /> Mark Completed
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </section>
        )}

        {/* ==================== TAB 4: COMMUNICATIONS ==================== */}
        {profileTab === 'COMMUNICATIONS' && (
          <>
            <section className="c360-section" aria-label="Communication Activity">
              <div className="c360-section-head">
                <h5 className="c360-section-title"><Send size={14} color="#38bdf8" /> Communication Activity ({commHistory.length})</h5>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void props.onRefreshCommHistory(customer.id)}>
                  <RefreshCw size={12} /> Refresh
                </button>
              </div>
              {commHistoryLoading ? (
                <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Loading communication history…</div>
              ) : commHistory.length === 0 ? (
                <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>No WhatsApp, SMS, or email communications recorded for this customer yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  {commHistory.slice(0, 25).map((ev: any) => {
                    const st = COMM_STATUS_STYLE[ev.status] || { label: String(ev.status).replace(/_/g, ' '), color: '#7dd3fc', bg: 'rgba(56,189,248,0.14)' };
                    return (
                      <div key={ev.id} style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', fontSize: '0.77rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                          <strong style={{ color: '#fff' }}>{ev.title}</strong>
                          <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.14rem 0.5rem', borderRadius: 999, background: st.bg, color: st.color }}>
                            {st.label}
                          </span>
                        </div>
                        <div style={{ color: '#94a3b8', marginTop: 3 }}>
                          {String(ev.channel).replace(/_/g, ' ')} · {ev.deliveryMode === 'MANUAL_ASSISTED' ? 'Manual Assisted' : 'Automated Provider'} · {ev.recipientAddress || '—'} · {ev.timestamp ? new Date(ev.timestamp).toLocaleString() : ''}
                        </div>
                        {ev.errorMessage && <div style={{ color: '#fca5a5', marginTop: 3 }}>{ev.errorMessage}</div>}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="c360-section" aria-label="Consent and Campaign Participation">
              <h5 className="c360-section-title"><ShieldCheck size={14} color="#34d399" /> Channel Consent &amp; Campaign Participation</h5>
              {Array.isArray(selectedProfile.consents) && selectedProfile.consents.length > 0 ? (
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {selectedProfile.consents.map((c: any) => (
                    <span key={c.id} style={{ fontSize: '0.73rem', padding: '0.24rem 0.55rem', borderRadius: 999, background: '#070b14', border: '1px solid var(--border-subtle)', color: c.consent_status === 'OPTED_IN' ? '#6ee7b7' : c.consent_status === 'OPTED_OUT' ? '#fca5a5' : '#fbbf24' }}>
                      {String(c.channel_type).replace(/_/g, ' ')}: {c.consent_status === 'OPTED_IN' ? 'Opted In' : c.consent_status === 'OPTED_OUT' ? 'Opted Out' : 'Unconfirmed'}
                    </span>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: '0.76rem', color: '#fbbf24' }}>Marketing communication consents have not been confirmed yet.</div>
              )}

              {Array.isArray(selectedProfile.campaignParticipation) && selectedProfile.campaignParticipation.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', marginTop: '0.25rem' }}>
                  {selectedProfile.campaignParticipation.slice(0, 6).map((cp: any) => (
                    <div key={`${cp.snapshotId}-${cp.campaignId}`} style={{ padding: '0.5rem 0.65rem', background: '#070b14', borderRadius: 6, fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{cp.campaignName}</strong> ({cp.channelType}) · {cp.eligibilityStatus}
                      {cp.exclusionReason ? ` — ${cp.exclusionReason}` : ''}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {/* ==================== TAB 5: RELATIONSHIP SPACE ==================== */}
        {profileTab === 'SPACE' && (
          <section className="c360-section" aria-label="Relationship Space" style={{ borderColor: 'rgba(56,189,248,0.32)' }}>
            <div className="c360-section-head">
              <h5 className="c360-section-title"><Link2 size={14} color="#38bdf8" /> Permanent Customer Relationship Space</h5>
              <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.16rem 0.55rem', borderRadius: 999, background: spaceStatusColor.bg, color: spaceStatusColor.color }}>
                {spaceStatusColor.label}
              </span>
            </div>

            {personalSpace?.shortRelationshipPath ? (
              <>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.35rem', fontSize: '0.72rem' }}>
                    <span style={{ color: '#94a3b8' }}>Permanent Customer URL</span>
                    <span style={{ fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: 999, background: personalSpace.externalShareSafe ? 'rgba(16,185,129,0.16)' : 'rgba(251,191,36,0.16)', color: personalSpace.externalShareSafe ? '#34d399' : '#fbbf24' }}>
                      {personalSpace.externalShareSafe ? 'Verified HTTPS' : personalSpace.urlMode === 'LOCAL_DEVELOPMENT' ? 'Preview Link' : 'Domain Pending'}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.8rem', color: '#e2e8f0', wordBreak: 'break-all', padding: '0.6rem 0.75rem', borderRadius: 8, background: '#070b14', border: '1px solid rgba(56,189,248,0.28)' }}>
                    {personalSpace.effectiveUrl || personalSpace.shareUrl || personalSpace.localPreviewUrl || personalSpace.shortRelationshipPath}
                  </div>
                </div>
                {personalSpace.shareWarning && (
                  <div style={{ fontSize: '0.74rem', color: '#fbbf24' }}>{personalSpace.shareWarning}</div>
                )}
                <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', fontSize: '0.74rem', color: '#94a3b8' }}>
                  <span>Last shared: <strong style={{ color: '#e2e8f0' }}>{personalSpace.lastSharedAt ? new Date(personalSpace.lastSharedAt).toLocaleString() : 'Never shared yet'}</strong></span>
                  <span>Last visited: <strong style={{ color: '#e2e8f0' }}>{personalSpace.lastAccessedAt ? new Date(personalSpace.lastAccessedAt).toLocaleString() : 'Not visited yet'}</strong></span>
                </div>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      const toCopy =
                        personalSpace.effectiveUrl ||
                        personalSpace.shareUrl ||
                        personalSpace.localPreviewUrl ||
                        `${window.location.origin}${personalSpace.shortRelationshipPath}`;
                      try {
                        navigator.clipboard.writeText(toCopy);
                        props.onNotice(
                          personalSpace.externalShareSafe
                            ? 'Permanent Relationship Space link copied.'
                            : 'Preview Relationship Space link copied (internal review only).'
                        );
                      } catch {}
                      void props.onLogUrlCopied(customer.id);
                    }}
                  >
                    <Copy size={12} /> Copy Link
                  </button>
                  <a
                    href={personalSpace.effectiveUrl || personalSpace.shortRelationshipPath}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn btn-secondary btn-sm"
                    style={{ textDecoration: 'none' }}
                  >
                    <ExternalLink size={12} /> Preview
                  </a>
                  {props.onOpenCommunicationCenter && !isDeleted && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => props.onOpenCommunicationCenter!([customer.id], 'WHATSAPP_MESSENGER')}
                    >
                      <Send size={12} /> Share Link
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={isDeleted}
                    onClick={() => {
                      if (window.confirm('Rotate this customer’s permanent link? Their previous link will stop working immediately.')) {
                        void props.onLoadPersonalSpace(customer.id, true);
                      }
                    }}
                  >
                    <RefreshCw size={12} /> Rotate Link
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ color: '#fca5a5' }}
                    onClick={() => {
                      if (window.confirm('Revoke access to this customer’s personal space? Their current link will stop working immediately.')) {
                        void props.onRevokePersonalSpace();
                      }
                    }}
                  >
                    <ShieldAlert size={12} /> Revoke Access
                  </button>
                </div>
              </>
            ) : personalSpace?.status === 'REVOKED' ? (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <span style={{ fontSize: '0.78rem', color: '#fca5a5' }}>
                  This customer&apos;s previous link was revoked and no longer works.
                </span>
                {!isDeleted && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void props.onLoadPersonalSpace(customer.id, true)}>
                    Issue New Permanent Link
                  </button>
                )}
              </div>
            ) : (
              <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Preparing permanent personal space link…</div>
            )}

            {/* Live Communication Worker & 12-State Push Delivery Diagnostics */}
            <WorkerAndPushPipelineBadge diagnostics={pushDiagnostics} />

            {/* Sharing History */}
            <div style={{ marginTop: '0.4rem', paddingTop: '0.65rem', borderTop: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                Relationship Space Sharing &amp; Access History
              </div>
              {(() => {
                const spaceEvents = (selectedProfile.relationshipSpace?.sharingHistory || []).map((se: any) => ({
                  id: se.id,
                  label: SPACE_EVENT_LABELS[se.eventType] || String(se.eventType).replace(/_/g, ' '),
                  detail: `Actor: ${se.actorType || 'STAFF'}`,
                  ts: se.createdAt,
                }));
                const shareComms = (commHistory || [])
                  .filter((ev: any) => /link|relationship|space/i.test(String(ev.title || '')))
                  .map((ev: any) => ({
                    id: `sh_${ev.id}`,
                    label: `${ev.title} (${COMM_STATUS_STYLE[ev.status]?.label || ev.status})`,
                    detail: `${String(ev.channel).replace(/_/g, ' ')} · ${ev.recipientAddress || ''}`,
                    ts: ev.timestamp,
                  }));
                const combined = [...spaceEvents, ...shareComms].sort((a, b) => (b.ts || '').localeCompare(a.ts || '')).slice(0, 12);
                if (combined.length === 0) {
                  return <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>No sharing or access events recorded yet.</div>;
                }
                return combined.map(ev => (
                  <div key={ev.id} style={{ padding: '0.45rem 0.65rem', background: '#070b14', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.74rem', color: '#94a3b8' }}>
                    <strong style={{ color: '#e2e8f0' }}>{ev.label}</strong> · {ev.detail} · {ev.ts ? new Date(ev.ts).toLocaleString() : ''}
                  </div>
                ));
              })()}
            </div>
          </section>
        )}

        {/* ==================== TAB 6: TIMELINE & DETAILS ==================== */}
        {profileTab === 'TIMELINE' && (
          <>
            <section className="c360-section" aria-label="Relationship Timeline">
              <div className="c360-section-head">
                <h5 className="c360-section-title"><Clock size={14} color="#38bdf8" /> Relationship Timeline ({filteredTimeline.length})</h5>
              </div>

              {/* Timeline Activity Filters */}
              <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }} role="group" aria-label="Filter customer timeline">
                {[
                  { key: 'ALL' as TimelineFilterKey, label: 'All Activity' },
                  { key: 'UPDATES' as TimelineFilterKey, label: 'Customer Updates' },
                  { key: 'PURCHASES' as TimelineFilterKey, label: 'Purchases' },
                  { key: 'FOLLOWUPS' as TimelineFilterKey, label: 'Follow-ups' },
                  { key: 'COMMUNICATIONS' as TimelineFilterKey, label: 'Communications' },
                  { key: 'SPACE' as TimelineFilterKey, label: 'Relationship Space' },
                ].map(f => (
                  <button
                    key={f.key}
                    type="button"
                    className={`btn btn-sm ${timelineFilter === f.key ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ fontSize: '0.71rem', padding: '0.24rem 0.58rem' }}
                    onClick={() => {
                      setTimelineFilter(f.key);
                      setTimelineLimit(15);
                    }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {filteredTimeline.length === 0 ? (
                <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>No business events match this timeline filter yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  {filteredTimeline.slice(0, timelineLimit).map(ev => (
                    <div key={ev.id} style={{ padding: '0.62rem 0.78rem', background: '#070b14', border: '1px solid var(--border-subtle)', borderRadius: 8, fontSize: '0.77rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.35rem' }}>
                        <strong style={{ color: '#f1f5f9' }}>{ev.title}</strong>
                        <div style={{ display: 'flex', gap: '0.35rem', alignItems: 'center', flexWrap: 'wrap' }}>
                          {ev.badge && (
                            <span style={{ fontSize: '0.67rem', fontWeight: 700, padding: '0.1rem 0.48rem', borderRadius: 999, color: ev.badge.color, background: ev.badge.bg }}>
                              {ev.badge.label}
                            </span>
                          )}
                          <span style={{ fontSize: '0.67rem', color: '#7dd3fc', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(56,189,248,0.12)' }}>
                            {ev.categoryLabel}
                          </span>
                        </div>
                      </div>
                      <div style={{ color: '#94a3b8', marginTop: 3 }}>
                        {ev.subtitle ? `${ev.subtitle} · ` : ''}
                        {formatHumanDateTime(ev.timestamp)}
                      </div>
                      {ev.steps && ev.steps.length > 0 && (
                        <ul style={{ margin: '0.4rem 0 0', paddingLeft: '1.15rem', color: '#cbd5e1', fontSize: '0.73rem', display: 'flex', flexDirection: 'column', gap: '0.18rem' }}>
                          {ev.steps.map((st, idx) => (
                            <li key={idx}>
                              {st.label} <span style={{ color: '#64748b' }}>({formatHumanDateTime(st.timestamp)})</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                  {filteredTimeline.length > timelineLimit && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setTimelineLimit(prev => prev + 15)}
                    >
                      Show more activity ({filteredTimeline.length - timelineLimit} remaining)
                    </button>
                  )}
                </div>
              )}
            </section>

            {/* Collapsible Admin Diagnostics */}
            <details className="c360-section">
              <summary style={{ cursor: 'pointer', fontSize: '0.78rem', fontWeight: 700, color: '#94a3b8' }}>
                Internal Record Details, Source Provenance &amp; Aliases (Admin)
              </summary>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginTop: '0.55rem' }}>
                {selectedProfile.dataReliability && (
                  <div style={{ fontSize: '0.73rem', color: '#94a3b8' }}>
                    Diagnostic completeness: {selectedProfile.dataReliability.completenessScore}% · Trust status: {selectedProfile.dataReliability.overallTrustStatus}
                  </div>
                )}
                <div>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                    <FileText size={12} /> Record Provenance ({selectedProfile.provenance?.length || 0})
                  </div>
                  {(selectedProfile.provenance || []).map((pv: any) => (
                    <div key={pv.id} style={{ padding: '0.45rem 0.6rem', background: '#070b14', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.72rem', color: '#94a3b8' }}>
                      <strong>{pv.source_filename || 'Manual Entry'}</strong> {pv.source_row ? `(Row #${pv.source_row})` : ''} · {pv.entity_type} · {humanizeVerificationLabel(pv.verification_status)}
                    </div>
                  ))}
                </div>
                <div>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                    Source Identifiers &amp; Aliases ({selectedProfile.aliases?.length || 0})
                  </div>
                  {(selectedProfile.aliases || []).map((al: any) => (
                    <div key={al.id} style={{ padding: '0.4rem 0.6rem', background: '#070b14', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.72rem', color: '#94a3b8' }}>
                      <strong>{String(al.alias_type).replace(/_/g, ' ')}:</strong> {al.raw_value}
                      {al.source_system ? ` · ${al.source_system}` : ''} ({humanizeVerificationLabel(al.verification_status)})
                    </div>
                  ))}
                  <form onSubmit={props.onAddIdentifier} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.4rem', marginTop: '0.4rem' }}>
                    <select value={idType} onChange={e => setIdType(e.target.value as any)}>
                      <option value="EXTERNAL_CODE">External Code</option>
                      <option value="ALTERNATE_NAME">Alternate Name</option>
                    </select>
                    <input type="text" value={idSystem} onChange={e => setIdSystem(e.target.value)} placeholder="Source System (e.g., Tally)" />
                    <input type="text" value={idValue} onChange={e => setIdValue(e.target.value)} placeholder="Identifier value" style={{ gridColumn: '1 / -1' }} />
                    <button type="submit" className="btn btn-secondary btn-sm" style={{ gridColumn: '1 / -1' }}>+ Add Source Identifier</button>
                  </form>
                </div>
                {Array.isArray(selectedProfile.mergeHistory) && selectedProfile.mergeHistory.length > 0 && (
                  <div>
                    <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                      Merge History ({selectedProfile.mergeHistory.length})
                    </div>
                    {selectedProfile.mergeHistory.map((mh: any) => (
                      <div key={mh.id} style={{ padding: '0.45rem 0.6rem', background: '#070b14', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.73rem', color: '#94a3b8' }}>
                        Status: <strong style={{ color: mh.status === 'COMPLETED' ? '#34d399' : '#fbbf24' }}>{mh.status}</strong> · Preserved {mh.reassigned_contacts_count} contact(s) &amp; {mh.reassigned_purchases_count} purchase(s)
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>
          </>
        )}
      </div>

      {/* SAFE DELETE CUSTOMER CONFIRMATION MODAL */}
      {deleteModal.open && (
        <div className="c360-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="delete-customer-title">
          <form className="c360-modal" onSubmit={props.onConfirmDeleteCustomer}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
              <h4 id="delete-customer-title" style={{ margin: 0, color: '#fca5a5', display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '1rem' }}>
                <Trash2 size={16} /> Delete Customer
              </h4>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setDeleteModal((prev: any) => ({ ...prev, open: false }))}
              >
                <X size={14} />
              </button>
            </div>

            <div style={{ padding: '0.7rem 0.85rem', borderRadius: 8, background: '#070b14', border: '1px solid var(--border-subtle)', fontSize: '0.82rem' }}>
              <div style={{ color: '#fff', fontWeight: 700 }}>{customer.customer_name}</div>
              <div style={{ color: '#94a3b8', fontSize: '0.74rem', marginTop: 2 }}>
                Identifier: {customer.external_customer_code || customer.id}
              </div>
            </div>

            {deleteModal.loading ? (
              <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>Evaluating customer dependencies and retention policy…</div>
            ) : deleteModal.impact ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem', fontSize: '0.78rem', color: '#cbd5e1' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.4rem' }}>
                  <div style={{ padding: '0.45rem 0.6rem', borderRadius: 6, background: '#0f172a' }}>Purchases: <strong>{deleteModal.impact.dependencies.purchasesCount}</strong></div>
                  <div style={{ padding: '0.45rem 0.6rem', borderRadius: 6, background: '#0f172a' }}>Communications: <strong>{deleteModal.impact.dependencies.communicationsCount}</strong></div>
                  <div style={{ padding: '0.45rem 0.6rem', borderRadius: 6, background: '#0f172a' }}>Follow-ups: <strong>{deleteModal.impact.dependencies.followupsCount}</strong></div>
                  <div style={{ padding: '0.45rem 0.6rem', borderRadius: 6, background: '#0f172a' }}>Active Links: <strong>{deleteModal.impact.dependencies.activeRelationshipSpaces}</strong></div>
                </div>
                <div style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.3)', color: '#fde68a', fontSize: '0.76rem' }}>
                  <strong>Consequences (Safe Soft Delete — Default):</strong>
                  <ul style={{ margin: '0.3rem 0 0', paddingLeft: '1.15rem' }}>
                    <li>Removes customer from normal active CRM directory, campaigns, and bulk communications.</li>
                    <li>Immediately revokes their permanent Relationship Space access link.</li>
                    <li>Preserves immutable audit history and allows authorized admin recovery.</li>
                  </ul>
                </div>

                {deleteModal.impact.permanentDeleteAllowed ? (
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: '#fca5a5', fontSize: '0.77rem', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={deleteModal.permanent}
                      onChange={e => setDeleteModal((prev: any) => ({ ...prev, permanent: e.target.checked }))}
                    />
                    Permanently delete profile (Admin only — irreversible; audit record preserved)
                  </label>
                ) : deleteModal.impact.permanentDeleteBlockedReason ? (
                  <div style={{ fontSize: '0.73rem', color: '#94a3b8' }}>
                    Permanent deletion unavailable: {deleteModal.impact.permanentDeleteBlockedReason}
                  </div>
                ) : null}
              </div>
            ) : null}

            {deleteModal.error && (
              <div role="alert" style={{ padding: '0.55rem 0.75rem', borderRadius: 6, background: 'rgba(239,68,68,0.16)', color: '#fca5a5', fontSize: '0.78rem' }}>
                {deleteModal.error}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              <label style={{ fontSize: '0.77rem', color: '#e2e8f0' }}>
                Type <strong style={{ color: '#fff' }}>{customer.customer_name}</strong> to confirm deletion:
              </label>
              <input
                type="text"
                required
                value={deleteModal.confirmName}
                onChange={e => setDeleteModal((prev: any) => ({ ...prev, confirmName: e.target.value }))}
                placeholder={`Type "${customer.customer_name}"`}
              />
              <input
                type="text"
                value={deleteModal.reason}
                onChange={e => setDeleteModal((prev: any) => ({ ...prev, reason: e.target.value }))}
                placeholder="Reason for deletion (optional, recorded in audit log)"
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setDeleteModal((prev: any) => ({ ...prev, open: false }))}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-sm"
                disabled={!confirmNameMatches || deleteModal.submitting || deleteModal.loading}
                style={{
                  background: confirmNameMatches ? '#dc2626' : '#334155',
                  color: '#fff',
                  border: 'none',
                  cursor: confirmNameMatches ? 'pointer' : 'not-allowed',
                }}
              >
                <Trash2 size={13} /> {deleteModal.submitting ? 'Deleting…' : deleteModal.permanent ? 'Permanently Delete Customer' : 'Confirm Soft Delete'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
});
Customer360Panel.displayName = 'Customer360Panel';
