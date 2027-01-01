import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  BellRing,
  CheckCircle2,
  Laptop,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import {
  getBrowserNotificationPermission,
  getCurrentBrowserPushSubscription,
  isWebPushSupported,
  playNotificationChime,
  subscribeCurrentBrowserToPush,
  unsubscribeCurrentBrowserFromPush,
} from '../../utils/webPushClient.ts';

interface NotificationsCenterWorkspaceProps {
  organizationId: string;
  onUnreadCountChanged?: (count: number) => void;
}

const CATEGORY_CATALOG: Array<{ key: string; label: string; desc: string }> = [
  { key: 'newCustomer', label: 'New Customer Added', desc: 'Alert when a new customer profile is created' },
  { key: 'newInquiry', label: 'New Customer Inquiry', desc: 'Alert when a buyer submits a storefront inquiry' },
  { key: 'followup', label: 'New Follow-up Scheduled', desc: 'Alert when a follow-up reminder is created' },
  { key: 'campaignCompleted', label: 'Campaign Completed / Queued', desc: 'Alert when a campaign dispatch completes or queues' },
  { key: 'campaignFailed', label: 'Campaign Failed', desc: 'Urgent alert when a campaign dispatch fails' },
  { key: 'deliveryFailure', label: 'Important Delivery Failures', desc: 'Alert when outbound messages fail delivery' },
  { key: 'integrationDisconnected', label: 'Integration Disconnected', desc: 'Alert when a messaging channel is disconnected' },
  { key: 'importCompleted', label: 'Import Completed', desc: 'Alert when an Excel/CSV import finishes' },
  { key: 'importFailed', label: 'Import Failed', desc: 'Urgent alert when an Excel/CSV import fails' },
  { key: 'systemAlert', label: 'System & Security Alerts', desc: 'Important workspace health and security alerts' },
];

