import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Bell,
  BellOff,
  Building2,
  Calendar,
  CheckCheck,
  CheckCircle2,
  Download,
  FileText,
  Globe,
  Lock,
  LogOut,
  Mail,
  MessageSquare,
  Phone,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import {
  buildClientNotificationSections,
  createNotificationTabSyncChannel,
  customerNotificationReducer,
  filterCustomerNotifications,
  INITIAL_CUSTOMER_NOTIFICATION_STATE,
  SmartNotificationPriority,
} from '../../utils/notificationState.ts';
import { resolveWebSocketUrl } from '../../utils/runtimeUrls.ts';
import {
  createPushOperationCoordinator,
  CustomerPushServerDiagnostics,
  deriveWebPushDiagnosticState,
  detectDeviceLabel,
  detectIosPushGuidanceState,
  ensureBrowserPushSubscription,
  getBrowserNotificationPermission,
  getBrowserPermissionRecoveryInstructions,
  getCurrentBrowserPushSubscription,
  getServiceWorkerReadyStatus,
  isPushInviteDismissedForSession,
  isWebPushSupported,
  reconcileBrowserPushSubscription,
  resolvePersistentNotificationState,
  resolveSmartNotificationPromptView,
  resolveTwelveStatePushStatus,
  setPushInviteDismissedForSession,
  syncRotatedPushSubscription,
  writePersistentNotificationUiState,
} from '../../utils/webPushClient.ts';
import { CustomerPersonalQrCard } from './CustomerPersonalQrCard.tsx';
import {
  activateFcmOnCurrentBrowser,
  createForegroundNotificationDeduper,
  CustomerNotificationActivationState,
  deactivateFcmOnCurrentBrowser,
  ForegroundPushPayload,
  isFirebaseMessagingConfigured,
  restoreFcmActivationOnRefresh,
  subscribeForegroundFcmMessages,
} from '../../utils/firebaseMessagingClient.ts';

interface CustomerRelationshipSpaceViewProps {
  token?: string;
  orgSlug?: string;
  onOpenPortal: (orgSlug: string) => void;
  onReturnHome: () => void;
}

type SpaceSection = 'updates' | 'activity' | 'projects' | 'bookings' | 'documents' | 'contact' | 'notifications' | 'settings';

function extractUpdateIdFromUrl(rawUrl?: string | null): string | null {
  try {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
    const parsed = new URL(
      rawUrl || (typeof window !== 'undefined' ? window.location.href : '/'),
      origin
    );
    const upd = parsed.searchParams.get('update');
    return upd && upd.trim() ? upd.trim() : null;
  } catch {
    return null;
  }
}

function detectStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      window.matchMedia?.('(display-mode: standalone)').matches === true ||
      Boolean((window.navigator as any)?.standalone)
    );
  } catch {
    return false;
  }
}

function formatCategoryLabel(cat: string): string {
  const map: Record<string, string> = {
    PROJECT_UPDATE: 'Project Update',
    BOOKING_UPDATE: 'Booking Update',
    ANNOUNCEMENT: 'Announcement',
    APPOINTMENT_REMINDER: 'Appointment Reminder',
    CUSTOMER_UPDATE: 'Personal Update',
    DOCUMENT_SHARED: 'Shared Document',
    COMPANY_NEWS: 'Company News',
    PROMOTIONAL_APPROVED: 'Special Offer',
  };
  return map[String(cat || '').toUpperCase()] || 'Update';
}

