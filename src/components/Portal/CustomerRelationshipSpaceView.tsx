import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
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
  Mail,
  MessageSquare,
  Phone,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import {
  customerNotificationReducer,
  INITIAL_CUSTOMER_NOTIFICATION_STATE,
} from '../../utils/notificationState.ts';
import { resolveWebSocketUrl } from '../../utils/runtimeUrls.ts';
import {
  createPushOperationCoordinator,
  detectDeviceLabel,
  detectIosPushGuidanceState,
  ensureBrowserPushSubscription,
  getBrowserNotificationPermission,
  getCurrentBrowserPushSubscription,
  isWebPushSupported,
  reconcileBrowserPushSubscription,
  syncRotatedPushSubscription,
} from '../../utils/webPushClient.ts';

interface CustomerRelationshipSpaceViewProps {
  token: string;
  onOpenPortal: (orgSlug: string) => void;
  onReturnHome: () => void;
}

type SpaceSection = 'updates' | 'projects' | 'bookings' | 'documents' | 'contact' | 'notifications' | 'settings';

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

function resolveSafeSpaceNavigation(deepLink: string | null | undefined, eventType?: string): {
  section?: SpaceSection;
  sameOriginHref?: string;
} {
  const raw = String(deepLink || '').trim();
  const evt = String(eventType || '').toUpperCase();
  if (raw) {
    // Reject dangerous schemes and protocol-relative redirects
    if (/^(javascript|data|vbscript):/i.test(raw) || raw.startsWith('//')) {
      return {};
    }
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
      const parsed = new URL(raw, origin);
      if (parsed.origin !== origin) {
        return {};
      }
      const combined = `${parsed.pathname}${parsed.search}${parsed.hash}`.toLowerCase();
      if (combined.includes('booking') || combined.includes('purchase')) return { section: 'bookings' };
      if (combined.includes('document')) return { section: 'documents' };
      if (combined.includes('project') || combined.includes('property') || combined.includes('plot')) return { section: 'projects' };
      if (combined.includes('contact') || combined.includes('request')) return { section: 'contact' };
      if (combined.includes('setting')) return { section: 'settings' };
      if (combined.includes('update') || combined.includes('campaign')) return { section: 'updates' };
      if (
        typeof window !== 'undefined' &&
        (parsed.pathname.startsWith('/r/') || parsed.pathname.startsWith('/portal/')) &&
        parsed.pathname !== window.location.pathname
      ) {
        return { sameOriginHref: `${parsed.pathname}${parsed.search}${parsed.hash}` };
      }
    } catch {
      return {};
    }
  }
  if (evt.includes('BOOKING') || evt.includes('PURCHASE')) return { section: 'bookings' };
  if (evt.includes('DOCUMENT')) return { section: 'documents' };
  if (evt.includes('PROJECT')) return { section: 'projects' };
  return { section: 'updates' };
}

