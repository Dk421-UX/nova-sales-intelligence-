import React, { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Clock,
  Download,
  Edit3,
  Eye,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShoppingBag,
  Sparkles,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import {
  createCustomer360LoadCoordinator,
  ScopedCustomerRecords,
  selectScopedCustomerRecords,
} from '../../utils/customer360Loader.ts';
import {
  buildRelationshipSpaceWhatsAppMessage,
  buildWhatsAppClickToChatUrl,
  normalizePhoneForWhatsApp,
} from '../../utils/whatsappHelper.ts';
import { Project } from '../../types/models.ts';
import { LazyBoundary } from './LazyBoundary.tsx';
import {
  InstantSendUpdateInitialTarget,
  InstantSendUpdateModal,
} from './InstantSendUpdateModal.tsx';

const Customer360Panel = lazy(() =>
  import('./Customer360Panel.tsx').then(m => ({ default: m.Customer360Panel }))
);

const TRUST_BADGE_MAP: Record<string, { label: string; color: string; bg: string }> = {
  VERIFIED: { label: 'Verified', color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  SOURCE_BACKED: { label: 'From Company Records', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  NORMALIZED: { label: 'Standardized', color: '#a78bfa', bg: 'rgba(167,139,250,0.14)' },
  CONFLICTING: { label: 'Needs Review', color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  UNVERIFIED: { label: 'Not yet verified', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  UNKNOWN: { label: 'Not yet verified', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
};

interface CustomerMasterWorkspaceProps {
  organizationId: string;
  /** A committed upstream data mutation invalidates this workspace snapshot. */
  dataVersion?: number;
  projects: Project[];
  initialSubTab?: 'CUSTOMERS' | 'PURCHASES';
  embeddedInHub?: boolean;
  propertiesEnabled?: boolean;
  isAdmin?: boolean;
  initialCustomerId?: string | null;
  onInitialCustomerConsumed?: () => void;
  onFindMatchingProperties?: (customerId: string) => void;
  onOpenCampaigns?: () => void;
  onOpenCommunicationCenter?: (
    customerIds: string[],
    channel?: 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'SMS' | 'EMAIL'
  ) => void;
  onCustomersMutated?: () => void;
  onAskAi?: (
    prompt: string,
    context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }
  ) => void;
}

export const CustomerMasterWorkspace: React.FC<CustomerMasterWorkspaceProps> = ({
  organizationId,
  dataVersion = 0,
  projects,
  initialSubTab = 'CUSTOMERS',
  embeddedInHub = false,
  propertiesEnabled = false,
  isAdmin = false,
  initialCustomerId = null,
  onInitialCustomerConsumed,
  onFindMatchingProperties,
  onOpenCampaigns,
  onOpenCommunicationCenter,
  onCustomersMutated,
  onAskAi,
}) => {
  const loadEpochRef = useRef(0);
  const profileLoadCoordinatorRef = useRef(createCustomer360LoadCoordinator());
  const [profileLoading, setProfileLoading] = useState(false);
  const [subTab, setSubTab] = useState<'CUSTOMERS' | 'PURCHASES'>(initialSubTab);
  const [customers, setCustomers] = useState<any[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [page, setPage] = useState<number>(0);
  const pageSize = 50;
  const [purchases, setPurchases] = useState<any[]>([]);
  const [purchaseSummary, setPurchaseSummary] = useState<{
    totalCount: number;
    totalAmount: number;
    verifiedCount: number;
    archivedCount: number;
  } | null>(null);
  const [purchaseSearchQ, setPurchaseSearchQ] = useState('');
  const [searchQ, setSearchQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [segmentFilter, setSegmentFilter] = useState('');
  const [segments, setSegments] = useState<any[]>([]);
  const [selectingFiltered, setSelectingFiltered] = useState(false);
  const [selectionScope, setSelectionScope] = useState<'CUSTOM' | 'CURRENT_PAGE' | 'ALL_MATCHING'>('CUSTOM');
  const [dirMoreMenuOpen, setDirMoreMenuOpen] = useState(false);
  const [mobileCardMenuId, setMobileCardMenuId] = useState<string | null>(null);

  // Instant Send Update modal (direct operational sending — no Campaigns workflow)
  const [instantUpdateModal, setInstantUpdateModal] = useState<{
    open: boolean;
    target: InstantSendUpdateInitialTarget;
  }>({
    open: false,
    target: { mode: 'ALL_ELIGIBLE' },
  });

  // Direct Directory Single/Bulk/All Customer Deletion modal
  const [dirDeleteModal, setDirDeleteModal] = useState<{
    open: boolean;
    mode: 'ONE' | 'SELECTED' | 'ALL_ORG';
    targetCustomer?: { id: string; name: string } | null;
    loading: boolean;
    preview: any | null;
    confirmText: string;
    reason: string;
    permanent: boolean;
    submitting: boolean;
    activeJob: any | null;
    error: string | null;
  }>({
    open: false,
    mode: 'ONE',
    targetCustomer: null,
    loading: false,
    preview: null,
    confirmText: '',
    reason: '',
    permanent: false,
    submitting: false,
    activeJob: null,
    error: null,
  });

  // Purchase View / Edit / Delete / Clear modals
  const [viewPurchase, setViewPurchase] = useState<any | null>(null);
  const [editPurchaseModal, setEditPurchaseModal] = useState<{
    open: boolean;
    purchase: any | null;
    amount: string;
    purchaseDate: string;
    purchaseReference: string;
    transactionStatus: string;
    verificationStatus: string;
    notes: string;
    submitting: boolean;
    error: string | null;
  }>({
    open: false,
    purchase: null,
    amount: '',
    purchaseDate: '',
    purchaseReference: '',
    transactionStatus: 'RECORDED',
    verificationStatus: 'UNVERIFIED',
    notes: '',
    submitting: false,
    error: null,
  });
  const [deletePurchaseModal, setDeletePurchaseModal] = useState<{
    open: boolean;
    purchase: any | null;
    permanent: boolean;
    reason: string;
    submitting: boolean;
    error: string | null;
  }>({
    open: false,
    purchase: null,
    permanent: false,
    reason: '',
    submitting: false,
    error: null,
  });
  const [clearPurchasesModal, setClearPurchasesModal] = useState<{
    open: boolean;
    scope: 'CUSTOMER' | 'ORGANIZATION';
    customerId: string | null;
    customerName: string | null;
    loading: boolean;
    preview: any | null;
    permanent: boolean;
    confirmPhrase: string;
    reason: string;
    submitting: boolean;
    error: string | null;
  }>({
    open: false,
    scope: 'ORGANIZATION',
    customerId: null,
    customerName: null,
    loading: false,
    preview: null,
    permanent: false,
    confirmPhrase: '',
    reason: '',
    submitting: false,
    error: null,
  });
  const [sortBy, setSortBy] = useState<'NAME_ASC' | 'PURCHASES_DESC' | 'RECENT'>('RECENT');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [selectedProfile, setSelectedProfile] = useState<any | null>(null);
  const [profileTab, setProfileTab] = useState<'OVERVIEW' | 'DOCUMENTS' | 'PROJECTS' | 'QR' | 'FOLLOWUPS' | 'COMMUNICATIONS' | 'SPACE' | 'TIMELINE'>('OVERVIEW');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [showAddContactForm, setShowAddContactForm] = useState(false);
  const [showEditPrefsForm, setShowEditPrefsForm] = useState(false);
  const [showRecordPurchaseForm, setShowRecordPurchaseForm] = useState(false);
  const [editingContactId, setEditingContactId] = useState<string | null>(null);
  const [editingContactValue, setEditingContactValue] = useState('');
  const [editingContactVer, setEditingContactVer] = useState<'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED'>('UNVERIFIED');
  const [deleteModal, setDeleteModal] = useState<{
    open: boolean;
    loading: boolean;
    impact: any | null;
    confirmName: string;
    reason: string;
    permanent: boolean;
    submitting: boolean;
    error: string | null;
  }>({
    open: false,
    loading: false,
    impact: null,
    confirmName: '',
    reason: '',
    permanent: false,
    submitting: false,
    error: null,
  });

  const [selectedCustomerIds, setSelectedCustomerIds] = useState<string[]>([]);
  const [commHistory, setCommHistory] = useState<ScopedCustomerRecords<any> | null>(null);
  const [commHistoryLoading, setCommHistoryLoading] = useState(false);
  const [waManualItemId, setWaManualItemId] = useState<string | null>(null);
  const [showNewCustomer, setShowNewCustomer] = useState(false);
  const [creatingCustomer, setCreatingCustomer] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newCity, setNewCity] = useState('');

  // Inline contextual Log Interaction & Schedule Follow-up inside Customer 360
  const [showLogInteraction, setShowLogInteraction] = useState(false);
  const [interactionType, setInteractionType] = useState('FOLLOWUP_CALL');
  const [interactionTitle, setInteractionTitle] = useState('');
  const [showScheduleFollowup, setShowScheduleFollowup] = useState(false);
  const [quickFupTitle, setQuickFupTitle] = useState('');
  const [quickFupDueAt, setQuickFupDueAt] = useState(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 16));
  const [quickFupNotes, setQuickFupNotes] = useState('');

  // Edit customer inline state
  const [isEditingCustomer, setIsEditingCustomer] = useState(false);
  const [editName, setEditName] = useState('');
  const [editCity, setEditCity] = useState('');
  const [editAddress, setEditAddress] = useState('');
  const [editNotes, setEditNotes] = useState('');

  // Source identifier & recorded preferences state
  const [idType, setIdType] = useState<'EXTERNAL_CODE' | 'ALTERNATE_NAME'>('EXTERNAL_CODE');
  const [idValue, setIdValue] = useState('');
  const [idSystem, setIdSystem] = useState('');
  const [prefCities, setPrefCities] = useState('');
  const [prefBudgetMax, setPrefBudgetMax] = useState('');
  const [prefAreaMin, setPrefAreaMin] = useState('');
  const [prefFacing, setPrefFacing] = useState('');
  const [prefNotes, setPrefNotes] = useState('');

  // Quick add contact / purchase inside Customer 360
  const [contactType, setContactType] = useState<'PHONE' | 'ALTERNATE_PHONE' | 'EMAIL' | 'ALTERNATE_EMAIL'>('PHONE');
  const [contactValue, setContactValue] = useState('');

  // Persisted Personal Customer Space state (retrieved from backend on every Customer 360 open)
  const [personalSpace, setPersonalSpace] = useState<{
    customerId: string;
    status: string;
    shortRelationshipPath: string | null;
    shareUrl: string | null;
    localPreviewUrl: string | null;
    effectiveUrl: string | null;
    urlMode: 'PUBLIC_HTTPS' | 'LOCAL_DEVELOPMENT' | 'UNCONFIGURED';
    publicOriginStatus: string;
    externalShareSafe: boolean;
    diagnosticCode: string | null;
    shareWarning: string | null;
    lastAccessedAt: string | null;
    lastSharedAt: string | null;
    loading: boolean;
  } | null>(null);

  // Quick Individual Update publisher inside Customer 360
  const [showSendUpdate, setShowSendUpdate] = useState(false);
  const [updTitle, setUpdTitle] = useState('');
  const [updMessage, setUpdMessage] = useState('');
  const [updImageUrl, setUpdImageUrl] = useState('');
  const [updImageUploading, setUpdImageUploading] = useState(false);
  const [updCategory, setUpdCategory] = useState<'CUSTOMER_UPDATE' | 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'APPOINTMENT_REMINDER'>('CUSTOMER_UPDATE');
  const [updSending, setUpdSending] = useState(false);
  const [updPublishFeedback, setUpdPublishFeedback] = useState<{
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
  } | null>(null);
  const updDraftAttemptRef = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);
  const updInFlightRef = useRef(false);

  // WhatsApp click-to-chat composer state (user-initiated only; respects opt-outs)
  const [waComposer, setWaComposer] = useState<{
    customerId: string;
    customerName: string;
    rawPhone: string;
    displayE164: string;
    message: string;
    shortUrl: string | null;
    isLocalTestUrl?: boolean;
    optedOut: boolean;
    loadingLink: boolean;
    inlineError?: string | null;
    inlineNotice?: string | null;
    diagnosticCode?: string | null;
    localPreviewUrl?: string | null;
  } | null>(null);

  const [purchAmount, setPurchAmount] = useState('');
  const [purchProjectId, setPurchProjectId] = useState('');
  const [purchDate, setPurchDate] = useState('');
  const [purchRef, setPurchRef] = useState('');

  const loadData = async (
    epoch = loadEpochRef.current,
    overrides?: { page?: number; q?: string; status?: string; segmentId?: string; sortBy?: 'NAME_ASC' | 'PURCHASES_DESC' | 'RECENT'; targetSubTab?: 'CUSTOMERS' | 'PURCHASES' }
  ) => {
    setIsLoading(true);
    setErrorMsg(null);
    const activePage = overrides?.page ?? page;
    const activeQ = overrides?.q !== undefined ? overrides.q : searchQ;
    const activeStatus = overrides?.status !== undefined ? overrides.status : statusFilter;
    const activeSegment = overrides?.segmentId !== undefined ? overrides.segmentId : segmentFilter;
    const activeSort = overrides?.sortBy ?? sortBy;
    const activeSubTab = overrides?.targetSubTab ?? subTab;
    try {
      if (activeSubTab === 'PURCHASES') {
        const pRes = await api.listPurchases({
          search: purchaseSearchQ.trim() || undefined,
          limit: 150,
        });
        if (epoch !== loadEpochRef.current) return;
        setPurchases(pRes.purchases || []);
        setPurchaseSummary(pRes.summary || null);
      } else {
        const cRes = await api.listCustomers({
          q: activeQ || undefined,
          status: activeStatus || undefined,
          segmentId: activeSegment || undefined,
          sortBy: activeSort,
          limit: pageSize,
          offset: activePage * pageSize,
        });
        if (epoch !== loadEpochRef.current) return;
        const list = cRes.customers || [];
        setCustomers(list);
        setTotalCount(typeof cRes.totalCount === 'number' ? cRes.totalCount : list.length);
      }
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setErrorMsg(err?.message || 'Failed to load customer master records.');
    } finally {
      if (epoch === loadEpochRef.current) setIsLoading(false);
    }
  };

  // Lazy-load purchases only when switching to the Purchases sub-tab
  useEffect(() => {
    if (subTab === 'PURCHASES' && purchases.length === 0) {
      void loadData(loadEpochRef.current, { targetSubTab: 'PURCHASES' });
    }
  }, [subTab]);

  // Debounced live search when typing in the directory search box
  const searchMountedRef = useRef(false);
  useEffect(() => {
    if (!searchMountedRef.current) {
      searchMountedRef.current = true;
      return;
    }
    if (subTab !== 'CUSTOMERS') return;
    const timer = window.setTimeout(() => {
      setPage(0);
      void loadData(loadEpochRef.current, { page: 0, q: searchQ, targetSubTab: 'CUSTOMERS' });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchQ]);

  useEffect(() => {
    api
      .listCustomerSegments()
      .then(res => setSegments(res.segments || []))
      .catch(() => setSegments([]));
  }, [organizationId, dataVersion]);

  useEffect(() => {
    profileLoadCoordinatorRef.current.activate();
    return () => {
      profileLoadCoordinatorRef.current.dispose();
    };
  }, []);

  useEffect(() => {
    loadEpochRef.current += 1;
    profileLoadCoordinatorRef.current.close();
    setSelectedProfile(null);
    setPersonalSpace(null);
    setCommHistory(null);
    setWaComposer(null);
    setWaManualItemId(null);
    setIsEditingCustomer(false);
    setNoticeMsg(null);
    setErrorMsg(null);
    setPage(0);
    setCustomers([]);
    setTotalCount(0);
    setPurchases([]);
    void loadData(loadEpochRef.current, { page: 0 });
  }, [organizationId, dataVersion]);

  const loadPersonalSpaceForCustomer = async (
    customerId: string,
    rotateIfExists = false,
    expectedEpoch = profileLoadCoordinatorRef.current.getEpoch()
  ) => {
    const coord = profileLoadCoordinatorRef.current;
    setPersonalSpace(prev => ({
      customerId,
      status: prev?.customerId === customerId ? prev.status : 'LOADING',
      shortRelationshipPath: prev?.customerId === customerId ? prev.shortRelationshipPath : null,
      shareUrl: prev?.customerId === customerId ? prev.shareUrl : null,
      localPreviewUrl: prev?.customerId === customerId ? prev.localPreviewUrl : null,
      effectiveUrl: prev?.customerId === customerId ? prev.effectiveUrl : null,
      urlMode: prev?.customerId === customerId ? prev.urlMode : 'UNCONFIGURED',
      publicOriginStatus: prev?.customerId === customerId ? prev.publicOriginStatus : 'MISSING',
      externalShareSafe: prev?.customerId === customerId ? prev.externalShareSafe : false,
      diagnosticCode: prev?.customerId === customerId ? prev.diagnosticCode : null,
      shareWarning: prev?.customerId === customerId ? prev.shareWarning : null,
      lastAccessedAt: prev?.customerId === customerId ? prev.lastAccessedAt : null,
      lastSharedAt: prev?.customerId === customerId ? prev.lastSharedAt : null,
      loading: true,
    }));
    try {
      if (!rotateIfExists) {
        const existing = await api.getCustomerRelationshipSpace(customerId).catch(() => null);
        if (!coord.isCurrent(expectedEpoch, customerId)) return;
        const existingSpace = existing?.relationshipSpace?.space;
        if (existing && existingSpace?.status === 'REVOKED') {
          setPersonalSpace({
            customerId,
            status: 'REVOKED',
            shortRelationshipPath: null,
            shareUrl: null,
            localPreviewUrl: null,
            effectiveUrl: null,
            urlMode: 'UNCONFIGURED',
            publicOriginStatus: existing.publicOriginStatus || 'MISSING',
            externalShareSafe: false,
            diagnosticCode: 'RELATIONSHIP_SPACE_REVOKED',
            shareWarning: 'Access to this customer space has been revoked.',
            lastAccessedAt: existingSpace.lastAccessedAt || null,
            lastSharedAt: existingSpace.lastSharedAt || null,
            loading: false,
          });
          return;
        }
        // Reuse an already-active Relationship Space with an issued short path instead of
        // issuing a redundant POST /issue-short-link write on every Customer 360 open.
        if (
          existingSpace?.status === 'ACTIVE' &&
          (existing?.canonicalSharePath || existing?.shareUrl || existing?.effectiveUrl)
        ) {
          const shortPath = existing.canonicalSharePath || null;
          const resolvedLocal =
            existing.localPreviewUrl || (shortPath ? `${window.location.origin}${shortPath}` : null);
          const resolvedEffective = existing.effectiveUrl || existing.shareUrl || resolvedLocal;
          setPersonalSpace({
            customerId,
            status: 'ACTIVE',
            shortRelationshipPath: shortPath,
            shareUrl: existing.shareUrl || null,
            localPreviewUrl: resolvedLocal,
            effectiveUrl: resolvedEffective,
            urlMode:
              existing.urlMode ||
              (existing.shareUrl ? 'PUBLIC_HTTPS' : resolvedLocal ? 'LOCAL_DEVELOPMENT' : 'UNCONFIGURED'),
            publicOriginStatus: existing.publicOriginStatus || (existing.shareUrl ? 'VALID_HTTPS' : 'MISSING'),
            externalShareSafe: Boolean(existing.externalShareSafe && existing.shareUrl),
            diagnosticCode: existing.diagnosticCode || null,
            shareWarning: existing.shareWarning || null,
            lastAccessedAt: existingSpace.lastAccessedAt || null,
            lastSharedAt: existingSpace.lastSharedAt || null,
            loading: false,
          });
          return;
        }
      }
      const res = await api.issueShortRelationshipLink(customerId, rotateIfExists);
      if (!coord.isCurrent(expectedEpoch, customerId)) return;
      const resolvedLocal = res.localPreviewUrl || (res.shortRelationshipPath ? `${window.location.origin}${res.shortRelationshipPath}` : null);
      const resolvedEffective = res.effectiveUrl || res.shareUrl || resolvedLocal;
      setPersonalSpace({
        customerId,
        status: res.space?.status || 'ACTIVE',
        shortRelationshipPath: res.shortRelationshipPath || null,
        shareUrl: res.shareUrl || null,
        localPreviewUrl: resolvedLocal,
        effectiveUrl: resolvedEffective,
        urlMode: res.urlMode || (res.shareUrl ? 'PUBLIC_HTTPS' : resolvedLocal ? 'LOCAL_DEVELOPMENT' : 'UNCONFIGURED'),
        publicOriginStatus: res.publicOriginStatus || (res.shareUrl ? 'VALID_HTTPS' : 'MISSING'),
        externalShareSafe: Boolean(res.externalShareSafe && res.shareUrl),
        diagnosticCode: res.diagnosticCode || null,
        shareWarning: res.shareWarning || null,
        lastAccessedAt: res.space?.lastAccessedAt || null,
        lastSharedAt: res.space?.lastSharedAt || null,
        loading: false,
      });
    } catch (err: any) {
      if (!coord.isCurrent(expectedEpoch, customerId)) return;
      setPersonalSpace({
        customerId,
        status: 'UNAVAILABLE',
        shortRelationshipPath: null,
        shareUrl: null,
        localPreviewUrl: null,
        effectiveUrl: null,
        urlMode: 'UNCONFIGURED',
        publicOriginStatus: 'MISSING',
        externalShareSafe: false,
        diagnosticCode: 'SPACE_FETCH_FAILED',
        shareWarning: err?.message || 'Unable to load Relationship Space for this customer.',
        lastAccessedAt: null,
        lastSharedAt: null,
        loading: false,
      });
    }
  };

  const loadCustomerCommHistory = async (
    customerId: string,
    expectedEpoch = profileLoadCoordinatorRef.current.getEpoch()
  ) => {
    const coord = profileLoadCoordinatorRef.current;
    setCommHistoryLoading(true);
    try {
      const res = await api.getCustomerCommunicationHistory(customerId);
      if (!coord.isCurrent(expectedEpoch, customerId)) return;
      setCommHistory({ customerId, items: res.history || [] });
    } catch {
      if (!coord.isCurrent(expectedEpoch, customerId)) return;
      setCommHistory({ customerId, items: [] });
    } finally {
      if (coord.isCurrent(expectedEpoch, customerId)) {
        setCommHistoryLoading(false);
      }
    }
  };

  const handleOpenProfile = async (
    customerId: string,
    opts?: {
      initialWaComposer?: {
        customerId: string;
        customerName: string;
        rawPhone: string;
        displayE164: string;
        message: string;
        shortUrl: string | null;
        optedOut: boolean;
        loadingLink: boolean;
      } | null;
      keepCurrentTab?: boolean;
      forceRefresh?: boolean;
      keepUpdateDrawerOpen?: boolean;
    }
  ) => {
    const coord = profileLoadCoordinatorRef.current;
    await coord.openCustomer(customerId, {
      forceRefresh: opts?.forceRefresh,
      onDuplicateInFlight: () => {
        if (opts?.initialWaComposer) {
          setWaComposer(opts.initialWaComposer);
        }
      },
      onStart: ({ isSwitchingCustomer }) => {
        setProfileLoading(true);
        setErrorMsg(null);
        if (isSwitchingCustomer) {
          setNoticeMsg(null);
          setPersonalSpace(null);
          setCommHistory(null);
          setWaComposer(opts?.initialWaComposer ?? null);
          setWaManualItemId(null);
          setUpdPublishFeedback(null);
          updDraftAttemptRef.current = null;
          setDeleteModal({
            open: false,
            loading: false,
            impact: null,
            confirmName: '',
            reason: '',
            permanent: false,
            submitting: false,
            error: null,
          });
          if (!opts?.keepCurrentTab) {
            setProfileTab('OVERVIEW');
          }
        } else if (opts?.initialWaComposer) {
          setWaComposer(opts.initialWaComposer);
        }

        setIsEditingCustomer(false);
        if (!opts?.keepUpdateDrawerOpen) {
          setShowSendUpdate(false);
        }
        setShowLogInteraction(false);
        setShowScheduleFollowup(false);
        setMoreMenuOpen(false);
        setShowAddContactForm(false);
        setShowEditPrefsForm(false);
        setShowRecordPurchaseForm(false);
        setEditingContactId(null);
      },
      // Execute main profile, personal space, and communication history concurrently via Promise.allSettled
      fetchProfile: cid => api.getCustomer360(cid),
      fetchPersonalSpace: (cid, reqEpoch) => loadPersonalSpaceForCustomer(cid, false, reqEpoch),
      fetchCommHistory: (cid, reqEpoch) => loadCustomerCommHistory(cid, reqEpoch),
      onProfileSuccess: profile => {
        setSelectedProfile(profile);
        setEditName(profile?.customer?.customer_name || '');
        setEditCity(profile?.customer?.city || '');
        setEditAddress(profile?.customer?.address || '');
        setEditNotes(profile?.customer?.notes || '');
        setPrefCities(Array.isArray(profile?.preferences?.preferred_cities) ? profile.preferences.preferred_cities.join(', ') : '');
        setPrefBudgetMax(profile?.preferences?.budget_max != null ? String(profile.preferences.budget_max) : '');
        setPrefAreaMin(profile?.preferences?.preferred_area_min_sqft != null ? String(profile.preferences.preferred_area_min_sqft) : '');
        setPrefFacing(profile?.preferences?.preferred_facing || '');
        setPrefNotes(profile?.preferences?.notes || '');
      },
      onProfileError: (err: any) => {
        setErrorMsg(err?.message || 'Failed to load customer 360 profile.');
      },
      onProfileFinally: () => {
        setProfileLoading(false);
      },
    });
  };

  const handleCloseProfile = useCallback(() => {
    profileLoadCoordinatorRef.current.close();
    setSelectedProfile(null);
    setPersonalSpace(null);
    setCommHistory(null);
    setWaComposer(null);
    setWaManualItemId(null);
  }, []);

  const handleNotice = useCallback((msg: string) => setNoticeMsg(msg), []);
  const handleError = useCallback((msg: string) => setErrorMsg(msg), []);
  const handleIssueShortLink = useCallback(
    (cid: string, rotate?: boolean) => api.issueShortRelationshipLink(cid, Boolean(rotate)),
    []
  );
  const handleLogUrlCopied = useCallback(async (cid: string) => {
    await api.logRelationshipUrlCopied(cid).catch(() => {});
  }, []);

  const handleSelectAllFiltered = async () => {
    setSelectingFiltered(true);
    setDirMoreMenuOpen(false);
    setErrorMsg(null);
    try {
      const res = await api.listCustomerIds({
        q: searchQ || undefined,
        status: statusFilter || undefined,
        segmentId: segmentFilter || undefined,
        limit: 10000,
      });
      setSelectedCustomerIds(res.ids || []);
      setSelectionScope('ALL_MATCHING');
      setNoticeMsg(
        res.truncated
          ? `Selected first ${res.ids.length.toLocaleString()} of ${res.totalCount.toLocaleString()} matching customers across the organisation.`
          : `Selected all ${res.ids.length.toLocaleString()} matching customer(s) across every page in this organisation.`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to select all matching customers.');
    } finally {
      setSelectingFiltered(false);
    }
  };

  const openDirDeleteOne = async (cust: { id: string; customer_name: string }) => {
    setMobileCardMenuId(null);
    setDirMoreMenuOpen(false);
    setDirDeleteModal({
      open: true,
      mode: 'ONE',
      targetCustomer: { id: cust.id, name: cust.customer_name },
      loading: true,
      preview: null,
      confirmText: '',
      reason: '',
      permanent: false,
      submitting: false,
      activeJob: null,
      error: null,
    });
    try {
      const res = await api.getCustomerDeletionImpact(cust.id);
      setDirDeleteModal(prev => ({ ...prev, loading: false, preview: res.impact }));
    } catch (err: any) {
      setDirDeleteModal(prev => ({ ...prev, loading: false, error: err?.message || 'Unable to inspect customer dependencies.' }));
    }
  };

  const openDirDeleteSelected = async () => {
    if (selectedCustomerIds.length === 0) return;
    setDirMoreMenuOpen(false);
    if (selectedCustomerIds.length === 1) {
      const found = customers.find(c => c.id === selectedCustomerIds[0]);
      if (found) {
        await openDirDeleteOne(found);
        return;
      }
    }
    setDirDeleteModal({
      open: true,
      mode: 'SELECTED',
      targetCustomer: null,
      loading: true,
      preview: null,
      confirmText: '',
      reason: '',
      permanent: false,
      submitting: false,
      activeJob: null,
      error: null,
    });
    try {
      const res = await api.previewDataOperation({
        category: 'customers',
        operationType: 'DELETE_SELECTED',
        ids: selectedCustomerIds.slice(0, 2000),
      });
      setDirDeleteModal(prev => ({ ...prev, loading: false, preview: res.preview }));
    } catch (err: any) {
      setDirDeleteModal(prev => ({ ...prev, loading: false, error: err?.message || 'Unable to calculate selected customer impact.' }));
    }
  };

  const openDirDeleteAllOrg = async () => {
    setDirMoreMenuOpen(false);
    setDirDeleteModal({
      open: true,
      mode: 'ALL_ORG',
      targetCustomer: null,
      loading: true,
      preview: null,
      confirmText: '',
      reason: '',
      permanent: false,
      submitting: false,
      activeJob: null,
      error: null,
    });
    try {
      const res = await api.previewDataOperation({
        category: 'customers',
        operationType: 'CLEAR_ALL_ELIGIBLE',
      });
      setDirDeleteModal(prev => ({ ...prev, loading: false, preview: res.preview }));
    } catch (err: any) {
      setDirDeleteModal(prev => ({ ...prev, loading: false, error: err?.message || 'Only workspace administrators can preview Delete All Customers.' }));
    }
  };

  const handleSubmitDirDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    setDirDeleteModal(prev => ({ ...prev, submitting: true, error: null }));
    try {
      if (dirDeleteModal.mode === 'ONE' && dirDeleteModal.targetCustomer) {
        const res = await api.deleteCustomer(dirDeleteModal.targetCustomer.id, {
          confirmName: dirDeleteModal.confirmText.trim() || dirDeleteModal.targetCustomer.name,
          reason: dirDeleteModal.reason.trim() || null,
          permanent: dirDeleteModal.permanent,
        });
        const removedId = dirDeleteModal.targetCustomer.id;
        setDirDeleteModal(prev => ({ ...prev, open: false, submitting: false }));
        setSelectedCustomerIds(prev => prev.filter(id => id !== removedId));
        if (selectedProfile?.customer?.id === removedId) setSelectedProfile(null);
        setNoticeMsg(
          res.mode === 'PERMANENT_DELETE'
            ? `Customer "${res.customerName}" was permanently deleted and recorded in deletion history.`
            : `Customer "${res.customerName}" was removed from active lists, Relationship Space access revoked, and moved to Trash for recovery.`
        );
        await loadData();
        onCustomersMutated?.();
        return;
      }

      if (dirDeleteModal.mode === 'SELECTED') {
        const res = await api.executeDataOperation({
          category: 'customers',
          operationType: 'DELETE_SELECTED',
          ids: selectedCustomerIds.slice(0, 2000),
          reason: dirDeleteModal.reason.trim() || 'Directory bulk delete',
          asyncIfLarge: true,
        });
        if (res.job?.status === 'RUNNING' || res.job?.status === 'QUEUED') {
          setDirDeleteModal(prev => ({ ...prev, submitting: false, activeJob: res.job }));
          const poll = window.setInterval(async () => {
            try {
              const jr = await api.getDataManagementJob(res.job.id);
              setDirDeleteModal(prev => ({ ...prev, activeJob: jr.job }));
              if (['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED'].includes(jr.job.status)) {
                window.clearInterval(poll);
                setSelectedCustomerIds([]);
                setSelectionScope('CUSTOM');
                setSelectedProfile(null);
                setNoticeMsg(`Deleted ${jr.job.processedItems} selected customer(s). Relationship Space access and push subscriptions were revoked.`);
                await loadData();
                onCustomersMutated?.();
              }
            } catch {
              window.clearInterval(poll);
            }
          }, 1200);
          return;
        }
        setDirDeleteModal(prev => ({ ...prev, open: false, submitting: false }));
        setSelectedCustomerIds([]);
        setSelectionScope('CUSTOM');
        setSelectedProfile(null);
        setNoticeMsg(`Deleted ${res.affectedCount} selected customer(s). Relationship Space links & push subscriptions were revoked.`);
        await loadData();
        onCustomersMutated?.();
        return;
      }

      // ALL_ORG (Admin-only Delete All Customers)
      const res = await api.executeDataOperation({
        category: 'customers',
        operationType: 'CLEAR_ALL_ELIGIBLE',
        confirmationPhrase: dirDeleteModal.confirmText.trim(),
        reason: dirDeleteModal.reason.trim() || 'Administrator Delete All Customers',
        asyncIfLarge: true,
      });
      if (res.job?.status === 'RUNNING' || res.job?.status === 'QUEUED') {
        setDirDeleteModal(prev => ({ ...prev, submitting: false, activeJob: res.job }));
        const poll = window.setInterval(async () => {
          try {
            const jr = await api.getDataManagementJob(res.job.id);
            setDirDeleteModal(prev => ({ ...prev, activeJob: jr.job }));
            if (['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED'].includes(jr.job.status)) {
              window.clearInterval(poll);
              setSelectedCustomerIds([]);
              setSelectionScope('CUSTOM');
              setSelectedProfile(null);
              setNoticeMsg(
                `Organization customer cleanup completed: ${jr.job.processedItems} customer(s) removed from active lists and access revoked.`
              );
              await loadData();
              onCustomersMutated?.();
            }
          } catch {
            window.clearInterval(poll);
          }
        }, 1200);
        return;
      }
      setDirDeleteModal(prev => ({ ...prev, open: false, submitting: false }));
      setSelectedCustomerIds([]);
      setSelectionScope('CUSTOM');
      setSelectedProfile(null);
      setNoticeMsg(
        `Removed ${res.affectedCount} customer(s) in this organization from active lists (recoverable in Trash; customer access & push subscriptions revoked).`
      );
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setDirDeleteModal(prev => ({ ...prev, submitting: false, error: err?.message || 'Unable to complete customer deletion.' }));
    }
  };

  // Purchase Edit, Delete & Clear Handlers
  const openEditPurchase = (p: any) => {
    setEditPurchaseModal({
      open: true,
      purchase: p,
      amount: p.amount !== null && p.amount !== undefined ? String(p.amount) : '',
      purchaseDate: p.purchase_date ? String(p.purchase_date).slice(0, 10) : '',
      purchaseReference: p.purchase_reference || '',
      transactionStatus: p.transaction_status || 'RECORDED',
      verificationStatus: p.verification_status || 'UNVERIFIED',
      notes: p.notes || '',
      submitting: false,
      error: null,
    });
  };

  const handleSaveEditPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editPurchaseModal.purchase?.id) return;
    setEditPurchaseModal(prev => ({ ...prev, submitting: true, error: null }));
    try {
      await api.updatePurchase(editPurchaseModal.purchase.id, {
        amount: editPurchaseModal.amount.trim() !== '' ? Number(editPurchaseModal.amount) : null,
        purchaseDate: editPurchaseModal.purchaseDate.trim() || null,
        purchaseReference: editPurchaseModal.purchaseReference.trim() || null,
        transactionStatus: editPurchaseModal.transactionStatus,
        verificationStatus: editPurchaseModal.verificationStatus,
        notes: editPurchaseModal.notes.trim() || null,
      });
      setEditPurchaseModal(prev => ({ ...prev, open: false, submitting: false }));
      setNoticeMsg('Purchase record updated and totals refreshed.');
      if (selectedProfile?.customer?.id) {
        await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
      }
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setEditPurchaseModal(prev => ({ ...prev, submitting: false, error: err?.message || 'Failed to update purchase.' }));
    }
  };

  const openDeletePurchase = async (p: any) => {
    setDeletePurchaseModal({
      open: true,
      purchase: p,
      permanent: false,
      reason: '',
      submitting: false,
      error: null,
    });
  };

  const handleConfirmDeletePurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deletePurchaseModal.purchase?.id) return;
    setDeletePurchaseModal(prev => ({ ...prev, submitting: true, error: null }));
    try {
      const res = await api.deletePurchase(deletePurchaseModal.purchase.id, {
        permanent: deletePurchaseModal.permanent,
        reason: deletePurchaseModal.reason.trim() || null,
      });
      setDeletePurchaseModal(prev => ({ ...prev, open: false, submitting: false }));
      setNoticeMsg(
        res.mode === 'PERMANENT_DELETE'
          ? 'Purchase record permanently deleted. Customer profile and unrelated history were preserved.'
          : `Purchase record removed from active ledger (recoverable for ${res.recoveryWindowDays} days). Customer profile was preserved.`
      );
      if (selectedProfile?.customer?.id) {
        await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
      }
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setDeletePurchaseModal(prev => ({ ...prev, submitting: false, error: err?.message || 'Unable to delete purchase record.' }));
    }
  };

  const openClearPurchases = async (scope: 'CUSTOMER' | 'ORGANIZATION', customerId?: string | null, customerName?: string | null) => {
    setClearPurchasesModal({
      open: true,
      scope,
      customerId: customerId || null,
      customerName: customerName || null,
      loading: true,
      preview: null,
      permanent: false,
      confirmPhrase: '',
      reason: '',
      submitting: false,
      error: null,
    });
    try {
      const res =
        scope === 'CUSTOMER' && customerId
          ? await api.previewClearCustomerPurchases(customerId, false)
          : await api.previewClearOrganizationPurchases(false);
      setClearPurchasesModal(prev => ({ ...prev, loading: false, preview: res.preview }));
    } catch (err: any) {
      setClearPurchasesModal(prev => ({ ...prev, loading: false, error: err?.message || 'Unable to preview purchase history impact.' }));
    }
  };

  const handleConfirmClearPurchases = async (e: React.FormEvent) => {
    e.preventDefault();
    setClearPurchasesModal(prev => ({ ...prev, submitting: true, error: null }));
    try {
      const res =
        clearPurchasesModal.scope === 'CUSTOMER' && clearPurchasesModal.customerId
          ? await api.clearCustomerPurchases(clearPurchasesModal.customerId, {
              permanent: clearPurchasesModal.permanent,
              confirmPermanent: clearPurchasesModal.permanent,
              reason: clearPurchasesModal.reason.trim() || undefined,
            })
          : await api.clearOrganizationPurchases({
              permanent: clearPurchasesModal.permanent,
              confirmPermanent: clearPurchasesModal.permanent,
              confirmationPhrase: clearPurchasesModal.confirmPhrase.trim(),
              reason: clearPurchasesModal.reason.trim() || undefined,
            });
      setClearPurchasesModal(prev => ({ ...prev, open: false, submitting: false }));
      setNoticeMsg(
        `Cleared ${res.clearedCount} purchase record(s)${res.archivedForComplianceCount > 0 ? ` (${res.archivedForComplianceCount} verified/contractual record(s) archived per retention safeguards)` : ''}. All customer profiles remain intact.`
      );
      if (selectedProfile?.customer?.id) {
        await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
      }
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setClearPurchasesModal(prev => ({ ...prev, submitting: false, error: err?.message || 'Unable to clear purchase history.' }));
    }
  };

  const handleOpenDeleteModal = async () => {
    if (!selectedProfile?.customer?.id) return;
    setMoreMenuOpen(false);
    setDeleteModal({
      open: true,
      loading: true,
      impact: null,
      confirmName: '',
      reason: '',
      permanent: false,
      submitting: false,
      error: null,
    });
    try {
      const res = await api.getCustomerDeletionImpact(selectedProfile.customer.id);
      setDeleteModal(prev => ({ ...prev, loading: false, impact: res.impact }));
    } catch (err: any) {
      setDeleteModal(prev => ({
        ...prev,
        loading: false,
        error: err?.message || 'You may not have permission to delete this customer.',
      }));
    }
  };

  const handleConfirmDeleteCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id) return;
    setDeleteModal(prev => ({ ...prev, submitting: true, error: null }));
    try {
      const res = await api.deleteCustomer(selectedProfile.customer.id, {
        confirmName: deleteModal.confirmName.trim(),
        reason: deleteModal.reason.trim() || null,
        permanent: deleteModal.permanent,
      });
      setDeleteModal({
        open: false,
        loading: false,
        impact: null,
        confirmName: '',
        reason: '',
        permanent: false,
        submitting: false,
        error: null,
      });
      setSelectedCustomerIds(prev => prev.filter(id => id !== selectedProfile.customer.id));
      setSelectedProfile(null);
      setNoticeMsg(
        res.mode === 'PERMANENT_DELETE'
          ? `Customer "${res.customerName}" was permanently deleted and recorded in audit history.`
          : `Customer "${res.customerName}" was soft-deleted, removed from active CRM & campaigns, and their Relationship Space access was revoked.`
      );
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setDeleteModal(prev => ({
        ...prev,
        submitting: false,
        error: err?.message || 'Unable to delete customer.',
      }));
    }
  };

  const handleRestoreDeletedCustomer = async () => {
    if (!selectedProfile?.customer?.id) return;
    setErrorMsg(null);
    try {
      await api.restoreCustomer(selectedProfile.customer.id);
      setNoticeMsg('Soft-deleted customer restored to Active status. Re-issue their Relationship Space link if needed.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to restore customer.');
    }
  };

  const handleSaveContactEdit = async (contactId: string) => {
    if (!selectedProfile?.customer?.id || !editingContactValue.trim()) return;
    setErrorMsg(null);
    try {
      await api.updateCustomerContact(selectedProfile.customer.id, contactId, {
        value: editingContactValue.trim(),
        verificationStatus: editingContactVer,
      });
      setEditingContactId(null);
      setNoticeMsg('Contact channel updated.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update contact channel.');
    }
  };

  const handleOpenPrimaryWhatsApp = () => {
    if (!selectedProfile) return;
    const phoneContacts = (selectedProfile.contacts || []).filter((ct: any) => !String(ct.contact_type || '').toUpperCase().includes('EMAIL'));
    const validEntry = phoneContacts
      .map((ct: any) => ({ ct, norm: normalizePhoneForWhatsApp(ct.normalized_value || ct.raw_value) }))
      .find((x: any) => x.norm?.valid);
    if (!validEntry) {
      setErrorMsg('No valid phone number is recorded for this customer. Add a valid phone number under Contact Information first.');
      setProfileTab('OVERVIEW');
      setShowAddContactForm(true);
      return;
    }
    const waOptedOut = (selectedProfile.consents || []).some(
      (cs: any) =>
        String(cs.channel_type || '').toUpperCase().includes('WHATSAPP') &&
        String(cs.consent_status || '').toUpperCase() === 'OPTED_OUT'
    );
    const persistedPublicUrl = personalSpace && personalSpace.customerId === selectedProfile.customer.id ? personalSpace.shareUrl : null;
    const localPreviewUrl = personalSpace && personalSpace.customerId === selectedProfile.customer.id ? personalSpace.localPreviewUrl : null;
    setWaComposer({
      customerId: selectedProfile.customer.id,
      customerName: selectedProfile.customer.customer_name,
      rawPhone: validEntry.ct.normalized_value || validEntry.ct.raw_value,
      displayE164: validEntry.norm.displayE164!,
      message: buildRelationshipSpaceWhatsAppMessage({
        customerName: selectedProfile.customer.customer_name,
        relationshipUrl: persistedPublicUrl,
      }),
      shortUrl: persistedPublicUrl,
      isLocalTestUrl: false,
      optedOut: waOptedOut,
      loadingLink: false,
      inlineError: null,
      inlineNotice: persistedPublicUrl ? 'Permanent Relationship Space URL is included in this message.' : null,
      diagnosticCode: personalSpace && personalSpace.customerId === selectedProfile.customer.id ? personalSpace.diagnosticCode : null,
      localPreviewUrl,
    });
    setProfileTab('OVERVIEW');
  };

  const handleCompleteInlineFollowup = async (followupId: string) => {
    if (!selectedProfile?.customer?.id) return;
    try {
      await api.updateCustomerFollowup(followupId, { status: 'COMPLETED' });
      setNoticeMsg('Follow-up marked completed.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to update follow-up.');
    }
  };

  const handleOpenTrackedWhatsApp = async (customerId: string, customerName: string, rawPhone: string, message: string, urlForMessage: string | null) => {
    const waHref = buildWhatsAppClickToChatUrl(rawPhone, message);
    if (!waHref) return;
    window.open(waHref, '_blank', 'noopener,noreferrer');
    try {
      const created = await api.createCommunicationBatch({
        name: `WhatsApp Link Share — ${customerName}`,
        channel: 'WHATSAPP_MESSENGER',
        deliveryMode: 'MANUAL_ASSISTED',
        purpose: 'RELATIONSHIP_URL_SHARE',
        bodyTemplate: message,
        customerIds: [customerId],
        requirePublicUrl: Boolean(urlForMessage),
      });
      const item = created.items?.[0];
      if (item && item.status !== 'EXCLUDED') {
        await api.recordManualDistributionAction(item.id, 'OPEN_COMPOSER');
        setWaManualItemId(item.id);
        setNoticeMsg('WhatsApp opened (Composer Opened — Not Sent). Click "Confirm Manually Sent" once you send it in WhatsApp.');
        void loadCustomerCommHistory(customerId);
      } else {
        await api.logWhatsAppReviewOpened(customerId, Boolean(urlForMessage)).catch(() => {});
      }
    } catch {
      await api.logWhatsAppReviewOpened(customerId, Boolean(urlForMessage)).catch(() => {});
    }
  };

  const handleConfirmManualWhatsAppSent = async () => {
    if (!waManualItemId || !selectedProfile?.customer?.id) return;
    try {
      await api.recordManualDistributionAction(waManualItemId, 'CONFIRM_SENT');
      setWaManualItemId(null);
      setNoticeMsg('Recorded as Employee Confirmed Sent in Customer 360 timeline.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to confirm manual send.');
    }
  };

  const toggleSelectCustomer = (id: string) => {
    setSelectionScope('CUSTOM');
    setSelectedCustomerIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const toggleSelectAllVisible = () => {
    const visibleIds = sortedCustomers.map(c => c.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every(id => selectedCustomerIds.includes(id));
    if (allSelected) {
      setSelectionScope('CUSTOM');
      setSelectedCustomerIds(prev => prev.filter(id => !visibleIds.includes(id)));
    } else {
      setSelectionScope('CURRENT_PAGE');
      setSelectedCustomerIds(prev => Array.from(new Set([...prev, ...visibleIds])));
    }
  };

  const handleRevokePersonalSpace = async () => {
    if (!selectedProfile?.customer?.id) return;
    setErrorMsg(null);
    try {
      await api.revokeCustomerRelationshipSpace(selectedProfile.customer.id, 'Revoked from Customer 360');
      setNoticeMsg('Personal Customer Space link has been revoked.');
      await loadPersonalSpaceForCustomer(selectedProfile.customer.id, false);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to revoke personal space link.');
    }
  };

  const generateUpdateIdempotencyKey = (prefix: string) => {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${prefix}:${crypto.randomUUID()}`;
      }
    } catch {
      // Fallback below
    }
    return `${prefix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 12)}`;
  };

  const handleResetIndividualUpdateFeedback = () => {
    setUpdPublishFeedback(null);
    updDraftAttemptRef.current = null;
  };

  const handleUploadIndividualUpdateImage = useCallback(async (file: File) => {
    setUpdImageUploading(true);
    setErrorMsg(null);
    try {
      const res = await api.uploadBusinessUpdateNotificationImage(file);
      setUpdImageUrl(res.imageUrl);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to upload notification banner image.');
    } finally {
      setUpdImageUploading(false);
    }
  }, []);

  const handleSendIndividualUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    const customerId = selectedProfile?.customer?.id;
    const trimmedTitle = updTitle.trim();
    const trimmedMessage = updMessage.trim();
    const trimmedImageUrl = updImageUrl.trim();
    if (!customerId || !trimmedTitle || !trimmedMessage || updInFlightRef.current) return;

    updInFlightRef.current = true;
    setUpdSending(true);
    setErrorMsg(null);
    setUpdPublishFeedback({
      customerId,
      status: 'PUBLISHING',
      message: `Publishing update to ${selectedProfile.customer.customer_name}'s Personal Space and queueing notification…`,
    });

    const fingerprint = JSON.stringify([customerId, updCategory, trimmedTitle, trimmedMessage, trimmedImageUrl]);
    let idempotencyKey: string;
    if (updDraftAttemptRef.current && updDraftAttemptRef.current.fingerprint === fingerprint) {
      idempotencyKey = updDraftAttemptRef.current.idempotencyKey;
    } else {
      idempotencyKey = generateUpdateIdempotencyKey('c360');
      updDraftAttemptRef.current = { fingerprint, idempotencyKey };
    }

    try {
      const created = await api.createBusinessUpdate({
        title: trimmedTitle,
        message: trimmedMessage,
        category: updCategory,
        ...(trimmedImageUrl ? { imageUrl: trimmedImageUrl } : {}),
        audienceRule: 'INDIVIDUAL',
        targetCustomerId: customerId,
        channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
        idempotencyKey,
      });
      const pub = await api.publishBusinessUpdate(created.update.id);
      const pushQueued = Number(pub.webPushQueued || 0);
      const summaryMessage =
        pushQueued > 0
          ? `Published to ${selectedProfile.customer.customer_name}'s Personal Space, live notification sent, and browser push queued.`
          : pub.fallbackReason
            ? `Published to ${selectedProfile.customer.customer_name}'s Personal Space and live in-app notification sent (${pub.fallbackReason})`
            : `Published to ${selectedProfile.customer.customer_name}'s Personal Space and live in-app notification sent.`;

      updDraftAttemptRef.current = null;
      setUpdTitle('');
      setUpdMessage('');
      setUpdImageUrl('');
      setNoticeMsg(summaryMessage);
      setUpdPublishFeedback({
        customerId,
        status: 'PUBLISHED',
        message: summaryMessage,
        correlationId: pub.correlationId || created.correlationId || null,
        updateId: pub.updateId || created.update.id,
        notificationId: pub.notificationId || null,
        deliveryState: pub.deliveryState || (pushQueued > 0 ? 'QUEUED' : 'DELIVERED'),
        webPushQueued: pushQueued,
        fallbackReason: pub.fallbackReason || null,
      });
      await handleOpenProfile(customerId, { keepCurrentTab: true, forceRefresh: true, keepUpdateDrawerOpen: true });
    } catch (err: any) {
      const errMessage = err?.message || 'Unable to publish update right now.';
      setErrorMsg(errMessage);
      setUpdPublishFeedback({
        customerId,
        status: 'FAILED',
        message: errMessage,
        code: err?.code || null,
        correlationId: err?.correlationId || null,
        retryable: err?.retryable !== false,
      });
    } finally {
      updInFlightRef.current = false;
      setUpdSending(false);
    }
  };

  const handleSaveCustomerEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !editName.trim()) return;
    setErrorMsg(null);
    try {
      await api.updateCustomer(selectedProfile.customer.id, {
        customerName: editName.trim(),
        city: editCity.trim() || null,
        address: editAddress.trim() || null,
        notes: editNotes.trim() || null,
      });
      setIsEditingCustomer(false);
      setNoticeMsg('Customer profile updated.');
      await handleOpenProfile(selectedProfile.customer.id, { keepCurrentTab: true, forceRefresh: true });
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update customer.');
    }
  };

  const handleToggleArchiveCustomer = async () => {
    if (!selectedProfile?.customer?.id) return;
    const isArchived = selectedProfile.customer.customer_status === 'ARCHIVED';
    setErrorMsg(null);
    try {
      await api.updateCustomer(selectedProfile.customer.id, {
        customerStatus: isArchived ? 'ACTIVE' : 'ARCHIVED',
      });
      setNoticeMsg(isArchived ? 'Customer restored to ACTIVE.' : 'Customer archived cleanly (records preserved).');
      await handleOpenProfile(selectedProfile.customer.id, { keepCurrentTab: true, forceRefresh: true });
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update customer status.');
    }
  };

  const handleAddIdentifier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !idValue.trim()) return;
    setErrorMsg(null);
    try {
      await api.addCustomerSourceIdentifier(selectedProfile.customer.id, {
        aliasType: idType,
        rawValue: idValue.trim(),
        sourceSystem: idSystem.trim() || null,
        verificationStatus: 'SOURCE_BACKED',
      });
      setIdValue('');
      setIdSystem('');
      setNoticeMsg('Source identifier saved.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to add source identifier.');
    }
  };

  const handleSavePreferences = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id) return;
    setErrorMsg(null);
    try {
      await api.upsertCustomerPreferences(selectedProfile.customer.id, {
        preferredCities: prefCities.split(',').map(s => s.trim()).filter(Boolean),
        budgetMax: prefBudgetMax ? Number(prefBudgetMax) : null,
        preferredAreaMinSqft: prefAreaMin ? Number(prefAreaMin) : null,
        preferredFacing: prefFacing.trim() || null,
        notes: prefNotes.trim() || null,
        preferenceSource: 'STAFF_RECORDED',
      });
      setShowEditPrefsForm(false);
      setNoticeMsg('Recorded customer preferences saved.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save customer preferences.');
    }
  };

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingCustomer || !newName.trim()) return;
    setCreatingCustomer(true);
    setErrorMsg(null);
    try {
      const contacts: any[] = [];
      if (newPhone.trim()) contacts.push({ contactType: 'PHONE', value: newPhone.trim(), isPrimary: true });
      if (newEmail.trim()) contacts.push({ contactType: 'EMAIL', value: newEmail.trim(), isPrimary: !newPhone.trim() });
      const created = await api.createCustomer({
        customerName: newName.trim(),
        city: newCity.trim() || null,
        contacts,
      });
      setNewName('');
      setNewPhone('');
      setNewEmail('');
      setNewCity('');
      setShowNewCustomer(false);
      // Reset active filters/pagination to page 0 sorted by RECENT so the new customer appears immediately at the top
      setSearchQ('');
      setStatusFilter('');
      setSegmentFilter('');
      setSortBy('RECENT');
      setPage(0);
      await loadData(loadEpochRef.current, { page: 0, q: '', status: '', segmentId: '', sortBy: 'RECENT' });
      onCustomersMutated?.();
      if (created?.customer?.id) {
        await handleOpenProfile(created.customer.id);
        setNoticeMsg(`Customer "${created.customer.customer_name}" created and opened in Customer 360.`);
      } else {
        setNoticeMsg('New customer created and added to the directory.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create customer.');
    } finally {
      setCreatingCustomer(false);
    }
  };

  const handleAddContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !contactValue.trim()) return;
    try {
      await api.addCustomerContact(selectedProfile.customer.id, { contactType, value: contactValue.trim() });
      setContactValue('');
      setShowAddContactForm(false);
      setNoticeMsg('Contact channel added.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to add contact.');
    }
  };

  const handleRecordPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id) return;
    try {
      await api.createPurchase({
        customerId: selectedProfile.customer.id,
        projectId: purchProjectId || null,
        amount: purchAmount ? Number(purchAmount) : null,
        purchaseDate: purchDate || null,
        purchaseReference: purchRef.trim() || null,
      });
      setPurchAmount('');
      setPurchProjectId('');
      setPurchDate('');
      setPurchRef('');
      setShowRecordPurchaseForm(false);
      setNoticeMsg('Purchase recorded.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
      await loadData();
      onCustomersMutated?.();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to record purchase.');
    }
  };

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  useEffect(() => {
    if (initialCustomerId) {
      setSubTab('CUSTOMERS');
      void handleOpenProfile(initialCustomerId);
      onInitialCustomerConsumed?.();
    }
  }, [initialCustomerId]);

  const sortedCustomers = customers;

  const handleLogQuickInteraction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !interactionTitle.trim()) return;
    setErrorMsg(null);
    try {
      await api.logCustomerActivity({
        customerId: selectedProfile.customer.id,
        activityType: interactionType,
        title: interactionTitle.trim(),
      });
      setInteractionTitle('');
      setShowLogInteraction(false);
      setNoticeMsg('Interaction recorded in customer relationship timeline.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to log customer interaction.');
    }
  };

  const handleScheduleQuickFollowup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !quickFupTitle.trim() || !quickFupDueAt) return;
    setErrorMsg(null);
    try {
      await api.createCustomerFollowup({
        customerId: selectedProfile.customer.id,
        title: quickFupTitle.trim(),
        dueAt: new Date(quickFupDueAt).toISOString(),
        notes: quickFupNotes.trim() || undefined,
      });
      setQuickFupTitle('');
      setQuickFupNotes('');
      setShowScheduleFollowup(false);
      setNoticeMsg('Follow-up scheduled for this customer.');
      await handleOpenProfile(selectedProfile.customer.id, { forceRefresh: true });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to schedule follow-up.');
    }
  };

  const selectedCustomerId = selectedProfile?.customer?.id ?? null;
  const selectedCustomerIdx = useMemo(
    () => (selectedCustomerId ? sortedCustomers.findIndex(c => c.id === selectedCustomerId) : -1),
    [sortedCustomers, selectedCustomerId]
  );
  const hasPrevCustomer = selectedCustomerIdx > 0;
  const hasNextCustomer = selectedCustomerIdx >= 0 && selectedCustomerIdx < sortedCustomers.length - 1;
  const prevCustomerId = hasPrevCustomer ? sortedCustomers[selectedCustomerIdx - 1]?.id ?? null : null;
  const nextCustomerId = hasNextCustomer ? sortedCustomers[selectedCustomerIdx + 1]?.id ?? null : null;

  // Keep latest handler closures in a ref and expose referentially stable dispatchers
  // so React.memo(Customer360Panel) genuinely skips re-renders on unrelated directory
  // search/selection updates without ever invoking stale closures.
  const panelHandlersRef = useRef({
    handleNavigatePrev: () => {
      if (prevCustomerId) void handleOpenProfile(prevCustomerId);
    },
    handleNavigateNext: () => {
      if (nextCustomerId) void handleOpenProfile(nextCustomerId);
    },
    handleOpenPrimaryWhatsApp,
    handleOpenTrackedWhatsApp,
    handleConfirmManualWhatsAppSent,
    loadPersonalSpaceForCustomer,
    handleRevokePersonalSpace,
    loadCustomerCommHistory,
    handleSendIndividualUpdate,
    handleResetIndividualUpdateFeedback,
    handleLogQuickInteraction,
    handleScheduleQuickFollowup,
    handleCompleteInlineFollowup,
    handleSaveCustomerEdit,
    handleToggleArchiveCustomer,
    handleOpenDeleteModal,
    handleConfirmDeleteCustomer,
    handleRestoreDeletedCustomer,
    handleAddContact,
    handleSaveContactEdit,
    handleRecordPurchase,
    openEditPurchase,
    openDeletePurchase,
    openClearPurchases,
    handleSavePreferences,
    handleAddIdentifier,
  });
  panelHandlersRef.current = {
    handleNavigatePrev: () => {
      if (prevCustomerId) void handleOpenProfile(prevCustomerId);
    },
    handleNavigateNext: () => {
      if (nextCustomerId) void handleOpenProfile(nextCustomerId);
    },
    handleOpenPrimaryWhatsApp,
    handleOpenTrackedWhatsApp,
    handleConfirmManualWhatsAppSent,
    loadPersonalSpaceForCustomer,
    handleRevokePersonalSpace,
    loadCustomerCommHistory,
    handleSendIndividualUpdate,
    handleResetIndividualUpdateFeedback,
    handleLogQuickInteraction,
    handleScheduleQuickFollowup,
    handleCompleteInlineFollowup,
    handleSaveCustomerEdit,
    handleToggleArchiveCustomer,
    handleOpenDeleteModal,
    handleConfirmDeleteCustomer,
    handleRestoreDeletedCustomer,
    handleAddContact,
    handleSaveContactEdit,
    handleRecordPurchase,
    openEditPurchase,
    openDeletePurchase,
    openClearPurchases,
    handleSavePreferences,
    handleAddIdentifier,
  };

  const stablePanelHandlers = useMemo(
    () => ({
      onNavigatePrevCustomer: () => panelHandlersRef.current.handleNavigatePrev(),
      onNavigateNextCustomer: () => panelHandlersRef.current.handleNavigateNext(),
      onOpenPrimaryWhatsApp: () => panelHandlersRef.current.handleOpenPrimaryWhatsApp(),
      onOpenTrackedWhatsApp: (cid: string, name: string, phone: string, msg: string, url: string | null) =>
        panelHandlersRef.current.handleOpenTrackedWhatsApp(cid, name, phone, msg, url),
      onConfirmManualWhatsAppSent: () => panelHandlersRef.current.handleConfirmManualWhatsAppSent(),
      onLoadPersonalSpace: (cid: string, rotate?: boolean) =>
        panelHandlersRef.current.loadPersonalSpaceForCustomer(cid, rotate),
      onRevokePersonalSpace: () => panelHandlersRef.current.handleRevokePersonalSpace(),
      onRefreshCommHistory: (cid: string) => panelHandlersRef.current.loadCustomerCommHistory(cid),
      onSendIndividualUpdate: (e: React.FormEvent) => panelHandlersRef.current.handleSendIndividualUpdate(e),
      onResetIndividualUpdateFeedback: () => panelHandlersRef.current.handleResetIndividualUpdateFeedback(),
      onLogQuickInteraction: (e: React.FormEvent) => panelHandlersRef.current.handleLogQuickInteraction(e),
      onScheduleQuickFollowup: (e: React.FormEvent) => panelHandlersRef.current.handleScheduleQuickFollowup(e),
      onCompleteInlineFollowup: (fid: string) => panelHandlersRef.current.handleCompleteInlineFollowup(fid),
      onSaveCustomerEdit: (e: React.FormEvent) => panelHandlersRef.current.handleSaveCustomerEdit(e),
      onToggleArchiveCustomer: () => panelHandlersRef.current.handleToggleArchiveCustomer(),
      onOpenDeleteModal: () => panelHandlersRef.current.handleOpenDeleteModal(),
      onConfirmDeleteCustomer: (e: React.FormEvent) => panelHandlersRef.current.handleConfirmDeleteCustomer(e),
      onRestoreDeletedCustomer: () => panelHandlersRef.current.handleRestoreDeletedCustomer(),
      onAddContact: (e: React.FormEvent) => panelHandlersRef.current.handleAddContact(e),
      onSaveContactEdit: (contactId: string) => panelHandlersRef.current.handleSaveContactEdit(contactId),
      onRecordPurchase: (e: React.FormEvent) => panelHandlersRef.current.handleRecordPurchase(e),
      onEditPurchase: (purchase: any) => panelHandlersRef.current.openEditPurchase(purchase),
      onDeletePurchase: (purchase: any) => panelHandlersRef.current.openDeletePurchase(purchase),
      onClearCustomerPurchases: (cid: string, name: string) => panelHandlersRef.current.openClearPurchases('CUSTOMER', cid, name),
      onSavePreferences: (e: React.FormEvent) => panelHandlersRef.current.handleSavePreferences(e),
      onAddIdentifier: (e: React.FormEvent) => panelHandlersRef.current.handleAddIdentifier(e),
    }),
    []
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem', minWidth: 0, width: '100%' }}>
      {/* Header */}
      {!embeddedInHub ? (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem 1.35rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.85rem' }}>
          <div>
            <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              Customer Directory &amp; Purchases
            </span>
            <h3 style={{ margin: '0.2rem 0 0', fontSize: '1.2rem', color: '#fff' }}>
              Company Customer Profiles &amp; Purchase History
            </h3>
          </div>

          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button className={`btn btn-sm ${subTab === 'CUSTOMERS' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab('CUSTOMERS')}>
              <User size={14} /> Customers ({customers.length})
            </button>
            <button className={`btn btn-sm ${subTab === 'PURCHASES' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab('PURCHASES')}>
              <ShoppingBag size={14} /> Purchases ({purchases.length})
            </button>
            <button className="btn btn-primary btn-sm" onClick={() => setShowNewCustomer(!showNewCustomer)}>
              <Plus size={14} /> Add Customer
            </button>
          </div>
        </div>
      ) : (
        subTab === 'CUSTOMERS' && (
          <div className="viyaan-dir-toolbar" role="toolbar" aria-label="Customer directory management actions">
            <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)', minWidth: 0, flex: '1 1 260px' }}>
              {totalCount === 0 ? (
                <>Showing <strong style={{ color: '#fff' }}>0</strong> customer record(s) in this workspace.</>
              ) : (
                <>
                  Showing <strong style={{ color: '#fff' }}>{page * pageSize + 1}–{Math.min(totalCount, page * pageSize + sortedCustomers.length)}</strong> of{' '}
                  <strong style={{ color: '#fff' }}>{totalCount.toLocaleString()}</strong> customer record(s).
                  {selectedCustomerIds.length > 0 && (
                    <span style={{ color: '#38bdf8', fontWeight: 700, marginLeft: '0.45rem' }}>
                      ({selectedCustomerIds.length.toLocaleString()} selected)
                    </span>
                  )}
                </>
              )}
            </div>
            <div className="viyaan-dir-toolbar-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowNewCustomer(!showNewCustomer)}>
                <Plus size={14} /> Add Customer
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ borderColor: 'rgba(56,189,248,0.45)', color: '#7dd3fc' }}
                onClick={() => {
                  setInstantUpdateModal({
                    open: true,
                    target:
                      selectedCustomerIds.length > 0
                        ? { mode: 'SELECTED_CUSTOMERS', selectedCustomerIds }
                        : segmentFilter
                          ? { mode: 'SEGMENT', savedSegmentId: segmentFilter }
                          : { mode: 'ALL_ELIGIBLE' },
                  });
                }}
              >
                <Bell size={14} /> Send Update{selectedCustomerIds.length > 0 ? ` (${selectedCustomerIds.length})` : ''}
              </button>
              {onOpenCommunicationCenter && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ borderColor: 'rgba(52,211,153,0.45)', color: '#6ee7b7' }}
                  onClick={() => onOpenCommunicationCenter(selectedCustomerIds, 'WHATSAPP_MESSENGER')}
                >
                  <Send size={14} /> WhatsApp Distribution{selectedCustomerIds.length > 0 ? ` (${selectedCustomerIds.length})` : ''}
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={selectedCustomerIds.length === 0}
                style={selectedCustomerIds.length > 0 ? { borderColor: 'rgba(248,113,113,0.48)', color: '#fca5a5' } : undefined}
                onClick={() => void openDirDeleteSelected()}
              >
                <Trash2 size={14} /> Delete Selected{selectedCustomerIds.length > 0 ? ` (${selectedCustomerIds.length})` : ''}
              </button>
              <div style={{ position: 'relative' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  aria-haspopup="menu"
                  aria-expanded={dirMoreMenuOpen}
                  onClick={() => setDirMoreMenuOpen(v => !v)}
                >
                  <MoreHorizontal size={14} /> More Actions
                </button>
                {dirMoreMenuOpen && (
                  <div className="viyaan-dropdown-menu" role="menu">
                    <button
                      type="button"
                      className="viyaan-dropdown-item"
                      disabled={sortedCustomers.length === 0}
                      onClick={() => {
                        setDirMoreMenuOpen(false);
                        setSelectionScope('CURRENT_PAGE');
                        setSelectedCustomerIds(sortedCustomers.map(c => c.id));
                      }}
                    >
                      <User size={13} /> Select All on This Page ({sortedCustomers.length})
                    </button>
                    <button
                      type="button"
                      className="viyaan-dropdown-item"
                      disabled={totalCount === 0 || selectingFiltered}
                      onClick={() => void handleSelectAllFiltered()}
                    >
                      <User size={13} /> Select All Matching Across Every Page ({totalCount.toLocaleString()})
                    </button>
                    <button
                      type="button"
                      className="viyaan-dropdown-item"
                      onClick={() => {
                        setDirMoreMenuOpen(false);
                        setInstantUpdateModal({
                          open: true,
                          target: { mode: 'ALL_ELIGIBLE', openHistoryTab: true },
                        });
                      }}
                    >
                      <Clock size={13} /> Recent Sent Updates
                    </button>
                    <button
                      type="button"
                      className="viyaan-dropdown-item"
                      onClick={() => {
                        setDirMoreMenuOpen(false);
                        void api.downloadDataCategoryCsv('customers', selectedCustomerIds.length > 0 ? { ids: selectedCustomerIds } : {});
                      }}
                    >
                      <Download size={13} /> Export Customers CSV
                    </button>
                    {onAskAi && (
                      <button
                        type="button"
                        className="viyaan-dropdown-item"
                        onClick={() => {
                          setDirMoreMenuOpen(false);
                          onAskAi('Which customers have overdue follow-ups or have not had a recent recorded interaction?', {
                            contextLabel: 'Customer Directory',
                          });
                        }}
                      >
                        <Sparkles size={13} /> Ask AI About Customers
                      </button>
                    )}
                    {isAdmin && (
                      <>
                        <div style={{ height: 1, background: 'rgba(148,163,184,0.18)', margin: '0.25rem 0' }} />
                        <button
                          type="button"
                          className="viyaan-dropdown-item danger"
                          disabled={totalCount === 0}
                          onClick={() => void openDirDeleteAllOrg()}
                        >
                          <Trash2 size={13} /> Delete All Customers
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )
      )}

      {errorMsg && (
        <div role="alert" style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.86rem' }}>
          {errorMsg}
        </div>
      )}

      {noticeMsg && !selectedProfile && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.84rem' }}>
          {noticeMsg}
        </div>
      )}

      {showNewCustomer && (
        <form onSubmit={handleCreateCustomer} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))', gap: '0.65rem', alignItems: 'end' }}>
          <input type="text" required value={newName} onChange={e => setNewName(e.target.value)} placeholder="Customer Full Name *" />
          <input type="text" value={newPhone} onChange={e => setNewPhone(e.target.value)} placeholder="Primary Phone" />
          <input type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)} placeholder="Primary Email" />
          <input type="text" value={newCity} onChange={e => setNewCity(e.target.value)} placeholder="City" />
          <button type="submit" className="btn btn-primary btn-sm" disabled={creatingCustomer}>
            {creatingCustomer ? 'Saving…' : 'Save Customer'}
          </button>
        </form>
      )}

      {subTab === 'CUSTOMERS' ? (
        <div className={`saas-customer-layout ${selectedProfile ? '' : 'single'}`}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.1rem', minWidth: 0 }}>
            <div style={{ display: 'flex', gap: '0.55rem', marginBottom: '0.9rem', flexWrap: 'wrap' }}>
              <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 0 }}>
                <Search size={14} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                <input
                  type="text"
                  aria-label="Search customers"
                  value={searchQ}
                  onChange={e => setSearchQ(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      setPage(0);
                      void loadData(loadEpochRef.current, { page: 0 });
                    }
                  }}
                  placeholder="Search by name, code, phone, or email..."
                  style={{ width: '100%', paddingLeft: '2.2rem' }}
                />
              </div>
              <select
                aria-label="Filter by customer status"
                value={statusFilter}
                onChange={e => {
                  const nextStatus = e.target.value;
                  setStatusFilter(nextStatus);
                  setPage(0);
                  void loadData(loadEpochRef.current, { page: 0, status: nextStatus });
                }}
                style={{ padding: '0.45rem 0.65rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}
              >
                <option value="">All Active Statuses</option>
                <option value="ACTIVE">Active</option>
                <option value="PROSPECT">Prospect</option>
                <option value="INACTIVE">Inactive</option>
                <option value="ARCHIVED">Archived</option>
                <option value="DELETED">Deleted (Recovery)</option>
              </select>
              {segments.length > 0 && (
                <select
                  aria-label="Filter by saved segment"
                  value={segmentFilter}
                  onChange={e => {
                    const nextSeg = e.target.value;
                    setSegmentFilter(nextSeg);
                    setPage(0);
                    void loadData(loadEpochRef.current, { page: 0, segmentId: nextSeg });
                  }}
                  style={{ padding: '0.45rem 0.65rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}
                >
                  <option value="">All Segments</option>
                  {segments.map((seg: any) => (
                    <option key={seg.id} value={seg.id}>
                      Segment: {seg.name}
                    </option>
                  ))}
                </select>
              )}
              <select
                aria-label="Sort customers"
                value={sortBy}
                onChange={e => {
                  const nextSort = e.target.value as 'NAME_ASC' | 'PURCHASES_DESC' | 'RECENT';
                  setSortBy(nextSort);
                  setPage(0);
                  void loadData(loadEpochRef.current, { page: 0, sortBy: nextSort });
                }}
                style={{ padding: '0.45rem 0.65rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}
              >
                <option value="RECENT">Sort: Recently Added</option>
                <option value="NAME_ASC">Sort: Name (A–Z)</option>
                <option value="PURCHASES_DESC">Sort: Most Purchases</option>
              </select>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setPage(0);
                  void loadData(loadEpochRef.current, { page: 0 });
                }}
              >
                <RefreshCw size={14} /> {isLoading ? 'Loading...' : 'Search'}
              </button>
            </div>

            {selectedCustomerIds.length > 0 && (
              <div style={{ marginBottom: '0.8rem', padding: '0.75rem 0.95rem', borderRadius: 10, background: 'rgba(56,189,248,0.10)', border: '1px solid rgba(56,189,248,0.42)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', fontSize: '0.82rem', color: '#e2e8f0' }}>
                  <span>
                    {selectionScope === 'ALL_MATCHING' ? (
                      <>
                        All <strong style={{ color: '#fff' }}>{selectedCustomerIds.length.toLocaleString()}</strong> matching customer(s) across every page in this organisation selected
                      </>
                    ) : selectionScope === 'CURRENT_PAGE' ? (
                      <>
                        All <strong style={{ color: '#fff' }}>{selectedCustomerIds.length}</strong> customer(s) on this page selected
                      </>
                    ) : (
                      <>
                        <strong style={{ color: '#fff' }}>{selectedCustomerIds.length}</strong> customer(s) selected
                      </>
                    )}
                  </span>
                  {totalCount > selectedCustomerIds.length && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={selectingFiltered}
                      style={{ fontSize: '0.73rem', padding: '0.2rem 0.55rem' }}
                      onClick={() => void handleSelectAllFiltered()}
                    >
                      {selectingFiltered ? 'Selecting…' : `Select all ${totalCount.toLocaleString()} matching across every page`}
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() =>
                      setInstantUpdateModal({
                        open: true,
                        target: { mode: 'SELECTED_CUSTOMERS', selectedCustomerIds },
                      })
                    }
                  >
                    <Bell size={13} /> Send Update ({selectedCustomerIds.length})
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ borderColor: 'rgba(248,113,113,0.48)', color: '#fca5a5' }}
                    onClick={() => void openDirDeleteSelected()}
                  >
                    <Trash2 size={13} /> Delete Selected
                  </button>
                  {onOpenCommunicationCenter && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onOpenCommunicationCenter(selectedCustomerIds, 'WHATSAPP_MESSENGER')}
                    >
                      <Send size={13} /> WhatsApp Distribution ({selectedCustomerIds.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setSelectedCustomerIds([]);
                      setSelectionScope('CUSTOM');
                    }}
                  >
                    Clear Selection
                  </button>
                </div>
              </div>
            )}

            {sortedCustomers.length === 0 ? (
              <p style={{ color: 'var(--text-muted)', margin: '1rem 0', fontSize: '0.86rem' }}>
                {searchQ.trim() || statusFilter || segmentFilter
                  ? 'No customers match the current search, segment, or status filter.'
                  : <>No customers in this organization yet. Upload a Customer or Purchase dataset in <strong>Data Hub</strong> or add one manually above.</>}
              </p>
            ) : (
              <>
                {/* Mobile Select-All Helper Row (visible on <= 860px) */}
                <div className="viyaan-dir-mobile-cards" style={{ marginBottom: '0.55rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.5rem 0.7rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)', fontSize: '0.8rem' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', color: '#e2e8f0', fontWeight: 600 }}>
                      <input
                        type="checkbox"
                        aria-label="Select all customers on this page"
                        checked={sortedCustomers.length > 0 && sortedCustomers.every(c => selectedCustomerIds.includes(c.id))}
                        onChange={toggleSelectAllVisible}
                      />
                      Select page ({sortedCustomers.length})
                    </label>
                    {totalCount > sortedCustomers.length && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ fontSize: '0.72rem', padding: '0.2rem 0.5rem' }}
                        disabled={selectingFiltered}
                        onClick={() => void handleSelectAllFiltered()}
                      >
                        Select all {totalCount.toLocaleString()}
                      </button>
                    )}
                  </div>
                </div>

                {/* Desktop Table (hidden on <= 860px where mobile cards take over) */}
                <div className="viyaan-dir-desktop-table">
                  <table className="inventory-table" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th style={{ width: 32 }}>
                          <input
                            type="checkbox"
                            aria-label="Select all visible customers"
                            checked={sortedCustomers.length > 0 && sortedCustomers.every(c => selectedCustomerIds.includes(c.id))}
                            onChange={toggleSelectAllVisible}
                          />
                        </th>
                        <th>Customer</th>
                        <th>Contacts</th>
                        <th>Status &amp; Stage</th>
                        <th>Information</th>
                        <th>Purchases</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedCustomers.map(c => {
                        const trustKey = String(c.verification_status || 'UNKNOWN').toUpperCase();
                        const trustBadge = TRUST_BADGE_MAP[trustKey] || TRUST_BADGE_MAP.UNKNOWN;
                        return (
                          <tr key={c.id} style={selectedProfile?.customer?.id === c.id ? { background: 'rgba(56,189,248,0.08)' } : undefined}>
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`Select ${c.customer_name}`}
                                checked={selectedCustomerIds.includes(c.id)}
                                onChange={() => toggleSelectCustomer(c.id)}
                              />
                            </td>
                            <td>
                              <div style={{ fontWeight: 600, color: '#fff' }}>{c.customer_name}</div>
                              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                                {c.external_customer_code || c.city || 'No external code'}
                              </div>
                            </td>
                            <td style={{ fontSize: '0.8rem' }}>
                              {(c.contacts || []).slice(0, 2).map((ct: any) => {
                                const isPhone = String(ct.contactType || '').toUpperCase().includes('PHONE');
                                const phoneNorm = isPhone ? normalizePhoneForWhatsApp(ct.normalizedValue || ct.rawValue) : null;
                                return (
                                  <div key={ct.id} style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                                    <span>{ct.contactType}:</span>
                                    {isPhone && phoneNorm?.valid ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          void handleOpenProfile(c.id, {
                                            initialWaComposer: {
                                              customerId: c.id,
                                              customerName: c.customer_name,
                                              rawPhone: ct.normalizedValue || ct.rawValue,
                                              displayE164: phoneNorm.displayE164!,
                                              message: buildRelationshipSpaceWhatsAppMessage({ customerName: c.customer_name }),
                                              shortUrl: null,
                                              optedOut: false,
                                              loadingLink: false,
                                            },
                                          });
                                        }}
                                        title={`Open WhatsApp chat with ${phoneNorm.displayE164}`}
                                        style={{ background: 'none', border: 'none', padding: 0, color: '#34d399', fontWeight: 600, cursor: 'pointer', textDecoration: 'underline' }}
                                      >
                                        {phoneNorm.displayE164} (WhatsApp)
                                      </button>
                                    ) : (
                                      <span>{ct.normalizedValue || ct.rawValue}</span>
                                    )}
                                  </div>
                                );
                              })}
                              {(!c.contacts || c.contacts.length === 0) && '—'}
                            </td>
                            <td style={{ fontSize: '0.78rem' }}>
                              <div style={{ color: c.customer_status === 'DELETED' ? '#fca5a5' : '#e2e8f0', fontWeight: 600 }}>
                                {c.customer_status || 'ACTIVE'}
                              </div>
                              <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>
                                {String(c.lifecycle_stage || 'NEW_CUSTOMER').replace(/_/g, ' ')}
                              </div>
                            </td>
                            <td>
                              <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.16rem 0.5rem', borderRadius: 999, color: trustBadge.color, background: trustBadge.bg }}>
                                {trustBadge.label}
                              </span>
                            </td>
                            <td style={{ fontWeight: 600, color: '#fff' }}>{c.purchase_count || 0}</td>
                            <td>
                              <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleOpenProfile(c.id)}>
                                  360°
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  title={`Send instant update to ${c.customer_name}`}
                                  style={{ color: '#7dd3fc', borderColor: 'rgba(56,189,248,0.35)' }}
                                  onClick={() =>
                                    setInstantUpdateModal({
                                      open: true,
                                      target: { mode: 'THIS_CUSTOMER', customerId: c.id, customerName: c.customer_name },
                                    })
                                  }
                                >
                                  <Bell size={12} /> Update
                                </button>
                                {c.customer_status !== 'DELETED' && (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    title={`Delete ${c.customer_name}`}
                                    aria-label={`Delete ${c.customer_name}`}
                                    style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.35)' }}
                                    onClick={() => void openDirDeleteOne(c)}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Responsive Mobile Customer Cards (visible on <= 860px) */}
                <div className="viyaan-dir-mobile-cards" aria-label="Mobile customer cards">
                  {sortedCustomers.map(c => {
                    const isSelected = selectedCustomerIds.includes(c.id);
                    const phoneContact = (c.contacts || []).find((ct: any) =>
                      String(ct.contactType || '').toUpperCase().includes('PHONE')
                    );
                    const emailContact = (c.contacts || []).find((ct: any) =>
                      String(ct.contactType || '').toUpperCase().includes('EMAIL')
                    );
                    const phoneNorm = phoneContact
                      ? normalizePhoneForWhatsApp(phoneContact.normalizedValue || phoneContact.rawValue)
                      : null;
                    return (
                      <div key={`mcard-${c.id}`} className={`viyaan-mobile-card ${isSelected ? 'is-selected' : ''}`}>
                        <div className="viyaan-mobile-card-head">
                          <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.55rem', minWidth: 0, flex: 1, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              aria-label={`Select ${c.customer_name}`}
                              checked={isSelected}
                              onChange={() => toggleSelectCustomer(c.id)}
                              style={{ marginTop: 3, flexShrink: 0 }}
                            />
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div className="viyaan-mobile-card-title">{c.customer_name}</div>
                              <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 2 }}>
                                {c.external_customer_code ? `Code: ${c.external_customer_code}` : 'Customer Profile'}
                                {c.city ? ` · ${c.city}` : ''}
                              </div>
                            </div>
                          </label>
                          <span
                            style={{
                              fontSize: '0.69rem',
                              fontWeight: 700,
                              padding: '0.18rem 0.5rem',
                              borderRadius: 999,
                              flexShrink: 0,
                              color: c.customer_status === 'DELETED' ? '#fca5a5' : '#34d399',
                              background: c.customer_status === 'DELETED' ? 'rgba(239,68,68,0.16)' : 'rgba(16,185,129,0.14)',
                            }}
                          >
                            {c.customer_status || 'ACTIVE'}
                          </span>
                        </div>

                        <div className="viyaan-mobile-card-meta">
                          {phoneContact && (
                            <div>
                              <span style={{ color: '#94a3b8' }}>Phone: </span>
                              <strong style={{ color: '#f1f5f9' }}>
                                {phoneNorm?.valid ? phoneNorm.displayE164 : phoneContact.normalizedValue || phoneContact.rawValue}
                              </strong>
                            </div>
                          )}
                          {emailContact && (
                            <div>
                              <span style={{ color: '#94a3b8' }}>Email: </span>
                              <span>{emailContact.normalizedValue || emailContact.rawValue}</span>
                            </div>
                          )}
                          <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                            Purchases: <strong style={{ color: '#fff' }}>{c.purchase_count || 0}</strong> ·{' '}
                            {String(c.lifecycle_stage || 'NEW_CUSTOMER').replace(/_/g, ' ')}
                          </div>
                        </div>

                        <div className="viyaan-mobile-card-actions">
                          <button type="button" className="btn btn-primary btn-sm" style={{ flex: '1 1 auto' }} onClick={() => void handleOpenProfile(c.id)}>
                            Customer 360
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            style={{ flex: '1 1 auto', color: '#7dd3fc', borderColor: 'rgba(56,189,248,0.35)' }}
                            onClick={() =>
                              setInstantUpdateModal({
                                open: true,
                                target: { mode: 'THIS_CUSTOMER', customerId: c.id, customerName: c.customer_name },
                              })
                            }
                          >
                            <Bell size={13} /> Send Update
                          </button>
                          <div style={{ position: 'relative' }}>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              aria-label={`More actions for ${c.customer_name}`}
                              onClick={() => setMobileCardMenuId(prev => (prev === c.id ? null : c.id))}
                            >
                              <MoreHorizontal size={14} />
                            </button>
                            {mobileCardMenuId === c.id && (
                              <div className="viyaan-dropdown-menu" style={{ right: 0, left: 'auto', minWidth: 190 }} role="menu">
                                {phoneNorm?.valid && (
                                  <button
                                    type="button"
                                    className="viyaan-dropdown-item"
                                    onClick={() => {
                                      setMobileCardMenuId(null);
                                      void handleOpenProfile(c.id, {
                                        initialWaComposer: {
                                          customerId: c.id,
                                          customerName: c.customer_name,
                                          rawPhone: phoneContact.normalizedValue || phoneContact.rawValue,
                                          displayE164: phoneNorm.displayE164!,
                                          message: buildRelationshipSpaceWhatsAppMessage({ customerName: c.customer_name }),
                                          shortUrl: null,
                                          optedOut: false,
                                          loadingLink: false,
                                        },
                                      });
                                    }}
                                  >
                                    <Send size={13} /> WhatsApp Chat
                                  </button>
                                )}
                                {c.customer_status !== 'DELETED' && (
                                  <button
                                    type="button"
                                    className="viyaan-dropdown-item danger"
                                    onClick={() => void openDirDeleteOne(c)}
                                  >
                                    <Trash2 size={13} /> Delete Customer
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                {totalCount > pageSize && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.85rem', paddingTop: '0.75rem', borderTop: '1px solid var(--border-subtle)', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                    <span>
                      Page {page + 1} of {Math.max(1, Math.ceil(totalCount / pageSize))}
                    </span>
                    <div style={{ display: 'flex', gap: '0.45rem' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={page === 0 || isLoading}
                        onClick={() => {
                          const prev = Math.max(0, page - 1);
                          setPage(prev);
                          void loadData(loadEpochRef.current, { page: prev });
                        }}
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={(page + 1) * pageSize >= totalCount || isLoading}
                        onClick={() => {
                          const next = page + 1;
                          setPage(next);
                          void loadData(loadEpochRef.current, { page: next });
                        }}
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {selectedProfile && (
            <LazyBoundary label="Customer 360" resetKey={selectedProfile.customer.id}>
              <Customer360Panel
                key={selectedProfile.customer.id}
                selectedProfile={selectedProfile}
              profileLoading={profileLoading}
              hasPrevCustomer={hasPrevCustomer}
              hasNextCustomer={hasNextCustomer}
              customerPositionLabel={selectedCustomerIdx >= 0 ? `${selectedCustomerIdx + 1} of ${sortedCustomers.length}` : undefined}
              onNavigatePrevCustomer={hasPrevCustomer ? stablePanelHandlers.onNavigatePrevCustomer : undefined}
              onNavigateNextCustomer={hasNextCustomer ? stablePanelHandlers.onNavigateNextCustomer : undefined}
              projects={projects}
              propertiesEnabled={propertiesEnabled}
              noticeMsg={noticeMsg}
              profileTab={profileTab}
              setProfileTab={setProfileTab}
              moreMenuOpen={moreMenuOpen}
              setMoreMenuOpen={setMoreMenuOpen}
              personalSpace={personalSpace?.customerId === selectedProfile.customer.id ? personalSpace : null}
              commHistory={selectScopedCustomerRecords(commHistory, selectedProfile.customer.id)}
              commHistoryLoading={commHistoryLoading}
              waComposer={waComposer?.customerId === selectedProfile.customer.id ? waComposer : null}
              setWaComposer={setWaComposer}
              waManualItemId={waManualItemId}
              showSendUpdate={showSendUpdate}
              setShowSendUpdate={setShowSendUpdate}
              updCategory={updCategory}
              setUpdCategory={setUpdCategory}
              updTitle={updTitle}
              setUpdTitle={setUpdTitle}
              updMessage={updMessage}
              setUpdMessage={setUpdMessage}
              updImageUrl={updImageUrl}
              setUpdImageUrl={setUpdImageUrl}
              updImageUploading={updImageUploading}
              onUploadUpdateImage={handleUploadIndividualUpdateImage}
              updSending={updSending}
              updPublishFeedback={updPublishFeedback?.customerId === selectedProfile.customer.id ? updPublishFeedback : null}
              showLogInteraction={showLogInteraction}
              setShowLogInteraction={setShowLogInteraction}
              interactionType={interactionType}
              setInteractionType={setInteractionType}
              interactionTitle={interactionTitle}
              setInteractionTitle={setInteractionTitle}
              showScheduleFollowup={showScheduleFollowup}
              setShowScheduleFollowup={setShowScheduleFollowup}
              quickFupTitle={quickFupTitle}
              setQuickFupTitle={setQuickFupTitle}
              quickFupDueAt={quickFupDueAt}
              setQuickFupDueAt={setQuickFupDueAt}
              quickFupNotes={quickFupNotes}
              setQuickFupNotes={setQuickFupNotes}
              isEditingCustomer={isEditingCustomer}
              setIsEditingCustomer={setIsEditingCustomer}
              editName={editName}
              setEditName={setEditName}
              editCity={editCity}
              setEditCity={setEditCity}
              editAddress={editAddress}
              setEditAddress={setEditAddress}
              editNotes={editNotes}
              setEditNotes={setEditNotes}
              showAddContactForm={showAddContactForm}
              setShowAddContactForm={setShowAddContactForm}
              contactType={contactType}
              setContactType={setContactType}
              contactValue={contactValue}
              setContactValue={setContactValue}
              editingContactId={editingContactId}
              setEditingContactId={setEditingContactId}
              editingContactValue={editingContactValue}
              setEditingContactValue={setEditingContactValue}
              editingContactVer={editingContactVer}
              setEditingContactVer={setEditingContactVer}
              showEditPrefsForm={showEditPrefsForm}
              setShowEditPrefsForm={setShowEditPrefsForm}
              prefCities={prefCities}
              setPrefCities={setPrefCities}
              prefBudgetMax={prefBudgetMax}
              setPrefBudgetMax={setPrefBudgetMax}
              prefAreaMin={prefAreaMin}
              setPrefAreaMin={setPrefAreaMin}
              prefFacing={prefFacing}
              setPrefFacing={setPrefFacing}
              prefNotes={prefNotes}
              setPrefNotes={setPrefNotes}
              showRecordPurchaseForm={showRecordPurchaseForm}
              setShowRecordPurchaseForm={setShowRecordPurchaseForm}
              purchProjectId={purchProjectId}
              setPurchProjectId={setPurchProjectId}
              purchAmount={purchAmount}
              setPurchAmount={setPurchAmount}
              purchDate={purchDate}
              setPurchDate={setPurchDate}
              purchRef={purchRef}
              setPurchRef={setPurchRef}
              idType={idType}
              setIdType={setIdType}
              idValue={idValue}
              setIdValue={setIdValue}
              idSystem={idSystem}
              setIdSystem={setIdSystem}
              deleteModal={deleteModal}
              setDeleteModal={setDeleteModal}
              onClose={handleCloseProfile}
              onNotice={handleNotice}
              onError={handleError}
              onAskAi={onAskAi}
              onFindMatchingProperties={onFindMatchingProperties}
              onOpenCampaigns={onOpenCampaigns}
              onOpenCommunicationCenter={onOpenCommunicationCenter}
              onOpenPrimaryWhatsApp={stablePanelHandlers.onOpenPrimaryWhatsApp}
              onOpenTrackedWhatsApp={stablePanelHandlers.onOpenTrackedWhatsApp}
              onConfirmManualWhatsAppSent={stablePanelHandlers.onConfirmManualWhatsAppSent}
              onIssueShortLink={handleIssueShortLink}
              onLoadPersonalSpace={stablePanelHandlers.onLoadPersonalSpace}
              onRevokePersonalSpace={stablePanelHandlers.onRevokePersonalSpace}
              onLogUrlCopied={handleLogUrlCopied}
              onRefreshCommHistory={stablePanelHandlers.onRefreshCommHistory}
              onSendIndividualUpdate={stablePanelHandlers.onSendIndividualUpdate}
              onResetIndividualUpdateFeedback={stablePanelHandlers.onResetIndividualUpdateFeedback}
              onLogQuickInteraction={stablePanelHandlers.onLogQuickInteraction}
              onScheduleQuickFollowup={stablePanelHandlers.onScheduleQuickFollowup}
              onCompleteInlineFollowup={stablePanelHandlers.onCompleteInlineFollowup}
              onSaveCustomerEdit={stablePanelHandlers.onSaveCustomerEdit}
              onToggleArchiveCustomer={stablePanelHandlers.onToggleArchiveCustomer}
              onOpenDeleteModal={stablePanelHandlers.onOpenDeleteModal}
              onConfirmDeleteCustomer={stablePanelHandlers.onConfirmDeleteCustomer}
              onRestoreDeletedCustomer={stablePanelHandlers.onRestoreDeletedCustomer}
              onAddContact={stablePanelHandlers.onAddContact}
              onSaveContactEdit={stablePanelHandlers.onSaveContactEdit}
              onRecordPurchase={stablePanelHandlers.onRecordPurchase}
              onEditPurchase={stablePanelHandlers.onEditPurchase}
              onDeletePurchase={stablePanelHandlers.onDeletePurchase}
              onClearCustomerPurchases={stablePanelHandlers.onClearCustomerPurchases}
              onSavePreferences={stablePanelHandlers.onSavePreferences}
              onAddIdentifier={stablePanelHandlers.onAddIdentifier}
              />
            </LazyBoundary>
          )}
        </div>
      ) : (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          {/* Purchase History Ledger Header + Clear All Control */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>Organization Purchase History Ledger</h4>
              <p style={{ margin: '0.2rem 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                View, edit, or safely clear purchase records. Clearing purchases never deletes customer profiles, projects, or communications.
              </p>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData(loadEpochRef.current, { targetSubTab: 'PURCHASES' })}>
                <RefreshCw size={13} /> Refresh
              </button>
              {isAdmin && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={(purchaseSummary?.totalCount ?? purchases.length) === 0}
                  style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.45)' }}
                  onClick={() => void openClearPurchases('ORGANIZATION')}
                >
                  <Trash2 size={13} /> Clear All Purchase History
                </button>
              )}
            </div>
          </div>

          {/* Live Purchase Ledger Totals Strip */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '0.55rem' }}>
            {[
              { label: 'Active Purchases', value: (purchaseSummary?.totalCount ?? purchases.length).toLocaleString(), color: '#fff' },
              {
                label: 'Total Recorded Value',
                value: `INR ${Number(purchaseSummary?.totalAmount ?? purchases.reduce((s, p) => s + Number(p.amount || 0), 0)).toLocaleString()}`,
                color: '#34d399',
              },
              { label: 'Verified Records', value: (purchaseSummary?.verifiedCount ?? purchases.filter(p => p.verification_status === 'VERIFIED').length).toLocaleString(), color: '#38bdf8' },
              { label: 'Archived / Retained', value: (purchaseSummary?.archivedCount ?? 0).toLocaleString(), color: '#94a3b8' },
            ].map(stat => (
              <div key={stat.label} style={{ padding: '0.6rem 0.75rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)' }}>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{stat.label}</div>
                <div style={{ fontSize: '1rem', fontWeight: 700, color: stat.color, marginTop: 2 }}>{stat.value}</div>
              </div>
            ))}
          </div>

          {/* Ledger Search */}
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', flex: '1 1 220px', minWidth: 0 }}>
              <Search size={14} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                type="text"
                aria-label="Search purchase ledger"
                value={purchaseSearchQ}
                onChange={e => setPurchaseSearchQ(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') void loadData(loadEpochRef.current, { targetSubTab: 'PURCHASES' });
                }}
                placeholder="Search by customer name, project, unit, or reference..."
                style={{ width: '100%', paddingLeft: '2.2rem' }}
              />
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData(loadEpochRef.current, { targetSubTab: 'PURCHASES' })}>
              Filter
            </button>
          </div>

          {purchases.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', margin: 0, fontSize: '0.86rem' }}>
              No active purchase records found. Upload a Purchase dataset in Data Intelligence or record one on a Customer 360 profile.
            </p>
          ) : (
            <>
              {/* Desktop Purchase Ledger Table */}
              <div className="viyaan-ledger-desktop-table">
                <table className="inventory-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Customer</th>
                      <th>Project / Unit</th>
                      <th>Date</th>
                      <th>Amount</th>
                      <th>Status</th>
                      <th>Verification</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {purchases.map(p => (
                      <tr key={p.id}>
                        <td style={{ fontWeight: 600, color: '#fff' }}>
                          <button
                            type="button"
                            onClick={() => {
                              setSubTab('CUSTOMERS');
                              void handleOpenProfile(p.customer_id);
                            }}
                            style={{ background: 'none', border: 'none', padding: 0, color: '#7dd3fc', fontWeight: 600, cursor: 'pointer', textDecoration: 'underline', textAlign: 'left' }}
                          >
                            {p.customer_name}
                          </button>
                        </td>
                        <td>
                          {p.project_name || p.project_name_raw || '—'}
                          {p.property_number || p.property_number_raw ? ` • ${p.property_number || p.property_number_raw}` : ''}
                        </td>
                        <td>{p.purchase_date || '—'}</td>
                        <td style={{ fontWeight: 600, color: '#fff' }}>
                          {p.amount !== null && p.amount !== undefined ? `${p.currency || 'INR'} ${Number(p.amount).toLocaleString()}` : '—'}
                        </td>
                        <td><span className="badge badge-available">{p.transaction_status}</span></td>
                        <td><span className="badge badge-draft">{p.verification_status}</span></td>
                        <td>
                          <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                            <button type="button" className="btn btn-secondary btn-sm" title="View purchase" onClick={() => setViewPurchase(p)}>
                              <Eye size={12} /> View
                            </button>
                            <button type="button" className="btn btn-secondary btn-sm" title="Edit purchase" onClick={() => openEditPurchase(p)}>
                              <Edit3 size={12} /> Edit
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              title="Delete purchase"
                              style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.38)' }}
                              onClick={() => void openDeletePurchase(p)}
                            >
                              <Trash2 size={12} /> Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Mobile Purchase Ledger Cards (<= 860px) */}
              <div className="viyaan-ledger-mobile-cards" aria-label="Mobile purchase history cards">
                {purchases.map(p => (
                  <div key={`mpurch-${p.id}`} className="viyaan-mobile-card">
                    <div className="viyaan-mobile-card-head">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="viyaan-mobile-card-title">{p.customer_name}</div>
                        <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2, wordBreak: 'break-word' }}>
                          {p.project_name || p.project_name_raw || 'Unlinked Project'}
                          {p.property_number || p.property_number_raw ? ` • Unit ${p.property_number || p.property_number_raw}` : ''}
                        </div>
                      </div>
                      <span className="badge badge-available" style={{ flexShrink: 0 }}>{p.transaction_status}</span>
                    </div>

                    <div className="viyaan-mobile-card-meta">
                      <div>
                        <span style={{ color: '#94a3b8' }}>Amount: </span>
                        <strong style={{ color: '#34d399' }}>
                          {p.amount !== null && p.amount !== undefined ? `${p.currency || 'INR'} ${Number(p.amount).toLocaleString()}` : '—'}
                        </strong>
                      </div>
                      <div>
                        <span style={{ color: '#94a3b8' }}>Date: </span>
                        <span>{p.purchase_date || '—'}</span> · <span style={{ color: '#94a3b8' }}>{p.verification_status}</span>
                      </div>
                      {p.purchase_reference && (
                        <div>
                          <span style={{ color: '#94a3b8' }}>Ref: </span>
                          <span>{p.purchase_reference}</span>
                        </div>
                      )}
                    </div>

                    <div className="viyaan-mobile-card-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ flex: '1 1 auto' }}
                        onClick={() => {
                          setSubTab('CUSTOMERS');
                          void handleOpenProfile(p.customer_id);
                        }}
                      >
                        <User size={12} /> Customer
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setViewPurchase(p)}>
                        <Eye size={12} /> View
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditPurchase(p)}>
                        <Edit3 size={12} /> Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ color: '#fca5a5', borderColor: 'rgba(248,113,113,0.38)' }}
                        onClick={() => void openDeletePurchase(p)}
                      >
                        <Trash2 size={12} /> Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* ==================== PUBLISH CUSTOMER UPDATE MODAL ==================== */}
      <InstantSendUpdateModal
        open={instantUpdateModal.open}
        onClose={() => setInstantUpdateModal(prev => ({ ...prev, open: false }))}
        initialTarget={instantUpdateModal.target}
        savedSegments={segments}
        isAdmin={isAdmin}
        onSent={res => {
          setNoticeMsg(`Your update has been published to ${res.recipientsSelected.toLocaleString()} customer${res.recipientsSelected === 1 ? '' : 's'}.`);
        }}
      />

      {/* ==================== DIRECT CUSTOMER DELETE MODAL (ONE / SELECTED / ALL ORG) ==================== */}
      {dirDeleteModal.open && (
        <div
          className="c360-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Customer Deletion"
          onClick={e => {
            if (e.target === e.currentTarget && !dirDeleteModal.submitting) {
              setDirDeleteModal(prev => ({ ...prev, open: false }));
            }
          }}
        >
          <form className="c360-modal" onSubmit={handleSubmitDirDelete}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
              <h4 style={{ margin: 0, color: '#fca5a5', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <AlertTriangle size={18} />
                {dirDeleteModal.mode === 'ONE'
                  ? `Delete Customer: ${dirDeleteModal.targetCustomer?.name || ''}`
                  : dirDeleteModal.mode === 'SELECTED'
                    ? `Delete ${selectedCustomerIds.length} Selected Customer(s)`
                    : 'Delete All Customers in This Organization'}
              </h4>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDirDeleteModal(prev => ({ ...prev, open: false }))}>
                <X size={14} />
              </button>
            </div>

            {dirDeleteModal.loading ? (
              <div style={{ fontSize: '0.84rem', color: '#94a3b8' }}>Checking associated records, retention rules, and active customer access…</div>
            ) : dirDeleteModal.activeJob ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', fontSize: '0.84rem', color: '#e2e8f0' }}>
                <div style={{ fontWeight: 700 }}>
                  Background Deletion Job: <span style={{ color: '#38bdf8' }}>{dirDeleteModal.activeJob.status}</span>
                </div>
                <div>
                  Progress: <strong>{dirDeleteModal.activeJob.processedItems}</strong> / <strong>{dirDeleteModal.activeJob.totalItems}</strong> customer(s) processed
                  {dirDeleteModal.activeJob.failedItems > 0 ? ` (${dirDeleteModal.activeJob.failedItems} failed)` : ''}.
                </div>
                {['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED'].includes(dirDeleteModal.activeJob.status) && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setDirDeleteModal(prev => ({ ...prev, open: false, activeJob: null }))}>
                    Close
                  </button>
                )}
              </div>
            ) : (
              <>
                {dirDeleteModal.error && (
                  <div role="alert" style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.82rem' }}>
                    {dirDeleteModal.error}
                  </div>
                )}

                {dirDeleteModal.mode === 'ONE' && dirDeleteModal.preview?.dependencies && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.45rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Purchases: <strong>{dirDeleteModal.preview.dependencies.purchasesCount}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Communications: <strong>{dirDeleteModal.preview.dependencies.communicationsCount}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Follow-ups: <strong>{dirDeleteModal.preview.dependencies.followupsCount}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Active Space / Push: <strong>{dirDeleteModal.preview.dependencies.hasRelationshipSpace ? 'Will be revoked' : 'None'}</strong></div>
                  </div>
                )}

                {dirDeleteModal.mode !== 'ONE' && dirDeleteModal.preview && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.45rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Customers Affected: <strong>{dirDeleteModal.preview.affectedCount}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Associated Records: <strong>{dirDeleteModal.preview.relatedAffectedCount}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Retained for Compliance: <strong>{dirDeleteModal.preview.protectedBlockedCount || 0}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Recoverable: <strong>{dirDeleteModal.preview.restorable ? `Yes (${dirDeleteModal.preview.recoveryWindowDays}d in Trash)` : 'No'}</strong></div>
                  </div>
                )}

                <div style={{ fontSize: '0.8rem', color: '#cbd5e1', lineHeight: 1.5, padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(15,23,42,0.75)', border: '1px solid var(--border-subtle)' }}>
                  <strong>What happens immediately:</strong> Affected customers are removed from active CRM lists and campaigns, their Relationship Space links &amp; tokens are revoked, and browser push / FCM subscriptions are deactivated. Financial records and audit logs remain protected per your retention policy.
                </div>

                {dirDeleteModal.mode === 'ONE' && isAdmin && dirDeleteModal.preview?.canPermanentlyDelete && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#fca5a5', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={dirDeleteModal.permanent}
                      onChange={e => setDirDeleteModal(prev => ({ ...prev, permanent: e.target.checked }))}
                    />
                    Permanently delete instead of moving to recoverable Trash
                  </label>
                )}

                {(dirDeleteModal.mode === 'ALL_ORG' || (dirDeleteModal.mode === 'ONE' && dirDeleteModal.permanent)) && (
                  <div>
                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#fca5a5', marginBottom: '0.25rem' }}>
                      {dirDeleteModal.mode === 'ALL_ORG'
                        ? 'Type DELETE ALL CUSTOMERS to confirm:'
                        : `Type "${dirDeleteModal.targetCustomer?.name}" to confirm permanent deletion:`}
                    </label>
                    <input
                      type="text"
                      required
                      value={dirDeleteModal.confirmText}
                      onChange={e => setDirDeleteModal(prev => ({ ...prev, confirmText: e.target.value }))}
                      placeholder={dirDeleteModal.mode === 'ALL_ORG' ? 'DELETE ALL CUSTOMERS' : dirDeleteModal.targetCustomer?.name}
                    />
                  </div>
                )}

                <div>
                  <label style={{ display: 'block', fontSize: '0.76rem', color: '#94a3b8', marginBottom: '0.25rem' }}>
                    Reason (recorded in immutable audit history — optional)
                  </label>
                  <input
                    type="text"
                    value={dirDeleteModal.reason}
                    onChange={e => setDirDeleteModal(prev => ({ ...prev, reason: e.target.value }))}
                    placeholder="e.g., Duplicate cleanup or customer request"
                  />
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDirDeleteModal(prev => ({ ...prev, open: false }))}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-sm"
                    disabled={
                      dirDeleteModal.submitting ||
                      (dirDeleteModal.mode === 'ALL_ORG' && dirDeleteModal.confirmText.trim().toUpperCase() !== 'DELETE ALL CUSTOMERS')
                    }
                    style={{ background: '#dc2626', color: '#fff', border: 'none' }}
                  >
                    <Trash2 size={13} /> {dirDeleteModal.submitting ? 'Deleting…' : dirDeleteModal.mode === 'ALL_ORG' ? 'Delete All Customers' : 'Confirm Delete'}
                  </button>
                </div>
              </>
            )}
          </form>
        </div>
      )}

      {/* ==================== VIEW PURCHASE DETAIL MODAL ==================== */}
      {viewPurchase && (
        <div className="c360-modal-backdrop" role="dialog" aria-modal="true" aria-label="Purchase Details" onClick={e => { if (e.target === e.currentTarget) setViewPurchase(null); }}>
          <div className="c360-modal" style={{ borderColor: 'rgba(56,189,248,0.4)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0, color: '#fff' }}>Purchase Record Details</h4>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setViewPurchase(null)}><X size={14} /></button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.55rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
              <div><span style={{ color: '#94a3b8' }}>Customer:</span><br /><strong style={{ color: '#fff' }}>{viewPurchase.customer_name}</strong></div>
              <div><span style={{ color: '#94a3b8' }}>Amount:</span><br /><strong style={{ color: '#34d399' }}>{viewPurchase.amount !== null ? `${viewPurchase.currency || 'INR'} ${Number(viewPurchase.amount).toLocaleString()}` : '—'}</strong></div>
              <div><span style={{ color: '#94a3b8' }}>Project / Unit:</span><br /><strong>{viewPurchase.project_name || viewPurchase.project_name_raw || '—'} {viewPurchase.property_number || viewPurchase.property_number_raw ? `· ${viewPurchase.property_number || viewPurchase.property_number_raw}` : ''}</strong></div>
              <div><span style={{ color: '#94a3b8' }}>Purchase Date:</span><br /><strong>{viewPurchase.purchase_date || '—'}</strong></div>
              <div><span style={{ color: '#94a3b8' }}>Transaction Status:</span><br /><strong>{viewPurchase.transaction_status}</strong></div>
              <div><span style={{ color: '#94a3b8' }}>Verification:</span><br /><strong>{viewPurchase.verification_status}</strong></div>
              <div style={{ gridColumn: '1 / -1' }}><span style={{ color: '#94a3b8' }}>Reference:</span> <strong>{viewPurchase.purchase_reference || '—'}</strong></div>
              {viewPurchase.notes && <div style={{ gridColumn: '1 / -1' }}><span style={{ color: '#94a3b8' }}>Notes:</span> {viewPurchase.notes}</div>}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  const cid = viewPurchase.customer_id;
                  setViewPurchase(null);
                  setSubTab('CUSTOMERS');
                  void handleOpenProfile(cid);
                }}
              >
                <User size={13} /> View Associated Customer
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setViewPurchase(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== EDIT PURCHASE MODAL ==================== */}
      {editPurchaseModal.open && (
        <div className="c360-modal-backdrop" role="dialog" aria-modal="true" aria-label="Edit Purchase" onClick={e => { if (e.target === e.currentTarget && !editPurchaseModal.submitting) setEditPurchaseModal(prev => ({ ...prev, open: false })); }}>
          <form className="c360-modal" style={{ borderColor: 'rgba(56,189,248,0.4)' }} onSubmit={handleSaveEditPurchase}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0, color: '#fff' }}>Edit Purchase Record</h4>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditPurchaseModal(prev => ({ ...prev, open: false }))}><X size={14} /></button>
            </div>
            {editPurchaseModal.error && <div role="alert" style={{ color: '#fca5a5', fontSize: '0.82rem' }}>{editPurchaseModal.error}</div>}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.55rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.74rem', color: '#94a3b8', marginBottom: 4 }}>Amount (INR)</label>
                <input type="number" step="0.01" min="0" value={editPurchaseModal.amount} onChange={e => setEditPurchaseModal(prev => ({ ...prev, amount: e.target.value }))} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.74rem', color: '#94a3b8', marginBottom: 4 }}>Purchase Date</label>
                <input type="date" value={editPurchaseModal.purchaseDate} onChange={e => setEditPurchaseModal(prev => ({ ...prev, purchaseDate: e.target.value }))} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.74rem', color: '#94a3b8', marginBottom: 4 }}>Reference #</label>
                <input type="text" value={editPurchaseModal.purchaseReference} onChange={e => setEditPurchaseModal(prev => ({ ...prev, purchaseReference: e.target.value }))} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.74rem', color: '#94a3b8', marginBottom: 4 }}>Transaction Status</label>
                <select value={editPurchaseModal.transactionStatus} onChange={e => setEditPurchaseModal(prev => ({ ...prev, transactionStatus: e.target.value }))}>
                  {['RECORDED', 'BOOKED', 'AGREEMENT_SIGNED', 'COMPLETED', 'PENDING', 'CONFIRMED', 'CANCELLED'].map(st => (
                    <option key={st} value={st}>{st}</option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.74rem', color: '#94a3b8', marginBottom: 4 }}>Verification Status</label>
                <select value={editPurchaseModal.verificationStatus} onChange={e => setEditPurchaseModal(prev => ({ ...prev, verificationStatus: e.target.value }))}>
                  {['UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'DISPUTED'].map(st => (
                    <option key={st} value={st}>{st}</option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.74rem', color: '#94a3b8', marginBottom: 4 }}>Notes</label>
              <textarea rows={2} value={editPurchaseModal.notes} onChange={e => setEditPurchaseModal(prev => ({ ...prev, notes: e.target.value }))} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditPurchaseModal(prev => ({ ...prev, open: false }))}>Cancel</button>
              <button type="submit" className="btn btn-primary btn-sm" disabled={editPurchaseModal.submitting}>
                {editPurchaseModal.submitting ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== DELETE SINGLE PURCHASE MODAL ==================== */}
      {deletePurchaseModal.open && deletePurchaseModal.purchase && (
        <div className="c360-modal-backdrop" role="dialog" aria-modal="true" aria-label="Delete Purchase Record" onClick={e => { if (e.target === e.currentTarget && !deletePurchaseModal.submitting) setDeletePurchaseModal(prev => ({ ...prev, open: false })); }}>
          <form className="c360-modal" onSubmit={handleConfirmDeletePurchase}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0, color: '#fca5a5', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <Trash2 size={16} /> Delete Purchase Record
              </h4>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDeletePurchaseModal(prev => ({ ...prev, open: false }))}><X size={14} /></button>
            </div>
            {deletePurchaseModal.error && <div role="alert" style={{ color: '#fca5a5', fontSize: '0.82rem' }}>{deletePurchaseModal.error}</div>}
            <div style={{ fontSize: '0.82rem', color: '#cbd5e1', lineHeight: 1.5 }}>
              Removing purchase for <strong>{deletePurchaseModal.purchase.customer_name || 'this customer'}</strong> (
              {deletePurchaseModal.purchase.amount !== null ? `${deletePurchaseModal.purchase.currency || 'INR'} ${Number(deletePurchaseModal.purchase.amount).toLocaleString()}` : 'No amount'}).
              <br />
              <strong>Customer profiles, projects, bookings, and communication history will remain completely intact.</strong>
            </div>
            {isAdmin && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#fca5a5', cursor: 'pointer' }}>
                <input type="checkbox" checked={deletePurchaseModal.permanent} onChange={e => setDeletePurchaseModal(prev => ({ ...prev, permanent: e.target.checked }))} />
                Permanently delete (blocked automatically if verified/contractual financial retention applies)
              </label>
            )}
            <input
              type="text"
              value={deletePurchaseModal.reason}
              onChange={e => setDeletePurchaseModal(prev => ({ ...prev, reason: e.target.value }))}
              placeholder="Reason for deletion (optional, audited)"
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDeletePurchaseModal(prev => ({ ...prev, open: false }))}>Cancel</button>
              <button type="submit" className="btn btn-sm" disabled={deletePurchaseModal.submitting} style={{ background: '#dc2626', color: '#fff', border: 'none' }}>
                {deletePurchaseModal.submitting ? 'Removing…' : 'Delete Purchase'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== CLEAR CUSTOMER / ORG PURCHASE HISTORY MODAL ==================== */}
      {clearPurchasesModal.open && (
        <div className="c360-modal-backdrop" role="dialog" aria-modal="true" aria-label="Clear Purchase History" onClick={e => { if (e.target === e.currentTarget && !clearPurchasesModal.submitting) setClearPurchasesModal(prev => ({ ...prev, open: false })); }}>
          <form className="c360-modal" onSubmit={handleConfirmClearPurchases}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0, color: '#fca5a5', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <AlertTriangle size={17} />
                {clearPurchasesModal.scope === 'CUSTOMER'
                  ? `Clear Purchase History — ${clearPurchasesModal.customerName || 'Customer'}`
                  : 'Clear All Organization Purchase History'}
              </h4>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setClearPurchasesModal(prev => ({ ...prev, open: false }))}><X size={14} /></button>
            </div>
            {clearPurchasesModal.loading ? (
              <div style={{ fontSize: '0.84rem', color: '#94a3b8' }}>Checking purchase records and financial retention safeguards…</div>
            ) : (
              <>
                {clearPurchasesModal.error && <div role="alert" style={{ color: '#fca5a5', fontSize: '0.82rem' }}>{clearPurchasesModal.error}</div>}
                {clearPurchasesModal.preview && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.45rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Purchases Affected: <strong>{clearPurchasesModal.preview.totalMatched}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Total Value: <strong>INR {Number(clearPurchasesModal.preview.totalAmount || 0).toLocaleString()}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Retention Protected: <strong>{clearPurchasesModal.preview.protectedFinancialCount}</strong></div>
                    <div style={{ padding: '0.45rem 0.65rem', borderRadius: 8, background: '#0f172a' }}>Recoverable: <strong>{clearPurchasesModal.preview.restorable ? `Yes (${clearPurchasesModal.preview.recoveryWindowDays}d)` : 'No'}</strong></div>
                  </div>
                )}
                <div style={{ fontSize: '0.8rem', color: '#86efac', padding: '0.6rem 0.75rem', borderRadius: 8, background: 'rgba(16,185,129,0.10)', border: '1px solid rgba(16,185,129,0.32)' }}>
                  {clearPurchasesModal.preview?.zeroCustomerImpactNote || 'Customer profiles, projects, bookings, and communication history will NOT be deleted.'}
                </div>
                {(clearPurchasesModal.preview?.warnings || []).map((w: string, i: number) => (
                  <div key={i} style={{ fontSize: '0.78rem', color: '#fde68a' }}>• {w}</div>
                ))}
                {clearPurchasesModal.scope === 'ORGANIZATION' && (
                  <div>
                    <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#fca5a5', marginBottom: '0.25rem' }}>
                      Type CLEAR PURCHASE HISTORY to confirm:
                    </label>
                    <input
                      type="text"
                      required
                      value={clearPurchasesModal.confirmPhrase}
                      onChange={e => setClearPurchasesModal(prev => ({ ...prev, confirmPhrase: e.target.value }))}
                      placeholder="CLEAR PURCHASE HISTORY"
                    />
                  </div>
                )}
                <input
                  type="text"
                  value={clearPurchasesModal.reason}
                  onChange={e => setClearPurchasesModal(prev => ({ ...prev, reason: e.target.value }))}
                  placeholder="Reason (recorded in immutable audit history — optional)"
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setClearPurchasesModal(prev => ({ ...prev, open: false }))}>Cancel</button>
                  <button
                    type="submit"
                    className="btn btn-sm"
                    disabled={
                      clearPurchasesModal.submitting ||
                      (clearPurchasesModal.preview?.totalMatched || 0) === 0 ||
                      (clearPurchasesModal.scope === 'ORGANIZATION' && clearPurchasesModal.confirmPhrase.trim().toUpperCase() !== 'CLEAR PURCHASE HISTORY')
                    }
                    style={{ background: '#dc2626', color: '#fff', border: 'none' }}
                  >
                    <Trash2 size={13} /> {clearPurchasesModal.submitting ? 'Clearing…' : 'Confirm Clear Purchase History'}
                  </button>
                </div>
              </>
            )}
          </form>
        </div>
      )}
    </div>
  );
};
