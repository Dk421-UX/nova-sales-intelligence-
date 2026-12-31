import React, { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  RefreshCw,
  Search,
  Send,
  ShoppingBag,
  Sparkles,
  User,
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
  const [searchQ, setSearchQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [segmentFilter, setSegmentFilter] = useState('');
  const [segments, setSegments] = useState<any[]>([]);
  const [selectingFiltered, setSelectingFiltered] = useState(false);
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
        const pRes = await api.listPurchases();
        if (epoch !== loadEpochRef.current) return;
        setPurchases(pRes.purchases || []);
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
    setErrorMsg(null);
    try {
      const res = await api.listCustomerIds({
        q: searchQ || undefined,
        status: statusFilter || undefined,
        segmentId: segmentFilter || undefined,
        limit: 500,
      });
      setSelectedCustomerIds(res.ids || []);
      setNoticeMsg(
        res.truncated
          ? `Selected first ${res.ids.length} of ${res.totalCount} matching customers (batch limit 500).`
          : `Selected all ${res.ids.length} matching customer(s) from current filter.`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to select all filtered customers.');
    } finally {
      setSelectingFiltered(false);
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
    setSelectedCustomerIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const toggleSelectAllVisible = () => {
    const visibleIds = sortedCustomers.map(c => c.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every(id => selectedCustomerIds.includes(id));
    if (allSelected) {
      setSelectedCustomerIds(prev => prev.filter(id => !visibleIds.includes(id)));
    } else {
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
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
            <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
              {totalCount === 0 ? (
                <>Showing <strong style={{ color: '#fff' }}>0</strong> customer record(s) in this workspace.</>
              ) : (
                <>
                  Showing <strong style={{ color: '#fff' }}>{page * pageSize + 1}–{Math.min(totalCount, page * pageSize + sortedCustomers.length)}</strong> of{' '}
                  <strong style={{ color: '#fff' }}>{totalCount}</strong> customer record(s). Select any customer to open Customer 360, or select multiple to send Relationship Links.
                </>
              )}
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {onAskAi && (
                <button
                  type="button"
                  className="btn btn-outline-gold btn-sm"
                  onClick={() =>
                    onAskAi('Which customers have overdue follow-ups or have not had a recent recorded interaction?', {
                      contextLabel: 'Customer Directory',
                    })
                  }
                >
                  <Sparkles size={14} /> Ask AI
                </button>
              )}
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowNewCustomer(!showNewCustomer)}>
                <Plus size={14} /> Add Customer
              </button>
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
              <div style={{ marginBottom: '0.75rem', padding: '0.7rem 0.9rem', borderRadius: 10, background: 'rgba(56,189,248,0.10)', border: '1px solid rgba(56,189,248,0.42)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.55rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', fontSize: '0.82rem', color: '#e2e8f0' }}>
                  <span>
                    <strong style={{ color: '#fff' }}>{selectedCustomerIds.length}</strong> customer(s) selected
                  </span>
                  {totalCount > selectedCustomerIds.length && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={selectingFiltered}
                      style={{ fontSize: '0.73rem', padding: '0.2rem 0.55rem' }}
                      onClick={() => void handleSelectAllFiltered()}
                    >
                      {selectingFiltered ? 'Selecting…' : `Select all ${Math.min(500, totalCount)} filtered`}
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {onOpenCommunicationCenter && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onOpenCommunicationCenter(selectedCustomerIds, 'WHATSAPP_MESSENGER')}
                      >
                        <Send size={13} /> Send Relationship Links ({selectedCustomerIds.length})
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onOpenCommunicationCenter(selectedCustomerIds, 'SMS')}
                      >
                        SMS
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onOpenCommunicationCenter(selectedCustomerIds, 'EMAIL')}
                      >
                        Email
                      </button>
                    </>
                  )}
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedCustomerIds([])}>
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
                <div className="saas-table-wrap">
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
                        <th>Action</th>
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
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleOpenProfile(c.id)}>
                                Customer 360
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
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
              onSavePreferences={stablePanelHandlers.onSavePreferences}
              onAddIdentifier={stablePanelHandlers.onAddIdentifier}
              />
            </LazyBoundary>
          )}
        </div>
      ) : (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
          <h4 style={{ margin: '0 0 1rem', color: '#fff' }}>Organization Purchase History Ledger</h4>
          {purchases.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', margin: 0 }}>No purchase records yet. Upload a Purchase dataset in Data Intelligence or record one on a Customer 360 profile.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Project / Unit</th>
                    <th>Date</th>
                    <th>Amount</th>
                    <th>Transaction Status</th>
                    <th>Verification</th>
                  </tr>
                </thead>
                <tbody>
                  {purchases.map(p => (
                    <tr key={p.id}>
                      <td style={{ fontWeight: 600, color: '#fff' }}>{p.customer_name}</td>
                      <td>{p.project_name || p.project_name_raw || '—'} {p.property_number || p.property_number_raw ? `• ${p.property_number || p.property_number_raw}` : ''}</td>
                      <td>{p.purchase_date || '—'}</td>
                      <td>{p.amount !== null ? `${p.currency} ${Number(p.amount).toLocaleString()}` : '—'}</td>
                      <td><span className="badge badge-available">{p.transaction_status}</span></td>
                      <td><span className="badge badge-draft">{p.verification_status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
