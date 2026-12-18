import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Bell,
  Building2,
  CalendarClock,
  Copy,
  Edit3,
  ExternalLink,
  FileText,
  Link2,
  Mail,
  Megaphone,
  MessageSquarePlus,
  Phone,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import {
  buildRelationshipSpaceWhatsAppMessage,
  buildWhatsAppClickToChatUrl,
  normalizePhoneForWhatsApp,
} from '../../utils/whatsappHelper.ts';
import { Project } from '../../types/models.ts';

const TRUST_BADGE_MAP: Record<string, { label: string; color: string; bg: string }> = {
  VERIFIED: { label: 'Verified', color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  SOURCE_BACKED: { label: 'From Company Records', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  NORMALIZED: { label: 'Standardized', color: '#a78bfa', bg: 'rgba(167,139,250,0.14)' },
  CONFLICTING: { label: 'Needs Review', color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  UNVERIFIED: { label: 'Not yet verified', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  UNKNOWN: { label: 'Not yet verified', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
};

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
  if (!s || /INSUFFICIENT_DATA|NO_RECORDED_PURCHASES/i.test(s)) return 'No purchases have been added yet';
  return s.replace(/_/g, ' ');
}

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
  onAskAi,
}) => {
  const loadEpochRef = useRef(0);
  const [subTab, setSubTab] = useState<'CUSTOMERS' | 'PURCHASES'>(initialSubTab);
  const [customers, setCustomers] = useState<any[]>([]);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [page, setPage] = useState<number>(0);
  const pageSize = 50;
  const [purchases, setPurchases] = useState<any[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sortBy, setSortBy] = useState<'NAME_ASC' | 'PURCHASES_DESC' | 'RECENT'>('RECENT');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [selectedProfile, setSelectedProfile] = useState<any | null>(null);
  const [profileTab, setProfileTab] = useState<'OVERVIEW' | 'SPACE' | 'COMMUNICATIONS' | 'PROJECTS' | 'FOLLOWUPS' | 'TIMELINE'>('OVERVIEW');
  const [selectedCustomerIds, setSelectedCustomerIds] = useState<string[]>([]);
  const [commHistory, setCommHistory] = useState<any[]>([]);
  const [commHistoryLoading, setCommHistoryLoading] = useState(false);
  const [waManualItemId, setWaManualItemId] = useState<string | null>(null);
  const [showNewCustomer, setShowNewCustomer] = useState(false);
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
    status: string;
    shortRelationshipPath: string | null;
    shareUrl: string | null;
    shareWarning: string | null;
    lastAccessedAt: string | null;
    lastSharedAt: string | null;
    loading: boolean;
  } | null>(null);

  // Quick Individual Update publisher inside Customer 360
  const [showSendUpdate, setShowSendUpdate] = useState(false);
  const [updTitle, setUpdTitle] = useState('');
  const [updMessage, setUpdMessage] = useState('');
  const [updCategory, setUpdCategory] = useState<'CUSTOMER_UPDATE' | 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'APPOINTMENT_REMINDER'>('CUSTOMER_UPDATE');
  const [updSending, setUpdSending] = useState(false);

  // WhatsApp click-to-chat composer state (user-initiated only; respects opt-outs)
  const [waComposer, setWaComposer] = useState<{
    customerId: string;
    customerName: string;
    rawPhone: string;
    displayE164: string;
    message: string;
    shortUrl: string | null;
    optedOut: boolean;
    loadingLink: boolean;
  } | null>(null);
  const [purchAmount, setPurchAmount] = useState('');
  const [purchProjectId, setPurchProjectId] = useState('');
  const [purchDate, setPurchDate] = useState('');
  const [purchRef, setPurchRef] = useState('');

  const loadData = async (
    epoch = loadEpochRef.current,
    overrides?: { page?: number; q?: string; status?: string; sortBy?: 'NAME_ASC' | 'PURCHASES_DESC' | 'RECENT' }
  ) => {
    setIsLoading(true);
    setErrorMsg(null);
    const activePage = overrides?.page ?? page;
    const activeQ = overrides?.q !== undefined ? overrides.q : searchQ;
    const activeStatus = overrides?.status !== undefined ? overrides.status : statusFilter;
    const activeSort = overrides?.sortBy ?? sortBy;
    try {
      const [cRes, pRes] = await Promise.all([
        api.listCustomers({
          q: activeQ || undefined,
          status: activeStatus || undefined,
          sortBy: activeSort,
          limit: pageSize,
          offset: activePage * pageSize,
        }),
        api.listPurchases(),
      ]);
      if (epoch !== loadEpochRef.current) return;
      const list = cRes.customers || [];
      setCustomers(list);
      setTotalCount(typeof cRes.totalCount === 'number' ? cRes.totalCount : list.length);
      setPurchases(pRes.purchases || []);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setErrorMsg(err?.message || 'Failed to load customer master records.');
    } finally {
      if (epoch === loadEpochRef.current) setIsLoading(false);
    }
  };

  // Preserve the user's active search/filter/sort choices, but drop a selected
  // profile and reload both directory and purchase records after a committed
  // import cleanup. This avoids keeping a deleted Customer 360 record open.
  useEffect(() => {
    loadEpochRef.current += 1;
    setSelectedProfile(null);
    setIsEditingCustomer(false);
    setNoticeMsg(null);
    setErrorMsg(null);
    setPage(0);
    setCustomers([]);
    setTotalCount(0);
    setPurchases([]);
    void loadData(loadEpochRef.current, { page: 0 });
  }, [organizationId, dataVersion]);

  const loadPersonalSpaceForCustomer = async (customerId: string, rotateIfExists = false) => {
    setPersonalSpace(prev => ({
      status: prev?.status || 'LOADING',
      shortRelationshipPath: prev?.shortRelationshipPath || null,
      shareUrl: prev?.shareUrl || null,
      shareWarning: prev?.shareWarning || null,
      lastAccessedAt: prev?.lastAccessedAt || null,
      lastSharedAt: prev?.lastSharedAt || null,
      loading: true,
    }));
    try {
      // First check current space state so a REVOKED space stays clearly marked REVOKED unless explicitly rotated
      if (!rotateIfExists) {
        const existing = await api.getCustomerRelationshipSpace(customerId).catch(() => null);
        if (existing?.relationshipSpace?.space?.status === 'REVOKED') {
          setPersonalSpace({
            status: 'REVOKED',
            shortRelationshipPath: null,
            shareUrl: null,
            shareWarning: null,
            lastAccessedAt: existing.relationshipSpace.space.lastAccessedAt || null,
            lastSharedAt: existing.relationshipSpace.space.lastSharedAt || null,
            loading: false,
          });
          return;
        }
      }
      const res = await api.issueShortRelationshipLink(customerId, rotateIfExists);
      setPersonalSpace({
        status: res.space?.status || 'ACTIVE',
        shortRelationshipPath: res.shortRelationshipPath || null,
        shareUrl: res.shareUrl || null,
        shareWarning: res.shareWarning || null,
        lastAccessedAt: res.space?.lastAccessedAt || null,
        lastSharedAt: res.space?.lastSharedAt || null,
        loading: false,
      });
    } catch (err: any) {
      setPersonalSpace({
        status: 'UNAVAILABLE',
        shortRelationshipPath: null,
        shareUrl: null,
        shareWarning: err?.message || null,
        lastAccessedAt: null,
        lastSharedAt: null,
        loading: false,
      });
    }
  };

  const loadCustomerCommHistory = async (customerId: string) => {
    setCommHistoryLoading(true);
    try {
      const res = await api.getCustomerCommunicationHistory(customerId);
      setCommHistory(res.history || []);
    } catch {
      setCommHistory([]);
    } finally {
      setCommHistoryLoading(false);
    }
  };

  const handleOpenProfile = async (customerId: string) => {
    setErrorMsg(null);
    setIsEditingCustomer(false);
    setShowSendUpdate(false);
    setWaManualItemId(null);
    try {
      const profile = await api.getCustomer360(customerId);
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
      void loadPersonalSpaceForCustomer(customerId, false);
      void loadCustomerCommHistory(customerId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load customer 360 profile.');
    }
  };

  const handleCompleteInlineFollowup = async (followupId: string) => {
    if (!selectedProfile?.customer?.id) return;
    try {
      await api.updateCustomerFollowup(followupId, { status: 'COMPLETED' });
      setNoticeMsg('Follow-up marked completed.');
      await handleOpenProfile(selectedProfile.customer.id);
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
      setNoticeMsg('Recorded as Manually Confirmed Sent in Customer 360 timeline.');
      await handleOpenProfile(selectedProfile.customer.id);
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

  const handleSendIndividualUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !updTitle.trim() || !updMessage.trim()) return;
    setUpdSending(true);
    setErrorMsg(null);
    try {
      const created = await api.createBusinessUpdate({
        title: updTitle.trim(),
        message: updMessage.trim(),
        category: updCategory,
        audienceRule: 'INDIVIDUAL',
        targetCustomerId: selectedProfile.customer.id,
        channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
      });
      const pub = await api.publishBusinessUpdate(created.update.id);
      setNoticeMsg(
        `Update published to ${selectedProfile.customer.customer_name}'s Personal Space${pub.webPushQueued > 0 ? ' and queued for browser notification.' : '.'}`
      );
      setUpdTitle('');
      setUpdMessage('');
      setShowSendUpdate(false);
      await handleOpenProfile(selectedProfile.customer.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to publish update right now.');
    } finally {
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
      await handleOpenProfile(selectedProfile.customer.id);
      await loadData();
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
      await handleOpenProfile(selectedProfile.customer.id);
      await loadData();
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
      await handleOpenProfile(selectedProfile.customer.id);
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
      setNoticeMsg('Recorded customer preferences saved.');
      await handleOpenProfile(selectedProfile.customer.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save customer preferences.');
    }
  };

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setErrorMsg(null);
    try {
      const contacts: any[] = [];
      if (newPhone.trim()) contacts.push({ contactType: 'PHONE', value: newPhone.trim(), isPrimary: true });
      if (newEmail.trim()) contacts.push({ contactType: 'EMAIL', value: newEmail.trim(), isPrimary: !newPhone.trim() });
      await api.createCustomer({
        customerName: newName.trim(),
        city: newCity.trim() || null,
        contacts,
      });
      setNewName('');
      setNewPhone('');
      setNewEmail('');
      setNewCity('');
      setShowNewCustomer(false);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create customer.');
    }
  };

  const handleAddContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !contactValue.trim()) return;
    try {
      await api.addCustomerContact(selectedProfile.customer.id, { contactType, value: contactValue.trim() });
      setContactValue('');
      await handleOpenProfile(selectedProfile.customer.id);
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
      await handleOpenProfile(selectedProfile.customer.id);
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
      await handleOpenProfile(selectedProfile.customer.id);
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
      await handleOpenProfile(selectedProfile.customer.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to schedule follow-up.');
    }
  };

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
                  <strong style={{ color: '#fff' }}>{totalCount}</strong> customer record(s). Select any customer to open their unified 360° profile.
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

      {showNewCustomer && (
        <form onSubmit={handleCreateCustomer} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))', gap: '0.65rem', alignItems: 'end' }}>
          <input type="text" required value={newName} onChange={e => setNewName(e.target.value)} placeholder="Customer Full Name *" />
          <input type="text" value={newPhone} onChange={e => setNewPhone(e.target.value)} placeholder="Primary Phone" />
          <input type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)} placeholder="Primary Email" />
          <input type="text" value={newCity} onChange={e => setNewCity(e.target.value)} placeholder="City" />
          <button type="submit" className="btn btn-primary btn-sm">Save Customer</button>
        </form>
      )}

      {subTab === 'CUSTOMERS' ? (
        <div className={`saas-customer-layout ${selectedProfile ? '' : 'single'}`}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.1rem', minWidth: 0 }}>
            <div style={{ display: 'flex', gap: '0.55rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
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
                <option value="">All Statuses</option>
                <option value="ACTIVE">Active</option>
                <option value="PROSPECT">Prospect</option>
                <option value="INACTIVE">Inactive</option>
                <option value="ARCHIVED">Archived</option>
              </select>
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
              <div style={{ marginBottom: '0.75rem', padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(56,189,248,0.10)', border: '1px solid rgba(56,189,248,0.38)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <span style={{ fontSize: '0.82rem', color: '#e2e8f0' }}>
                  <strong style={{ color: '#fff' }}>{selectedCustomerIds.length}</strong> customer(s) selected for individualized outreach
                </span>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {onOpenCommunicationCenter && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => onOpenCommunicationCenter(selectedCustomerIds, 'WHATSAPP_MESSENGER')}
                      >
                        <Send size={13} /> Distribute Relationship Links ({selectedCustomerIds.length})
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
                {searchQ.trim() || statusFilter
                  ? 'No customers match the current search or status filter.'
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
                        <tr key={c.id}>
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
                                        setWaComposer({
                                          customerId: c.id,
                                          customerName: c.customer_name,
                                          rawPhone: ct.normalizedValue || ct.rawValue,
                                          displayE164: phoneNorm.displayE164!,
                                          message: buildRelationshipSpaceWhatsAppMessage({ customerName: c.customer_name }),
                                          shortUrl: null,
                                          optedOut: false,
                                          loadingLink: false,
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
                            <div style={{ color: '#e2e8f0', fontWeight: 600 }}>{c.customer_status || 'ACTIVE'}</div>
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
            <div style={{ background: 'var(--bg-surface)', border: '1px solid rgba(56, 189, 248, 0.35)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                <div style={{ minWidth: 0 }}>
                  <span style={{ fontSize: '0.72rem', color: '#38bdf8', fontWeight: 700, textTransform: 'uppercase' }}>Customer 360 Profile</span>
                  <h4 style={{ margin: '0.2rem 0 0', color: '#fff', fontSize: '1.15rem', wordBreak: 'break-word' }}>{selectedProfile.customer.customer_name}</h4>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                    {selectedProfile.customer.city || 'No city'} · Stage: {String(selectedProfile.customer.lifecycle_stage || 'NEW_CUSTOMER').replace(/_/g, ' ')} · Status: {selectedProfile.customer.customer_status}
                  </div>
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedProfile(null)} aria-label="Close profile">
                  <X size={14} />
                </button>
              </div>

              {/* Contextual Action Bar */}
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', paddingBottom: '0.65rem', borderBottom: '1px solid var(--border-subtle)' }}>
                {onAskAi && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() =>
                      onAskAi(`Summarize ${selectedProfile.customer.customer_name}'s relationship history and suggest the next follow-up.`, {
                        customerId: selectedProfile.customer.id,
                        contextLabel: `Customer: ${selectedProfile.customer.customer_name}`,
                      })
                    }
                  >
                    <Sparkles size={13} /> Ask AI
                  </button>
                )}
                {propertiesEnabled && onFindMatchingProperties && (
                  <button
                    type="button"
                    className="btn btn-outline-gold btn-sm"
                    onClick={() => onFindMatchingProperties(selectedProfile.customer.id)}
                  >
                    <Building2 size={13} /> Find Matching Properties
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    setShowSendUpdate(v => !v);
                    setShowLogInteraction(false);
                    setShowScheduleFollowup(false);
                  }}
                >
                  <Send size={13} /> Send Update
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setShowLogInteraction(v => !v);
                    setShowScheduleFollowup(false);
                    setShowSendUpdate(false);
                  }}
                >
                  <MessageSquarePlus size={13} /> Record Interaction
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setShowScheduleFollowup(v => !v);
                    setShowLogInteraction(false);
                    setShowSendUpdate(false);
                  }}
                >
                  <CalendarClock size={13} /> Schedule Follow-up
                </button>
                {onOpenCommunicationCenter && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onOpenCommunicationCenter([selectedProfile.customer.id], 'SMS')}
                    >
                      SMS
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onOpenCommunicationCenter([selectedProfile.customer.id], 'EMAIL')}
                    >
                      <Mail size={13} /> Email
                    </button>
                  </>
                )}
                {onOpenCampaigns && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenCampaigns}>
                    <Megaphone size={13} /> Campaign Audience
                  </button>
                )}
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setIsEditingCustomer(v => !v)}>
                  <Edit3 size={13} /> {isEditingCustomer ? 'Cancel Edit' : 'Edit'}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleToggleArchiveCustomer()}>
                  {selectedProfile.customer.customer_status === 'ARCHIVED' ? <><RotateCcw size={13} /> Restore</> : <><Archive size={13} /> Archive</>}
                </button>
              </div>

              {noticeMsg && (
                <div style={{ padding: '0.5rem 0.7rem', borderRadius: 6, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', color: '#6ee7b7', fontSize: '0.78rem' }}>
                  {noticeMsg}
                </div>
              )}

              {/* Structured Customer 360 KPI Strip & Section Navigation */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: '0.45rem' }}>
                {[
                  { label: 'Purchases', value: selectedProfile.purchases?.length || 0 },
                  { label: 'Open Follow-ups', value: (selectedProfile.followups || []).filter((f: any) => ['OPEN', 'PENDING'].includes(String(f.status || '').toUpperCase())).length },
                  { label: 'Communications', value: commHistory.length },
                  { label: 'Personal Space', value: personalSpace?.status === 'ACTIVE' ? 'Active' : personalSpace?.status === 'REVOKED' ? 'Revoked' : 'Ready' },
                ].map(kpi => (
                  <div key={kpi.label} style={{ padding: '0.5rem 0.65rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.68rem', color: '#94a3b8' }}>{kpi.label}</div>
                    <div style={{ fontSize: '0.96rem', fontWeight: 700, color: '#fff', marginTop: 2 }}>{kpi.value}</div>
                  </div>
                ))}
              </div>

              <div role="tablist" aria-label="Customer 360 sections" style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                {[
                  { id: 'OVERVIEW', label: 'Overview' },
                  { id: 'SPACE', label: 'Relationship Space' },
                  { id: 'COMMUNICATIONS', label: `Communications (${commHistory.length})` },
                  { id: 'PROJECTS', label: `Projects & Purchases (${selectedProfile.purchases?.length || 0})` },
                  { id: 'FOLLOWUPS', label: `Follow-ups (${selectedProfile.followups?.length || 0})` },
                  { id: 'TIMELINE', label: 'Timeline & Details' },
                ].map(t => (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={profileTab === t.id}
                    className={profileTab === t.id ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                    style={{ fontSize: '0.73rem' }}
                    onClick={() => setProfileTab(t.id as any)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {/* Persisted Personal Customer Space Management Card (Overview & Space tabs) */}
              {(profileTab === 'OVERVIEW' || profileTab === 'SPACE') && (
              <div style={{ padding: '0.85rem 0.95rem', background: 'rgba(56,189,248,0.07)', borderRadius: 10, border: '1px solid rgba(56,189,248,0.28)', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.86rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                    <Link2 size={14} color="#38bdf8" /> Personal Customer Space
                  </strong>
                  <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.15rem 0.5rem', borderRadius: 999, background: personalSpace?.status === 'ACTIVE' ? 'rgba(16,185,129,0.18)' : 'rgba(248,113,113,0.16)', color: personalSpace?.status === 'ACTIVE' ? '#34d399' : '#fca5a5' }}>
                    {personalSpace?.loading ? 'Loading…' : personalSpace?.status === 'ACTIVE' ? 'Active' : personalSpace?.status === 'REVOKED' ? 'Access Revoked' : 'Ready'}
                  </span>
                </div>
                {personalSpace?.shortRelationshipPath ? (
                  <>
                    <div style={{ fontSize: '0.78rem', color: '#e2e8f0', wordBreak: 'break-all', padding: '0.45rem 0.6rem', borderRadius: 6, background: '#0f172a', border: '1px solid rgba(148,163,184,0.2)' }}>
                      {personalSpace.shareUrl || personalSpace.shortRelationshipPath}
                    </div>
                    {personalSpace.shareWarning && (
                      <div style={{ fontSize: '0.73rem', color: '#fbbf24' }}>
                        {personalSpace.shareWarning}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: '0.8rem', flexWrap: 'wrap', fontSize: '0.72rem', color: '#94a3b8' }}>
                      {personalSpace.lastSharedAt && <span>Last shared: {new Date(personalSpace.lastSharedAt).toLocaleString()}</span>}
                      {personalSpace.lastAccessedAt && <span>Last visited: {new Date(personalSpace.lastAccessedAt).toLocaleString()}</span>}
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          const toCopy = personalSpace.shareUrl || `${window.location.origin}${personalSpace.shortRelationshipPath}`;
                          try { navigator.clipboard.writeText(toCopy); setNoticeMsg('Personal Customer Space link copied.'); } catch {}
                          void api.logRelationshipUrlCopied(selectedProfile.customer.id).catch(() => {});
                        }}
                      >
                        <Copy size={12} /> Copy Link
                      </button>
                      <a
                        href={personalSpace.shortRelationshipPath}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn btn-secondary btn-sm"
                        style={{ textDecoration: 'none' }}
                      >
                        <ExternalLink size={12} /> Preview Customer Space
                      </a>
                      {onOpenCommunicationCenter && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onOpenCommunicationCenter([selectedProfile.customer.id], 'WHATSAPP_MESSENGER')}
                        >
                          <Send size={12} /> Share Link
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          if (window.confirm('Rotate this customer’s personal link? Their previous link will stop working immediately.')) {
                            void loadPersonalSpaceForCustomer(selectedProfile.customer.id, true);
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
                            void handleRevokePersonalSpace();
                          }
                        }}
                      >
                        <ShieldAlert size={12} /> Revoke Access
                      </button>
                    </div>
                  </>
                ) : personalSpace?.status === 'REVOKED' ? (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <span style={{ fontSize: '0.76rem', color: '#fca5a5' }}>
                      This customer&apos;s previous link was revoked and no longer works.
                    </span>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void loadPersonalSpaceForCustomer(selectedProfile.customer.id, true)}
                    >
                      Issue New Personal Link
                    </button>
                  </div>
                ) : (
                  <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                    Preparing permanent personal space link…
                  </div>
                )}
              </div>
              )}

              {/* Unified Per-Customer Communication History (Communications tab) */}
              {profileTab === 'COMMUNICATIONS' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', padding: '0.8rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <strong style={{ color: '#fff', fontSize: '0.86rem' }}>Unified Communication History ({commHistory.length})</strong>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadCustomerCommHistory(selectedProfile.customer.id)}>
                      <RefreshCw size={12} /> Refresh
                    </button>
                  </div>
                  {commHistoryLoading ? (
                    <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Loading communication history…</div>
                  ) : commHistory.length === 0 ? (
                    <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>No WhatsApp, SMS, or email communication events recorded for this customer yet.</div>
                  ) : (
                    commHistory.slice(0, 20).map((ev: any) => (
                      <div key={ev.id} style={{ padding: '0.55rem 0.7rem', borderRadius: 6, background: '#070b14', border: '1px solid var(--border-subtle)', fontSize: '0.76rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.35rem' }}>
                          <strong style={{ color: '#fff' }}>{ev.title}</strong>
                          <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.12rem 0.48rem', borderRadius: 999, background: 'rgba(56,189,248,0.14)', color: '#7dd3fc' }}>
                            {String(ev.status).replace(/_/g, ' ')}
                          </span>
                        </div>
                        <div style={{ color: '#94a3b8', marginTop: 2 }}>
                          {String(ev.channel).replace(/_/g, ' ')} · {ev.deliveryMode === 'MANUAL_ASSISTED' ? 'Manual Assisted' : 'Automated Provider'} · {ev.recipientAddress || '—'} · {ev.timestamp ? new Date(ev.timestamp).toLocaleString() : ''}
                        </div>
                        {ev.errorMessage && <div style={{ color: '#fca5a5', marginTop: 2 }}>{ev.errorMessage}</div>}
                      </div>
                    ))
                  )}
                </div>
              )}

              {showSendUpdate && (
                <form onSubmit={handleSendIndividualUpdate} style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', padding: '0.8rem', background: '#0f172a', borderRadius: 8, border: '1px solid rgba(56,189,248,0.35)' }}>
                  <strong style={{ color: '#7dd3fc', fontSize: '0.82rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                    <Bell size={13} /> Publish Update to {selectedProfile.customer.customer_name}&apos;s Personal Space
                  </strong>
                  <select value={updCategory} onChange={e => setUpdCategory(e.target.value as any)}>
                    <option value="CUSTOMER_UPDATE">Personal Update</option>
                    <option value="PROJECT_UPDATE">Project Update</option>
                    <option value="BOOKING_UPDATE">Booking Update</option>
                    <option value="APPOINTMENT_REMINDER">Appointment Reminder</option>
                  </select>
                  <input type="text" required value={updTitle} onChange={e => setUpdTitle(e.target.value)} placeholder="Update headline *" />
                  <textarea rows={3} required value={updMessage} onChange={e => setUpdMessage(e.target.value)} placeholder="Write the update message for this customer…" style={{ padding: '0.5rem', borderRadius: 6, background: '#070b14', color: '#fff', border: '1px solid var(--border-medium)' }} />
                  <button type="submit" className="btn btn-primary btn-sm" disabled={updSending}>
                    <Send size={13} /> {updSending ? 'Publishing…' : 'Publish Update & Queue Notification'}
                  </button>
                </form>
              )}

              {showLogInteraction && (
                <form onSubmit={handleLogQuickInteraction} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: '0.45rem', padding: '0.75rem', background: '#0f172a', borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
                  <select value={interactionType} onChange={e => setInteractionType(e.target.value)}>
                    <option value="FOLLOWUP_CALL">Phone Call</option>
                    <option value="SITE_VISIT">Site Visit</option>
                    <option value="MEETING">Meeting</option>
                    <option value="NOTE">Relationship Note</option>
                  </select>
                  <input type="text" required value={interactionTitle} onChange={e => setInteractionTitle(e.target.value)} placeholder="Interaction summary *" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-primary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Interaction</button>
                </form>
              )}

              {showScheduleFollowup && (
                <form onSubmit={handleScheduleQuickFollowup} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: '0.45rem', padding: '0.75rem', background: '#0f172a', borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
                  <input type="text" required value={quickFupTitle} onChange={e => setQuickFupTitle(e.target.value)} placeholder="Follow-up purpose *" style={{ gridColumn: '1 / -1' }} />
                  <input type="datetime-local" required value={quickFupDueAt} onChange={e => setQuickFupDueAt(e.target.value)} style={{ gridColumn: '1 / -1' }} />
                  <input type="text" value={quickFupNotes} onChange={e => setQuickFupNotes(e.target.value)} placeholder="Notes (optional)" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-primary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Follow-up</button>
                </form>
              )}

              {isEditingCustomer && (
                <form onSubmit={handleSaveCustomerEdit} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: '0.45rem', padding: '0.75rem', background: '#0f172a', borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
                  <input type="text" value={editName} onChange={e => setEditName(e.target.value)} placeholder="Customer Name *" required />
                  <input type="text" value={editCity} onChange={e => setEditCity(e.target.value)} placeholder="City" />
                  <input type="text" value={editAddress} onChange={e => setEditAddress(e.target.value)} placeholder="Address" style={{ gridColumn: '1 / -1' }} />
                  <input type="text" value={editNotes} onChange={e => setEditNotes(e.target.value)} placeholder="Notes" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-primary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Changes</button>
                </form>
              )}

              {/* Contacts */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.45rem' }}>
                  Contact Channels ({selectedProfile.contacts.length})
                </div>
                {selectedProfile.contacts.map((ct: any) => {
                  const isPhone = !ct.contact_type.includes('EMAIL');
                  const phoneNorm = isPhone ? normalizePhoneForWhatsApp(ct.normalized_value || ct.raw_value) : null;
                  const waOptedOut = (selectedProfile.consents || []).some(
                    (cs: any) =>
                      String(cs.channel_type || '').toUpperCase().includes('WHATSAPP') &&
                      String(cs.consent_status || '').toUpperCase() === 'OPTED_OUT'
                  );
                  return (
                    <div key={ct.id} style={{ padding: '0.5rem 0.65rem', background: 'var(--bg-surface-raised)', borderRadius: 6, marginBottom: '0.4rem', fontSize: '0.8rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                        {ct.contact_type.includes('EMAIL') ? <Mail size={13} /> : <Phone size={13} />}
                        {isPhone && phoneNorm?.valid ? (
                          <button
                            type="button"
                            onClick={() => {
                              const persistedPublicUrl = personalSpace?.shareUrl || null;
                              setWaComposer({
                                customerId: selectedProfile.customer.id,
                                customerName: selectedProfile.customer.customer_name,
                                rawPhone: ct.normalized_value || ct.raw_value,
                                displayE164: phoneNorm.displayE164!,
                                message: buildRelationshipSpaceWhatsAppMessage({
                                  customerName: selectedProfile.customer.customer_name,
                                  relationshipUrl: persistedPublicUrl,
                                }),
                                shortUrl: persistedPublicUrl,
                                optedOut: waOptedOut,
                                loadingLink: false,
                              });
                            }}
                            style={{ background: 'none', border: 'none', padding: 0, color: '#34d399', fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}
                            title={`Open WhatsApp chat with ${phoneNorm.displayE164}`}
                          >
                            {phoneNorm.displayE164} · WhatsApp
                          </button>
                        ) : (
                          <strong>{ct.normalized_value || ct.raw_value}</strong>
                        )}
                        {isPhone && !phoneNorm?.valid && (
                          <span style={{ color: '#fbbf24', fontSize: '0.72rem' }}>(Invalid phone format)</span>
                        )}
                      </span>
                      <div style={{ display: 'flex', gap: '0.35rem', alignItems: 'center' }}>
                        {isPhone && phoneNorm?.valid && (
                          <a href={`tel:${phoneNorm.displayE164}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                            Call
                          </a>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            try { navigator.clipboard.writeText(String(ct.normalized_value || ct.raw_value)); setNoticeMsg('Phone number copied.'); } catch {}
                          }}
                        >
                          Copy
                        </button>
                        <span className="badge badge-draft">{humanizeVerificationLabel(ct.verification_status)}</span>
                      </div>
                    </div>
                  );
                })}

                {waComposer && (
                  <div style={{ marginTop: '0.65rem', padding: '0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(52,211,153,0.35)', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                      <strong style={{ color: '#6ee7b7', fontSize: '0.85rem' }}>
                        WhatsApp Message to {waComposer.customerName} ({waComposer.displayE164})
                      </strong>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setWaComposer(null)}>Close</button>
                    </div>
                    {waComposer.optedOut && (
                      <div role="alert" style={{ padding: '0.55rem 0.7rem', borderRadius: 6, background: 'rgba(239,68,68,0.14)', color: '#fca5a5', fontSize: '0.78rem' }}>
                        This customer has opted out of WhatsApp messages. Respect their consent preference before contacting them.
                      </div>
                    )}
                    <textarea
                      rows={3}
                      value={waComposer.message}
                      onChange={e => setWaComposer(prev => (prev ? { ...prev, message: e.target.value } : null))}
                      style={{ width: '100%', padding: '0.55rem', borderRadius: 6, background: '#0f172a', color: '#fff', border: '1px solid rgba(148,163,184,0.28)', fontSize: '0.8rem' }}
                    />
                    <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={waComposer.loadingLink}
                        onClick={async () => {
                          setWaComposer(prev => (prev ? { ...prev, loadingLink: true } : null));
                          try {
                            const res = await api.issueShortRelationshipLink(waComposer.customerId);
                            const fullUrl = res.shareUrl;
                            if (!fullUrl) {
                              throw new Error(res.shareWarning || 'A public customer domain must be configured before sharing this link.');
                            }
                            setWaComposer(prev =>
                              prev
                                ? {
                                    ...prev,
                                    shortUrl: fullUrl,
                                    message: buildRelationshipSpaceWhatsAppMessage({ customerName: prev.customerName, relationshipUrl: fullUrl }),
                                    loadingLink: false,
                                  }
                                : null
                            );
                          } catch (err: any) {
                            setErrorMsg(err?.message || 'Unable to generate short link.');
                            setWaComposer(prev => (prev ? { ...prev, loadingLink: false } : null));
                          }
                        }}
                      >
                        {waComposer.loadingLink ? 'Generating Link…' : 'Insert Short Customer Link'}
                      </button>
                      {!waComposer.optedOut && buildWhatsAppClickToChatUrl(waComposer.rawPhone, waComposer.message) && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() =>
                            void handleOpenTrackedWhatsApp(
                              waComposer.customerId,
                              waComposer.customerName,
                              waComposer.rawPhone,
                              waComposer.message,
                              waComposer.shortUrl
                            )
                          }
                        >
                          Open in WhatsApp (Review &amp; Send)
                        </button>
                      )}
                      {waManualItemId && (
                        <button
                          type="button"
                          className="btn btn-outline-gold btn-sm"
                          onClick={() => void handleConfirmManualWhatsAppSent()}
                        >
                          Confirm Manually Sent
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          try { navigator.clipboard.writeText(waComposer.message); setNoticeMsg('WhatsApp message copied to clipboard.'); } catch {}
                        }}
                      >
                        Copy Message
                      </button>
                    </div>
                  </div>
                )}
                <form onSubmit={handleAddContact} style={{ display: 'flex', gap: '0.4rem', marginTop: '0.5rem' }}>
                  <select value={contactType} onChange={e => setContactType(e.target.value as any)} style={{ padding: '0.35rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                    <option value="PHONE">Phone</option>
                    <option value="ALTERNATE_PHONE">Alt Phone</option>
                    <option value="EMAIL">Email</option>
                    <option value="ALTERNATE_EMAIL">Alt Email</option>
                  </select>
                  <input type="text" value={contactValue} onChange={e => setContactValue(e.target.value)} placeholder="Add phone or email" style={{ flex: 1 }} />
                  <button type="submit" className="btn btn-secondary btn-sm">Add</button>
                </form>
              </div>

              {/* Purchase History */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.45rem' }}>
                  Purchase History ({selectedProfile.purchases.length})
                </div>
                {selectedProfile.purchases.length === 0 ? (
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>No purchases have been added yet.</div>
                ) : (
                  selectedProfile.purchases.map((p: any) => (
                    <div key={p.id} style={{ padding: '0.55rem 0.65rem', background: 'var(--bg-surface-raised)', borderRadius: 6, marginBottom: '0.4rem', fontSize: '0.8rem' }}>
                      <div style={{ fontWeight: 600, color: '#fff' }}>
                        {p.project_name || p.project_name_raw || 'Unlinked Project'} {p.property_number || p.property_number_raw ? `• Unit ${p.property_number || p.property_number_raw}` : ''}
                      </div>
                      <div style={{ color: 'var(--text-muted)' }}>
                        Amount: {p.amount !== null ? `${p.currency} ${Number(p.amount).toLocaleString()}` : '—'} • Date: {p.purchase_date || '—'} • {p.transaction_status} ({humanizeVerificationLabel(p.verification_status)})
                      </div>
                    </div>
                  ))
                )}

                <form onSubmit={handleRecordPurchase} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: '0.4rem', marginTop: '0.55rem' }}>
                  <select value={purchProjectId} onChange={e => setPurchProjectId(e.target.value)} style={{ padding: '0.35rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                    <option value="">Project (Optional)</option>
                    {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <input type="number" step="0.01" value={purchAmount} onChange={e => setPurchAmount(e.target.value)} placeholder="Amount (INR)" />
                  <input type="date" value={purchDate} onChange={e => setPurchDate(e.target.value)} />
                  <input type="text" value={purchRef} onChange={e => setPurchRef(e.target.value)} placeholder="Reference #" />
                  <button type="submit" className="btn btn-secondary btn-sm" style={{ gridColumn: '1 / -1' }}>+ Add Purchase</button>
                </form>
              </div>

              {/* Human-Friendly Customer Information Summary */}
              {selectedProfile.dataReliability && (
                <div style={{ padding: '0.75rem 0.85rem', background: '#0f172a', borderRadius: 8, border: '1px solid var(--border-subtle)', fontSize: '0.78rem', display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.35rem' }}>
                    <strong style={{ color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                      <ShieldCheck size={14} color="#34d399" /> Customer Information
                    </strong>
                    <span style={{ color: '#38bdf8', fontWeight: 600, fontSize: '0.75rem' }}>
                      {humanizeTrustStatus(selectedProfile.dataReliability.overallTrustStatus)}
                    </span>
                  </div>
                  <div style={{ color: '#cbd5e1', fontSize: '0.76rem' }}>
                    {humanizeCompleteness(Number(selectedProfile.dataReliability.completenessScore || 0))} · {humanizeActivityState(selectedProfile.inactivityState?.classification)}
                  </div>
                  {selectedProfile.purchaseCohort && (
                    <div style={{ color: '#94a3b8', fontSize: '0.74rem' }}>
                      <strong style={{ color: '#e2e8f0' }}>Purchase Summary:</strong> {humanizeCohortLabel(selectedProfile.purchaseCohort.cohortLabel)}
                    </div>
                  )}
                  {selectedProfile.relationshipPriority?.recommendedNextAction && (
                    <div style={{ color: '#7dd3fc', fontSize: '0.74rem' }}>
                      Suggested Next Step: {selectedProfile.relationshipPriority.recommendedNextAction}
                    </div>
                  )}
                </div>
              )}

              {/* Communication Preferences */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                  Communication Preferences
                </div>
                {Array.isArray(selectedProfile.consents) && selectedProfile.consents.length > 0 ? (
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    {selectedProfile.consents.map((c: any) => (
                      <span key={c.id} style={{ fontSize: '0.72rem', padding: '0.22rem 0.5rem', borderRadius: 6, background: '#0f172a', border: '1px solid var(--border-subtle)', color: c.consent_status === 'OPTED_IN' ? '#6ee7b7' : '#fca5a5' }}>
                        {String(c.channel_type).replace(/_/g, ' ')}: {c.consent_status === 'OPTED_IN' ? 'Opted in' : c.consent_status === 'OPTED_OUT' ? 'Opted out' : 'Not yet confirmed'}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Communication preferences have not been confirmed yet.</div>
                )}
              </div>

              {/* Recorded Preferences */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                  Recorded Preferences (Explicit Staff/Customer Input Only)
                </div>
                <form onSubmit={handleSavePreferences} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.4rem' }}>
                  <input type="text" value={prefCities} onChange={e => setPrefCities(e.target.value)} placeholder="Preferred Cities (comma separated)" />
                  <input type="text" value={prefFacing} onChange={e => setPrefFacing(e.target.value)} placeholder="Preferred Facing (e.g., East)" />
                  <input type="number" value={prefBudgetMax} onChange={e => setPrefBudgetMax(e.target.value)} placeholder="Max Budget (INR)" />
                  <input type="number" value={prefAreaMin} onChange={e => setPrefAreaMin(e.target.value)} placeholder="Min Area (Sq.Ft)" />
                  <input type="text" value={prefNotes} onChange={e => setPrefNotes(e.target.value)} placeholder="Preference notes" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-secondary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Recorded Preferences</button>
                </form>
              </div>

              {/* Evidence-Backed Relationship Insights */}
              {Array.isArray(selectedProfile.relationshipInsights) && selectedProfile.relationshipInsights.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                    <Sparkles size={13} color="#38bdf8" /> Evidence-Backed Relationship Insights ({selectedProfile.relationshipInsights.length})
                  </div>
                  {selectedProfile.relationshipInsights.slice(0, 6).map((ins: any, idx: number) => (
                    <div key={idx} style={{ padding: '0.45rem 0.65rem', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#cbd5e1' }}>
                      <strong style={{ color: '#7dd3fc' }}>{String(ins.insightType).replace(/_/g, ' ')}</strong>: {ins.explanation}
                    </div>
                  ))}
                </div>
              )}

              {/* Collapsible Internal Diagnostics (Admin) — Keeps daily employee view clean */}
              <details style={{ padding: '0.65rem 0.75rem', background: 'rgba(15,23,42,0.75)', borderRadius: 8, border: '1px solid var(--border-subtle)' }}>
                <summary style={{ cursor: 'pointer', fontSize: '0.76rem', fontWeight: 700, color: '#94a3b8' }}>
                  Internal Record Details &amp; Source History (Admin)
                </summary>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginTop: '0.65rem' }}>
                  {selectedProfile.dataReliability && (
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                      Diagnostic completeness: {selectedProfile.dataReliability.completenessScore}% · Internal classification: {selectedProfile.dataReliability.overallTrustStatus}
                    </div>
                  )}
                  <div>
                    <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                      <FileText size={12} /> Record History ({selectedProfile.provenance.length})
                    </div>
                    {selectedProfile.provenance.map((pv: any) => (
                      <div key={pv.id} style={{ padding: '0.45rem 0.6rem', background: '#070b14', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.72rem', color: '#94a3b8' }}>
                        <div><strong>{pv.source_filename || 'Manual Entry'}</strong> {pv.source_row ? `(Row #${pv.source_row})` : ''} • {pv.entity_type} • {humanizeVerificationLabel(pv.verification_status)}</div>
                      </div>
                    ))}
                  </div>

                  <div>
                    <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                      Source Identifiers &amp; Aliases ({selectedProfile.aliases?.length || 0})
                    </div>
                    {(selectedProfile.aliases || []).map((al: any) => (
                      <div key={al.id} style={{ padding: '0.4rem 0.6rem', background: '#070b14', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.72rem', color: '#94a3b8' }}>
                        <strong>{String(al.alias_type).replace(/_/g, ' ')}:</strong> {al.raw_value}
                        {al.source_system ? ` · ${al.source_system}` : ''} ({humanizeVerificationLabel(al.verification_status)})
                      </div>
                    ))}
                    <form onSubmit={handleAddIdentifier} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.4rem', marginTop: '0.4rem' }}>
                      <select value={idType} onChange={e => setIdType(e.target.value as any)}>
                        <option value="EXTERNAL_CODE">External Code</option>
                        <option value="ALTERNATE_NAME">Alternate Name</option>
                      </select>
                      <input type="text" value={idSystem} onChange={e => setIdSystem(e.target.value)} placeholder="Source System (e.g., Tally)" />
                      <input type="text" value={idValue} onChange={e => setIdValue(e.target.value)} placeholder="Identifier value" style={{ gridColumn: '1 / -1' }} />
                      <button type="submit" className="btn btn-secondary btn-sm" style={{ gridColumn: '1 / -1' }}>+ Add Source Identifier</button>
                    </form>
                  </div>
                </div>
              </details>

              {/* Stage 5.7: Property Matching History */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                  Property Matching History ({Array.isArray(selectedProfile.matchingHistory) ? selectedProfile.matchingHistory.length : 0})
                </div>
                {Array.isArray(selectedProfile.matchingHistory) && selectedProfile.matchingHistory.length > 0 ? (
                  selectedProfile.matchingHistory.slice(0, 5).map((run: any) => (
                    <div key={run.id} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{run.matchedCount} matched</strong> / {run.candidateCount} evaluated · {run.algorithmVersion} (v{run.configVersion}) · {run.createdAt ? new Date(run.createdAt).toLocaleDateString() : ''}
                    </div>
                  ))
                ) : (
                  <div style={{ fontSize: '0.74rem', color: '#64748b' }}>No property matching runs recorded for this customer yet.</div>
                )}
              </div>

              {/* Stage 5.7: Campaign Participation */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                  Campaign Participation ({Array.isArray(selectedProfile.campaignParticipation) ? selectedProfile.campaignParticipation.length : 0})
                </div>
                {Array.isArray(selectedProfile.campaignParticipation) && selectedProfile.campaignParticipation.length > 0 ? (
                  selectedProfile.campaignParticipation.slice(0, 5).map((cp: any) => (
                    <div key={`${cp.snapshotId}-${cp.campaignId}`} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{cp.campaignName}</strong> ({cp.channelType}) · {cp.eligibilityStatus}
                      {cp.exclusionReason ? ` — ${cp.exclusionReason}` : ''}
                    </div>
                  ))
                ) : (
                  <div style={{ fontSize: '0.74rem', color: '#64748b' }}>No campaign audience participation recorded for this customer yet.</div>
                )}
              </div>

              {/* Unified Chronological Relationship Timeline (Single Consolidated Feed) */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                  Relationship Timeline ({selectedProfile.relationshipTimeline?.total ?? (selectedProfile.activities?.length || 0)})
                </div>
                {selectedProfile.relationshipTimeline?.events?.length > 0 ? (
                  selectedProfile.relationshipTimeline.events.slice(0, 12).map((ev: any) => (
                    <div key={ev.eventId} style={{ padding: '0.45rem 0.65rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{ev.title}</strong> · {ev.sourceModule} · {ev.occurredAt ? new Date(ev.occurredAt).toLocaleDateString() : 'Unknown Date'}
                    </div>
                  ))
                ) : Array.isArray(selectedProfile.activities) && selectedProfile.activities.length > 0 ? (
                  selectedProfile.activities.slice(0, 10).map((a: any) => (
                    <div key={a.id} style={{ padding: '0.45rem 0.65rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{a.title}</strong> · {String(a.activity_type).replace(/_/g, ' ')} · {new Date(a.occurred_at).toLocaleDateString()}
                    </div>
                  ))
                ) : (
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>No persisted relationship events recorded yet.</div>
                )}
              </div>

              {Array.isArray(selectedProfile.recommendations) && selectedProfile.recommendations.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Retention Insights ({selectedProfile.recommendations.length})
                  </div>
                  {selectedProfile.recommendations.map((rec: any) => (
                    <div key={rec.id} style={{ padding: '0.5rem 0.65rem', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 6, marginBottom: '0.35rem', fontSize: '0.76rem', color: '#cbd5e1' }}>
                      <strong style={{ color: '#7dd3fc' }}>{rec.title}</strong> — {rec.explanation}
                    </div>
                  ))}
                </div>
              )}

              {Array.isArray(selectedProfile.followups) && selectedProfile.followups.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Scheduled Follow-ups ({selectedProfile.followups.length})
                  </div>
                  {selectedProfile.followups.map((f: any) => {
                    const isOpen = ['OPEN', 'PENDING'].includes(String(f.status || '').toUpperCase());
                    return (
                      <div key={f.id} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                        <span>
                          <strong style={{ color: '#f8fafc' }}>{f.title}</strong> · {f.status} · Due {new Date(f.due_at).toLocaleDateString()}
                        </span>
                        {isOpen && (
                          <button type="button" className="btn btn-secondary btn-sm" style={{ fontSize: '0.68rem', padding: '0.18rem 0.45rem' }} onClick={() => void handleCompleteInlineFollowup(f.id)}>
                            Mark Completed
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {Array.isArray(selectedProfile.mergeHistory) && selectedProfile.mergeHistory.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Merge History ({selectedProfile.mergeHistory.length})
                  </div>
                  {selectedProfile.mergeHistory.map((mh: any) => (
                    <div key={mh.id} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      Status: <strong style={{ color: mh.status === 'COMPLETED' ? '#34d399' : '#fbbf24' }}>{mh.status}</strong> · Preserved {mh.reassigned_contacts_count} contact(s) &amp; {mh.reassigned_purchases_count} purchase(s)
                    </div>
                  ))}
                </div>
              )}
            </div>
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