export const CustomerRelationshipSpaceView: React.FC<CustomerRelationshipSpaceViewProps> = ({
  token,
  onReturnHome,
}) => {
  const [overview, setOverview] = useState<any | null>(null);
  const [dashboard, setDashboard] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<SpaceSection>('updates');

  // Notifications & Browser Push state (never requests browser permission automatically on load)
  const [vapidPublicKey, setVapidPublicKey] = useState<string>('');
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
  const [notificationsLoaded, setNotificationsLoaded] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);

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
  // localStorage remembers only the previous endpoint for best-effort cleanup after closed-tab rotation;
  // it NEVER suppresses authoritative once-per-page-load backend synchronization.
  const storageMarkerKey = `viyaan_push_ep_${token.slice(-12)}`;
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
    if (notifRefreshInFlightRef.current) {
      return notifRefreshInFlightRef.current;
    }
    dispatchNotif({ type: 'FETCH_START' });
    const run = (async () => {
      try {
        const res = await api.getPublicSpaceNotifications(token, { limit: NOTIF_PAGE_SIZE, offset: 0 });
        if (res.vapidPublicKey) setVapidPublicKey(res.vapidPublicKey);
        setActiveDeviceCount(Number(res.activeDeviceCount || 0));
        if (res.preferences) setPrefs(res.preferences);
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
  }, [token]);

  const handleLoadMoreNotifications = async () => {
    if (notifLoadingMore || !notifHasMore) return;
    dispatchNotif({ type: 'LOAD_MORE_START' });
    try {
      const res = await api.getPublicSpaceNotifications(token, {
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
    setMarkingNotifId(notifId);
    try {
      const res = await api.markPublicSpaceNotificationRead(token, notifId);
      dispatchNotif({
        type: 'MARK_READ_APPLIED',
        notificationId: notifId,
        readAt: res?.notification?.readAt || new Date().toISOString(),
      });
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
    if (markingAllRead || unreadCount === 0) return;
    setMarkingAllRead(true);
    try {
      await api.markAllPublicSpaceNotificationsRead(token);
      dispatchNotif({ type: 'MARK_ALL_READ_APPLIED', readAt: new Date().toISOString() });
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
    const nav = resolveSafeSpaceNavigation(notif.deepLink, notif.eventType);
    if (nav.sameOriginHref && typeof window !== 'undefined') {
      window.location.assign(nav.sameOriginHref);
      return;
    }
    if (nav.section) {
      setActiveSection(nav.section);
    }
  };

  // Realtime WebSocket subscription via existing /ws/connect gateway + single-use ticket.
  // Synchronizes notification.created & notification.updated across open tabs and recovers on reconnect/visibility.
  const spaceReady = Boolean(overview);
  useEffect(() => {
    if (!token || !spaceReady) return;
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
        const ticketRes = await api.getPublicSpaceWsTicket(token);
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
            // Reconnected after a drop — pull any notifications missed while disconnected.
            void refreshNotificationState();
          }
          hasConnectedOnce = true;
        };

        socket.onmessage = event => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'notification.created' && msg.payload?.notification) {
              dispatchNotif({ type: 'WS_NOTIFICATION_CREATED', notification: msg.payload.notification });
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

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshNotificationState();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      active = false;
      setWsConnected(false);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        try {
          ws.close();
        } catch {}
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [token, spaceReady, refreshNotificationState]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    dispatchNotif({ type: 'RESET' });
    api
      .getPublicRelationshipSpace(token)
      .then(res => {
        if (!active) return;
        setOverview(res.overview);
        const dash = res.overview?.dashboard || null;
        setDashboard(dash);
        if (dash?.vapidPublicKey) setVapidPublicKey(dash.vapidPublicKey);
        if (typeof dash?.activePushDeviceCount === 'number') setActiveDeviceCount(dash.activePushDeviceCount);
        if (dash?.notificationPreferences) setPrefs(dash.notificationPreferences);
        void refreshNotificationState();
      })
      .catch((err: any) => {
        if (active) setError(err?.message || 'This personal link is no longer active or could not be found.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);

  // Listen for Service Worker subscription rotation (`VIYAAN_PUSH_SUBSCRIPTION_CHANGED`)
  // serialized through the shared push operation coordinator.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'VIYAAN_PUSH_RECEIVED') {
        void refreshNotificationState();
        return;
      }
      if (msg.type === 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED') {
        setPushWorking(true);
        void pushCoordinatorRef.current
          .run(async () =>
            syncRotatedPushSubscription(msg, {
              vapidPublicKey,
              permission: getBrowserNotificationPermission(),
              lastSyncedEndpoint: sessionSyncedEndpointRef.current,
              persistSubscription: async payload => {
                const prevEp = sessionSyncedEndpointRef.current || previousEndpointHintRef.current;
                await api.subscribePublicSpacePush(token, {
                  endpoint: payload.endpoint,
                  p256dh: payload.p256dh,
                  authSecret: payload.authSecret,
                  deviceLabel: payload.deviceLabel || detectDeviceLabel(),
                });
                sessionSyncedEndpointRef.current = payload.endpoint;
                previousEndpointHintRef.current = payload.endpoint;
                writePreviousEndpointHint(payload.endpoint);
                if (prevEp && prevEp !== payload.endpoint) {
                  await api.unsubscribePublicSpacePush(token, prevEp).catch(() => {});
                }
              },
            })
          )
          .then(async ({ result, isLatest }) => {
            if (!isLatest()) return;
            if (result.synced) {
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
  }, [token, vapidPublicKey]);

  // Authoritative once-per-page-load reconciliation serialized through the shared coordinator.
  // Never skips based on activeDeviceCount > 0 or localStorage; remains retryable on failure.
  useEffect(() => {
    const cleanKey = vapidPublicKey.trim();
    if (!notificationsLoaded || !browserSupported || cleanKey.length < 80) return;
    if (getBrowserNotificationPermission() !== 'granted' || prefs?.optedOutAll) return;
    const sessionKey = `${token}:${cleanKey}`;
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
            await api.subscribePublicSpacePush(token, {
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
            await api.unsubscribePublicSpacePush(token, oldEndpoint);
          },
        })
      )
      .then(async ({ result, isLatest }) => {
        if (!isLatest()) return;
        if (result.action === 'SYNCED_EXISTING' || result.action === 'REPLACED_STALE') {
          setPushSyncFailed(false);
          await refreshNotificationState();
        }
      })
      .catch(() => {
        // Release guard so manual enable or next reload retries cleanly
        reconciledSessionKeyRef.current = null;
        setPushSyncFailed(true);
        setPushMessageTone('warning');
        setPushMessage('We could not verify your browser notification registration with the server. Click "Enable Notifications" to retry.');
      })
      .finally(() => {
        if (!pushCoordinatorRef.current.isBusy()) {
          setPushWorking(false);
        }
      });
  }, [token, vapidPublicKey, browserSupported, notificationsLoaded, prefs?.optedOutAll]);

  const handleEnableBrowserPush = async () => {
    setPushWorking(true);
    setPushMessage(null);
    setPushMessageTone('info');
    try {
      const { result, isLatest } = await pushCoordinatorRef.current.run(async () => {
        if (!isWebPushSupported()) {
          return { outcome: 'UNSUPPORTED' as const };
        }
        if (Notification.permission === 'denied') {
          return { outcome: 'DENIED' as const };
        }
        if (!vapidPublicKey || vapidPublicKey.trim().length < 80) {
          return { outcome: 'UNCONFIGURED' as const };
        }

        const subResult = await ensureBrowserPushSubscription(vapidPublicKey);
        const prevEp =
          subResult.previousEndpoint ||
          (previousEndpointHintRef.current && previousEndpointHintRef.current !== subResult.endpoint
            ? previousEndpointHintRef.current
            : null);

        // Reuse if already confirmed persisted to backend in this session (e.g. by just-completed reconciliation)
        if (sessionSyncedEndpointRef.current !== subResult.endpoint) {
          await api.subscribePublicSpacePush(token, {
            endpoint: subResult.endpoint,
            p256dh: subResult.p256dh,
            authSecret: subResult.authSecret,
            deviceLabel: subResult.deviceLabel,
          });
          sessionSyncedEndpointRef.current = subResult.endpoint;
          previousEndpointHintRef.current = subResult.endpoint;
          writePreviousEndpointHint(subResult.endpoint);
        }

        // Safe ordering: clean up stale backend endpoint ONLY AFTER new subscription is persisted
        if (prevEp && prevEp !== subResult.endpoint) {
          await api.unsubscribePublicSpacePush(token, prevEp).catch(() => {});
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
      setBrowserPermission(permNow);
      setPushDenied(permNow === 'denied');
      setPushSyncFailed(false);
      setPushMessageTone('success');
      setPushMessage(
        result.replaced
          ? 'Your notification registration was refreshed and is now active on this device.'
          : 'Notifications are now active on this device. Important updates will reach you even when this page is closed.'
      );
      await refreshNotificationState();
    } catch (err: any) {
      const permNow = getBrowserNotificationPermission();
      setBrowserPermission(permNow);
      if (permNow === 'denied') setPushDenied(true);
      setPushSyncFailed(true);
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
    setPushWorking(true);
    setPushMessage(null);
    try {
      const { isLatest } = await pushCoordinatorRef.current.run(async () => {
        let endpoint: string | undefined;
        const sub = await getCurrentBrowserPushSubscription();
        if (sub) {
          endpoint = sub.endpoint;
          await sub.unsubscribe().catch(() => {});
        }
        await api.unsubscribePublicSpacePush(token, endpoint);
        sessionSyncedEndpointRef.current = null;
        previousEndpointHintRef.current = null;
        writePreviousEndpointHint(null);
      });
      if (!isLatest()) return;
      setPushSyncFailed(false);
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
    setSavingPrefs(true);
    try {
      const nextCats = { ...(prefs?.categoryPreferences || {}), [key]: nextVal };
      const res = await api.updatePublicSpaceNotificationPrefs(token, { categoryPreferences: nextCats });
      if (res.preferences) setPrefs(res.preferences);
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleSubmitCustomerRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reqMessage.trim()) return;
    setReqSubmitting(true);
    setReqFeedback(null);
    try {
      const res = await api.submitPublicSpaceRequest(token, {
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
    try {
      await api.markPublicSpaceUpdateViewed(token, updateId);
      setDashboard((prev: any) =>
        prev
          ? {
              ...prev,
              updates: (prev.updates || []).map((u: any) =>
                u.id === updateId ? { ...u, viewedAt: u.viewedAt || new Date().toISOString() } : u
              ),
            }
          : prev
      );
    } catch {}
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem', color: '#cbd5e1', background: '#070b14' }}>
        Loading your personal space...
      </div>
    );
  }

  if (error || !overview || !dashboard) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem', background: '#070b14' }}>
        <div className="card" style={{ maxWidth: 460, width: '100%', padding: '1.75rem', textAlign: 'center' }}>
          <Lock size={30} color="#f87171" style={{ marginBottom: '0.75rem' }} />
          <h2 style={{ margin: '0 0 0.5rem', fontSize: '1.2rem', color: '#fff' }}>Personal Space Unavailable</h2>
          <p style={{ margin: '0 0 1.25rem', fontSize: '0.9rem', color: '#94a3b8', lineHeight: 1.55 }}>
            {error || 'This personal link may have been refreshed or revoked. Please contact the company for your latest link.'}
          </p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onReturnHome}>
            Return Home
          </button>
        </div>
      </div>
    );
  }

  const org = dashboard.organization || overview.organization;
  const brandColor = org.primaryColor || '#d4af37';
  const customerFirstName = String(dashboard.profile?.displayName || overview.greetingName || 'Valued Customer').trim().split(/\s+/)[0];
  const updates: any[] = Array.isArray(dashboard.updates) ? dashboard.updates : [];
  const projects: any[] = Array.isArray(dashboard.relevantItems) ? dashboard.relevantItems : [];
  const bookings: any[] = Array.isArray(dashboard.purchasesAndBookings) ? dashboard.purchasesAndBookings : [];
  const documents: any[] = Array.isArray(dashboard.authorizedDocuments) ? dashboard.authorizedDocuments : [];
  const latestUpdate = updates[0] || null;
  const pushActive = activeDeviceCount > 0 && Boolean(prefs?.webPushEnabled) && !pushSyncFailed;

  return (
    <div
      className="relationship-space"
      style={{
        minHeight: '100vh',
        background: 'radial-gradient(circle at top right, rgba(212,175,55,0.10), transparent 45%), #070b14',
        padding: '1.25rem 1rem 3rem',
        '--brand': brandColor,
      } as React.CSSProperties}
    >
      <div style={{ maxWidth: 960, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
        {/* Premium Branded Welcome Hero */}
        <header
          className="card relationship-hero"
          style={{
            padding: '1.5rem 1.65rem',
            borderRadius: 16,
            border: `1px solid ${brandColor}44`,
            borderTop: `4px solid ${brandColor}`,
            background: 'linear-gradient(135deg, rgba(15,23,42,0.96), rgba(15,23,42,0.82))',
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

        {/* Stay Connected — Customer Browser Notification Onboarding Card */}
        <section
          className="card"
          style={{
            padding: '1.15rem 1.35rem',
            borderRadius: 14,
            background: pushActive ? 'rgba(16,185,129,0.08)' : 'rgba(56,189,248,0.08)',
            border: pushActive ? '1px solid rgba(52,211,153,0.35)' : '1px solid rgba(56,189,248,0.28)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '0.85rem',
          }}
        >
          <div style={{ flex: '1 1 280px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: '0.25rem' }}>
              <Bell size={16} color={pushActive ? '#34d399' : '#38bdf8'} />
              <strong style={{ color: '#fff', fontSize: '0.96rem' }}>
                {pushActive ? 'Stay Connected — Notifications Active' : 'Stay Connected'}
              </strong>
            </div>
            <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1', lineHeight: 1.5 }}>
              {pushActive
                ? `You will receive important updates from ${org.displayName} directly on your subscribed device (${activeDeviceCount} active).`
                : iosPushGuidance.requiresHomeScreenInstall
                  ? `On iPhone and iPad, browser notifications work after adding your personal space to the Home Screen.`
                  : !browserSupported
                    ? `Your current browser does not support push alerts, but all updates from ${org.displayName} will always appear right here.`
                    : !vapidPublicKey || vapidPublicKey.trim().length < 80
                      ? `Browser push alerts are currently unavailable for this workspace. You can check all updates from ${org.displayName} right here anytime.`
                      : `Receive important updates from ${org.displayName} about your projects, bookings and other information relevant to you.`}
            </p>
            {iosPushGuidance.requiresHomeScreenInstall && !pushActive && (
              <div
                style={{
                  marginTop: '0.55rem',
                  padding: '0.65rem 0.8rem',
                  borderRadius: 10,
                  background: 'rgba(15,23,42,0.75)',
                  border: '1px solid rgba(56,189,248,0.28)',
                  fontSize: '0.8rem',
                  color: '#e2e8f0',
                  lineHeight: 1.55,
                }}
              >
                <strong style={{ color: '#7dd3fc', display: 'block', marginBottom: 3 }}>
                  How to enable notifications on iPhone / iPad:
                </strong>
                1. Tap the browser <strong>Share</strong> button, then choose <strong>Add to Home Screen</strong>.
                <br />
                2. Open your installed personal space from your Home Screen.
                <br />
                3. Tap <strong>Enable Notifications</strong> inside the installed web app to grant notification permission.
              </div>
            )}
            {browserSupported && !iosPushGuidance.requiresHomeScreenInstall && vapidPublicKey.trim().length >= 80 && !pushActive && (
              <p style={{ margin: '0.3rem 0 0', fontSize: '0.75rem', color: '#94a3b8' }}>
                Browser permission:{' '}
                <strong style={{ color: browserPermission === 'granted' ? '#34d399' : browserPermission === 'denied' ? '#fbbf24' : '#cbd5e1' }}>
                  {browserPermission === 'granted'
                    ? 'Granted (click Enable to register this device)'
                    : browserPermission === 'denied'
                      ? 'Blocked in browser settings'
                      : 'Not requested yet'}
                </strong>
              </p>
            )}
            {pushDenied && !pushActive && (
              <p style={{ margin: '0.35rem 0 0', fontSize: '0.78rem', color: '#fbbf24' }}>
                Browser notifications are currently blocked in your browser settings. Allow notifications for this site in your browser settings to turn them on.
              </p>
            )}
            {pushMessage && (
              <p
                style={{
                  margin: '0.35rem 0 0',
                  fontSize: '0.8rem',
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
              </p>
            )}
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {!pushActive ? (
              !iosPushGuidance.requiresHomeScreenInstall ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={pushWorking || !browserSupported || !vapidPublicKey || vapidPublicKey.trim().length < 80}
                  onClick={() => void handleEnableBrowserPush()}
                >
                  <Bell size={14} /> {pushWorking ? 'Enabling…' : 'Enable Notifications'}
                </button>
              ) : null
            ) : (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={pushWorking}
                onClick={() => void handleDisableBrowserPush()}
              >
                <BellOff size={14} /> Disable on This Device
              </button>
            )}
          </div>
        </section>

        {/* Clean Mobile-First Section Navigation */}
        <nav
          aria-label="Personal space sections"
          style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}
        >
          {[
            { id: 'updates', label: `My Updates (${updates.length})`, icon: Sparkles },
            { id: 'projects', label: `My Projects (${projects.length})`, icon: Building2 },
            { id: 'bookings', label: `My Bookings & Purchases (${bookings.length})`, icon: Calendar },
            { id: 'documents', label: `My Documents (${documents.length})`, icon: FileText },
            { id: 'contact', label: 'Contact the Company', icon: MessageSquare },
            { id: 'notifications', label: unreadCount > 0 ? `Notifications (${unreadCount})` : 'Notifications', icon: Bell },
            { id: 'settings', label: 'Personal Space Settings', icon: Settings },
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

        {/* SECTION: My Updates */}
        {activeSection === 'updates' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>My Updates</h2>
            {updates.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                You do not have any new updates right now. When {org.displayName} shares a project or booking update for you, it will appear here.
              </p>
            ) : (
              updates.map(upd => (
                <article
                  key={upd.id}
                  style={{
                    padding: '1rem 1.1rem',
                    borderRadius: 12,
                    background: 'rgba(15,23,42,0.85)',
                    border: '1px solid rgba(148,163,184,0.18)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.45rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.16rem 0.55rem', borderRadius: 999, background: `${brandColor}22`, color: brandColor }}>
                      {formatCategoryLabel(upd.category)}
                    </span>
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
                        <CheckCircle2 size={13} /> Acknowledge Update
                      </button>
                    )}
                    {upd.viewedAt && (
                      <span style={{ fontSize: '0.74rem', color: '#34d399', display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <CheckCircle2 size={12} /> Viewed
                      </span>
                    )}
                  </div>
                </article>
              ))
            )}
          </section>
        )}

        {/* SECTION: My Projects */}
        {activeSection === 'projects' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>My Projects</h2>
            {projects.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                No projects have been linked to your personal space yet.
              </p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.85rem' }}>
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
                      gap: '0.35rem',
                    }}
                  >
                    <strong style={{ color: '#fff', fontSize: '1rem' }}>{pr.title}</strong>
                    <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>
                      {[pr.location, pr.city].filter(Boolean).join(', ') || 'Location details available on request'}
                    </div>
                    <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', marginTop: '0.25rem' }}>
                      {pr.category && (
                        <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: 999, background: `${brandColor}22`, color: brandColor }}>
                          {pr.category}
                        </span>
                      )}
                      <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: 999, background: 'rgba(52,211,153,0.14)', color: '#34d399' }}>
                        {pr.status || 'Active'}
                      </span>
                    </div>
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
                You don&apos;t have any purchase or booking information here yet.
              </p>
            ) : (
              bookings.map(pb => (
                <div
                  key={pb.id}
                  style={{
                    padding: '1rem 1.1rem',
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
                    <strong style={{ color: '#fff', fontSize: '0.96rem' }}>
                      {pb.projectOrGroupName} {pb.referenceLabel ? `· ${pb.referenceLabel}` : ''}
                    </strong>
                    <div style={{ fontSize: '0.82rem', color: '#94a3b8', marginTop: 3 }}>
                      {pb.purchaseDate ? `Recorded on ${pb.purchaseDate}` : 'Date to be confirmed'}
                      {pb.category ? ` · ${pb.category}` : ''}
                    </div>
                  </div>
                  <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '0.2rem 0.65rem', borderRadius: 999, background: 'rgba(52,211,153,0.14)', color: '#34d399' }}>
                    {pb.status}
                  </span>
                </div>
              ))
            )}
          </section>
        )}

        {/* SECTION: My Documents */}
        {activeSection === 'documents' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>My Documents</h2>
            {documents.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                No documents have been shared with your personal space yet.
              </p>
            ) : (
              documents.map(doc => (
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
              ))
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

              {notifications.length === 0 && !notifLoading && !notifError ? (
                <p style={{ margin: 0, fontSize: '0.86rem', color: '#94a3b8' }}>
                  You are all caught up. Important updates, booking changes, and messages from {org.displayName} will appear here.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                  {notifications.map(notif => (
                    <article
                      key={notif.id}
                      style={{
                        padding: '0.85rem 0.95rem',
                        borderRadius: 10,
                        background: notif.isRead ? 'rgba(15,23,42,0.55)' : 'rgba(56,189,248,0.09)',
                        border: notif.isRead
                          ? '1px solid rgba(148,163,184,0.14)'
                          : `1px solid ${brandColor}55`,
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: '0.75rem',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => handleNotificationClick(notif)}
                        style={{
                          flex: 1,
                          textAlign: 'left',
                          background: 'transparent',
                          border: 'none',
                          padding: 0,
                          cursor: 'pointer',
                          color: 'inherit',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap', marginBottom: 4 }}>
                          {!notif.isRead && (
                            <span
                              style={{
                                width: 8,
                                height: 8,
                                borderRadius: 999,
                                background: brandColor,
                                display: 'inline-block',
                              }}
                              aria-label="Unread"
                            />
                          )}
                          <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{notif.title}</strong>
                          <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                            {notif.createdAt ? new Date(notif.createdAt).toLocaleString() : ''}
                          </span>
                        </div>
                        <p style={{ margin: 0, fontSize: '0.84rem', color: '#cbd5e1', lineHeight: 1.5 }}>{notif.body}</p>
                      </button>
                      {!notif.isRead && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={markingNotifId === notif.id}
                          onClick={() => void handleMarkNotificationRead(notif.id)}
                          style={{ flexShrink: 0 }}
                        >
                          <CheckCircle2 size={13} /> {markingNotifId === notif.id ? '…' : 'Mark read'}
                        </button>
                      )}
                    </article>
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
                  { key: 'companyUpdates', label: 'Important company updates' },
                  { key: 'projectUpdates', label: 'Project updates' },
                  { key: 'bookingUpdates', label: 'Booking & purchase updates' },
                  { key: 'appointmentReminders', label: 'Appointment reminders' },
                  { key: 'announcements', label: 'Relevant announcements' },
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
            </section>
          </div>
        )}

        {/* SECTION: Personal Space Settings */}
        {activeSection === 'settings' && (
          <section className="card" style={{ padding: '1.35rem', borderRadius: 14, display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Personal Space Settings</h2>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.6rem', padding: '0.85rem', borderRadius: 10, background: 'rgba(15,23,42,0.85)' }}>
              <ShieldCheck size={18} color="#34d399" style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ fontSize: '0.85rem', color: '#cbd5e1', lineHeight: 1.55 }}>
                <strong style={{ color: '#fff', display: 'block', marginBottom: 4 }}>Private Personal Link</strong>
                Your link is unique to you and opens your personal space directly without a password. Please keep this link private. If you ever believe someone else has it, contact {org.displayName} so they can refresh your link right away.
              </div>
            </div>
            <div style={{ fontSize: '0.84rem', color: '#94a3b8' }}>
              Active notification devices connected to this space: <strong style={{ color: '#fff' }}>{activeDeviceCount}</strong>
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
    </div>
  );
};