function extractInitialSpaceSection(rawUrl?: string | null): SpaceSection {
  try {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
    const parsed = new URL(
      rawUrl || (typeof window !== 'undefined' ? window.location.href : '/'),
      origin
    );
    const candidates = [parsed.searchParams.get('section'), parsed.hash.replace(/^#/, '')];
    for (const c of candidates) {
      const norm = String(c || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
      if (norm === 'updates' || norm === 'overview') return 'updates';
      if (norm === 'activity' || norm === 'timeline') return 'activity';
      if (norm === 'projects' || norm === 'project') return 'projects';
      if (norm === 'bookings' || norm === 'booking' || norm === 'purchases') return 'bookings';
      if (norm === 'documents' || norm === 'document') return 'documents';
      if (norm === 'contact' || norm === 'requests' || norm === 'support') return 'contact';
      if (norm === 'notifications' || norm === 'notification') return 'notifications';
      if (norm === 'settings' || norm === 'setting') return 'settings';
    }
  } catch {}
  return 'updates';
}

function resolveSafeSpaceNavigation(deepLink: string | null | undefined, eventType?: string): {
  section?: SpaceSection;
  sameOriginHref?: string;
} {
  const raw = String(deepLink || '').trim();
  const evt = String(eventType || '').toUpperCase();
  if (raw) {
    // Reject dangerous schemes, protocol-relative redirects, backend/health paths, and internal staff CRM routes
    if (/^(javascript|data|vbscript):/i.test(raw) || raw.startsWith('//')) {
      return { section: 'updates' };
    }
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
      const parsed = new URL(raw, origin);
      if (parsed.origin !== origin || /\.onrender\.com$/i.test(parsed.hostname)) {
        return { section: 'updates' };
      }
      if (
        /^\/(?:api\/)?(?:health|healthz|ready|readiness|liveness|metrics|status|uploads)(?:\/|$)/i.test(parsed.pathname) ||
        /^\/(?:workspaces|crm|auth|admin)(?:\/|$)/i.test(parsed.pathname)
      ) {
        return { section: 'updates' };
      }
      const querySec = parsed.searchParams.get('section');
      const hashSec = parsed.hash.replace(/^#/, '');
      if (querySec || hashSec) {
        return { section: extractInitialSpaceSection(parsed.href) };
      }
      const combined = `${parsed.pathname}${parsed.search}${parsed.hash}`.toLowerCase();
      if (combined.includes('booking') || combined.includes('purchase')) return { section: 'bookings' };
      if (combined.includes('document')) return { section: 'documents' };
      if (combined.includes('project') || combined.includes('property') || combined.includes('plot')) return { section: 'projects' };
      if (combined.includes('activity') || combined.includes('timeline')) return { section: 'activity' };
      if (combined.includes('contact') || combined.includes('request')) return { section: 'contact' };
      if (combined.includes('notification')) return { section: 'notifications' };
      if (combined.includes('setting')) return { section: 'settings' };
      if (combined.includes('update') || combined.includes('campaign')) return { section: 'updates' };
      if (
        typeof window !== 'undefined' &&
        (parsed.pathname.startsWith('/r/') || parsed.pathname.startsWith('/s/') || parsed.pathname.startsWith('/portal/')) &&
        parsed.pathname !== window.location.pathname
      ) {
        return { sameOriginHref: `${parsed.pathname}${parsed.search}${parsed.hash}` };
      }
    } catch {
      return { section: 'updates' };
    }
  }
  if (evt.includes('BOOKING') || evt.includes('PURCHASE')) return { section: 'bookings' };
  if (evt.includes('DOCUMENT')) return { section: 'documents' };
  if (evt.includes('PROJECT')) return { section: 'projects' };
  return { section: 'updates' };
}

export const CustomerRelationshipSpaceView: React.FC<CustomerRelationshipSpaceViewProps> = ({
  token: initialToken,
  orgSlug: initialOrgSlug,
  onOpenPortal,
  onReturnHome,
}) => {
  const [sessionOrgSlug, setSessionOrgSlug] = useState<string | null>(initialOrgSlug ? initialOrgSlug.toLowerCase() : null);
  const [fallbackToken, setFallbackToken] = useState<string | null>(initialToken || null);
  const [recoveryBranding, setRecoveryBranding] = useState<any | null>(null);
  const [sessionSignedOut, setSessionSignedOut] = useState<boolean>(false);
  const [signingOutDevice, setSigningOutDevice] = useState<boolean>(false);

  // Unified API target: prefers HttpOnly cookie-backed session (`/api/public/space-session/:orgSlug`)
  // and cleanly falls back to `/api/r/:token` if cookie exchange is unavailable.
  const spaceTarget = useMemo<string | { sessionOrgSlug: string } | null>(() => {
    if (sessionOrgSlug) return { sessionOrgSlug };
    if (fallbackToken) return fallbackToken;
    return null;
  }, [sessionOrgSlug, fallbackToken]);
  // Opaque UI storage scope key (never stores the raw customer token in localStorage)
  const spaceScopeKey = sessionOrgSlug ? `org_${sessionOrgSlug}` : fallbackToken ? `tok_${fallbackToken.slice(-12)}` : 'space';

  const [reloadNonce, setReloadNonce] = useState(0);
  const [overview, setOverview] = useState<any | null>(null);
  const [dashboard, setDashboard] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<SpaceSection>(() => extractInitialSpaceSection());
  const [focusedUpdateId, setFocusedUpdateId] = useState<string | null>(() => extractUpdateIdFromUrl());
  const openedRecordedRef = useRef<Set<string>>(new Set());

  // Online / Offline & PWA Install State
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );
  const [isStandalone, setIsStandalone] = useState<boolean>(() => detectStandaloneDisplayMode());
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<any | null>(null);
  const [installDismissed, setInstallDismissed] = useState<boolean>(false);
  const [installBusy, setInstallBusy] = useState<boolean>(false);
  const [installFeedback, setInstallFeedback] = useState<string | null>(null);

  // Notifications & Browser Push state (never requests browser permission automatically on load)
  const [vapidPublicKey, setVapidPublicKey] = useState<string>('');
  const [fcmServerReady, setFcmServerReady] = useState<boolean>(false);
  const [fcmClientConfigured] = useState<boolean>(() => isFirebaseMessagingConfigured());
  const useFcmMode = fcmClientConfigured && fcmServerReady;
  const [activationState, setActivationState] = useState<CustomerNotificationActivationState>(() => {
    if (!isWebPushSupported()) return 'UNSUPPORTED';
    return getBrowserNotificationPermission() === 'denied' ? 'PERMISSION_DENIED' : 'NOT_ENABLED';
  });
  const [foregroundToast, setForegroundToast] = useState<ForegroundPushPayload | null>(null);
  const currentFcmTokenRef = useRef<string | null>(null);
  const fcmRestoredSessionKeyRef = useRef<string | null>(null);
  const foregroundDeduperRef = useRef(createForegroundNotificationDeduper(15_000));
  const [activeDeviceCount, setActiveDeviceCount] = useState<number>(0);
  const [prefs, setPrefs] = useState<any>({
    webPushEnabled: false,
    optedOutAll: false,
    categoryPreferences: {
      companyUpdates: true,
      projectUpdates: true,
      bookingUpdates: true,
      appointmentReminders: true,
      announcements: true,
    },
  });
  const [pushWorking, setPushWorking] = useState(false);
  const [pushMessage, setPushMessage] = useState<string | null>(null);
  const [pushMessageTone, setPushMessageTone] = useState<'info' | 'success' | 'warning' | 'error'>('info');
  const [browserSupported] = useState<boolean>(() => isWebPushSupported());
  const [iosPushGuidance] = useState(() => detectIosPushGuidanceState());
  const [browserPermission, setBrowserPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const [pushDenied, setPushDenied] = useState(
    () => typeof Notification !== 'undefined' && Notification.permission === 'denied'
  );
  const [pushSyncFailed, setPushSyncFailed] = useState(false);
  const [thisDeviceSubscribed, setThisDeviceSubscribed] = useState(false);
  const [pushReconciliationDone, setPushReconciliationDone] = useState(false);
  const [updatesRefreshing, setUpdatesRefreshing] = useState(false);
  const [updatesRefreshError, setUpdatesRefreshError] = useState<string | null>(null);
  const [swActive, setSwActive] = useState(false);
  const [pushDiagnostics, setPushDiagnostics] = useState<CustomerPushServerDiagnostics | null>(null);
  const [inviteDismissed, setInviteDismissed] = useState<boolean>(() => isPushInviteDismissedForSession(spaceScopeKey));
  const [notificationsLoaded, setNotificationsLoaded] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const lastOverviewRefreshAtRef = useRef<number>(0);
  const overviewRefreshInFlightRef = useRef<boolean>(false);

  const applyLoadedOverview = useCallback((ov: any) => {
    setOverview(ov);
    const dash = ov?.dashboard || null;
    setDashboard(dash);
    if (dash?.vapidPublicKey) setVapidPublicKey(dash.vapidPublicKey);
    if (typeof dash?.activePushDeviceCount === 'number') setActiveDeviceCount(dash.activePushDeviceCount);
    if (dash?.notificationPreferences) setPrefs(dash.notificationPreferences);
  }, []);

  // Persistent Notification Center state (pure reducer — StrictMode & cross-tab safe)
  const [notifState, dispatchNotif] = useReducer(
    customerNotificationReducer,
    INITIAL_CUSTOMER_NOTIFICATION_STATE
  );
  const {
    items: notifications,
    unreadCount,
    total: notifTotal,
    hasMore: notifHasMore,
    error: notifError,
    isRefreshing: notifLoading,
    loadingMore: notifLoadingMore,
  } = notifState;
  const notifRefreshInFlightRef = useRef<Promise<void> | null>(null);
  const [markingNotifId, setMarkingNotifId] = useState<string | null>(null);
  const [markingAllRead, setMarkingAllRead] = useState<boolean>(false);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [notifCategoryFilter, setNotifCategoryFilter] = useState<'ALL' | 'PROJECT' | 'BOOKING' | 'DOCUMENT' | 'UPDATE' | 'SECURITY'>('ALL');
  const [notifPriorityFilter, setNotifPriorityFilter] = useState<'ALL' | SmartNotificationPriority>('ALL');
  const [notifUnreadOnly, setNotifUnreadOnly] = useState<boolean>(false);
  const [notifDigestEnabled, setNotifDigestEnabled] = useState<boolean>(true);
  const [expandedDigests, setExpandedDigests] = useState<Record<string, boolean>>({});
  const [quietStartDraft, setQuietStartDraft] = useState<string>('');
  const [quietEndDraft, setQuietEndDraft] = useState<string>('');
  const [quietHoursFeedback, setQuietHoursFeedback] = useState<string | null>(null);
  const tabSyncChannelRef = useRef<ReturnType<typeof createNotificationTabSyncChannel> | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [docCategoryFilter, setDocCategoryFilter] = useState<string>('ALL');
  const [docBusyId, setDocBusyId] = useState<string | null>(null);
  const [docNotice, setDocNotice] = useState<string | null>(null);
  // localStorage remembers only the previous endpoint for best-effort cleanup after closed-tab rotation;
  // it NEVER suppresses authoritative once-per-page-load backend synchronization.
  const storageMarkerKey = `viyaan_push_ep_${spaceScopeKey}`;
  const readPreviousEndpointHint = (): string | null => {
    try {
      return localStorage.getItem(storageMarkerKey);
    } catch {
      return null;
    }
  };
  const writePreviousEndpointHint = (endpoint: string | null) => {
    try {
      if (endpoint) localStorage.setItem(storageMarkerKey, endpoint);
      else localStorage.removeItem(storageMarkerKey);
    } catch {}
  };
  // In-memory endpoint confirmed persisted to backend during THIS page load (always starts null on load).
  const sessionSyncedEndpointRef = useRef<string | null>(null);
  const previousEndpointHintRef = useRef<string | null>(readPreviousEndpointHint());
  const reconciledSessionKeyRef = useRef<string | null>(null);
  const pushCoordinatorRef = useRef(createPushOperationCoordinator());

  // Contact the Company request state
  const [reqSubject, setReqSubject] = useState('');
  const [reqMessage, setReqMessage] = useState('');
  const [reqSubmitting, setReqSubmitting] = useState(false);
  const [reqFeedback, setReqFeedback] = useState<string | null>(null);

  const NOTIF_PAGE_SIZE = 20;

  const refreshNotificationState = useCallback(async () => {
    if (!spaceTarget) return;
    if (notifRefreshInFlightRef.current) {
      return notifRefreshInFlightRef.current;
    }
    dispatchNotif({ type: 'FETCH_START' });
    const run = (async () => {
      try {
        const res = await api.getPublicSpaceNotifications(spaceTarget, { limit: NOTIF_PAGE_SIZE, offset: 0 });
        if (res.vapidPublicKey) setVapidPublicKey(res.vapidPublicKey);
        if (typeof res.fcmReady === 'boolean') setFcmServerReady(res.fcmReady);
        setActiveDeviceCount(Number(res.activeDeviceCount || 0));
        if (res.preferences) setPrefs(res.preferences);
        if (res.pushDiagnostics) setPushDiagnostics(res.pushDiagnostics);
        const list = Array.isArray(res.notifications) ? res.notifications : [];
        dispatchNotif({
          type: 'FETCH_SUCCESS',
          items: list,
          unreadCount: Number(res.unreadCount || 0),
          total: Number(res.total ?? list.length),
          hasMore: Boolean(res.hasMore),
        });
        setNotificationsLoaded(true);
      } catch (err: any) {
        dispatchNotif({
          type: 'FETCH_ERROR',
          message: err?.message || 'Unable to load your notifications right now. Please try again.',
        });
      } finally {
        notifRefreshInFlightRef.current = null;
      }
    })();
    notifRefreshInFlightRef.current = run;
    return run;
  }, [spaceTarget]);

  const handleLoadMoreNotifications = async () => {
    if (!spaceTarget || notifLoadingMore || !notifHasMore) return;
    dispatchNotif({ type: 'LOAD_MORE_START' });
    try {
      const res = await api.getPublicSpaceNotifications(spaceTarget, {
        limit: NOTIF_PAGE_SIZE,
        offset: notifications.length,
      });
      const nextItems = Array.isArray(res.notifications) ? res.notifications : [];
      dispatchNotif({
        type: 'LOAD_MORE_SUCCESS',
        items: nextItems,
        unreadCount: Number(res.unreadCount || 0),
        total: Number(res.total ?? notifications.length + nextItems.length),
        hasMore: Boolean(res.hasMore),
      });
    } catch (err: any) {
      dispatchNotif({
        type: 'LOAD_MORE_ERROR',
        message: err?.message || 'Unable to load older notifications.',
      });
    }
  };

  const handleMarkNotificationRead = async (notifId: string) => {
    if (!spaceTarget) return;
    setMarkingNotifId(notifId);
    try {
      const res = await api.markPublicSpaceNotificationRead(spaceTarget, notifId);
      const readAt = res?.notification?.readAt || new Date().toISOString();
      dispatchNotif({
        type: 'MARK_READ_APPLIED',
        notificationId: notifId,
        readAt,
      });
      tabSyncChannelRef.current?.broadcastRead(notifId, readAt);
    } catch (err: any) {
      dispatchNotif({
        type: 'ACTION_ERROR',
        message: err?.message || 'Could not mark notification as read.',
      });
    } finally {
      setMarkingNotifId(null);
    }
  };

  const handleMarkAllNotificationsRead = async () => {
    if (!spaceTarget || markingAllRead || unreadCount === 0) return;
    setMarkingAllRead(true);
    try {
      await api.markAllPublicSpaceNotificationsRead(spaceTarget);
      const readAt = new Date().toISOString();
      dispatchNotif({ type: 'MARK_ALL_READ_APPLIED', readAt });
      tabSyncChannelRef.current?.broadcastReadAll(readAt);
    } catch (err: any) {
      dispatchNotif({
        type: 'ACTION_ERROR',
        message: err?.message || 'Could not mark all notifications as read.',
      });
    } finally {
      setMarkingAllRead(false);
    }
  };

  const handleNotificationClick = (notif: any) => {
    if (!notif.isRead) {
      void handleMarkNotificationRead(notif.id);
    }
    const updId = notif?.metadata?.updateId || extractUpdateIdFromUrl(notif?.deepLink);
    if (updId) {
      setFocusedUpdateId(String(updId));
      setActiveSection('updates');
      return;
    }
    const nav = resolveSafeSpaceNavigation(notif.deepLink, notif.eventType);
    if (nav.sameOriginHref && typeof window !== 'undefined') {
      window.location.assign(nav.sameOriginHref);
      return;
    }
    if (nav.section) {
      setActiveSection(nav.section);
    }
  };

  // Multi-tab notification read/unread synchronization (BroadcastChannel + localStorage fallback)
  useEffect(() => {
    if (!spaceScopeKey) return;
    const channel = createNotificationTabSyncChannel(spaceScopeKey, msg => {
      if (msg.type === 'MARK_READ') {
        dispatchNotif({
          type: 'MARK_READ_APPLIED',
          notificationId: msg.notificationId,
          readAt: msg.readAt,
        });
      } else if (msg.type === 'MARK_ALL_READ') {
        dispatchNotif({
          type: 'MARK_ALL_READ_APPLIED',
          readAt: msg.readAt,
        });
      }
    });
    tabSyncChannelRef.current = channel;
    return () => {
      channel.close();
      if (tabSyncChannelRef.current === channel) {
        tabSyncChannelRef.current = null;
      }
    };
  }, [spaceScopeKey]);

  // Keep Quiet Hours draft synced with loaded customer preferences
  useEffect(() => {
    setQuietStartDraft(typeof prefs?.quietHoursStart === 'string' ? prefs.quietHoursStart : '');
    setQuietEndDraft(typeof prefs?.quietHoursEnd === 'string' ? prefs.quietHoursEnd : '');
  }, [prefs?.quietHoursStart, prefs?.quietHoursEnd]);

  // Memoized filtered + Today/Yesterday/Earlier + optional digest grouping (view-layer only)
  const groupedNotificationSections = useMemo(() => {
    const filtered = filterCustomerNotifications(notifications, {
      category: notifCategoryFilter,
      priority: notifPriorityFilter,
      unreadOnly: notifUnreadOnly,
    });
    return buildClientNotificationSections(filtered, {
      enableDigest: notifDigestEnabled,
      minGroupSize: 2,
    });
  }, [notifications, notifCategoryFilter, notifPriorityFilter, notifUnreadOnly, notifDigestEnabled]);

  const refreshOverviewData = useCallback(
    async (opts?: { forceRefresh?: boolean; silent?: boolean }) => {
      if (!spaceTarget || overviewRefreshInFlightRef.current) return;
      const now = Date.now();
      if (!opts?.forceRefresh && now - lastOverviewRefreshAtRef.current < 8_000) {
        return;
      }
      overviewRefreshInFlightRef.current = true;
      if (!opts?.silent) setUpdatesRefreshing(true);
      try {
        const res =
          typeof spaceTarget === 'object'
            ? await api.getSpaceSessionOverview(spaceTarget.sessionOrgSlug, { forceRefresh: Boolean(opts?.forceRefresh) })
            : await api.getPublicRelationshipSpace(spaceTarget, { forceRefresh: Boolean(opts?.forceRefresh) });
        if (res?.overview) {
          applyLoadedOverview(res.overview);
          setUpdatesRefreshError(null);
          lastOverviewRefreshAtRef.current = Date.now();
        }
      } catch (err: any) {
        if (!opts?.silent) {
          setUpdatesRefreshError(err?.message || 'Could not refresh your updates right now. Showing your last loaded updates.');
        }
      } finally {
        overviewRefreshInFlightRef.current = false;
        if (!opts?.silent) setUpdatesRefreshing(false);
      }
    },
    [applyLoadedOverview, spaceTarget]
  );

  // Realtime WebSocket subscription via existing /ws/connect gateway + single-use ticket.
  const spaceReady = Boolean(overview);
  useEffect(() => {
    if (!spaceTarget || !spaceReady) return;
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 2000;
    let hasConnectedOnce = false;

    const scheduleReconnect = () => {
      if (!active) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const delay = backoffMs;
      backoffMs = Math.min(30_000, backoffMs * 2);
      reconnectTimer = setTimeout(() => {
        if (active) void connect();
      }, delay);
    };

    const connect = async () => {
      if (!active) return;
      try {
        const ticketRes = await api.getPublicSpaceWsTicket(spaceTarget);
        if (!active || !ticketRes?.ticket) return;
        const wsUrl = resolveWebSocketUrl('/ws/connect', ticketRes.ticket);
        const socket = new WebSocket(wsUrl);
        ws = socket;

        socket.onopen = () => {
          if (!active) {
            socket.close();
            return;
          }
          setWsConnected(true);
          backoffMs = 2000;
          if (hasConnectedOnce) {
            void refreshNotificationState();
            void refreshOverviewData({ forceRefresh: true, silent: true });
          }
          hasConnectedOnce = true;
        };

        socket.onmessage = event => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'notification.created' && msg.payload?.notification) {
              dispatchNotif({ type: 'WS_NOTIFICATION_CREATED', notification: msg.payload.notification });
              void refreshOverviewData({ forceRefresh: true, silent: true });
            } else if (msg.type === 'notification.updated' && msg.payload) {
              const { action, notificationId, readAt } = msg.payload;
              const eventReadAt = readAt || msg.emittedAt || null;
              if (action === 'READ' && notificationId) {
                dispatchNotif({ type: 'MARK_READ_APPLIED', notificationId, readAt: eventReadAt });
              } else if (action === 'READ_ALL') {
                dispatchNotif({ type: 'MARK_ALL_READ_APPLIED', readAt: eventReadAt });
              }
            }
          } catch {}
        };

        socket.onclose = () => {
          if (!active) return;
          setWsConnected(false);
          scheduleReconnect();
        };

        socket.onerror = () => {
          try {
            socket.close();
          } catch {}
        };
      } catch {
        setWsConnected(false);
        scheduleReconnect();
      }
    };

    void connect();

    return () => {
      active = false;
      setWsConnected(false);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        try {
          ws.close();
        } catch {}
      }
    };
  }, [spaceTarget, spaceReady, refreshNotificationState, refreshOverviewData]);

  // Online / offline detection & PWA beforeinstallprompt capture
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => {
      setIsOnline(true);
      void refreshNotificationState();
    };
    const onOffline = () => setIsOnline(false);
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredInstallPrompt(e);
    };
    const onAppInstalled = () => {
      setDeferredInstallPrompt(null);
      setIsStandalone(true);
      setInstallFeedback('App installed on your home screen!');
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, [refreshNotificationState]);

  // Initial space load:
  // - If opened via `/r/:token`, exchanges for a tenant-scoped HttpOnly device session cookie and transitions
  //   browser URL cleanly to `/s/:orgSlug` (preserving `?update=` & `#section`), falling back to token mode safely.
  // - If opened via `/s/:orgSlug`, resolves the HttpOnly device session cookie or shows company-branded Access Recovery.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setRecoveryBranding(null);
    setSessionSignedOut(false);
    dispatchNotif({ type: 'RESET' });

    (async () => {
      try {
        if (initialToken) {
          try {
            const exchanged = await api.exchangeRelationshipTokenForSession(initialToken, detectDeviceLabel());
            if (!active) return;
            if (exchanged?.overview && exchanged.orgSlug) {
              setSessionOrgSlug(exchanged.orgSlug.toLowerCase());
              setFallbackToken(initialToken);
              applyLoadedOverview(exchanged.overview);
              // Transition URL bar to clean tenant-scoped PWA path `/s/<orgSlug>` preserving ?update= and #hash
              if (typeof window !== 'undefined' && window.location.pathname.startsWith('/r/')) {
                const preserved = `${window.location.search || ''}${window.location.hash || ''}`;
                window.history.replaceState(
                  { appRoute: { view: 'tenant_space', orgSlug: exchanged.orgSlug } },
                  '',
                  `/s/${encodeURIComponent(exchanged.orgSlug)}${preserved}`
                );
              }
              return;
            }
          } catch {
            // Fallback to direct token resolution if session cookie exchange is unavailable
          }
          const res = await api.getPublicRelationshipSpace(initialToken);
          if (!active) return;
          setFallbackToken(initialToken);
          applyLoadedOverview(res.overview);
          return;
        }

        if (initialOrgSlug) {
          try {
            const res = await api.getSpaceSessionOverview(initialOrgSlug);
            if (!active) return;
            setSessionOrgSlug(initialOrgSlug.toLowerCase());
            applyLoadedOverview(res.overview);
          } catch (err: any) {
            if (!active) return;
            if (err?.data?.branding) {
              setRecoveryBranding(err.data.branding);
            } else {
              const bRes = await api.getPublicTenantBranding(initialOrgSlug).catch(() => null);
              if (active && bRes?.branding) setRecoveryBranding(bRes.branding);
            }
            setError(
              err?.message ||
                'Your device session has expired or been signed out. Please reopen using your personal link from the company.'
            );
          }
        }
      } catch (err: any) {
        if (active) setError(err?.message || 'This personal link is no longer active or could not be found.');
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [applyLoadedOverview, initialToken, initialOrgSlug, reloadNonce]);

  // Visibility-aware, debounced background refresh of the authoritative Relationship Space feed.
  // Skips polling while the tab is hidden or offline, never resets on overview reference updates,
  // and keeps UI state intact with zero full-page reloads.
  useEffect(() => {
    if (!spaceReady || !spaceTarget) return;
    const refreshWhenVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void refreshOverviewData({ forceRefresh: false, silent: true });
      void refreshNotificationState();
    };
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void refreshOverviewData({ forceRefresh: true, silent: true });
    }, 60_000);
    return () => {
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.clearInterval(timer);
    };
  }, [spaceReady, spaceTarget, refreshOverviewData, refreshNotificationState]);

  // Load notifications ONCE when space becomes ready (never re-fires on every background overview refresh)
  useEffect(() => {
    if (spaceReady && spaceTarget) {
      void refreshNotificationState();
    }
  }, [spaceReady, spaceTarget, refreshNotificationState]);

  // Dynamic tenant document head sync (title, theme-color, favicon, apple-touch-icon, manifest)
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const activeBrand = dashboard?.organization || overview?.organization || recoveryBranding;
    if (!activeBrand?.slug) return;

    const prevTitle = document.title;
    document.title = `${activeBrand.displayName} — Customer Space`;

    const setMeta = (name: string, value: string) => {
      let el = document.querySelector(`meta[name="${name}"]`) as HTMLMetaElement | null;
      if (!el) {
        el = document.createElement('meta');
        el.name = name;
        document.head.appendChild(el);
      }
      el.content = value;
    };
    const setLink = (rel: string, href: string) => {
      let el = document.querySelector(`link[rel="${rel}"]`) as HTMLLinkElement | null;
      if (!el) {
        el = document.createElement('link');
        el.rel = rel;
        document.head.appendChild(el);
      }
      el.href = href;
    };

    setMeta('theme-color', activeBrand.themeColor || activeBrand.primaryColor || '#0a0d12');
    setMeta('apple-mobile-web-app-title', activeBrand.shortName || activeBrand.displayName);
    if (activeBrand.icon192Url || activeBrand.logoUrl) {
      const iconHref = activeBrand.icon192Url || activeBrand.logoUrl;
      setLink('icon', iconHref);
      setLink('apple-touch-icon', iconHref);
    }
    setLink('manifest', `/api/public/tenants/${encodeURIComponent(activeBrand.slug)}/manifest.webmanifest`);

    return () => {
      document.title = prevTitle;
    };
  }, [dashboard?.organization, overview?.organization, recoveryBranding]);

  // Handle `?update=<updateId>` deep-link scroll, highlight, and genuine `OPENED` engagement tracking
  useEffect(() => {
    if (!focusedUpdateId || !spaceTarget || !dashboard?.updates) return;
    const match = (dashboard.updates || []).find((u: any) => u.id === focusedUpdateId);
    if (!match) return;
    setActiveSection('updates');
    if (match.isPublishedUpdate && !match.openedAt && !openedRecordedRef.current.has(focusedUpdateId)) {
      openedRecordedRef.current.add(focusedUpdateId);
      void api
        .markPublicSpaceUpdateOpened(spaceTarget, focusedUpdateId)
        .then(res => {
          setDashboard((prev: any) =>
            prev
              ? {
                  ...prev,
                  updates: (prev.updates || []).map((u: any) =>
                    u.id === focusedUpdateId
                      ? { ...u, openedAt: res.openedAt || u.openedAt || new Date().toISOString() }
                      : u
                  ),
                }
              : prev
          );
        })
        .catch(() => {});
    }
    if (typeof document !== 'undefined') {
      setTimeout(() => {
        const el = document.getElementById(`space-update-${focusedUpdateId}`);
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 120);
    }
  }, [focusedUpdateId, spaceTarget, dashboard?.updates]);

  // Listen for Service Worker subscription rotation (`VIYAAN_PUSH_SUBSCRIPTION_CHANGED`)
  // serialized through the shared push operation coordinator.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'VIYAAN_PUSH_RECEIVED') {
        void refreshNotificationState();
        void refreshOverviewData({ forceRefresh: true, silent: true });
        if (msg.payload && typeof msg.payload.title === 'string') {
          const dedupeKey = String(
            msg.payload.notificationId || msg.payload.tag || `${msg.payload.title}:${msg.payload.timestamp || ''}`
          );
          if (foregroundDeduperRef.current.shouldAccept(dedupeKey)) {
            setForegroundToast({
              source: msg.source === 'FCM' ? 'FCM' : 'WEB_PUSH',
              title: String(msg.payload.title),
              body: String(msg.payload.body || ''),
              url: String(msg.payload.url || '/'),
              icon: typeof msg.payload.icon === 'string' ? msg.payload.icon : undefined,
              image: typeof msg.payload.image === 'string' ? msg.payload.image : undefined,
              tag: typeof msg.payload.tag === 'string' ? msg.payload.tag : undefined,
              notificationId: typeof msg.payload.notificationId === 'string' ? msg.payload.notificationId : undefined,
              category: typeof msg.payload.category === 'string' ? msg.payload.category : undefined,
              timestamp: Number(msg.payload.timestamp) || Date.now(),
            });
          }
        }
        return;
      }
      if (msg.type === 'VIYAAN_NOTIFICATION_CLICKED') {
        const clickedUpdId = extractUpdateIdFromUrl(msg.deepLink || msg.url);
        if (clickedUpdId) {
          setFocusedUpdateId(clickedUpdId);
          setActiveSection('updates');
        } else {
          const nav = resolveSafeSpaceNavigation(msg.deepLink || msg.url);
          if (nav.section) setActiveSection(nav.section);
        }
        void refreshNotificationState();
        return;
      }
      if (msg.type === 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED') {
        if (!spaceTarget) return;
        setPushWorking(true);
        // When FCM mode is active, synchronize rotated subscription strictly through Firebase FCM
        // (never register an FCM PushSubscription endpoint into the legacy VAPID table).
        if (useFcmMode) {
          fcmRestoredSessionKeyRef.current = null;
          void pushCoordinatorRef.current
            .run(async () =>
              restoreFcmActivationOnRefresh({
                spaceToken: spaceScopeKey,
                onStateChange: st => setActivationState(st),
                verifyTokenStatusWithBackend: fcmTok => api.verifyPublicSpaceFcmTokenStatus(spaceTarget, fcmTok),
                registerTokenWithBackend: payload => api.registerPublicSpaceFcmToken(spaceTarget, payload),
              })
            )
            .then(async ({ result, isLatest }) => {
              if (!isLatest()) return;
              setActivationState(result.state);
              if (result.state === 'ACTIVE' && result.token) {
                currentFcmTokenRef.current = result.token;
                setThisDeviceSubscribed(true);
                setSwActive(true);
                setPushSyncFailed(false);
                await refreshNotificationState();
              } else if (result.state === 'ERROR') {
                setPushSyncFailed(true);
                setPushMessageTone('warning');
                setPushMessage('Your browser refreshed its notification registration, but we could not save it yet. Click "Enable Notifications" to retry.');
              }
            })
            .catch(() => {
              setPushSyncFailed(true);
              setActivationState('ERROR');
              setPushMessageTone('warning');
              setPushMessage('Your browser refreshed its notification registration, but we could not save it yet. Click "Enable Notifications" to retry.');
            })
            .finally(() => {
              if (!pushCoordinatorRef.current.isBusy()) {
                setPushWorking(false);
              }
            });
          return;
        }
        void pushCoordinatorRef.current
          .run(async () =>
            syncRotatedPushSubscription(msg, {
              vapidPublicKey,
              permission: getBrowserNotificationPermission(),
              lastSyncedEndpoint: sessionSyncedEndpointRef.current,
              persistSubscription: async payload => {
                const prevEp = sessionSyncedEndpointRef.current || previousEndpointHintRef.current;
                await api.subscribePublicSpacePush(spaceTarget, {
                  endpoint: payload.endpoint,
                  p256dh: payload.p256dh,
                  authSecret: payload.authSecret,
                  deviceLabel: payload.deviceLabel || detectDeviceLabel(),
                });
                sessionSyncedEndpointRef.current = payload.endpoint;
                previousEndpointHintRef.current = payload.endpoint;
                writePreviousEndpointHint(payload.endpoint);
                if (prevEp && prevEp !== payload.endpoint) {
                  await api.unsubscribePublicSpacePush(spaceTarget, prevEp).catch(() => {});
                }
              },
            })
          )
          .then(async ({ result, isLatest }) => {
            if (!isLatest()) return;
            if (result.synced) {
              setThisDeviceSubscribed(true);
              setSwActive(true);
              setPushSyncFailed(false);
              await refreshNotificationState();
            }
          })
          .catch(() => {
            setPushSyncFailed(true);
            setPushMessageTone('warning');
            setPushMessage('Your browser refreshed its notification registration, but we could not save it yet. Click "Enable Notifications" to retry.');
          })
          .finally(() => {
            if (!pushCoordinatorRef.current.isBusy()) {
              setPushWorking(false);
            }
          });
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, [spaceTarget, spaceScopeKey, vapidPublicKey, useFcmMode, refreshNotificationState]);

  // Foreground Firebase Messaging subscription (deduplicated against /sw.js VIYAAN_PUSH_RECEIVED)
  useEffect(() => {
    if (!useFcmMode) return;
    let active = true;
    let unsub: (() => void) | null = null;
    void subscribeForegroundFcmMessages(payload => {
      if (!active) return;
      const dedupeKey = String(payload.notificationId || payload.tag || `${payload.title}:${payload.timestamp}`);
      if (!foregroundDeduperRef.current.shouldAccept(dedupeKey)) return;
      setForegroundToast(payload);
      void refreshNotificationState();
    }).then(fn => {
      if (!active) {
        fn();
      } else {
        unsub = fn;
      }
    });
    return () => {
      active = false;
      if (unsub) unsub();
    };
  }, [useFcmMode, refreshNotificationState]);

  // Persistent FCM activation restoration on load / page refresh (NEVER requests permission on load).
  // Confirms actual backend registration before marking ACTIVE and auto-syncs rotated FCM tokens.
  useEffect(() => {
    if (!spaceTarget || !notificationsLoaded || !useFcmMode) return;
    if (prefs?.optedOutAll) {
      setThisDeviceSubscribed(false);
      setActivationState('NOT_ENABLED');
      setPushReconciliationDone(true);
      return;
    }
    const restoreKey = `${spaceScopeKey}:${browserPermission}`;
    if (fcmRestoredSessionKeyRef.current === restoreKey) return;
    fcmRestoredSessionKeyRef.current = restoreKey;

    setPushWorking(true);
    void pushCoordinatorRef.current
      .run(async () =>
        restoreFcmActivationOnRefresh({
          spaceToken: spaceScopeKey,
          onStateChange: st => setActivationState(st),
          verifyTokenStatusWithBackend: fcmTok => api.verifyPublicSpaceFcmTokenStatus(spaceTarget, fcmTok),
          registerTokenWithBackend: payload => api.registerPublicSpaceFcmToken(spaceTarget, payload),
        })
      )
      .then(async ({ result, isLatest }) => {
        if (!isLatest()) return;
        const swStatus = await getServiceWorkerReadyStatus();
        setSwActive(swStatus.active);
        setActivationState(result.state);
        if (result.state === 'ACTIVE' && result.token) {
          currentFcmTokenRef.current = result.token;
          setThisDeviceSubscribed(true);
          setPushSyncFailed(false);
          await refreshNotificationState();
        } else {
          currentFcmTokenRef.current = null;
          setThisDeviceSubscribed(false);
          if (result.state === 'PERMISSION_DENIED') setPushDenied(true);
          if (result.state === 'ERROR') {
            fcmRestoredSessionKeyRef.current = null;
            setPushSyncFailed(true);
          }
        }
      })
      .catch(() => {
        fcmRestoredSessionKeyRef.current = null;
        setThisDeviceSubscribed(false);
        setPushSyncFailed(true);
        setActivationState('ERROR');
      })
      .finally(() => {
        setPushReconciliationDone(true);
        if (!pushCoordinatorRef.current.isBusy()) {
          setPushWorking(false);
        }
      });
  }, [spaceTarget, spaceScopeKey, useFcmMode, notificationsLoaded, prefs?.optedOutAll, browserPermission, refreshNotificationState]);

  // Inspect local Service Worker readiness, browser permission changes, and subscription presence
  // strictly for THIS browser (never inferred from server activeDeviceCount).
  useEffect(() => {
    setInviteDismissed(isPushInviteDismissedForSession(spaceScopeKey));
    if (!browserSupported) return;
    let mounted = true;
    let permStatus: PermissionStatus | null = null;

    const inspectLocalBrowserPushState = async () => {
      const permNow = getBrowserNotificationPermission();
      const swStatus = await getServiceWorkerReadyStatus();
      const currentSub = await getCurrentBrowserPushSubscription();
      if (!mounted) return;
      setSwActive(swStatus.active);
      setBrowserPermission(permNow);
      setPushDenied(permNow === 'denied');
      if (permNow !== 'granted') {
        setThisDeviceSubscribed(false);
        setPushReconciliationDone(true);
      } else if (!currentSub && !pushWorking && !(useFcmMode && currentFcmTokenRef.current)) {
        setThisDeviceSubscribed(false);
      }
    };

    void inspectLocalBrowserPushState();

    const onWindowFocus = () => {
      void inspectLocalBrowserPushState();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowFocus);
    }

    if (typeof navigator !== 'undefined' && navigator.permissions && typeof navigator.permissions.query === 'function') {
      navigator.permissions
        .query({ name: 'notifications' as PermissionName })
        .then(status => {
          if (!mounted) return;
          permStatus = status;
          status.onchange = () => {
            if (!mounted) return;
            const nextPerm = getBrowserNotificationPermission();
            setBrowserPermission(nextPerm);
            setPushDenied(nextPerm === 'denied');
            if (nextPerm === 'denied') {
              setThisDeviceSubscribed(false);
              reconciledSessionKeyRef.current = null;
            } else if (nextPerm === 'granted') {
              setPushMessage(null);
              reconciledSessionKeyRef.current = null;
              void inspectLocalBrowserPushState();
            }
          };
        })
        .catch(() => {});
    }

    return () => {
      mounted = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWindowFocus);
      }
      if (permStatus) {
        permStatus.onchange = null;
      }
    };
  }, [browserSupported, spaceScopeKey]);

  // Authoritative once-per-page-load legacy VAPID reconciliation (skipped when FCM mode is active).
  // Never skips based on activeDeviceCount > 0 or localStorage; remains retryable on failure.
  useEffect(() => {
    if (!spaceTarget || useFcmMode) return;
    const cleanKey = vapidPublicKey.trim();
    if (!notificationsLoaded || !browserSupported || cleanKey.length < 80) return;
    if (getBrowserNotificationPermission() !== 'granted' || prefs?.optedOutAll) {
      setThisDeviceSubscribed(false);
      setActivationState(getBrowserNotificationPermission() === 'denied' ? 'PERMISSION_DENIED' : 'NOT_ENABLED');
      setPushReconciliationDone(true);
      return;
    }
    const sessionKey = `${spaceScopeKey}:${cleanKey}`;
    if (reconciledSessionKeyRef.current === sessionKey) return;
    reconciledSessionKeyRef.current = sessionKey;

    setPushWorking(true);
    void pushCoordinatorRef.current
      .run(async () =>
        reconcileBrowserPushSubscription({
          vapidPublicKey: cleanKey,
          permission: getBrowserNotificationPermission(),
          optedOutAll: Boolean(prefs?.optedOutAll),
          sessionSyncedEndpoint: sessionSyncedEndpointRef.current,
          previousKnownEndpoint: previousEndpointHintRef.current,
          persistSubscription: async payload => {
            await api.subscribePublicSpacePush(spaceTarget, {
              endpoint: payload.endpoint,
              p256dh: payload.p256dh,
              authSecret: payload.authSecret,
              deviceLabel: payload.deviceLabel || detectDeviceLabel(),
            });
            sessionSyncedEndpointRef.current = payload.endpoint;
            previousEndpointHintRef.current = payload.endpoint;
            writePreviousEndpointHint(payload.endpoint);
          },
          cleanupPreviousEndpoint: async oldEndpoint => {
            await api.unsubscribePublicSpacePush(spaceTarget, oldEndpoint);
          },
        })
      )
      .then(async ({ result, isLatest }) => {
        if (!isLatest()) return;
        const swStatus = await getServiceWorkerReadyStatus();
        setSwActive(swStatus.active);
        if (result.action === 'SYNCED_EXISTING' || result.action === 'REPLACED_STALE' || result.action === 'ALREADY_SYNCED') {
          setThisDeviceSubscribed(true);
          setPushSyncFailed(false);
          setActivationState('ACTIVE');
          if (result.action !== 'ALREADY_SYNCED') {
            await refreshNotificationState();
          }
        } else {
          setThisDeviceSubscribed(false);
          setActivationState('NOT_ENABLED');
        }
      })
      .catch(() => {
        // Release guard so manual enable or next reload retries cleanly
        reconciledSessionKeyRef.current = null;
        setThisDeviceSubscribed(false);
        setPushSyncFailed(true);
        setActivationState('ERROR');
        setPushMessageTone('warning');
        setPushMessage('We could not verify your browser notification registration with the server. Click "Enable Notifications" to retry.');
      })
      .finally(() => {
        setPushReconciliationDone(true);
        if (!pushCoordinatorRef.current.isBusy()) {
          setPushWorking(false);
        }
      });
  }, [spaceTarget, spaceScopeKey, vapidPublicKey, browserSupported, notificationsLoaded, prefs?.optedOutAll, browserPermission, useFcmMode]);

  const handleDismissPushInvite = () => {
    setPushInviteDismissedForSession(spaceScopeKey, true);
    setInviteDismissed(true);
  };

  // Safe permission re-check after the user adjusts browser site settings (never triggers requestPermission)
  const handleRecheckBrowserPermission = async () => {
    const permNow = getBrowserNotificationPermission();
    const swStatus = await getServiceWorkerReadyStatus();
    const currentSub = await getCurrentBrowserPushSubscription();
    setSwActive(swStatus.active);
    setBrowserPermission(permNow);
    setPushDenied(permNow === 'denied');
    if (permNow === 'denied') {
      setThisDeviceSubscribed(false);
      setPushMessageTone('warning');
      setPushMessage('Notifications are still blocked in your browser settings. Allow notifications for this site, then try Check Permission again.');
      return;
    }
    setPushInviteDismissedForSession(spaceScopeKey, false);
    setInviteDismissed(false);
    if (permNow === 'granted' && currentSub) {
      reconciledSessionKeyRef.current = null;
      setPushMessageTone('info');
      setPushMessage('Permission detected — verifying your device notification subscription…');
    } else {
      setPushMessageTone('info');
      setPushMessage('Permission updated. Click "Enable Notifications" to activate alerts on this device.');
    }
  };

  const handleEnableBrowserPush = async () => {
    if (!spaceTarget) return;
    setPushWorking(true);
    setPushMessage(null);
    setPushMessageTone('info');
    try {
      // Customer Relationship Space FCM activation lifecycle (when Firebase client + backend FCM are configured)
      if (useFcmMode) {
        const { result: fcmOutcome, isLatest } = await pushCoordinatorRef.current.run(async () =>
          activateFcmOnCurrentBrowser({
            spaceToken: spaceScopeKey,
            onStateChange: st => setActivationState(st),
            registerTokenWithBackend: payload => api.registerPublicSpaceFcmToken(spaceTarget, payload),
            legacyVapidPublicKey: vapidPublicKey,
            restoreLegacyVapidSubscription: async payload => {
              await api.subscribePublicSpacePush(spaceTarget, {
                endpoint: payload.endpoint,
                p256dh: payload.p256dh,
                authSecret: payload.authSecret,
                deviceLabel: payload.deviceLabel,
              });
              sessionSyncedEndpointRef.current = payload.endpoint;
              previousEndpointHintRef.current = payload.endpoint;
              writePreviousEndpointHint(payload.endpoint);
            },
            cleanupDeadVapidEndpoint: async deadEp => {
              await api.unsubscribePublicSpacePush(spaceTarget, deadEp).catch(() => {});
            },
          })
        );
        if (!isLatest()) return;

        const permNow = getBrowserNotificationPermission();
        const swStatus = await getServiceWorkerReadyStatus();
        setSwActive(swStatus.active);
        setBrowserPermission(permNow);
        setPushDenied(permNow === 'denied');
        setActivationState(fcmOutcome.state);

        if (fcmOutcome.state === 'ACTIVE' && fcmOutcome.token) {
          currentFcmTokenRef.current = fcmOutcome.token;
          fcmRestoredSessionKeyRef.current = `${spaceScopeKey}:${permNow}`;
          setThisDeviceSubscribed(true);
          setPushSyncFailed(false);
          setPushInviteDismissedForSession(spaceScopeKey, false);
          setInviteDismissed(false);
          setPushMessageTone('success');
          setPushMessage('Notifications enabled! Important updates will now reach this device even when the tab is closed.');
          await refreshNotificationState();
          return;
        }

        currentFcmTokenRef.current = null;
        if (fcmOutcome.rollbackRestored) {
          setThisDeviceSubscribed(true);
          setPushSyncFailed(false);
          setPushMessageTone('warning');
          setPushMessage(
            fcmOutcome.errorMessage ||
              'Firebase activation failed, so your previous browser notifications were automatically restored.'
          );
          await refreshNotificationState();
          return;
        }

        setThisDeviceSubscribed(false);
        setPushSyncFailed(fcmOutcome.state === 'ERROR');
        if (fcmOutcome.state === 'PERMISSION_DENIED') {
          setPushMessageTone('warning');
          setPushMessage(fcmOutcome.errorMessage || 'Notifications are blocked in your browser settings.');
        } else if (fcmOutcome.state === 'UNSUPPORTED') {
          setPushMessageTone('warning');
          setPushMessage(fcmOutcome.errorMessage || 'This browser does not support push notifications.');
        } else if (fcmOutcome.state === 'ERROR') {
          setPushMessageTone('error');
          setPushMessage(fcmOutcome.errorMessage || 'Unable to enable notifications right now. Please retry.');
        }
        return;
      }

      const { result, isLatest } = await pushCoordinatorRef.current.run(async () => {
        if (!isWebPushSupported()) {
          setActivationState('UNSUPPORTED');
          return { outcome: 'UNSUPPORTED' as const };
        }
        if (Notification.permission === 'denied') {
          setActivationState('PERMISSION_DENIED');
          return { outcome: 'DENIED' as const };
        }
        if (!vapidPublicKey || vapidPublicKey.trim().length < 80) {
          setActivationState('UNSUPPORTED');
          return { outcome: 'UNCONFIGURED' as const };
        }

        if (Notification.permission !== 'granted') {
          setActivationState('PERMISSION_REQUESTED');
        } else {
          setActivationState('ACTIVATING');
        }
        const subResult = await ensureBrowserPushSubscription(vapidPublicKey);
        const prevEp =
          subResult.previousEndpoint ||
          (previousEndpointHintRef.current && previousEndpointHintRef.current !== subResult.endpoint
            ? previousEndpointHintRef.current
            : null);

        if (sessionSyncedEndpointRef.current !== subResult.endpoint) {
          setActivationState('TOKEN_REGISTERING');
          await api.subscribePublicSpacePush(spaceTarget, {
            endpoint: subResult.endpoint,
            p256dh: subResult.p256dh,
            authSecret: subResult.authSecret,
            deviceLabel: subResult.deviceLabel,
          });
          sessionSyncedEndpointRef.current = subResult.endpoint;
          previousEndpointHintRef.current = subResult.endpoint;
          writePreviousEndpointHint(subResult.endpoint);
        }

        if (prevEp && prevEp !== subResult.endpoint) {
          await api.unsubscribePublicSpacePush(spaceTarget, prevEp).catch(() => {});
        }
        return { outcome: 'ENABLED' as const, replaced: subResult.replacedStaleSubscription };
      });

      if (!isLatest()) return;

      if (result.outcome === 'UNSUPPORTED') {
        setBrowserPermission('unsupported');
        setPushMessageTone('warning');
        setPushMessage('This browser or device does not support browser notifications. All of your updates remain safely saved right here in your personal space.');
        return;
      }
      if (result.outcome === 'DENIED') {
        setBrowserPermission('denied');
        setPushDenied(true);
        setPushMessageTone('warning');
        setPushMessage('Notifications are blocked in your browser settings. Allow notifications for this site in your browser settings, then try again.');
        return;
      }
      if (result.outcome === 'UNCONFIGURED') {
        setPushMessageTone('warning');
        setPushMessage('Browser push alerts are not enabled for this workspace yet. All of your updates will still appear right here in your personal space.');
        return;
      }

      const permNow = getBrowserNotificationPermission();
      const swStatus = await getServiceWorkerReadyStatus();
      const verifiedSub = await getCurrentBrowserPushSubscription();
      const verifiedActive =
        permNow === 'granted' &&
        Boolean(sessionSyncedEndpointRef.current) &&
        (!verifiedSub || verifiedSub.endpoint === sessionSyncedEndpointRef.current);
      setSwActive(swStatus.active);
      setBrowserPermission(permNow);
      setPushDenied(permNow === 'denied');
      setThisDeviceSubscribed(verifiedActive);
      setPushSyncFailed(!verifiedActive);
      setActivationState(verifiedActive ? 'ACTIVE' : 'ERROR');
      setPushInviteDismissedForSession(spaceScopeKey, false);
      setInviteDismissed(false);
      setPushMessageTone(verifiedActive ? 'success' : 'warning');
      setPushMessage(
        !verifiedActive
          ? 'Subscription was created, but this browser could not verify it yet. Click Enable Notifications to retry.'
          : result.replaced
            ? 'Notifications refreshed and active on this device.'
            : 'Notifications enabled! Important updates will now reach this device with your default notification sound.'
      );
      await refreshNotificationState();
    } catch (err: any) {
      const permNow = getBrowserNotificationPermission();
      setBrowserPermission(permNow);
      if (permNow === 'denied') setPushDenied(true);
      setPushSyncFailed(true);
      setActivationState(permNow === 'denied' ? 'PERMISSION_DENIED' : 'ERROR');
      setPushMessageTone('error');
      setPushMessage(
        err?.message ||
          'We could not turn on browser notifications on this device right now. Please check your browser settings and try again.'
      );
    } finally {
      if (!pushCoordinatorRef.current.isBusy()) {
        setPushWorking(false);
      }
    }
  };

  const handleDisableBrowserPush = async () => {
    if (!spaceTarget) return;
    setPushWorking(true);
    setPushMessage(null);
    try {
      const { isLatest } = await pushCoordinatorRef.current.run(async () => {
        if (useFcmMode || currentFcmTokenRef.current) {
          await deactivateFcmOnCurrentBrowser({
            spaceToken: spaceScopeKey,
            currentToken: currentFcmTokenRef.current,
            revokeTokenWithBackend: fcmTok => api.revokePublicSpaceFcmToken(spaceTarget, fcmTok),
          });
          currentFcmTokenRef.current = null;
          fcmRestoredSessionKeyRef.current = null;
        }
        let endpoint: string | undefined;
        const sub = await getCurrentBrowserPushSubscription();
        if (sub) {
          endpoint = sub.endpoint;
          await sub.unsubscribe().catch(() => {});
        }
        if (endpoint || !useFcmMode) {
          await api.unsubscribePublicSpacePush(spaceTarget, endpoint).catch(() => {});
        }
        sessionSyncedEndpointRef.current = null;
        previousEndpointHintRef.current = null;
        writePreviousEndpointHint(null);
      });
      if (!isLatest()) return;
      setThisDeviceSubscribed(false);
      setPushSyncFailed(false);
      setActivationState('NOT_ENABLED');
      setPushMessageTone('info');
      setPushMessage('Browser notifications have been turned off for this device.');
      await refreshNotificationState();
    } catch (err: any) {
      setPushMessageTone('error');
      setPushMessage(err?.message || 'Unable to update notification settings right now.');
    } finally {
      if (!pushCoordinatorRef.current.isBusy()) {
        setPushWorking(false);
      }
    }
  };

  const handleToggleCategory = async (key: string, nextVal: boolean) => {
    if (!spaceTarget) return;
    setSavingPrefs(true);
    try {
      const nextCats = { ...(prefs?.categoryPreferences || {}), [key]: nextVal };
      const res = await api.updatePublicSpaceNotificationPrefs(spaceTarget, { categoryPreferences: nextCats });
      if (res.preferences) setPrefs(res.preferences);
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleSaveQuietHours = async (clear = false) => {
    if (!spaceTarget) return;
    setSavingPrefs(true);
    setQuietHoursFeedback(null);
    try {
      const payload = clear
        ? { quietHoursStart: null, quietHoursEnd: null }
        : {
            quietHoursStart: quietStartDraft.trim() || null,
            quietHoursEnd: quietEndDraft.trim() || null,
          };
      const res = await api.updatePublicSpaceNotificationPrefs(spaceTarget, payload);
      if (res.preferences) setPrefs(res.preferences);
      setQuietHoursFeedback(
        clear ? 'Quiet hours cleared.' : payload.quietHoursStart && payload.quietHoursEnd ? `Quiet hours saved (${payload.quietHoursStart} – ${payload.quietHoursEnd}).` : 'Quiet hours cleared.'
      );
    } catch (err: any) {
      setQuietHoursFeedback(err?.message || 'Unable to update quiet hours.');
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleSubmitCustomerRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!spaceTarget || !reqMessage.trim()) return;
    setReqSubmitting(true);
    setReqFeedback(null);
    try {
      const res = await api.submitPublicSpaceRequest(spaceTarget, {
        subject: reqSubject.trim() || undefined,
        message: reqMessage.trim(),
      });
      setReqFeedback(res.message || 'Thank you. Your message has been sent to our team.');
      setReqSubject('');
      setReqMessage('');
    } catch (err: any) {
      setReqFeedback(err?.message || 'Unable to send your request right now.');
    } finally {
      setReqSubmitting(false);
    }
  };

  const handleMarkUpdateViewed = async (updateId: string) => {
    if (!spaceTarget) return;
    try {
      const res = await api.markPublicSpaceUpdateViewed(spaceTarget, updateId);
      setDashboard((prev: any) =>
        prev
          ? {
              ...prev,
              updates: (prev.updates || []).map((u: any) =>
                u.id === updateId
                  ? {
                      ...u,
                      openedAt: res.openedAt || u.openedAt || new Date().toISOString(),
                      viewedAt: res.viewedAt || u.viewedAt || new Date().toISOString(),
                    }
                  : u
              ),
            }
          : prev
      );
    } catch {}
  };

  const handleAcknowledgeUpdate = async (updateId: string) => {
    if (!spaceTarget) return;
    try {
      const res = await api.markPublicSpaceUpdateAcknowledge(spaceTarget, updateId);
      setDashboard((prev: any) =>
        prev
          ? {
              ...prev,
              updates: (prev.updates || []).map((u: any) =>
                u.id === updateId
                  ? {
                      ...u,
                      openedAt: res.openedAt || u.openedAt || new Date().toISOString(),
                      viewedAt: res.viewedAt || u.viewedAt || new Date().toISOString(),
                      acknowledgedAt: res.acknowledgedAt || u.acknowledgedAt || new Date().toISOString(),
                    }
                  : u
              ),
            }
          : prev
      );
    } catch {}
  };

  const handleInstallApp = async () => {
    if (!deferredInstallPrompt || installBusy) return;
    setInstallBusy(true);
    setInstallFeedback(null);
    try {
      await deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice?.outcome === 'accepted') {
        setInstallFeedback('Installing to your home screen…');
        setDeferredInstallPrompt(null);
      } else {
        setInstallDismissed(true);
      }
    } catch {
      setInstallFeedback('Use your browser menu → Install App / Add to Home Screen.');
    } finally {
      setInstallBusy(false);
    }
  };

  const handleSignOutThisDevice = async () => {
    if (signingOutDevice) return;
    setSigningOutDevice(true);
    try {
      const currentSub = await getCurrentBrowserPushSubscription().catch(() => null);
      const endpoint = currentSub?.endpoint;
      if (currentSub) {
        await currentSub.unsubscribe().catch(() => {});
      }
      if (sessionOrgSlug) {
        await api
          .logoutSpaceSession(sessionOrgSlug, {
            ...(currentFcmTokenRef.current ? { fcmToken: currentFcmTokenRef.current } : {}),
            ...(endpoint ? { pushEndpoint: endpoint } : {}),
          })
          .catch(() => {});
      } else if (fallbackToken) {
        if (currentFcmTokenRef.current) {
          await api.revokePublicSpaceFcmToken(fallbackToken, currentFcmTokenRef.current).catch(() => {});
        }
        if (endpoint) {
          await api.unsubscribePublicSpacePush(fallbackToken, endpoint).catch(() => {});
        }
      }
      currentFcmTokenRef.current = null;
      sessionSyncedEndpointRef.current = null;
      writePreviousEndpointHint(null);
      setRecoveryBranding(dashboard?.organization || overview?.organization || null);
      setOverview(null);
      setDashboard(null);
      setFallbackToken(null);
      setSessionSignedOut(true);
      setError('You have signed out of this device. Other devices remain active.');
    } finally {
      setSigningOutDevice(false);
    }
  };

  const vapidReady = Boolean(vapidPublicKey && vapidPublicKey.trim().length >= 80 && (pushDiagnostics ? pushDiagnostics.vapidReady : true));
  const pushTransportReady = useFcmMode || vapidReady;
  const pushDiag = deriveWebPushDiagnosticState({
    browserSupported,
    permission: browserPermission,
    serviceWorkerActive: swActive,
    thisDeviceSubscribed,
    webPushEnabled: Boolean(prefs?.webPushEnabled),
    optedOutAll: Boolean(prefs?.optedOutAll),
    syncFailed: pushSyncFailed,
    vapidReady: pushTransportReady,
    serverDiagnostics: pushDiagnostics,
  });
  const pushActive = useFcmMode
    ? activationState === 'ACTIVE' && thisDeviceSubscribed && !prefs?.optedOutAll
    : pushDiag.setupStatus === 'SUBSCRIPTION_ACTIVE';
  const twelveStateDiag = resolveTwelveStatePushStatus({
    permission: browserPermission,
    thisDeviceSubscribed: pushActive,
    server: pushDiagnostics,
  });
  const promptView = resolveSmartNotificationPromptView({
    diagnostics: pushDiag,
    browserSupported,
    permission: browserPermission,
    vapidReady: pushTransportReady,
    requiresHomeScreenInstall: iosPushGuidance.requiresHomeScreenInstall,
    dismissedForSession: inviteDismissed,
    thisDeviceSubscribed: pushActive,
    activeDeviceCount,
    optedOutAll: Boolean(prefs?.optedOutAll),
    syncFailed: pushSyncFailed,
    isReconciling: pushWorking,
    reconciliationCompleted: pushReconciliationDone || browserPermission !== 'granted',
    serverDiagnostics: pushDiagnostics,
  });
  const persistentPushState = resolvePersistentNotificationState({
    browserSupported,
    permission: browserPermission,
    thisDeviceSubscribed: pushActive,
    optedOutAll: Boolean(prefs?.optedOutAll),
    syncFailed: pushSyncFailed,
    isReconciling: pushWorking,
    reconciliationCompleted: pushReconciliationDone || browserPermission !== 'granted',
    serverDiagnostics: pushDiagnostics,
  });
  // Executed unconditionally before any early returns to satisfy React Rules of Hooks (prevents React error #310).
  useEffect(() => {
    if (!spaceScopeKey || !notificationsLoaded || !overview) return;
    writePersistentNotificationUiState(spaceScopeKey, {
      lastState: persistentPushState,
      ...(persistentPushState === 'SUBSCRIPTION_ACTIVE'
        ? { lastActivatedAt: new Date().toISOString(), inviteDismissed: false }
        : {}),
    });
  }, [spaceScopeKey, notificationsLoaded, overview, persistentPushState]);

  const friendlyPushStatusLabel = pushActive
    ? 'Notifications active on this device'
    : browserPermission === 'denied'
      ? 'Blocked in browser settings'
      : !browserSupported
        ? 'Not supported on this browser'
        : prefs?.optedOutAll
          ? 'Notifications paused'
          : pushSyncFailed
            ? 'Needs attention'
            : 'Not enabled yet';

  if (loading) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '1.5rem',
          color: '#cbd5e1',
          background: '#070b14',
        }}
      >
        <div
          className="card"
          style={{
            maxWidth: 420,
            width: '100%',
            padding: '1.75rem',
            borderRadius: 16,
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '0.75rem',
          }}
        >
          <RefreshCw size={24} color="#38bdf8" className="spin" aria-hidden="true" />
          <strong style={{ color: '#fff', fontSize: '1rem' }}>Opening your personal space…</strong>
          <span style={{ fontSize: '0.84rem', color: '#94a3b8' }}>
            Loading your latest updates, projects, and documents.
          </span>
        </div>
      </div>
    );
  }

  if (error || !overview || !dashboard) {
    const rb = recoveryBranding;
    const rbColor = rb?.primaryColor || '#d4af37';
    const rbBg = rb?.backgroundColor || '#070b14';
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem', background: rbBg }}>
        <div
          className="card"
          style={{
            maxWidth: 480,
            width: '100%',
            padding: '1.85rem',
            textAlign: 'center',
            borderTop: `4px solid ${rbColor}`,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '0.75rem',
          }}
        >
          {rb?.logoUrl ? (
            <img
              src={rb.logoUrl}
              alt={rb.displayName || 'Company'}
              style={{ height: 52, width: 'auto', maxWidth: 160, objectFit: 'contain', borderRadius: 8 }}
            />
          ) : (
            <Lock size={30} color={rbColor} />
          )}
          {rb?.displayName && (
            <div style={{ fontSize: '0.78rem', fontWeight: 800, letterSpacing: '0.12em', textTransform: 'uppercase', color: rbColor }}>
              {rb.displayName}
            </div>
          )}
          <h2 style={{ margin: 0, fontSize: '1.22rem', color: '#fff' }}>
            {sessionSignedOut
              ? 'Signed Out of This Device'
              : rb?.displayName
                ? `Reopen Your ${rb.displayName} Space`
                : 'Personal Space Unavailable'}
          </h2>
          <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8', lineHeight: 1.55 }}>
            {error || 'This personal link may have been refreshed or revoked. Please open the latest link shared with you by the company.'}
          </p>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', justifyContent: 'center', marginTop: '0.35rem' }}>
            {!sessionSignedOut && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setReloadNonce(n => n + 1)}
              >
                <RefreshCw size={13} /> Try Again
              </button>
            )}
            {rb?.slug && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onOpenPortal(rb.slug)}
              >
                Open {rb.shortName || rb.displayName} Portal
              </button>
            )}
            {rb?.supportPhone && (
              <a href={`tel:${rb.supportPhone}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                <Phone size={13} /> Call Support
              </a>
            )}
            {rb?.supportEmail && (
              <a href={`mailto:${rb.supportEmail}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                <Mail size={13} /> Email Support
              </a>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={onReturnHome}>
              Return Home
            </button>
          </div>
        </div>
      </div>
    );
  }

  const org = dashboard.organization || overview.organization;
  const brandColor = org.primaryColor || '#d4af37';
  const brandSecondary = org.secondaryColor || '#1e293b';
  const brandBg = org.backgroundColor || '#070b14';
  const brandSurface = org.surfaceColor || '#0f172a';
  const brandTextPrimary = org.textPrimaryColor || '#f8fafc';
  const brandTextSecondary = org.textSecondaryColor || '#94a3b8';
  const brandButtonBg = org.buttonColor || brandColor;
  const brandButtonText = org.buttonTextColor || '#0a0d12';
  const brandAccent = org.accentColor || '#38bdf8';
  const customerFirstName = String(dashboard.profile?.displayName || overview.greetingName || 'Valued Customer').trim().split(/\s+/)[0];
  const updates: any[] = Array.isArray(dashboard.updates) ? dashboard.updates : [];
  const activityTimeline: any[] = Array.isArray(dashboard.activityTimeline) ? dashboard.activityTimeline : [];
  const projects: any[] = Array.isArray(dashboard.relevantItems) ? dashboard.relevantItems : [];
  const bookings: any[] = Array.isArray(dashboard.purchasesAndBookings) ? dashboard.purchasesAndBookings : [];
  const documents: any[] = Array.isArray(dashboard.authorizedDocuments) ? dashboard.authorizedDocuments : [];
  const privateDocuments: any[] = Array.isArray(dashboard.privateDocuments) ? dashboard.privateDocuments : [];
  const totalDocumentsCount = privateDocuments.length + documents.length;
  const docCategoriesPresent = Array.from(
    new Set(privateDocuments.map(d => String(d.category || 'OTHER').toUpperCase()))
  );
  const filteredPrivateDocs =
    docCategoryFilter === 'ALL'
      ? privateDocuments
      : privateDocuments.filter(d => String(d.category || 'OTHER').toUpperCase() === docCategoryFilter);
  const unreadUpdateCount = updates.filter(u => u.isPublishedUpdate && !u.viewedAt && !u.acknowledgedAt).length;
  const latestUpdate = updates[0] || null;
  const handleCustomerPrivateDocumentAction = async (doc: any, mode: 'view' | 'download') => {
    if (!spaceTarget || !doc?.id) return;
    setDocBusyId(doc.id);
    setDocNotice(null);
    try {
      const res = await api.downloadPublicSpaceDocument(spaceTarget, doc.id, mode);
      if (res.signedUrl) {
        window.open(res.signedUrl, '_blank', 'noopener,noreferrer');
      } else if (res.blob) {
        const objUrl = URL.createObjectURL(res.blob);
        if (mode === 'view' && (String(res.mimeType || '').includes('pdf') || String(res.mimeType || '').startsWith('image/'))) {
          window.open(objUrl, '_blank', 'noopener,noreferrer');
        } else {
          const a = document.createElement('a');
          a.href = objUrl;
          a.download = res.filename || doc.originalFilename || 'document';
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
        setTimeout(() => URL.revokeObjectURL(objUrl), 60_000);
      }
      setDocNotice(mode === 'view' ? `Opened "${doc.title}".` : `Downloaded "${doc.title}".`);
    } catch (err: any) {
      setDocNotice(err?.message || 'Unable to access this document right now.');
    } finally {
      setDocBusyId(null);
    }
  };
  const enableButtonBusyLabel =
    activationState === 'PERMISSION_REQUESTED'
      ? 'Requesting permission…'
      : activationState === 'TOKEN_REGISTERING'
        ? 'Activating…'
        : activationState === 'ACTIVATING'
          ? 'Activating…'
          : 'Enabling…';
  const currentDeviceLabel = detectDeviceLabel();
  const browserRecoveryInfo = getBrowserPermissionRecoveryInstructions();

  return (
    <div
      className="relationship-space"
      style={{
        minHeight: '100vh',
        background: `radial-gradient(circle at top right, ${brandColor}1c, transparent 45%), ${brandBg}`,
        color: brandTextPrimary,
        padding: '1.25rem 1rem 5.5rem',
        '--brand': brandColor,
        '--brand-gold': brandColor,
        '--brand-secondary': brandSecondary,
        '--brand-accent': brandAccent,
        '--brand-surface': brandSurface,
        '--bg-surface': brandSurface,
        '--bg-surface-raised': brandSecondary,
        '--text-primary': brandTextPrimary,
        '--text-secondary': brandTextSecondary,
        '--text-muted': brandTextSecondary,
        '--brand-btn-bg': brandButtonBg,
        '--brand-btn-text': brandButtonText,
      } as React.CSSProperties}
    >
      <style>{`
        .relationship-space .card {
          background: var(--brand-surface);
          border-color: color-mix(in srgb, var(--brand) 24%, var(--brand-secondary));
          color: var(--text-primary);
        }
        .relationship-space .btn-primary {
          background: var(--brand-btn-bg);
          color: var(--brand-btn-text);
          border-color: var(--brand-btn-bg);
        }
        .relationship-space .btn-primary:hover:not(:disabled) {
          filter: brightness(1.06);
        }
        .relationship-space .btn-secondary {
          background: var(--brand-secondary);
          color: var(--text-primary);
          border-color: color-mix(in srgb, var(--brand) 28%, transparent);
        }
        .relationship-space h1,
        .relationship-space h2,
        .relationship-space h3,
        .relationship-space h4 {
          color: var(--text-primary);
        }
      `}</style>
      <div style={{ maxWidth: 960, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
        {/* Offline / Reconnecting Status Banner */}
        {!isOnline && (
          <div
            role="status"
            aria-live="polite"
            style={{
              padding: '0.68rem 1rem',
              borderRadius: 12,
              background: 'rgba(245,158,11,0.14)',
              border: '1px solid rgba(251,191,36,0.38)',
              color: '#fef3c7',
              fontSize: '0.82rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.6rem',
              flexWrap: 'wrap',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
              <WifiOff size={14} color="#fbbf24" />
              You&apos;re offline. Showing your loaded updates — reconnecting automatically…
            </span>
          </div>
        )}

        {/* Premium Branded Welcome Hero */}
        <header
          className="card relationship-hero"
          style={{
            padding: '1.5rem 1.65rem',
            borderRadius: 16,
            border: `1px solid ${brandColor}44`,
            borderTop: `4px solid ${brandColor}`,
            background: brandSurface,
            color: brandTextPrimary,
            display: 'flex',
            flexDirection: 'column',
            gap: '1rem',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.85rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
              {org.logoUrl ? (
                <img
                  src={org.logoUrl}
                  alt={org.displayName}
                  style={{ height: 48, width: 'auto', maxWidth: 140, objectFit: 'contain', borderRadius: 8, background: 'rgba(255,255,255,0.04)', padding: '0.2rem 0.4rem' }}
                />
              ) : (
                <div
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 12,
                    background: `${brandColor}24`,
                    border: `1px solid ${brandColor}55`,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: brandColor,
                    fontWeight: 800,
                    fontSize: '1.1rem',
                  }}
                >
                  {String(org.displayName || 'C').slice(0, 1).toUpperCase()}
                </div>
              )}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 800, letterSpacing: '0.12em', textTransform: 'uppercase', color: brandColor }}>
                  {org.displayName}
                </div>
                {org.tagline && (
                  <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2 }}>{org.tagline}</div>
                )}
              </div>
            </div>

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <span
                title={isOnline ? (wsConnected ? 'Live connection active' : 'Connected') : 'Offline'}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.3rem',
                  fontSize: '0.7rem',
                  padding: '0.18rem 0.5rem',
                  borderRadius: 999,
                  background: !isOnline
                    ? 'rgba(245,158,11,0.14)'
                    : wsConnected
                      ? 'rgba(16,185,129,0.14)'
                      : 'rgba(148,163,184,0.14)',
                  color: !isOnline ? '#fde68a' : wsConnected ? '#6ee7b7' : '#cbd5e1',
                  border: '1px solid rgba(148,163,184,0.22)',
                }}
              >
                {isOnline ? <Wifi size={11} /> : <WifiOff size={11} />}
                {!isOnline ? 'Offline' : wsConnected ? 'Live' : 'Connected'}
              </span>
              {deferredInstallPrompt && !isStandalone && !installDismissed && org.customerAppEnabled !== false && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={installBusy}
                  onClick={() => void handleInstallApp()}
                >
                  <Smartphone size={13} /> Install {org.shortName || org.displayName} App
                </button>
              )}
              <button
                type="button"
                className={activeSection === 'notifications' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                onClick={() => setActiveSection('notifications')}
                aria-label={`Notifications${unreadCount > 0 ? `, ${unreadCount} unread` : ''}${notifError ? ', failed to load' : ''}`}
                style={{ position: 'relative' }}
              >
                <Bell size={13} />
                <span>Notifications</span>
                {unreadCount > 0 && (
                  <span
                    style={{
                      marginLeft: 4,
                      minWidth: 18,
                      height: 18,
                      padding: '0 5px',
                      borderRadius: 999,
                      background: '#ef4444',
                      color: '#fff',
                      fontSize: '0.7rem',
                      fontWeight: 700,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
                {notifError && (
                  <AlertCircle
                    size={13}
                    color="#fca5a5"
                    aria-hidden="true"
                    style={{ marginLeft: 4 }}
                  />
                )}
              </button>
              {notifError && activeSection !== 'notifications' && (
                <div
                  role="status"
                  aria-live="polite"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.4rem',
                    padding: '0.24rem 0.55rem',
                    borderRadius: 999,
                    background: 'rgba(239,68,68,0.14)',
                    border: '1px solid rgba(248,113,113,0.38)',
                    color: '#fecaca',
                    fontSize: '0.74rem',
                  }}
                >
                  <AlertCircle size={12} aria-hidden="true" />
                  <span>Notifications unavailable</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={notifLoading}
                    onClick={() => void refreshNotificationState()}
                    aria-label="Retry loading notifications"
                    style={{ padding: '0.1rem 0.45rem', fontSize: '0.72rem', minHeight: 'auto' }}
                  >
                    {notifLoading ? 'Retrying…' : 'Retry'}
                  </button>
                </div>
              )}
              {org.supportPhone && (
                <a href={`tel:${org.supportPhone}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                  <Phone size={13} /> {org.supportPhone}
                </a>
              )}
              {org.supportEmail && (
                <a href={`mailto:${org.supportEmail}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                  <Mail size={13} /> Email Us
                </a>
              )}
            </div>
          </div>

          <div>
            <h1 style={{ margin: 0, fontSize: '1.75rem', fontWeight: 700, color: '#ffffff', letterSpacing: '-0.02em' }}>
              Welcome, {customerFirstName}.
            </h1>
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.95rem', color: '#cbd5e1', lineHeight: 1.5 }}>
              Your personal space with {org.displayName}.
              {dashboard.profile?.city ? ` · ${dashboard.profile.city}` : ''}
            </p>
          </div>

          {latestUpdate && (
            <div
              style={{
                padding: '0.9rem 1.05rem',
                borderRadius: 12,
                background: 'rgba(255,255,255,0.04)',
                border: `1px solid ${brandColor}33`,
                display: 'flex',
                flexDirection: 'column',
                gap: '0.3rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                <span style={{ fontSize: '0.7rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: brandColor }}>
                  Latest Update · {formatCategoryLabel(latestUpdate.category)}
                </span>
                <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                  {latestUpdate.occurredAt ? new Date(latestUpdate.occurredAt).toLocaleDateString() : ''}
                </span>
              </div>
              <strong style={{ color: '#fff', fontSize: '0.96rem' }}>{latestUpdate.title}</strong>
              <p style={{ margin: 0, fontSize: '0.86rem', color: '#cbd5e1', lineHeight: 1.5 }}>{latestUpdate.summary}</p>
            </div>
          )}
        </header>

        {/* Foreground Push Notification Banner (prevents silent misses while tab is actively open) */}
        {foregroundToast && (
          <section
            role="status"
            aria-live="polite"
            className="card"
            style={{
              padding: '0.85rem 1.05rem',
              borderRadius: 12,
              background: 'linear-gradient(135deg, rgba(14,165,233,0.16), rgba(15,23,42,0.94))',
              border: `1px solid ${brandColor}66`,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '0.75rem',
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              onClick={() => {
                const nav = resolveSafeSpaceNavigation(foregroundToast.url);
                if (nav.section) setActiveSection(nav.section);
                else setActiveSection('notifications');
                setForegroundToast(null);
              }}
              style={{
                flex: '1 1 240px',
                textAlign: 'left',
                background: 'transparent',
                border: 'none',
                padding: 0,
                cursor: 'pointer',
                color: 'inherit',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: 2 }}>
                <Bell size={14} color={brandColor} aria-hidden="true" />
                <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{foregroundToast.title}</strong>
              </div>
              {foregroundToast.body && (
                <p style={{ margin: 0, fontSize: '0.82rem', color: '#e2e8f0', lineHeight: 1.45 }}>
                  {foregroundToast.body}
                </p>
              )}
              {foregroundToast.image && (
                <img
                  src={foregroundToast.image}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  onError={e => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none';
                  }}
                  style={{
                    marginTop: '0.5rem',
                    width: '100%',
                    maxHeight: 160,
                    objectFit: 'cover',
                    borderRadius: 8,
                    border: '1px solid rgba(148,163,184,0.22)',
                  }}
                />
              )}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setForegroundToast(null)}
            >
              Dismiss
            </button>
          </section>
        )}

        {/* Stage 2 — Smart Notification Permission Experience (Compact, Non-Intrusive, Device-Independent) */}
        {promptView.mode === 'INVITATION' && (
          <section
            role="region"
            aria-label="Enable notifications invitation"
            className="card"
            style={{
              padding: '1rem 1.25rem',
              borderRadius: 14,
              background: 'linear-gradient(135deg, rgba(15,23,42,0.92), rgba(30,41,59,0.72))',
              border: '1px solid rgba(56,189,248,0.32)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.85rem',
            }}
          >
            <div style={{ flex: '1 1 280px', display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                <strong style={{ color: '#ffffff', fontSize: '0.96rem', letterSpacing: '-0.01em' }}>
                  {promptView.title}
                </strong>
                <span
                  style={{
                    fontSize: '0.67rem',
                    fontWeight: 600,
                    padding: '0.12rem 0.45rem',
                    borderRadius: 999,
                    background: 'rgba(56,189,248,0.14)',
                    color: '#7dd3fc',
                    border: '1px solid rgba(56,189,248,0.28)',
                  }}
                >
                  {currentDeviceLabel}
                </span>
              </div>
              <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1', lineHeight: 1.5 }}>
                {promptView.description}
              </p>
              {promptView.multiDeviceHint && (
                <p style={{ margin: 0, fontSize: '0.76rem', color: '#94a3b8' }}>
                  {promptView.multiDeviceHint}
                </p>
              )}
              {pushMessage && (
                <p
                  role={pushMessageTone === 'error' ? 'alert' : 'status'}
                  aria-live="polite"
                  style={{
                    margin: '0.15rem 0 0',
                    fontSize: '0.79rem',
                    color:
                      pushMessageTone === 'error'
                        ? '#fca5a5'
                        : pushMessageTone === 'warning'
                          ? '#fde68a'
                          : '#7dd3fc',
                  }}
                >
                  {pushMessage}
                </p>
              )}
              {pushDiag.errorMessage && !pushMessage && (
                <p role="status" style={{ margin: '0.15rem 0 0', fontSize: '0.76rem', color: '#fde68a' }}>
                  {pushDiag.errorMessage}
                </p>
              )}
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={pushWorking}
                onClick={() => void handleEnableBrowserPush()}
              >
                <Bell size={14} aria-hidden="true" />{' '}
                {pushWorking ? enableButtonBusyLabel : pushSyncFailed ? 'Retry Enable' : 'Enable Notifications'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={pushWorking}
                onClick={handleDismissPushInvite}
              >
                Maybe Later
              </button>
            </div>
          </section>
        )}

        {promptView.mode === 'ACTIVE_SUBTLE' && (
          <section
            role="status"
            aria-live="polite"
            className="card"
            style={{
              padding: '0.68rem 1.05rem',
              borderRadius: 12,
              background: 'rgba(16,185,129,0.07)',
              border: '1px solid rgba(52,211,153,0.28)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.6rem',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem', flex: '1 1 260px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                <CheckCircle2 size={15} color="#34d399" aria-hidden="true" />
                <strong style={{ color: '#d1fae5', fontSize: '0.86rem' }}>Notifications Active</strong>
                <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                  · {currentDeviceLabel}
                  {activeDeviceCount > 1 ? ` (${activeDeviceCount} devices)` : ''}
                </span>
              </div>
              {pushMessage && (
                <span style={{ fontSize: '0.78rem', color: pushMessageTone === 'success' ? '#6ee7b7' : '#fde68a' }}>
                  {pushMessage}
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setActiveSection('settings')}
              style={{ fontSize: '0.75rem', padding: '0.25rem 0.65rem' }}
            >
              <Settings size={12} aria-hidden="true" /> Manage
            </button>
          </section>
        )}

        {promptView.mode === 'SUBSCRIPTION_REPAIR' && (
          <section
            role="region"
            aria-label="Reconnect device notifications"
            className="card"
            style={{
              padding: '0.85rem 1.15rem',
              borderRadius: 12,
              background: 'rgba(245,158,11,0.10)',
              border: '1px solid rgba(251,191,36,0.34)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.75rem',
            }}
          >
            <div style={{ flex: '1 1 260px', display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
              <strong style={{ color: '#fef3c7', fontSize: '0.9rem' }}>{promptView.title}</strong>
              <span style={{ fontSize: '0.8rem', color: '#e2e8f0' }}>{promptView.description}</span>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={pushWorking}
                onClick={() => void handleEnableBrowserPush()}
              >
                <RefreshCw size={13} aria-hidden="true" /> {pushWorking ? enableButtonBusyLabel : 'Reconnect Alerts'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={pushWorking}
                onClick={handleDismissPushInvite}
              >
                Dismiss
              </button>
            </div>
          </section>
        )}

        {promptView.mode === 'DENIED_RECOVERY' && promptView.recovery && (
          <section
            role="region"
            aria-label="Notification permission blocked recovery instructions"
            className="card"
            style={{
              padding: '0.95rem 1.2rem',
              borderRadius: 14,
              background: 'rgba(245,158,11,0.08)',
              border: '1px solid rgba(251,191,36,0.32)',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.5rem',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                <BellOff size={15} color="#fbbf24" aria-hidden="true" />
                <strong style={{ color: '#fef3c7', fontSize: '0.9rem' }}>{promptView.recovery.headline}</strong>
                <span
                  style={{
                    fontSize: '0.66rem',
                    fontWeight: 600,
                    padding: '0.1rem 0.44rem',
                    borderRadius: 999,
                    background: 'rgba(239,68,68,0.16)',
                    color: '#fca5a5',
                    border: '1px solid rgba(239,68,68,0.35)',
                  }}
                >
                  Blocked in browser
                </span>
              </div>
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleRecheckBrowserPermission()}
                >
                  <RefreshCw size={12} aria-hidden="true" /> Check Permission
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleDismissPushInvite}
                >
                  Maybe Later
                </button>
              </div>
            </div>
            <p style={{ margin: 0, fontSize: '0.8rem', color: '#fde68a', lineHeight: 1.45 }}>
              {promptView.description}
            </p>
            <ol style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.79rem', color: '#e2e8f0', lineHeight: 1.55 }}>
              {promptView.recovery.steps.map(step => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            {pushMessage && (
              <p role="status" style={{ margin: 0, fontSize: '0.77rem', color: '#fde68a' }}>
                {pushMessage}
              </p>
            )}
          </section>
        )}

        {promptView.mode === 'IOS_INSTALL_GUIDE' && (
          <section
            role="region"
            aria-label="iPhone and iPad notification setup instructions"
            className="card"
            style={{
              padding: '0.95rem 1.2rem',
              borderRadius: 14,
              background: 'rgba(56,189,248,0.08)',
              border: '1px solid rgba(56,189,248,0.28)',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.45rem',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <strong style={{ color: '#fff', fontSize: '0.92rem' }}>{promptView.title}</strong>
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleDismissPushInvite}>
                Maybe Later
              </button>
            </div>
            <p style={{ margin: 0, fontSize: '0.82rem', color: '#cbd5e1', lineHeight: 1.5 }}>
              On iPhone and iPad, tap <strong>Share → Add to Home Screen</strong>, open your installed personal space from your Home Screen, and tap <strong>Enable Notifications</strong>.
            </p>
          </section>
        )}

        {/* Clean Mobile-First Section Navigation */}
        <nav
          aria-label="Personal space sections"
          style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}
        >
          {[
            { id: 'updates', label: unreadUpdateCount > 0 ? `Home & Updates (${unreadUpdateCount} new)` : 'Home & Updates', icon: Sparkles },
            { id: 'projects', label: projects.length > 0 ? `Projects (${projects.length})` : 'Projects', icon: Building2 },
            { id: 'bookings', label: bookings.length > 0 ? `Bookings (${bookings.length})` : 'Bookings', icon: Calendar },
            { id: 'documents', label: totalDocumentsCount > 0 ? `Documents (${totalDocumentsCount})` : 'Documents', icon: FileText },
            { id: 'activity', label: activityTimeline.length > 0 ? `Activity (${activityTimeline.length})` : 'Activity', icon: Activity },
            { id: 'contact', label: 'Contact', icon: MessageSquare },
            { id: 'notifications', label: unreadCount > 0 ? `Notifications (${unreadCount})` : 'Notifications', icon: Bell },
            { id: 'settings', label: 'Settings', icon: Settings },
          ].map(item => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={isActive ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                onClick={() => setActiveSection(item.id as SpaceSection)}
              >
                <Icon size={13} /> {item.label}
              </button>
            );
          })}
        </nav>

        {/* SECTION: Home & Updates */}
        {activeSection === 'updates' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {/* Clean At-a-Glance Customer Overview Cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: '0.75rem' }}>
              {[
                {
                  id: 'projects' as SpaceSection,
                  label: 'Projects & Bookings',
                  value: `${projects.length + bookings.length}`,
                  sub: bookings[0]?.projectOrGroupName || projects[0]?.title || 'View details',
                  icon: Building2,
                },
                {
                  id: 'updates' as SpaceSection,
                  label: 'Company Updates',
                  value: `${updates.length}`,
                  sub: unreadUpdateCount > 0 ? `${unreadUpdateCount} unread` : 'All caught up',
                  icon: Sparkles,
                },
                {
                  id: 'documents' as SpaceSection,
                  label: 'Important Documents',
                  value: `${totalDocumentsCount}`,
                  sub: totalDocumentsCount > 0 ? 'Ready to view or download' : 'None shared yet',
                  icon: FileText,
                },
                {
                  id: 'activity' as SpaceSection,
                  label: 'Recent Activity',
                  value: `${activityTimeline.length}`,
                  sub: activityTimeline[0]?.title ? String(activityTimeline[0].title).slice(0, 32) : 'Timeline & history',
                  icon: Activity,
                },
              ].map(tile => {
                const Icon = tile.icon;
                return (
                  <button
                    key={tile.id}
                    type="button"
                    className="card"
                    onClick={() => setActiveSection(tile.id)}
                    style={{
                      padding: '0.95rem 1.05rem',
                      borderRadius: 14,
                      textAlign: 'left',
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.32rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: brandTextSecondary, fontSize: '0.76rem', fontWeight: 600 }}>
                      <span>{tile.label}</span>
                      <Icon size={15} color={brandColor} aria-hidden="true" />
                    </div>
                    <div style={{ fontSize: '1.35rem', fontWeight: 700, color: brandTextPrimary }}>{tile.value}</div>
                    <div style={{ fontSize: '0.76rem', color: brandTextSecondary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {tile.sub}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Active Project or Booking Highlight */}
            {(bookings.length > 0 || projects.length > 0) && (
              <section className="card" style={{ padding: '1.2rem 1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <h2 style={{ margin: 0, fontSize: '1.02rem', color: '#fff' }}>Your Project &amp; Booking Summary</h2>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setActiveSection(bookings.length > 0 ? 'bookings' : 'projects')}
                  >
                    View All
                  </button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.75rem' }}>
                  {bookings.slice(0, 2).map(pb => (
                    <div
                      key={pb.id}
                      style={{
                        padding: '0.9rem 1rem',
                        borderRadius: 12,
                        background: 'rgba(15,23,42,0.75)',
                        border: '1px solid rgba(148,163,184,0.16)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.3rem',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                        <strong style={{ color: '#fff', fontSize: '0.92rem' }}>
                          {pb.projectOrGroupName}{pb.referenceLabel ? ` · ${pb.referenceLabel}` : ''}
                        </strong>
                        <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.14rem 0.5rem', borderRadius: 999, background: 'rgba(52,211,153,0.16)', color: '#34d399' }}>
                          {String(pb.status || 'Active').replace(/_/g, ' ')}
                        </span>
                      </div>
                      <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                        {pb.purchaseReference ? `Ref: ${pb.purchaseReference} · ` : ''}
                        {pb.purchaseDate ? `Booked ${pb.purchaseDate}` : 'Booking confirmed'}
                      </span>
                    </div>
                  ))}
                  {bookings.length === 0 && projects.slice(0, 2).map(pr => (
                    <div
                      key={pr.id}
                      style={{
                        padding: '0.9rem 1rem',
                        borderRadius: 12,
                        background: 'rgba(15,23,42,0.75)',
                        border: '1px solid rgba(148,163,184,0.16)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.35rem',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                        <strong style={{ color: '#fff', fontSize: '0.92rem' }}>{pr.title}</strong>
                        <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.14rem 0.5rem', borderRadius: 999, background: 'rgba(52,211,153,0.16)', color: '#34d399' }}>
                          {String(pr.status || 'Active').replace(/_/g, ' ')}
                        </span>
                      </div>
                      <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                        {[pr.location, pr.city].filter(Boolean).join(', ') || org.displayName}
                      </span>
                      {typeof pr.progressPercent === 'number' && (
                        <div style={{ height: 6, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden', marginTop: 2 }}>
                          <div style={{ width: `${Math.max(0, Math.min(100, pr.progressPercent))}%`, height: '100%', background: brandColor }} />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Latest Company Updates</h2>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={updatesRefreshing}
                  onClick={() => void refreshOverviewData({ forceRefresh: true })}
                  aria-label="Refresh my updates"
                >
                  <RefreshCw size={13} aria-hidden="true" /> {updatesRefreshing ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>
              {updatesRefreshError && (
                <div
                  role="alert"
                  style={{
                    padding: '0.6rem 0.85rem',
                    borderRadius: 10,
                    background: 'rgba(239,68,68,0.12)',
                    border: '1px solid rgba(248,113,113,0.34)',
                    color: '#fecaca',
                    fontSize: '0.8rem',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>{updatesRefreshError}</span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void refreshOverviewData({ forceRefresh: true })}
                    style={{ padding: '0.18rem 0.5rem', fontSize: '0.74rem' }}
                  >
                    Retry
                  </button>
                </div>
              )}
            {updates.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                You do not have any new updates right now. When {org.displayName} shares a project or booking update for you, it will appear here.
              </p>
            ) : (
              updates.map(upd => {
                const isHighlighted = focusedUpdateId === upd.id;
                return (
                  <article
                    key={upd.id}
                    id={`space-update-${upd.id}`}
                    style={{
                      padding: '1rem 1.1rem',
                      borderRadius: 12,
                      background: isHighlighted ? `${brandColor}14` : 'rgba(15,23,42,0.85)',
                      border: isHighlighted ? `2px solid ${brandColor}` : '1px solid rgba(148,163,184,0.18)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.45rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.16rem 0.55rem', borderRadius: 999, background: `${brandColor}22`, color: brandColor }}>
                          {formatCategoryLabel(upd.category)}
                        </span>
                        {upd.isPublishedUpdate && !upd.openedAt && !upd.viewedAt && !upd.acknowledgedAt && (
                          <span style={{ fontSize: '0.67rem', fontWeight: 700, padding: '0.12rem 0.45rem', borderRadius: 999, background: 'rgba(56,189,248,0.18)', color: '#7dd3fc' }}>
                            New
                          </span>
                        )}
                      </div>
                      <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                        {upd.occurredAt ? new Date(upd.occurredAt).toLocaleDateString() : ''}
                      </span>
                    </div>
                    <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>{upd.title}</h3>
                    <p style={{ margin: 0, fontSize: '0.88rem', color: '#cbd5e1', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{upd.summary}</p>
                    {upd.imageUrl && (
                      <img
                        src={upd.imageUrl}
                        alt={upd.title}
                        loading="lazy"
                        decoding="async"
                        style={{ maxHeight: 240, width: '100%', objectFit: 'cover', borderRadius: 10, marginTop: '0.35rem' }}
                      />
                    )}
                    <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center', marginTop: '0.25rem' }}>
                      {upd.attachmentUrl && (
                        <a
                          href={upd.attachmentUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-secondary btn-sm"
                          style={{ textDecoration: 'none' }}
                        >
                          <Download size={13} /> {upd.attachmentName || 'View Document'}
                        </a>
                      )}
                      {upd.isPublishedUpdate && !upd.viewedAt && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleMarkUpdateViewed(upd.id)}
                        >
                          <CheckCircle2 size={13} /> Mark Viewed
                        </button>
                      )}
                      {upd.isPublishedUpdate && !upd.acknowledgedAt && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleAcknowledgeUpdate(upd.id)}
                        >
                          <CheckCheck size={13} /> Acknowledge Update
                        </button>
                      )}
                      {upd.acknowledgedAt ? (
                        <span style={{ fontSize: '0.74rem', color: '#34d399', display: 'inline-flex', alignItems: 'center', gap: '0.25rem', fontWeight: 600 }}>
                          <CheckCheck size={13} /> Acknowledged
                        </span>
                      ) : upd.viewedAt ? (
                        <span style={{ fontSize: '0.74rem', color: '#7dd3fc', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                          <CheckCircle2 size={12} /> Viewed
                        </span>
                      ) : upd.openedAt ? (
                        <span style={{ fontSize: '0.74rem', color: '#94a3b8', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                          Opened
                        </span>
                      ) : null}
                    </div>
                  </article>
                );
              })
            )}
          </section>

            {/* Quick Documents & Contact Summary on Home */}
            {(privateDocuments.length > 0 || documents.length > 0) && (
              <section className="card" style={{ padding: '1.2rem 1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <h2 style={{ margin: 0, fontSize: '1.02rem', color: '#fff' }}>Important Documents</h2>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setActiveSection('documents')}>
                    All Documents ({totalDocumentsCount})
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {privateDocuments.slice(0, 3).map(doc => (
                    <div
                      key={doc.id}
                      style={{
                        padding: '0.75rem 0.9rem',
                        borderRadius: 10,
                        background: 'rgba(15,23,42,0.75)',
                        border: '1px solid rgba(148,163,184,0.16)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '0.6rem',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div>
                        <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{doc.title}</strong>
                        <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                          {doc.originalFilename || String(doc.category || 'Document').replace(/_/g, ' ')}
                        </div>
                      </div>
                      {doc.canDownload && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={docBusyId === doc.id}
                          onClick={() => void handleCustomerPrivateDocumentAction(doc, 'view')}
                        >
                          <Download size={13} /> Open
                        </button>
                      )}
                    </div>
                  ))}
                  {privateDocuments.length === 0 && documents.slice(0, 3).map(doc => (
                    <div
                      key={doc.id}
                      style={{
                        padding: '0.75rem 0.9rem',
                        borderRadius: 10,
                        background: 'rgba(15,23,42,0.75)',
                        border: '1px solid rgba(148,163,184,0.16)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '0.6rem',
                        flexWrap: 'wrap',
                      }}
                    >
                      <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{doc.title}</strong>
                      <a href={doc.url} target="_blank" rel="noopener noreferrer" className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                        <Download size={13} /> Open
                      </a>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Quick Company Contact Bar */}
            <section className="card" style={{ padding: '1.1rem 1.35rem', borderRadius: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
              <div>
                <strong style={{ color: '#fff', fontSize: '0.96rem', display: 'block' }}>Need help from {org.displayName}?</strong>
                <span style={{ fontSize: '0.82rem', color: '#94a3b8' }}>Reach our team anytime by phone, email, or a direct message.</span>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                {org.supportPhone && (
                  <a href={`tel:${org.supportPhone}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                    <Phone size={13} /> Call
                  </a>
                )}
                {org.supportEmail && (
                  <a href={`mailto:${org.supportEmail}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                    <Mail size={13} /> Email
                  </a>
                )}
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setActiveSection('contact')}>
                  <MessageSquare size={13} /> Send a Message
                </button>
              </div>
            </section>
          </div>
        )}

        {/* SECTION: Customer Activity Timeline */}
        {activeSection === 'activity' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Activity Timeline</h2>
            {activityTimeline.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                Your recent activity with {org.displayName} — updates, acknowledgements, shared documents, and requests — will appear here.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                {activityTimeline.map(act => (
                  <div
                    key={act.id}
                    style={{
                      padding: '0.8rem 1rem',
                      borderRadius: 10,
                      background: 'rgba(15,23,42,0.85)',
                      border: '1px solid rgba(148,163,184,0.16)',
                      borderLeft: `3px solid ${brandColor}`,
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '0.6rem',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <strong style={{ color: '#f8fafc', fontSize: '0.88rem' }}>{act.title}</strong>
                      <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{String(act.activityType || '').replace(/_/g, ' ')}</span>
                    </div>
                    <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                      {act.occurredAt ? new Date(act.occurredAt).toLocaleString() : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* SECTION: My Projects */}
        {activeSection === 'projects' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>My Projects</h2>
              {selectedProjectId && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedProjectId(null)}>
                  ← Back to All Projects
                </button>
              )}
            </div>
            {projects.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                No projects have been shared with you yet.
              </p>
            ) : selectedProjectId ? (
              (() => {
                const pr = projects.find(p => p.id === selectedProjectId) || projects[0];
                const linkedDocs = privateDocuments.filter(
                  d => d.projectId && (d.projectId === pr.id || d.projectId === pr.catalogProjectId)
                );
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem', padding: '1.1rem', borderRadius: 12, background: 'rgba(15,23,42,0.88)', border: `1px solid ${brandColor}44` }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem' }}>
                      <div>
                        <h3 style={{ margin: 0, fontSize: '1.12rem', color: '#fff' }}>{pr.title}</h3>
                        <div style={{ fontSize: '0.82rem', color: '#94a3b8', marginTop: 4 }}>
                          {[pr.location, pr.city].filter(Boolean).join(', ') || org.displayName}
                          {pr.category ? ` · ${pr.category}` : ''}
                        </div>
                      </div>
                      <span style={{ fontSize: '0.75rem', fontWeight: 700, padding: '0.2rem 0.65rem', borderRadius: 999, background: 'rgba(52,211,153,0.16)', color: '#34d399' }}>
                        {String(pr.status || 'IN_PROGRESS').replace(/_/g, ' ')}
                      </span>
                    </div>

                    {typeof pr.progressPercent === 'number' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: '#cbd5e1' }}>
                          <span>Project Progress</span>
                          <strong>{pr.progressPercent}%</strong>
                        </div>
                        <div style={{ height: 8, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
                          <div style={{ width: `${Math.max(0, Math.min(100, pr.progressPercent))}%`, height: '100%', background: brandColor, borderRadius: 999 }} />
                        </div>
                      </div>
                    )}

                    {(pr.startDate || pr.expectedCompletionDate) && (
                      <div style={{ display: 'flex', gap: '1.1rem', flexWrap: 'wrap', fontSize: '0.8rem', color: '#cbd5e1' }}>
                        {pr.startDate && <span>Start Date: <strong>{pr.startDate}</strong></span>}
                        {pr.expectedCompletionDate && <span>Expected Completion: <strong>{pr.expectedCompletionDate}</strong></span>}
                      </div>
                    )}

                    {pr.description && <p style={{ margin: 0, fontSize: '0.86rem', color: '#e2e8f0', lineHeight: 1.55 }}>{pr.description}</p>}
                    {pr.customerNotes && (
                      <div style={{ padding: '0.75rem 0.9rem', borderRadius: 10, background: `${brandColor}14`, border: `1px solid ${brandColor}33`, fontSize: '0.83rem', color: '#e2e8f0' }}>
                        <strong style={{ display: 'block', color: brandColor, marginBottom: 4 }}>Latest Progress Note</strong>
                        {pr.customerNotes}
                      </div>
                    )}

                    {Array.isArray(pr.milestones) && pr.milestones.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                        <strong style={{ fontSize: '0.86rem', color: '#fff' }}>Milestones</strong>
                        {pr.milestones.map((m: any) => (
                          <div key={m.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.55rem 0.75rem', borderRadius: 8, background: 'rgba(2,6,23,0.55)', border: '1px solid rgba(148,163,184,0.16)', fontSize: '0.82rem' }}>
                            <div>
                              <span style={{ color: '#fff', fontWeight: 600 }}>{m.title}</span>
                              {m.targetDate && <span style={{ marginLeft: 8, color: '#94a3b8', fontSize: '0.74rem' }}>Target: {m.targetDate}</span>}
                            </div>
                            <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.12rem 0.5rem', borderRadius: 999, background: m.status === 'COMPLETED' ? 'rgba(16,185,129,0.18)' : 'rgba(56,189,248,0.16)', color: m.status === 'COMPLETED' ? '#6ee7b7' : '#7dd3fc' }}>
                              {String(m.status).replace(/_/g, ' ')}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {Array.isArray(pr.media) && pr.media.length > 0 && (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.65rem' }}>
                        {pr.media.map((med: any) => (
                          <a key={med.id} href={med.url} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none', borderRadius: 10, overflow: 'hidden', border: '1px solid rgba(148,163,184,0.2)', background: '#020617' }}>
                            {med.kind === 'IMAGE' && <img src={med.url} alt={med.title} loading="lazy" decoding="async" style={{ width: '100%', height: 130, objectFit: 'cover', display: 'block' }} />}
                            <div style={{ padding: '0.45rem 0.65rem', fontSize: '0.76rem', color: '#e2e8f0' }}>{med.title}</div>
                          </a>
                        ))}
                      </div>
                    )}

                    {linkedDocs.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                        <strong style={{ fontSize: '0.86rem', color: '#fff' }}>Project Documents</strong>
                        {linkedDocs.map(doc => (
                          <div key={doc.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '0.55rem 0.75rem', borderRadius: 8, background: 'rgba(2,6,23,0.55)' }}>
                            <span style={{ fontSize: '0.82rem', color: '#e2e8f0' }}>{doc.title}</span>
                            {doc.canDownload && (
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCustomerPrivateDocumentAction(doc, 'download')}>
                                <Download size={12} /> Download
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.85rem' }}>
                {projects.map(pr => (
                  <div
                    key={pr.id}
                    style={{
                      padding: '1rem',
                      borderRadius: 12,
                      background: 'rgba(15,23,42,0.85)',
                      border: '1px solid rgba(148,163,184,0.18)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.45rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                      <strong style={{ color: '#fff', fontSize: '1rem' }}>{pr.title}</strong>
                      <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.15rem 0.5rem', borderRadius: 999, background: 'rgba(52,211,153,0.14)', color: '#34d399', whiteSpace: 'nowrap' }}>
                        {String(pr.status || 'Active').replace(/_/g, ' ')}
                      </span>
                    </div>
                    <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                      {[pr.location, pr.city].filter(Boolean).join(', ') || org.displayName}
                    </div>
                    {pr.description && (
                      <p style={{ margin: 0, fontSize: '0.81rem', color: '#cbd5e1', lineHeight: 1.45 }}>
                        {String(pr.description).slice(0, 140)}
                        {String(pr.description).length > 140 ? '…' : ''}
                      </p>
                    )}
                    {typeof pr.progressPercent === 'number' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div style={{ fontSize: '0.73rem', color: '#94a3b8' }}>Progress: {pr.progressPercent}%</div>
                        <div style={{ height: 6, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
                          <div style={{ width: `${Math.max(0, Math.min(100, pr.progressPercent))}%`, height: '100%', background: brandColor }} />
                        </div>
                      </div>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ alignSelf: 'flex-start', marginTop: 4 }}
                      onClick={() => setSelectedProjectId(pr.id)}
                    >
                      View Project Details
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* SECTION: My Bookings and Purchases */}
        {activeSection === 'bookings' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>My Bookings &amp; Purchases</h2>
            {bookings.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                No bookings or purchases are available yet.
              </p>
            ) : (
              bookings.map(pb => (
                <div
                  key={pb.id}
                  style={{
                    padding: '1.05rem 1.15rem',
                    borderRadius: 12,
                    background: 'rgba(15,23,42,0.85)',
                    border: '1px solid rgba(148,163,184,0.18)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.5rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.6rem' }}>
                    <div>
                      <strong style={{ color: '#fff', fontSize: '0.98rem' }}>
                        {pb.projectOrGroupName} {pb.referenceLabel ? `· ${pb.referenceLabel}` : ''}
                      </strong>
                      <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: 3 }}>
                        {pb.purchaseReference ? `Ref: ${pb.purchaseReference} · ` : ''}
                        {pb.purchaseDate ? `Date: ${pb.purchaseDate}` : 'Date to be confirmed'}
                        {pb.category ? ` · ${pb.category}` : ''}
                        {pb.registrationStatus ? ` · Registration: ${pb.registrationStatus}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '0.73rem', fontWeight: 700, padding: '0.18rem 0.6rem', borderRadius: 999, background: 'rgba(52,211,153,0.16)', color: '#34d399' }}>
                        {String(pb.status || 'RECORDED').replace(/_/g, ' ')}
                      </span>
                      {pb.paymentStatus && (
                        <span style={{ fontSize: '0.73rem', fontWeight: 700, padding: '0.18rem 0.6rem', borderRadius: 999, background: `${brandColor}22`, color: brandColor }}>
                          Payment: {String(pb.paymentStatus).replace(/_/g, ' ')}
                        </span>
                      )}
                    </div>
                  </div>
                  {pb.showAmountToCustomer === true && pb.amount !== null && pb.amount !== undefined && (
                    <div style={{ fontSize: '0.84rem', color: '#e2e8f0' }}>
                      Authorized Amount: <strong>{pb.currency || 'INR'} {Number(pb.amount).toLocaleString()}</strong>
                    </div>
                  )}
                  {pb.customerNotes && (
                    <div style={{ fontSize: '0.82rem', color: '#cbd5e1', lineHeight: 1.5, padding: '0.55rem 0.75rem', borderRadius: 8, background: 'rgba(2,6,23,0.5)' }}>
                      {pb.customerNotes}
                    </div>
                  )}
                  {Array.isArray(pb.paymentMilestones) && pb.paymentMilestones.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ fontSize: '0.76rem', fontWeight: 700, color: '#94a3b8' }}>Payment Milestones</div>
                      {pb.paymentMilestones.map((pm: any) => (
                        <div key={pm.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: '#cbd5e1' }}>
                          <span>{pm.label}{pm.dueDate ? ` (Due ${pm.dueDate})` : ''}</span>
                          <span style={{ color: pm.status === 'PAID' ? '#6ee7b7' : '#fde68a', fontWeight: 600 }}>
                            {pm.status}{pb.showAmountToCustomer && pm.amount != null ? ` · ${pb.currency || 'INR'} ${Number(pm.amount).toLocaleString()}` : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </section>
        )}

        {/* SECTION: My Documents */}
        {activeSection === 'documents' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>My Documents</h2>
              <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Private documents shared by {org.displayName}</span>
            </div>

            {docNotice && (
              <div role="status" style={{ padding: '0.55rem 0.8rem', borderRadius: 10, background: 'rgba(56,189,248,0.12)', border: '1px solid rgba(56,189,248,0.32)', color: '#bae6fd', fontSize: '0.8rem' }}>
                {docNotice}
              </div>
            )}

            {docCategoriesPresent.length > 1 && (
              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                {['ALL', ...docCategoriesPresent].map(cat => (
                  <button
                    key={cat}
                    type="button"
                    className={docCategoryFilter === cat ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                    onClick={() => setDocCategoryFilter(cat)}
                  >
                    {cat === 'ALL' ? 'All Categories' : cat.replace(/_/g, ' ')}
                  </button>
                ))}
              </div>
            )}

            {totalDocumentsCount === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                Your company has not shared any documents yet.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
                {filteredPrivateDocs.map(doc => (
                  <div
                    key={doc.id}
                    style={{
                      padding: '0.95rem 1.1rem',
                      borderRadius: 12,
                      background: 'rgba(15,23,42,0.88)',
                      border: doc.isNew ? `1px solid ${brandColor}66` : '1px solid rgba(148,163,184,0.18)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '0.7rem',
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ color: '#fff', fontSize: '0.95rem' }}>{doc.title}</strong>
                        <span style={{ fontSize: '0.68rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(56,189,248,0.14)', color: '#7dd3fc' }}>
                          {String(doc.category || 'OTHER').replace(/_/g, ' ')}
                        </span>
                        {doc.isNew && (
                          <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: 999, background: `${brandColor}28`, color: brandColor }}>
                            NEW
                          </span>
                        )}
                        {doc.isUpdated && (
                          <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(16,185,129,0.16)', color: '#6ee7b7' }}>
                            UPDATED v{doc.versionNumber}
                          </span>
                        )}
                        {doc.effectiveStatus === 'EXPIRED' && (
                          <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(245,158,11,0.18)', color: '#fde68a' }}>
                            EXPIRED
                          </span>
                        )}
                        {doc.effectiveStatus === 'REVOKED' && (
                          <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(239,68,68,0.18)', color: '#fca5a5' }}>
                            REVOKED
                          </span>
                        )}
                      </div>
                      {doc.description && <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: 4 }}>{doc.description}</div>}
                      <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: 4 }}>
                        {doc.originalFilename} · {Math.max(1, Math.round((doc.fileSizeBytes || 0) / 1024))} KB
                        {doc.uploadedAt ? ` · Shared ${new Date(doc.uploadedAt).toLocaleDateString()}` : ''}
                        {doc.expiresAt ? ` · Expires ${new Date(doc.expiresAt).toLocaleDateString()}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                      {doc.canDownload ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={docBusyId === doc.id}
                            onClick={() => void handleCustomerPrivateDocumentAction(doc, 'view')}
                          >
                            Open
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={docBusyId === doc.id}
                            onClick={() => void handleCustomerPrivateDocumentAction(doc, 'download')}
                          >
                            <Download size={13} /> {docBusyId === doc.id ? 'Preparing…' : 'Download'}
                          </button>
                        </>
                      ) : (
                        <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                          {doc.effectiveStatus === 'REVOKED' ? 'Access removed by company' : 'Document expired'}
                        </span>
                      )}
                    </div>
                  </div>
                ))}

                {documents.map(doc => (
                  <div
                    key={doc.id}
                    style={{
                      padding: '0.95rem 1.1rem',
                      borderRadius: 12,
                      background: 'rgba(15,23,42,0.85)',
                      border: '1px solid rgba(148,163,184,0.18)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '0.6rem',
                    }}
                  >
                    <div>
                      <strong style={{ color: '#fff', fontSize: '0.94rem' }}>{doc.title}</strong>
                      <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: 2 }}>
                        {doc.projectOrGroupName || org.displayName}
                        {doc.publishedAt ? ` · Shared ${new Date(doc.publishedAt).toLocaleDateString()}` : ''}
                      </div>
                    </div>
                    <a
                      href={doc.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-secondary btn-sm"
                      style={{ textDecoration: 'none' }}
                    >
                      <Download size={13} /> Open Document
                    </a>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* SECTION: Contact the Company */}
        {activeSection === 'contact' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Contact {org.displayName}</h2>
            <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap' }}>
              {org.supportPhone && (
                <a href={`tel:${org.supportPhone}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                  <Phone size={13} /> Call {org.supportPhone}
                </a>
              )}
              {org.supportEmail && (
                <a href={`mailto:${org.supportEmail}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                  <Mail size={13} /> {org.supportEmail}
                </a>
              )}
              {org.websiteUrl && (
                <a href={org.websiteUrl} target="_blank" rel="noopener noreferrer" className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                  <Globe size={13} /> Visit Website
                </a>
              )}
            </div>

            <form onSubmit={handleSubmitCustomerRequest} style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', maxWidth: 560 }}>
              <strong style={{ color: '#e2e8f0', fontSize: '0.9rem' }}>Send a Request or Question</strong>
              <input
                type="text"
                placeholder="Topic (e.g., Site visit, booking query, document request)"
                value={reqSubject}
                onChange={e => setReqSubject(e.target.value)}
              />
              <textarea
                rows={4}
                required
                placeholder="Write your message here…"
                value={reqMessage}
                onChange={e => setReqMessage(e.target.value)}
                style={{ width: '100%', padding: '0.65rem', borderRadius: 8, background: '#0f172a', color: '#fff', border: '1px solid rgba(148,163,184,0.28)' }}
              />
              <div>
                <button type="submit" className="btn btn-primary btn-sm" disabled={reqSubmitting}>
                  <Send size={13} /> {reqSubmitting ? 'Sending…' : 'Send to Team'}
                </button>
              </div>
              {reqFeedback && (
                <div style={{ fontSize: '0.84rem', color: '#6ee7b7', padding: '0.55rem 0.75rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)' }}>
                  {reqFeedback}
                </div>
              )}
            </form>
          </section>
        )}

        {/* SECTION: Notifications Center + Preferences */}
        {activeSection === 'notifications' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                  <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Notifications</h2>
                  {unreadCount > 0 && (
                    <span
                      style={{
                        padding: '0.12rem 0.55rem',
                        borderRadius: 999,
                        background: 'rgba(239,68,68,0.18)',
                        color: '#fca5a5',
                        fontSize: '0.74rem',
                        fontWeight: 700,
                      }}
                    >
                      {unreadCount} unread
                    </span>
                  )}
                  <span
                    style={{
                      fontSize: '0.72rem',
                      color: wsConnected ? '#34d399' : '#94a3b8',
                    }}
                    title={wsConnected ? 'Live updates connected' : 'Syncing automatically'}
                  >
                    ● {wsConnected ? 'Live' : 'Syncing'}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={notifLoading}
                    onClick={() => void refreshNotificationState()}
                  >
                    <RefreshCw size={13} /> {notifLoading ? 'Refreshing…' : 'Refresh'}
                  </button>
                  {unreadCount > 0 && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={markingAllRead}
                      onClick={() => void handleMarkAllNotificationsRead()}
                    >
                      <CheckCheck size={13} /> {markingAllRead ? 'Marking…' : 'Mark all as read'}
                    </button>
                  )}
                </div>
              </div>

              {notifError && (
                <div
                  role="alert"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.75rem',
                    flexWrap: 'wrap',
                    padding: '0.75rem 0.9rem',
                    borderRadius: 10,
                    background: 'rgba(239,68,68,0.12)',
                    border: '1px solid rgba(248,113,113,0.35)',
                    color: '#fecaca',
                    fontSize: '0.84rem',
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                    <AlertCircle size={15} /> {notifError}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void refreshNotificationState()}
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Smart Category, Priority & Digest Filter Controls */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem' }}>
                  {(
                    [
                      { key: 'ALL', label: 'All' },
                      { key: 'PROJECT', label: 'Projects' },
                      { key: 'BOOKING', label: 'Bookings' },
                      { key: 'DOCUMENT', label: 'Documents' },
                      { key: 'UPDATE', label: 'Updates' },
                    ] as const
                  ).map(tab => {
                    const active = notifCategoryFilter === tab.key && !notifUnreadOnly;
                    return (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => {
                          setNotifUnreadOnly(false);
                          setNotifCategoryFilter(tab.key);
                        }}
                        style={{
                          padding: '0.28rem 0.65rem',
                          borderRadius: 999,
                          fontSize: '0.74rem',
                          fontWeight: 600,
                          cursor: 'pointer',
                          border: active ? `1px solid ${brandColor}` : '1px solid rgba(148,163,184,0.22)',
                          background: active ? `${brandColor}24` : 'rgba(15,23,42,0.7)',
                          color: active ? '#fff' : '#cbd5e1',
                        }}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setNotifUnreadOnly(v => !v)}
                    style={{
                      padding: '0.28rem 0.65rem',
                      borderRadius: 999,
                      fontSize: '0.74rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: notifUnreadOnly ? '1px solid #f87171' : '1px solid rgba(148,163,184,0.22)',
                      background: notifUnreadOnly ? 'rgba(239,68,68,0.18)' : 'rgba(15,23,42,0.7)',
                      color: notifUnreadOnly ? '#fecaca' : '#cbd5e1',
                    }}
                  >
                    Unread ({unreadCount})
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <select
                    aria-label="Filter notifications by priority"
                    value={notifPriorityFilter}
                    onChange={e => setNotifPriorityFilter(e.target.value as 'ALL' | SmartNotificationPriority)}
                    style={{
                      padding: '0.28rem 0.55rem',
                      borderRadius: 8,
                      fontSize: '0.74rem',
                      background: '#0f172a',
                      color: '#e2e8f0',
                      border: '1px solid rgba(148,163,184,0.25)',
                    }}
                  >
                    <option value="ALL">All Priorities</option>
                    <option value="CRITICAL">Critical</option>
                    <option value="IMPORTANT">Important</option>
                    <option value="INFORMATIONAL">Informational</option>
                    <option value="OPTIONAL">Optional</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => setNotifDigestEnabled(v => !v)}
                    style={{
                      padding: '0.28rem 0.6rem',
                      borderRadius: 8,
                      fontSize: '0.73rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      border: notifDigestEnabled ? '1px solid rgba(56,189,248,0.45)' : '1px solid rgba(148,163,184,0.22)',
                      background: notifDigestEnabled ? 'rgba(56,189,248,0.14)' : 'rgba(15,23,42,0.7)',
                      color: notifDigestEnabled ? '#7dd3fc' : '#94a3b8',
                    }}
                    title="Group multiple informational updates into expandable summaries without delaying Critical or Important alerts"
                  >
                    Smart Digest: {notifDigestEnabled ? 'On' : 'Off'}
                  </button>
                </div>
              </div>

              {groupedNotificationSections.length === 0 && !notifLoading && !notifError ? (
                <p style={{ margin: 0, fontSize: '0.86rem', color: '#94a3b8' }}>
                  {notifications.length === 0
                    ? `You are all caught up. Important updates, booking changes, and messages from ${org.displayName} will appear here.`
                    : 'No notifications match the selected filters.'}
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
                  {groupedNotificationSections.map(section => (
                    <div key={section.bucket} style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                      <div
                        style={{
                          fontSize: '0.72rem',
                          fontWeight: 700,
                          letterSpacing: '0.08em',
                          textTransform: 'uppercase',
                          color: '#94a3b8',
                          paddingBottom: '0.15rem',
                          borderBottom: '1px solid rgba(148,163,184,0.12)',
                        }}
                      >
                        {section.label}
                      </div>

                      {section.entries.map(entry => {
                        if (entry.kind === 'DIGEST') {
                          const isExpanded = Boolean(expandedDigests[entry.digestKey]);
                          return (
                            <div
                              key={entry.digestKey}
                              style={{
                                borderRadius: 10,
                                background: 'rgba(56,189,248,0.07)',
                                border: '1px solid rgba(56,189,248,0.28)',
                                padding: '0.8rem 0.95rem',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '0.6rem',
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                                <div>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                                    <span
                                      style={{
                                        fontSize: '0.66rem',
                                        fontWeight: 700,
                                        padding: '0.12rem 0.45rem',
                                        borderRadius: 999,
                                        background: 'rgba(56,189,248,0.18)',
                                        color: '#7dd3fc',
                                      }}
                                    >
                                      SMART DIGEST · {entry.count}
                                    </span>
                                    {entry.unreadCount > 0 && (
                                      <span style={{ fontSize: '0.7rem', color: '#fde68a', fontWeight: 600 }}>
                                        {entry.unreadCount} unread
                                      </span>
                                    )}
                                  </div>
                                  <strong style={{ display: 'block', color: '#fff', fontSize: '0.9rem', marginTop: 3 }}>
                                    {entry.summaryTitle}
                                  </strong>
                                  <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2 }}>
                                    {entry.summaryBody}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() =>
                                    setExpandedDigests(prev => ({ ...prev, [entry.digestKey]: !prev[entry.digestKey] }))
                                  }
                                >
                                  {isExpanded ? 'Collapse' : `View All (${entry.count})`}
                                </button>
                              </div>

                              {isExpanded && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', paddingTop: '0.35rem', borderTop: '1px solid rgba(148,163,184,0.16)' }}>
                                  {entry.items.map(subNotif => (
                                    <div
                                      key={subNotif.id}
                                      style={{
                                        padding: '0.65rem 0.75rem',
                                        borderRadius: 8,
                                        background: subNotif.isRead ? 'rgba(15,23,42,0.5)' : 'rgba(56,189,248,0.09)',
                                        border: '1px solid rgba(148,163,184,0.14)',
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                        alignItems: 'flex-start',
                                        gap: '0.6rem',
                                      }}
                                    >
                                      <button
                                        type="button"
                                        onClick={() => handleNotificationClick(subNotif)}
                                        style={{ flex: 1, textAlign: 'left', background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit' }}
                                      >
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                                          {!subNotif.isRead && (
                                            <span style={{ width: 7, height: 7, borderRadius: 999, background: brandColor, display: 'inline-block' }} />
                                          )}
                                          <strong style={{ color: '#fff', fontSize: '0.84rem' }}>{subNotif.title}</strong>
                                          <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                                            {subNotif.createdAt ? new Date(subNotif.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
                                          </span>
                                        </div>
                                        <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: '#cbd5e1', lineHeight: 1.45 }}>
                                          {subNotif.body}
                                        </p>
                                      </button>
                                      {!subNotif.isRead && (
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-sm"
                                          disabled={markingNotifId === subNotif.id}
                                          onClick={() => void handleMarkNotificationRead(subNotif.id)}
                                          style={{ flexShrink: 0 }}
                                        >
                                          {markingNotifId === subNotif.id ? '…' : 'Mark read'}
                                        </button>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        }

                        const { item: notif, meta } = entry;
                        const prioStyles =
                          meta.smartPriority === 'CRITICAL'
                            ? { bg: 'rgba(239,68,68,0.18)', color: '#fca5a5', border: 'rgba(248,113,113,0.4)' }
                            : meta.smartPriority === 'IMPORTANT'
                              ? { bg: 'rgba(245,158,11,0.16)', color: '#fde68a', border: 'rgba(251,191,36,0.38)' }
                              : meta.smartPriority === 'OPTIONAL'
                                ? { bg: 'rgba(148,163,184,0.16)', color: '#cbd5e1', border: 'rgba(148,163,184,0.28)' }
                                : { bg: 'rgba(56,189,248,0.15)', color: '#7dd3fc', border: 'rgba(56,189,248,0.32)' };

                        return (
                          <article
                            key={notif.id}
                            style={{
                              padding: '0.85rem 0.95rem',
                              borderRadius: 10,
                              background: notif.isRead ? 'rgba(15,23,42,0.55)' : 'rgba(56,189,248,0.09)',
                              border: notif.isRead
                                ? '1px solid rgba(148,163,184,0.14)'
                                : `1px solid ${meta.smartPriority === 'CRITICAL' ? 'rgba(248,113,113,0.55)' : `${brandColor}55`}`,
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '0.45rem',
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.75rem', flexWrap: 'wrap' }}>
                              <div style={{ flex: 1, minWidth: 200 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', marginBottom: 4 }}>
                                  {!notif.isRead && (
                                    <span
                                      style={{
                                        width: 8,
                                        height: 8,
                                        borderRadius: 999,
                                        background: meta.smartPriority === 'CRITICAL' ? '#ef4444' : brandColor,
                                        display: 'inline-block',
                                      }}
                                      aria-label="Unread"
                                    />
                                  )}
                                  <span
                                    style={{
                                      fontSize: '0.66rem',
                                      fontWeight: 700,
                                      padding: '0.1rem 0.45rem',
                                      borderRadius: 999,
                                      background: prioStyles.bg,
                                      color: prioStyles.color,
                                      border: `1px solid ${prioStyles.border}`,
                                    }}
                                  >
                                    {meta.smartPriority}
                                  </span>
                                  {meta.mandatory && (
                                    <span style={{ fontSize: '0.65rem', fontWeight: 700, color: '#fca5a5' }}>
                                      Mandatory
                                    </span>
                                  )}
                                  <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>
                                    {org.displayName} · {notif.createdAt ? new Date(notif.createdAt).toLocaleString() : ''}
                                  </span>
                                </div>
                                <strong style={{ display: 'block', color: '#fff', fontSize: '0.92rem' }}>{notif.title}</strong>
                                <p style={{ margin: '0.2rem 0 0', fontSize: '0.84rem', color: '#cbd5e1', lineHeight: 1.5 }}>{notif.body}</p>
                                <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 4 }}>{meta.whyItMatters}</div>
                              </div>
                              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  onClick={() => handleNotificationClick(notif)}
                                >
                                  {meta.actionLabel}
                                </button>
                                {!notif.isRead && (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    disabled={markingNotifId === notif.id}
                                    onClick={() => void handleMarkNotificationRead(notif.id)}
                                  >
                                    <CheckCircle2 size={13} /> {markingNotifId === notif.id ? '…' : 'Mark read'}
                                  </button>
                                )}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}

              {notifHasMore && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '0.25rem' }}>
                  <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                    Showing {notifications.length} of {notifTotal}
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={notifLoadingMore}
                    onClick={() => void handleLoadMoreNotifications()}
                  >
                    {notifLoadingMore ? 'Loading…' : 'Load older notifications'}
                  </button>
                </div>
              )}
            </section>

            <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Notification Preferences</h2>
              <p style={{ margin: 0, fontSize: '0.85rem', color: '#94a3b8' }}>
                Choose which updates you would like to receive from {org.displayName}. Browser notifications are managed separately from WhatsApp or SMS preferences.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                {[
                  { key: 'projectUpdates', label: 'Project updates & milestones' },
                  { key: 'bookingUpdates', label: 'Booking & purchase updates' },
                  { key: 'documentUpdates', label: 'Shared documents & approvals' },
                  { key: 'appointmentReminders', label: 'Appointment reminders' },
                  { key: 'companyUpdates', label: 'Important company updates' },
                  { key: 'announcements', label: 'Optional announcements & offers' },
                ].map(cat => {
                  const checked = Boolean(prefs?.categoryPreferences?.[cat.key] ?? true);
                  return (
                    <label
                      key={cat.key}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '0.75rem 0.9rem',
                        borderRadius: 10,
                        background: 'rgba(15,23,42,0.85)',
                        border: '1px solid rgba(148,163,184,0.16)',
                        cursor: 'pointer',
                      }}
                    >
                      <span style={{ color: '#e2e8f0', fontSize: '0.88rem' }}>{cat.label}</span>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={savingPrefs}
                        onChange={e => void handleToggleCategory(cat.key, e.target.checked)}
                      />
                    </label>
                  );
                })}
              </div>

              {/* Quiet Hours & Mandatory Protection Policy */}
              <div
                style={{
                  marginTop: '0.35rem',
                  padding: '0.85rem 0.95rem',
                  borderRadius: 10,
                  background: 'rgba(15,23,42,0.85)',
                  border: '1px solid rgba(148,163,184,0.16)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.6rem',
                }}
              >
                <div>
                  <strong style={{ color: '#fff', fontSize: '0.86rem' }}>Quiet Hours (Optional)</strong>
                  <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: 2 }}>
                    Pause non-critical browser push alerts during quiet hours (e.g. 22:00 to 08:00). Notifications remain safely saved in-app.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    type="time"
                    aria-label="Quiet hours start"
                    value={quietStartDraft}
                    onChange={e => setQuietStartDraft(e.target.value)}
                    style={{ padding: '0.35rem 0.55rem', borderRadius: 8, background: '#020617', color: '#fff', border: '1px solid rgba(148,163,184,0.28)' }}
                  />
                  <span style={{ color: '#94a3b8', fontSize: '0.8rem' }}>to</span>
                  <input
                    type="time"
                    aria-label="Quiet hours end"
                    value={quietEndDraft}
                    onChange={e => setQuietEndDraft(e.target.value)}
                    style={{ padding: '0.35rem 0.55rem', borderRadius: 8, background: '#020617', color: '#fff', border: '1px solid rgba(148,163,184,0.28)' }}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={savingPrefs}
                    onClick={() => void handleSaveQuietHours(false)}
                  >
                    Save Quiet Hours
                  </button>
                  {(prefs?.quietHoursStart || prefs?.quietHoursEnd) && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={savingPrefs}
                      onClick={() => void handleSaveQuietHours(true)}
                    >
                      Clear
                    </button>
                  )}
                </div>
                {quietHoursFeedback && (
                  <div style={{ fontSize: '0.76rem', color: '#6ee7b7' }}>{quietHoursFeedback}</div>
                )}
                <div style={{ fontSize: '0.74rem', color: '#94a3b8', borderTop: '1px solid rgba(148,163,184,0.14)', paddingTop: '0.45rem' }}>
                  <strong style={{ color: '#cbd5e1' }}>Mandatory protection:</strong> Critical account security and urgent payment or booking cancellation alerts are always delivered and cannot be silenced by optional category toggles.
                </div>
              </div>
            </section>
          </div>
        )}

        {/* SECTION: Personal Space Settings */}
        {activeSection === 'settings' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Personal Space Settings</h2>

            {/* My Personal QR Code */}
            {spaceTarget && (
              <CustomerPersonalQrCard spaceTarget={spaceTarget} brandColor={brandColor} />
            )}

            {/* Always-accessible Device Notification Control + 12-State Honest Diagnostics */}
            <div
              style={{
                padding: '0.95rem 1.05rem',
                borderRadius: 12,
                background: 'rgba(15,23,42,0.85)',
                border: pushActive ? '1px solid rgba(52,211,153,0.3)' : '1px solid rgba(56,189,248,0.24)',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.65rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <div>
                  <strong style={{ color: '#fff', fontSize: '0.92rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                    <Bell size={14} color={pushActive ? '#34d399' : '#38bdf8'} aria-hidden="true" />
                    Browser Notifications ({currentDeviceLabel})
                  </strong>
                  <div style={{ fontSize: '0.79rem', color: '#94a3b8', marginTop: 2 }}>
                    {twelveStateDiag.detail}
                  </div>
                  <div style={{ fontSize: '0.73rem', color: '#64748b', marginTop: 2 }}>
                    Your in-app notification inbox is available even when browser notifications are disabled.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {pushActive ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={pushWorking}
                        onClick={() => void handleEnableBrowserPush()}
                      >
                        <RefreshCw size={13} aria-hidden="true" /> Re-register This Device
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={pushWorking}
                        onClick={() => void handleDisableBrowserPush()}
                      >
                        <BellOff size={13} aria-hidden="true" /> {pushWorking ? 'Updating…' : 'Disable on This Device'}
                      </button>
                    </>
                  ) : browserPermission === 'denied' ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleRecheckBrowserPermission()}
                    >
                      <RefreshCw size={13} aria-hidden="true" /> Check Permission
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={pushWorking || !browserSupported || !pushTransportReady || iosPushGuidance.requiresHomeScreenInstall}
                      onClick={() => void handleEnableBrowserPush()}
                    >
                      <Bell size={13} aria-hidden="true" />{' '}
                      {pushWorking
                        ? enableButtonBusyLabel
                        : browserPermission === 'granted'
                          ? 'Re-register This Device'
                          : pushSyncFailed
                            ? 'Retry Enable'
                            : 'Enable Notifications'}
                    </button>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <span
                  style={{
                    fontSize: '0.74rem',
                    fontWeight: 600,
                    padding: '0.18rem 0.6rem',
                    borderRadius: 999,
                    background: pushActive
                      ? 'rgba(16,185,129,0.16)'
                      : browserPermission === 'denied' || pushSyncFailed
                        ? 'rgba(245,158,11,0.16)'
                        : 'rgba(56,189,248,0.14)',
                    color: pushActive
                      ? '#6ee7b7'
                      : browserPermission === 'denied' || pushSyncFailed
                        ? '#fde68a'
                        : '#7dd3fc',
                    border: '1px solid rgba(148,163,184,0.28)',
                  }}
                >
                  {friendlyPushStatusLabel}
                </span>
              </div>

              {browserPermission === 'denied' && (
                <div style={{ fontSize: '0.79rem', color: '#fde68a', lineHeight: 1.5 }}>
                  <strong>{browserRecoveryInfo.headline}:</strong>
                  <ol style={{ margin: '0.25rem 0 0', paddingLeft: '1.15rem', color: '#e2e8f0' }}>
                    {browserRecoveryInfo.steps.map(step => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                </div>
              )}

              {pushMessage && (
                <div
                  role={pushMessageTone === 'error' ? 'alert' : 'status'}
                  style={{
                    fontSize: '0.79rem',
                    color:
                      pushMessageTone === 'success'
                        ? '#6ee7b7'
                        : pushMessageTone === 'error'
                          ? '#fca5a5'
                          : pushMessageTone === 'warning'
                            ? '#fde68a'
                            : '#7dd3fc',
                  }}
                >
                  {pushMessage}
                </div>
              )}
              {pushDiag.deliveryNote && (
                <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>{pushDiag.deliveryNote}</div>
              )}
              {pushDiag.errorMessage && !pushMessage && (
                <div style={{ fontSize: '0.76rem', color: '#fde68a' }}>{pushDiag.errorMessage}</div>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.6rem', padding: '0.85rem', borderRadius: 10, background: 'rgba(15,23,42,0.85)' }}>
              <ShieldCheck size={18} color="#34d399" style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ fontSize: '0.85rem', color: '#cbd5e1', lineHeight: 1.55 }}>
                <strong style={{ color: '#fff', display: 'block', marginBottom: 4 }}>Private Personal Link</strong>
                Your link is unique to you and opens your personal space directly without a password. Please keep this link private. If you ever believe someone else has it, contact {org.displayName} so they can refresh your link right away.
              </div>
            </div>
            <div style={{ fontSize: '0.84rem', color: '#94a3b8' }}>
              Active notification devices connected to this space: <strong style={{ color: '#fff' }}>{activeDeviceCount}</strong>
              {pushDiagnostics && pushDiagnostics.invalidDeviceCount > 0 ? (
                <span style={{ marginLeft: 8, color: '#fde68a' }}>
                  ({pushDiagnostics.invalidDeviceCount} expired registration{pushDiagnostics.invalidDeviceCount === 1 ? '' : 's'} cleaned up)
                </span>
              ) : null}
            </div>
            {/* Install App Card inside Settings */}
            {org.customerAppEnabled !== false && (
              <div style={{ padding: '0.9rem 1rem', borderRadius: 12, background: 'rgba(15,23,42,0.85)', border: `1px solid ${brandColor}33`, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
                <div style={{ flex: '1 1 220px' }}>
                  <strong style={{ color: '#fff', fontSize: '0.9rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                    <Smartphone size={14} color={brandColor} />
                    {isStandalone ? `${org.displayName} App Installed` : `Install ${org.shortName || org.displayName} App`}
                  </strong>
                  <div style={{ fontSize: '0.79rem', color: '#94a3b8', marginTop: 2 }}>
                    {isStandalone
                      ? 'You are viewing your personal space in standalone app mode.'
                      : deferredInstallPrompt
                        ? `Add ${org.displayName} to your home screen for one-tap access without searching browser history.`
                        : iosPushGuidance.isIos
                          ? 'On iPhone/iPad Safari, tap Share → Add to Home Screen to install.'
                          : 'Use your browser menu → Install App or Add to Home Screen when supported by your browser.'}
                  </div>
                  {installFeedback && <div style={{ fontSize: '0.76rem', color: '#6ee7b7', marginTop: 4 }}>{installFeedback}</div>}
                </div>
                {deferredInstallPrompt && !isStandalone && (
                  <button type="button" className="btn btn-primary btn-sm" disabled={installBusy} onClick={() => void handleInstallApp()}>
                    <Smartphone size={13} /> {installBusy ? 'Opening…' : `Install ${org.shortName || org.displayName}`}
                  </button>
                )}
              </div>
            )}

            {/* Shared-Device Security: Sign Out of This Device Only */}
            <div style={{ padding: '0.9rem 1rem', borderRadius: 12, background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.26)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
              <div style={{ flex: '1 1 220px' }}>
                <strong style={{ color: '#fecaca', fontSize: '0.88rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                  <LogOut size={14} /> Shared-Device Privacy
                </strong>
                <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2 }}>
                  Sign out of this browser only (revokes this device&apos;s session and local push registration without affecting your other devices).
                </div>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={signingOutDevice}
                onClick={() => void handleSignOutThisDevice()}
                style={{ color: '#fca5a5', borderColor: 'rgba(239,68,68,0.35)' }}
              >
                <LogOut size={13} /> {signingOutDevice ? 'Signing out…' : 'Sign Out of This Device'}
              </button>
            </div>
          </section>
        )}

        {/* Subtle Footer Attribution */}
        <footer style={{ textAlign: 'center', paddingTop: '0.85rem', fontSize: '0.76rem', color: '#64748b' }}>
          <span>{org.displayName}</span>
          <span style={{ margin: '0 0.45rem' }}>·</span>
          <span>{org.attribution || 'Powered by VIYAAN AI'}</span>
        </footer>
      </div>

      {/* Mobile-First Thumb-Friendly Bottom Navigation Bar */}
      <nav
        aria-label="Mobile quick navigation"
        style={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          zIndex: 40,
          background: 'rgba(7,11,20,0.94)',
          backdropFilter: 'blur(12px)',
          borderTop: `1px solid ${brandColor}33`,
          display: 'grid',
          gridTemplateColumns: 'repeat(5, 1fr)',
          padding: '0.4rem 0.25rem env(safe-area-inset-bottom, 0.4rem)',
        }}
      >
        {[
          { id: 'updates' as SpaceSection, label: 'Home', icon: Sparkles, badge: unreadUpdateCount },
          { id: 'projects' as SpaceSection, label: 'Projects', icon: Building2, badge: 0 },
          { id: 'documents' as SpaceSection, label: 'Docs', icon: FileText, badge: 0 },
          { id: 'contact' as SpaceSection, label: 'Contact', icon: MessageSquare, badge: 0 },
          { id: 'settings' as SpaceSection, label: 'More', icon: Settings, badge: unreadCount },
        ].map(navItem => {
          const Icon = navItem.icon;
          const active = activeSection === navItem.id || (navItem.id === 'projects' && activeSection === 'bookings') || (navItem.id === 'settings' && (activeSection === 'notifications' || activeSection === 'activity'));
          return (
            <button
              key={navItem.id}
              type="button"
              onClick={() => setActiveSection(navItem.id)}
              style={{
                background: 'transparent',
                border: 'none',
                color: active ? brandColor : '#94a3b8',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.18rem',
                fontSize: '0.68rem',
                fontWeight: active ? 700 : 500,
                padding: '0.25rem 0',
                cursor: 'pointer',
                position: 'relative',
              }}
            >
              <Icon size={17} />
              <span>{navItem.label}</span>
              {navItem.badge > 0 && (
                <span
                  style={{
                    position: 'absolute',
                    top: 1,
                    right: '22%',
                    minWidth: 15,
                    height: 15,
                    padding: '0 4px',
                    borderRadius: 999,
                    background: '#ef4444',
                    color: '#fff',
                    fontSize: '0.62rem',
                    fontWeight: 700,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {navItem.badge > 99 ? '99+' : navItem.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>
    </div>
  );
};