export const NotificationsCenterWorkspace: React.FC<NotificationsCenterWorkspaceProps> = ({
  organizationId,
  onUnreadCountChanged,
}) => {
  const [pushStatus, setPushStatus] = useState<any | null>(null);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [priorityFilter, setPriorityFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [browserPerm, setBrowserPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const [browserSubscribed, setBrowserSubscribed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [testReport, setTestReport] = useState<any | null>(null);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [st, listRes, curSub] = await Promise.all([
        api.getStaffPushStatus().catch(() => null),
        api.v1ListStaffNotifications({ priority: priorityFilter || undefined, limit: 50 }).catch(() => ({ notifications: [], unreadCount: 0 })),
        getCurrentBrowserPushSubscription().catch(() => null),
      ]);
      setPushStatus(st);
      setNotifications(listRes.notifications || []);
      const u = Number(listRes.unreadCount || 0);
      setUnreadCount(u);
      onUnreadCountChanged?.(u);
      setBrowserPerm(getBrowserNotificationPermission());
      setBrowserSubscribed(Boolean(curSub));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [organizationId, priorityFilter]);

  const handleEnableBrowserPush = async () => {
    if (!pushStatus?.vapidPublicKey) {
      setFeedback({
        ok: false,
        text: pushStatus?.vapidDiagnostic || 'VAPID public key is not configured on the server yet.',
      });
      return;
    }
    setBusyAction('subscribe');
    setFeedback(null);
    try {
      const subData = await subscribeCurrentBrowserToPush(pushStatus.vapidPublicKey);
      await api.subscribeStaffPush(subData);
      await api.updateStaffNotificationPreferences({ pushEnabled: true });
      setFeedback({
        ok: true,
        text: `Browser push enabled on ${subData.deviceLabel}. Encrypted RFC 8291 (aes128gcm) subscriptions are now active.`,
      });
      await loadAll();
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Unable to enable browser push notifications.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisableBrowserPush = async () => {
    setBusyAction('unsubscribe');
    setFeedback(null);
    try {
      const endpoint = await unsubscribeCurrentBrowserFromPush();
      await api.unsubscribeStaffPush(endpoint || undefined);
      setFeedback({ ok: true, text: 'Browser push subscription removed for this device.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Unable to remove browser push subscription.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendTestPush = async () => {
    setBusyAction('test');
    setFeedback(null);
    setTestReport(null);
    try {
      const res = await api.sendStaffTestPush();
      setTestReport(res);
      if (pushStatus?.preferences?.soundEnabled) {
        playNotificationChime();
      }
      if (res.totalDevices === 0) {
        setFeedback({
          ok: false,
          text: 'In-app test alert recorded, but 0 browser devices are subscribed yet. Click "Enable Browser Push" first to verify native OS delivery.',
        });
      } else if (res.deliveredDevices > 0) {
        setFeedback({
          ok: true,
          text: `Encrypted Web Push accepted by the push service for ${res.deliveredDevices} of ${res.totalDevices} registered browser device(s). Actual OS banner visibility depends on browser and device notification settings.`,
        });
      } else {
        setFeedback({
          ok: false,
          text: `Push attempted on ${res.totalDevices} device(s), 0 accepted (${res.expiredDevices} expired, ${res.failedDevices} failed). Inspect diagnostics below.`,
        });
      }
      await loadAll();
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Encrypted test push failed.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleSound = async (nextSound: boolean) => {
    setBusyAction('sound');
    try {
      if (nextSound) {
        playNotificationChime();
      }
      await api.updateStaffNotificationPreferences({ soundEnabled: nextSound });
      await loadAll();
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Unable to save sound preference.' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleCategory = async (catKey: string, enabled: boolean) => {
    try {
      await api.updateStaffNotificationPreferences({
        categories: { [catKey]: enabled },
      });
      await loadAll();
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Unable to update notification category.' });
    }
  };

  const handleMarkRead = async (id: string) => {
    await api.v1MarkStaffNotificationRead(id);
    await loadAll();
  };

  const handleMarkAllRead = async () => {
    await api.v1MarkAllStaffNotificationsRead();
    await loadAll();
  };

  const [confirmClearHistory, setConfirmClearHistory] = useState(false);

  const handleClearAll = async () => {
    setConfirmClearHistory(false);
    try {
      const res = await api.clearStaffNotifications();
      await api.executeDataOperation({
        category: 'notification_history',
        operationType: 'CLEAR_SECTION',
        reason: 'Cleared from Notification Center',
      }).catch(() => {});
      setFeedback({
        ok: true,
        text: `Cleared ${res?.clearedCount ?? 0} notification history item(s). Your push devices and customer portal links remain active.`,
      });
      await loadAll();
    } catch (err: any) {
      setFeedback({ ok: false, text: err?.message || 'Unable to clear notification history.' });
    }
  };

  const prefs = pushStatus?.preferences || { pushEnabled: true, soundEnabled: false, categories: {} };
  const devices: any[] = pushStatus?.devices || [];
  const filteredNotifications = notifications.filter(n => {
    if (!categoryFilter) return true;
    return String(n.eventType || n.event_type || '').toUpperCase().includes(categoryFilter);
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem', minWidth: 0 }}>
      {feedback && (
        <div
          role="status"
          style={{
            padding: '0.8rem 1rem',
            borderRadius: 9,
            background: feedback.ok ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.12)',
            border: `1px solid ${feedback.ok ? 'rgba(52,211,153,0.35)' : 'rgba(248,113,113,0.35)'}`,
            color: feedback.ok ? '#6ee7b7' : '#fca5a5',
            fontSize: '0.84rem',
          }}
        >
          {feedback.text}
        </div>
      )}

      {/* Browser Push Delivery & VAPID Status Card */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <BellRing size={17} color="var(--brand-gold)" /> Real End-to-End Web Push Notifications (RFC 8291 + VAPID)
            </h3>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 2 }}>
              Encrypted `aes128gcm` push delivery via Service Worker (`/sw.js`) directly to Chrome, Edge, Firefox, and supported Safari browsers.
            </div>
          </div>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            {browserSubscribed ? (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busyAction !== null}
                onClick={() => void handleDisableBrowserPush()}
              >
                <BellOff size={14} /> {busyAction === 'unsubscribe' ? 'Removing…' : 'Disable on This Browser'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null || !isWebPushSupported()}
                onClick={() => void handleEnableBrowserPush()}
              >
                <Bell size={14} /> {busyAction === 'subscribe' ? 'Subscribing…' : 'Enable Browser Push'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-outline-gold btn-sm"
              disabled={busyAction !== null}
              onClick={() => void handleSendTestPush()}
            >
              <Send size={14} /> {busyAction === 'test' ? 'Dispatching…' : 'Send Real Test Push'}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>

        {/* Status Pills */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))', gap: '0.65rem' }}>
          <div style={{ background: '#0f172a', padding: '0.75rem 0.9rem', borderRadius: 8 }}>
            <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Browser Support &amp; Permission</div>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: browserPerm === 'granted' ? '#34d399' : '#fbbf24', marginTop: 2 }}>
              {isWebPushSupported() ? browserPerm.toUpperCase() : 'UNSUPPORTED'}
            </div>
          </div>
          <div style={{ background: '#0f172a', padding: '0.75rem 0.9rem', borderRadius: 8 }}>
            <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>This Browser Subscription</div>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: browserSubscribed ? '#34d399' : '#94a3b8', marginTop: 2 }}>
              {browserSubscribed ? 'ACTIVE (Encrypted)' : 'NOT SUBSCRIBED'}
            </div>
          </div>
          <div style={{ background: '#0f172a', padding: '0.75rem 0.9rem', borderRadius: 8 }}>
            <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Registered Devices</div>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#fff', marginTop: 2 }}>
              {devices.length} Active Device(s)
            </div>
          </div>
          <div style={{ background: '#0f172a', padding: '0.75rem 0.9rem', borderRadius: 8 }}>
            <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Server VAPID Key</div>
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: pushStatus?.vapidProductionReady ? '#34d399' : '#fbbf24', marginTop: 2 }}>
              {pushStatus?.vapidConfiguredViaEnv
                ? 'PERSISTENT (ENV)'
                : pushStatus?.vapidProductionReady
                  ? 'DEV RUNTIME KEY'
                  : 'NOT CONFIGURED'}
            </div>
          </div>
        </div>

        {pushStatus?.vapidDiagnostic && (
          <div style={{ fontSize: '0.78rem', color: '#fde68a', background: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.3)', borderRadius: 8, padding: '0.65rem 0.85rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <AlertTriangle size={15} /> {pushStatus.vapidDiagnostic}
          </div>
        )}

        {/* Test Push Telemetry */}
        {testReport && (
          <div style={{ background: '#0f172a', borderRadius: 8, padding: '0.8rem 0.95rem', border: '1px solid rgba(56,189,248,0.3)', fontSize: '0.8rem', color: '#cbd5e1' }}>
            <div style={{ fontWeight: 700, color: '#7dd3fc', marginBottom: '0.35rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
              <ShieldCheck size={14} /> Real Server Dispatch Telemetry (RFC 8291 aes128gcm)
            </div>
            <div>
              Targeted: <strong>{testReport.totalDevices}</strong> · Provider Accepted: <strong style={{ color: '#34d399' }}>{testReport.deliveredDevices}</strong> · Expired Cleaned: <strong>{testReport.expiredDevices}</strong> · Failed: <strong style={{ color: testReport.failedDevices > 0 ? '#f87171' : '#94a3b8' }}>{testReport.failedDevices}</strong>
            </div>
            {Array.isArray(testReport.results) && testReport.results.length > 0 && (
              <ul style={{ margin: '0.4rem 0 0 1.1rem', padding: 0, fontSize: '0.75rem' }}>
                {testReport.results.map((r: any, idx: number) => (
                  <li key={idx}>
                    {r.deviceLabel || 'Browser'} —{' '}
                    <strong>
                      {r.status === 'ACCEPTED_BY_PUSH_SERVICE'
                        ? 'Accepted by Push Service (awaiting OS display)'
                        : r.status === 'EXPIRED'
                          ? '410 Expired (Removed)'
                          : `Failed (${r.errorCode || r.errorMessage || 'Provider rejected'})`}
                    </strong>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Multi-Device Active Subscriptions List */}
        {devices.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', fontWeight: 600 }}>Your Subscribed Devices</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
              {devices.map(d => (
                <span
                  key={d.id}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.4rem',
                    padding: '0.35rem 0.7rem',
                    borderRadius: 999,
                    background: 'rgba(16,185,129,0.1)',
                    border: '1px solid rgba(52,211,153,0.3)',
                    color: '#a7f3d0',
                    fontSize: '0.75rem',
                  }}
                >
                  <Laptop size={13} /> {d.deviceLabel || 'Web Browser'}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Sound Preferences + 10 Category Toggles */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Sound &amp; Alert Category Preferences</h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
              In-app notification sound respects browser autoplay policies and activates only after you enable it. OS notifications use native system audio.
            </div>
          </div>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn btn-sm ${prefs.soundEnabled ? 'btn-primary' : 'btn-secondary'}`}
              disabled={busyAction === 'sound'}
              onClick={() => void handleToggleSound(!prefs.soundEnabled)}
            >
              {prefs.soundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
              {prefs.soundEnabled ? ' In-App Sound: ON' : ' In-App Sound: OFF'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                playNotificationChime();
              }}
            >
              Preview Sound
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))', gap: '0.55rem' }}>
          {CATEGORY_CATALOG.map(cat => {
            const enabled = prefs.categories?.[cat.key] !== false;
            return (
              <label
                key={cat.key}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '0.55rem',
                  padding: '0.65rem 0.8rem',
                  borderRadius: 8,
                  background: '#0f172a',
                  border: `1px solid ${enabled ? 'rgba(212,175,55,0.28)' : 'var(--border-subtle)'}`,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={e => void handleToggleCategory(cat.key, e.target.checked)}
                  style={{ marginTop: 3 }}
                />
                <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <strong style={{ color: '#fff', fontSize: '0.82rem' }}>{cat.label}</strong>
                  <span style={{ fontSize: '0.73rem', color: 'var(--text-muted)' }}>{cat.desc}</span>
                </span>
              </label>
            );
          })}
        </div>
      </div>

      {/* Notification History */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <strong style={{ color: '#fff', fontSize: '1rem' }}>
            Notification History ({unreadCount} Unread)
          </strong>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            <select value={priorityFilter} onChange={e => setPriorityFilter(e.target.value)} aria-label="Filter by priority">
              <option value="">All Priorities</option>
              <option value="CRITICAL">Critical</option>
              <option value="IMPORTANT">Important</option>
              <option value="RELEVANT">Relevant</option>
              <option value="INFORMATIONAL">Informational</option>
            </select>
            <select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)} aria-label="Filter by event category">
              <option value="">All Events</option>
              <option value="CUSTOMER">Customers</option>
              <option value="INQUIRY">Inquiries</option>
              <option value="FOLLOWUP">Follow-ups</option>
              <option value="CAMPAIGN">Campaigns</option>
              <option value="IMPORT">Imports</option>
              <option value="INTEGRATION">Integrations</option>
              <option value="SYSTEM">System / Test</option>
            </select>
            {unreadCount > 0 && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleMarkAllRead()}>
                <CheckCircle2 size={13} /> Mark All Read
              </button>
            )}
            {notifications.length > 0 && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirmClearHistory(true)}>
                <Trash2 size={13} /> Clear History
              </button>
            )}
          </div>
        </div>

        {confirmClearHistory && (
          <div style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.35)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', fontSize: '0.8rem', color: '#fde68a' }}>
            <span>
              <strong>Clear Notification History?</strong> This clears past alert entries ({notifications.length} item(s)) from your history and logs the cleanup. Customer portal access and browser push devices are NOT affected.
            </span>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirmClearHistory(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-danger btn-sm" onClick={() => void handleClearAll()}>
                <Trash2 size={12} /> Confirm Clear History
              </button>
            </div>
          </div>
        )}

        {filteredNotifications.length === 0 ? (
          <div style={{ padding: '1.4rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
            No notifications match the current filter. New customer events, imports, campaign completions, and alerts appear here in real time.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            {filteredNotifications.map(n => (
              <div
                key={n.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: '0.75rem',
                  padding: '0.75rem 0.9rem',
                  borderRadius: 8,
                  background: n.isRead ? 'rgba(15,23,42,0.45)' : 'rgba(212,175,55,0.09)',
                  border: `1px solid ${n.isRead ? 'rgba(148,163,184,0.16)' : 'rgba(212,175,55,0.35)'}`,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <strong style={{ color: '#fff', fontSize: '0.86rem' }}>{n.title}</strong>
                    <span style={{ fontSize: '0.67rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(148,163,184,0.16)', color: '#cbd5e1' }}>
                      {n.priority}
                    </span>
                    <span style={{ fontSize: '0.67rem', color: '#94a3b8' }}>
                      {n.createdAt ? new Date(n.createdAt).toLocaleString() : ''}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: 3 }}>{n.body}</div>
                </div>
                {!n.isRead && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleMarkRead(n.id)}>
                    Mark Read
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
