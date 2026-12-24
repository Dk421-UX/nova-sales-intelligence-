import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BellOff,
  Building2,
  Calendar,
  CheckCircle2,
  Download,
  FileText,
  Globe,
  Lock,
  Mail,
  MessageSquare,
  Phone,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { api } from '../../services/api.ts';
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

  const refreshNotificationState = async () => {
    try {
      const res = await api.getPublicSpaceNotifications(token);
      if (res.vapidPublicKey) setVapidPublicKey(res.vapidPublicKey);
      setActiveDeviceCount(Number(res.activeDeviceCount || 0));
      if (res.preferences) setPrefs(res.preferences);
      setNotificationsLoaded(true);
    } catch {
      // Non-blocking fallback
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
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

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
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
            { id: 'notifications', label: 'Notification Preferences', icon: Bell },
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

        {/* SECTION: Notification Preferences */}
        {activeSection === 'notifications' && (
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
