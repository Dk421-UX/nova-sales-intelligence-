// VIYAAN CONNECT Phase 3 — Responsive Browser-Based Customer Portal (/portal/:orgSlug)
// Zero mobile app required. Isolated customer auth, real-time WebSocket chat, private attachments, & preferences.

import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCheck,
  MessageSquare,
  RefreshCw,
  Send,
  Paperclip,
  Download,
  LogOut,
  Plus,
  Wifi,
  WifiOff,
  Settings,
  User,
  CheckCircle2,
  X,
} from 'lucide-react';
import { portalApi } from '../../services/portalApi.ts';
import {
  customerNotificationReducer,
  INITIAL_CUSTOMER_NOTIFICATION_STATE,
} from '../../utils/notificationState.ts';
import { resolveWebSocketUrl } from '../../utils/runtimeUrls.ts';

interface CustomerPortalViewProps {
  orgSlug: string;
  onReturnHome?: () => void;
}

export const CustomerPortalView: React.FC<CustomerPortalViewProps> = ({ orgSlug }) => {
  const [branding, setBranding] = useState<any | null>(null);
  const [brandError, setBrandError] = useState<string | null>(null);
  const [account, setAccount] = useState<any | null>(null);
  const [authTab, setAuthTab] = useState<'LOGIN' | 'REGISTER' | 'RESET'>('LOGIN');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [phone, setPhone] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Conversations & messaging
  const [conversations, setConversations] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [thread, setThread] = useState<{ conversation: any; messages: any[]; attachments: any[] } | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  // New conversation modal, notification center drawer & preferences drawer
  const [newOpen, setNewOpen] = useState(false);
  const [newSubject, setNewSubject] = useState('');
  const [newInitialMsg, setNewInitialMsg] = useState('');
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefName, setPrefName] = useState('');
  const [prefEmailReplies, setPrefEmailReplies] = useState(true);
  const [prefPortalAlerts, setPrefPortalAlerts] = useState(true);
  const [prefCampaigns, setPrefCampaigns] = useState(false);

  // Persistent Customer Notifications state (pure reducer — StrictMode & cross-tab safe)
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifState, dispatchNotif] = useReducer(
    customerNotificationReducer,
    INITIAL_CUSTOMER_NOTIFICATION_STATE
  );
  const {
    items: notifications,
    unreadCount,
    total: notifTotal,
    hasMore: notifHasMore,
    isRefreshing: notifLoading,
    loadingMore: notifLoadingMore,
    error: notifError,
  } = notifState;
  const notifRefreshInFlightRef = useRef<Promise<void> | null>(null);
  const [markingNotifId, setMarkingNotifId] = useState<string | null>(null);
  const [markingAllRead, setMarkingAllRead] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    dispatchNotif({ type: 'RESET' });
    portalApi
      .getBranding(orgSlug)
      .then(res => {
        if (!cancelled) setBranding(res.organization);
      })
      .catch(err => {
        if (!cancelled) setBrandError(err?.message || 'Portal unavailable.');
      });

    if (portalApi.getStoredToken(orgSlug)) {
      portalApi
        .getMe(orgSlug)
        .then(res => {
          if (!cancelled && res.account) {
            setAccount(res.account);
            setPrefName(res.account.displayName || '');
            setPrefEmailReplies(Boolean(res.account.notificationPrefs?.emailReplies));
            setPrefPortalAlerts(Boolean(res.account.notificationPrefs?.portalAlerts));
            setPrefCampaigns(Boolean(res.account.notificationPrefs?.campaignUpdates));
          }
        })
        .catch(() => portalApi.clearTokens(orgSlug));
    }
    return () => {
      cancelled = true;
    };
  }, [orgSlug]);

  const NOTIF_PAGE_SIZE = 20;

  const loadNotifications = useCallback(async () => {
    if (notifRefreshInFlightRef.current) {
      return notifRefreshInFlightRef.current;
    }
    dispatchNotif({ type: 'FETCH_START' });
    const run = (async () => {
      try {
        const res = await portalApi.listNotifications(orgSlug, { limit: NOTIF_PAGE_SIZE, offset: 0 });
        const list = Array.isArray(res.notifications) ? res.notifications : [];
        dispatchNotif({
          type: 'FETCH_SUCCESS',
          items: list,
          unreadCount: Number(res.unreadCount || 0),
          total: Number(res.total ?? list.length),
          hasMore: Boolean(res.hasMore),
        });
      } catch (err: any) {
        dispatchNotif({
          type: 'FETCH_ERROR',
          message: err?.message || 'Unable to load notifications right now.',
        });
      } finally {
        notifRefreshInFlightRef.current = null;
      }
    })();
    notifRefreshInFlightRef.current = run;
    return run;
  }, [orgSlug]);

  const handleLoadMoreNotifications = async () => {
    if (notifLoadingMore || !notifHasMore) return;
    dispatchNotif({ type: 'LOAD_MORE_START' });
    try {
      const res = await portalApi.listNotifications(orgSlug, {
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
      const res = await portalApi.markNotificationRead(orgSlug, notifId);
      dispatchNotif({
        type: 'MARK_READ_APPLIED',
        notificationId: notifId,
        readAt: res?.notification?.readAt || new Date().toISOString(),
      });
    } catch (err: any) {
      dispatchNotif({
        type: 'ACTION_ERROR',
        message: err?.message || 'Failed to mark notification as read.',
      });
    } finally {
      setMarkingNotifId(null);
    }
  };

  const handleMarkAllNotificationsRead = async () => {
    if (markingAllRead || unreadCount === 0) return;
    setMarkingAllRead(true);
    try {
      await portalApi.markAllNotificationsRead(orgSlug);
      dispatchNotif({ type: 'MARK_ALL_READ_APPLIED', readAt: new Date().toISOString() });
    } catch (err: any) {
      dispatchNotif({
        type: 'ACTION_ERROR',
        message: err?.message || 'Failed to mark all notifications as read.',
      });
    } finally {
      setMarkingAllRead(false);
    }
  };

  const handleNotificationClick = (notif: any) => {
    if (!notif.isRead) {
      void handleMarkNotificationRead(notif.id);
    }
    const convId = notif?.metadata?.conversationId;
    if (typeof convId === 'string' && convId) {
      setSelectedId(convId);
      setNotifOpen(false);
      return;
    }
    const rawLink = String(notif.deepLink || '').trim();
    if (rawLink && !/^(javascript|data|vbscript):/i.test(rawLink) && !rawLink.startsWith('//')) {
      try {
        const origin = window.location.origin;
        const parsed = new URL(rawLink, origin);
        if (parsed.origin === origin && (parsed.pathname.startsWith('/portal/') || parsed.pathname.startsWith('/r/'))) {
          if (parsed.pathname !== window.location.pathname || parsed.search !== window.location.search) {
            window.location.assign(`${parsed.pathname}${parsed.search}${parsed.hash}`);
            return;
          }
        }
      } catch {}
    }
    setNotifOpen(false);
  };

  const loadConversations = useCallback(async () => {
    try {
      const res = await portalApi.listConversations(orgSlug);
      const list = res.conversations || [];
      setConversations(list);
      if (list.length > 0) setSelectedId(cur => cur || list[0].id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load conversations.');
    }
  }, [orgSlug]);

  const loadThread = async (convId: string) => {
    try {
      const res = await portalApi.getConversation(orgSlug, convId);
      setThread({
        conversation: res.conversation,
        messages: res.messages || [],
        attachments: res.attachments || [],
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load conversation.');
    }
  };

  useEffect(() => {
    if (!account) return;
    void loadConversations();
    void loadNotifications();

    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 2000;
    let hasConnectedOnce = false;

    const scheduleReconnect = () => {
      if (cancelled) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const delay = backoffMs;
      backoffMs = Math.min(30_000, backoffMs * 2);
      reconnectTimer = setTimeout(() => {
        if (!cancelled) void openWs();
      }, delay);
    };

    const openWs = async () => {
      if (cancelled) return;
      try {
        const ticketRes = await portalApi.getWsTicket(orgSlug);
        if (cancelled) return;
        const ws = new WebSocket(resolveWebSocketUrl(ticketRes.wsPath, ticketRes.ticket));
        wsRef.current = ws;
        ws.onopen = () => {
          if (cancelled) {
            ws.close();
            return;
          }
          setWsConnected(true);
          backoffMs = 2000;
          if (hasConnectedOnce) {
            void loadConversations();
            void loadNotifications();
          }
          hasConnectedOnce = true;
        };
        ws.onclose = () => {
          if (!cancelled) {
            setWsConnected(false);
            scheduleReconnect();
          }
        };
        ws.onerror = () => {
          if (!cancelled) setWsConnected(false);
          try { ws.close(); } catch {}
        };
        ws.onmessage = ev => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg?.type === 'message.created' || msg?.type === 'conversation.updated') {
              void loadConversations();
              if (msg?.conversationId) {
                setSelectedId(cur => {
                  if (cur && cur === msg.conversationId) void loadThread(cur);
                  return cur;
                });
              }
            } else if (msg?.type === 'notification.created' && msg.payload?.notification) {
              dispatchNotif({ type: 'WS_NOTIFICATION_CREATED', notification: msg.payload.notification });
            } else if (msg?.type === 'notification.updated' && msg.payload) {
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
      } catch {
        if (!cancelled) {
          setWsConnected(false);
          scheduleReconnect();
        }
      }
    };
    void openWs();

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void loadNotifications();
        void loadConversations();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) {
        try { wsRef.current.close(); } catch {}
        wsRef.current = null;
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      setWsConnected(false);
    };
  }, [account?.id, orgSlug, loadConversations, loadNotifications]);

  useEffect(() => {
    if (account && selectedId) void loadThread(selectedId);
  }, [account?.id, selectedId]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthBusy(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      if (authTab === 'REGISTER') {
        const res = await portalApi.register(orgSlug, {
          email,
          password,
          displayName,
          phone: phone.trim() || undefined,
        });
        setAccount(res.account);
        setPrefName(res.account.displayName);
        setNotice(res.linkedExistingCustomer ? 'Account linked to your existing customer profile.' : 'Customer portal account created.');
      } else if (authTab === 'LOGIN') {
        const res = await portalApi.login(orgSlug, { email, password });
        setAccount(res.account);
        setPrefName(res.account.displayName);
      } else {
        const res = await portalApi.requestReset(orgSlug, email);
        setNotice(res.message || 'If an account matches that email, reset instructions were issued.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Authentication failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleCreateConversation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSubject.trim() || !newInitialMsg.trim()) return;
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await portalApi.createConversation(orgSlug, {
        subject: newSubject.trim(),
        initialMessage: newInitialMsg.trim(),
        clientMessageId: `pnew_${Date.now()}`,
      });
      setNewOpen(false);
      setNewSubject('');
      setNewInitialMsg('');
      await loadConversations();
      if (res.conversation?.id) {
        setSelectedId(res.conversation.id);
        await loadThread(res.conversation.id);
      }
      setNotice('Conversation started. Our team has been notified.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to start conversation.');
    } finally {
      setSending(false);
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !draft.trim()) return;
    setSending(true);
    setErrorMsg(null);
    try {
      await portalApi.postMessage(orgSlug, selectedId, draft.trim(), `pmsg_${Date.now()}`);
      setDraft('');
      await Promise.all([loadThread(selectedId), loadConversations()]);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to send message.');
    } finally {
      setSending(false);
    }
  };

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedId) return;
    setUploading(true);
    setErrorMsg(null);
    try {
      await portalApi.uploadAttachment(orgSlug, selectedId, file, draft.trim() || undefined);
      setDraft('');
      setNotice(`Uploaded "${file.name}" securely.`);
      await Promise.all([loadThread(selectedId), loadConversations()]);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Attachment upload rejected.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSavePrefs = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    try {
      const res = await portalApi.updateMe(orgSlug, {
        displayName: prefName.trim() || undefined,
        notificationPrefs: {
          emailReplies: prefEmailReplies,
          portalAlerts: prefPortalAlerts,
          campaignUpdates: prefCampaigns,
        },
      });
      setAccount(res.account);
      setPrefsOpen(false);
      setNotice('Profile and notification preferences saved.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save preferences.');
    }
  };

  const handleLogout = async () => {
    await portalApi.logout(orgSlug);
    setAccount(null);
    setConversations([]);
    setSelectedId(null);
    setThread(null);
    dispatchNotif({ type: 'RESET' });
  };

  const accent = branding?.branding?.primaryColor || '#d4af37';

  if (brandError) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}>
        <div className="glass-panel" style={{ maxWidth: 460, width: '100%', padding: '2rem', textAlign: 'center' }}>
          <h2 style={{ color: '#fff', marginTop: 0 }}>Customer Portal Unavailable</h2>
          <p style={{ color: 'var(--text-muted)' }}>{brandError}</p>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-primary)', color: '#fff', display: 'flex', flexDirection: 'column' }}>
      {/* Portal Top Header */}
      <header
        style={{
          borderBottom: '1px solid var(--border-subtle)',
          background: 'var(--bg-surface)',
          padding: '0.9rem 1.25rem',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', minWidth: 0 }}>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: 'var(--radius-sm)',
              background: 'rgba(212, 175, 55, 0.16)',
              border: `1px solid ${accent}`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <MessageSquare size={18} style={{ color: accent }} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: '1.02rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {branding?.displayName || 'Customer Portal'}
            </div>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
              {branding?.branding?.tagline || 'Secure Customer Communication Portal'} · Powered by VIYAAN CONNECT
            </div>
          </div>
        </div>

        {account && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.3rem',
                fontSize: '0.74rem',
                padding: '0.25rem 0.6rem',
                borderRadius: 999,
                background: wsConnected ? 'rgba(16,185,129,0.14)' : 'rgba(148,163,184,0.14)',
                color: wsConnected ? '#6ee7b7' : '#cbd5e1',
              }}
            >
              {wsConnected ? <Wifi size={12} /> : <WifiOff size={12} />}
              {wsConnected ? 'Live Portal' : 'Connecting...'}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => { setNotifOpen(true); void loadNotifications(); }}
              aria-label={`Notifications${unreadCount > 0 ? `, ${unreadCount} unread` : ''}${notifError ? ', failed to load' : ''}`}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', position: 'relative' }}
            >
              <Bell size={13} />
              <span>Notifications</span>
              {unreadCount > 0 && (
                <span
                  style={{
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
              {notifError && <AlertCircle size={13} color="#fca5a5" aria-hidden="true" />}
            </button>
            {notifError && !notifOpen && (
              <div
                role="status"
                aria-live="polite"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.4rem',
                  padding: '0.22rem 0.55rem',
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
                  onClick={() => void loadNotifications()}
                  aria-label="Retry loading notifications"
                  style={{ padding: '0.1rem 0.45rem', fontSize: '0.72rem', minHeight: 'auto' }}
                >
                  {notifLoading ? 'Retrying…' : 'Retry'}
                </button>
              </div>
            )}
            <button className="btn btn-secondary btn-sm" onClick={() => setPrefsOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
              <Settings size={13} /> Preferences
            </button>
            <button className="btn btn-secondary btn-sm" onClick={handleLogout} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
              <LogOut size={13} /> Sign Out
            </button>
          </div>
        )}
      </header>

      {/* Main Content */}
      <main style={{ flex: 1, maxWidth: 1180, width: '100%', margin: '0 auto', padding: '1.25rem', boxSizing: 'border-box' }}>
        {notice && (
          <div style={{ marginBottom: '0.9rem', padding: '0.7rem 0.9rem', borderRadius: 'var(--radius-sm)', background: 'rgba(16,185,129,0.14)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <CheckCircle2 size={15} /> {notice}
          </div>
        )}
        {errorMsg && (
          <div style={{ marginBottom: '0.9rem', padding: '0.7rem 0.9rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
            {errorMsg}
          </div>
        )}

        {!account ? (
          <div style={{ maxWidth: 440, margin: '2rem auto', background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.5rem' }}>
            <h2 style={{ margin: '0 0 0.35rem 0', fontSize: '1.2rem' }}>
              {authTab === 'LOGIN' ? 'Sign In to Your Portal' : authTab === 'REGISTER' ? 'Create Customer Account' : 'Reset Portal Password'}
            </h2>
            <p style={{ margin: '0 0 1rem 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
              Message {branding?.displayName || 'our team'} directly in your browser. No mobile app needed.
            </p>

            <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '1rem' }}>
              {(['LOGIN', 'REGISTER', 'RESET'] as const).map(tab => (
                <button
                  key={tab}
                  type="button"
                  className={`btn btn-sm ${authTab === tab ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => { setAuthTab(tab); setErrorMsg(null); setNotice(null); }}
                  style={{ flex: 1 }}
                >
                  {tab === 'LOGIN' ? 'Sign In' : tab === 'REGISTER' ? 'Register' : 'Forgot'}
                </button>
              ))}
            </div>

            <form onSubmit={handleAuthSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {authTab === 'REGISTER' && (
                <>
                  <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    Full Name
                    <input className="input" required value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Your full name" style={{ width: '100%', marginTop: 4 }} />
                  </label>
                  <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    Phone (optional)
                    <input className="input" value={phone} onChange={e => setPhone(e.target.value)} placeholder="+91 98400 00000" style={{ width: '100%', marginTop: 4 }} />
                  </label>
                </>
              )}
              <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                Email Address
                <input className="input" type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" style={{ width: '100%', marginTop: 4 }} />
              </label>
              {authTab !== 'RESET' && (
                <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                  Password
                  <input className="input" type="password" required minLength={8} value={password} onChange={e => setPassword(e.target.value)} placeholder="Minimum 8 characters" style={{ width: '100%', marginTop: 4 }} />
                </label>
              )}
              <button type="submit" className="btn btn-primary" disabled={authBusy} style={{ width: '100%', marginTop: '0.25rem' }}>
                {authBusy ? 'Please wait...' : authTab === 'LOGIN' ? 'Sign In' : authTab === 'REGISTER' ? 'Create Account' : 'Send Reset Instructions'}
              </button>
            </form>
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '1rem', alignItems: 'start' }}>
            {/* Left Column: Conversations */}
            <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem', gap: '0.5rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', minWidth: 0 }}>
                  <User size={15} style={{ color: accent }} />
                  <strong style={{ fontSize: '0.92rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {account.displayName}
                  </strong>
                </div>
                <button className="btn btn-primary btn-sm" onClick={() => setNewOpen(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', flexShrink: 0 }}>
                  <Plus size={13} /> New Message
                </button>
              </div>

              {conversations.length === 0 ? (
                <div style={{ padding: '1.5rem 0.75rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
                  No conversations yet. Click <strong>New Message</strong> to reach our team.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {conversations.map(c => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedId(c.id)}
                      style={{
                        textAlign: 'left',
                        width: '100%',
                        padding: '0.75rem',
                        borderRadius: 'var(--radius-sm)',
                        border: selectedId === c.id ? `1px solid ${accent}` : '1px solid var(--border-subtle)',
                        background: selectedId === c.id ? 'rgba(212,175,55,0.1)' : 'var(--bg-surface-raised)',
                        color: '#fff',
                        cursor: 'pointer',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem' }}>
                        <span style={{ fontWeight: 600, fontSize: '0.86rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.subject}</span>
                        <span style={{ fontSize: '0.68rem', padding: '0.12rem 0.45rem', borderRadius: 999, background: 'rgba(255,255,255,0.08)', flexShrink: 0 }}>
                          {c.status}
                        </span>
                      </div>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {c.lastMessagePreview || 'Open conversation'}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </section>

            {/* Right Column: Active Thread */}
            <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0, gridColumn: 'span 1' }}>
              {!thread ? (
                <div style={{ padding: '2.5rem 1rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.88rem' }}>
                  Select a conversation or start a new one to chat securely with {branding?.displayName || 'our team'}.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                  <div style={{ borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.65rem' }}>
                    <h3 style={{ margin: 0, fontSize: '1rem' }}>{thread.conversation?.subject || 'Conversation'}</h3>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 2 }}>
                      Status: <strong>{thread.conversation?.status}</strong>
                    </div>
                  </div>

                  {/* Messages */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem', maxHeight: 420, overflowY: 'auto', paddingRight: 4 }}>
                    {thread.messages.map(m => {
                      const isCust = m.senderType === 'CUSTOMER';
                      const msgAtts = (thread.attachments || []).filter(a => a.messageId === m.id);
                      return (
                        <div
                          key={m.id}
                          style={{
                            alignSelf: isCust ? 'flex-end' : 'flex-start',
                            maxWidth: '88%',
                            padding: '0.7rem 0.85rem',
                            borderRadius: 'var(--radius-sm)',
                            background: isCust ? 'rgba(212,175,55,0.15)' : 'var(--bg-surface-raised)',
                            border: isCust ? '1px solid rgba(212,175,55,0.35)' : '1px solid var(--border-subtle)',
                          }}
                        >
                          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginBottom: 4 }}>
                            {m.senderName || (isCust ? 'You' : 'Support Team')} · {new Date(m.createdAt).toLocaleString()}
                          </div>
                          <div style={{ fontSize: '0.86rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.bodyText}</div>
                          {msgAtts.length > 0 && (
                            <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                              {msgAtts.map(att => (
                                <button
                                  key={att.id}
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => portalApi.downloadAttachment(orgSlug, att.id, att.originalFilename)}
                                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.74rem', alignSelf: 'flex-start' }}
                                >
                                  <Download size={12} /> {att.originalFilename} ({Math.max(1, Math.round(att.sizeBytes / 1024))} KB)
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Composer */}
                  <form onSubmit={handleSendReply} style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', borderTop: '1px solid var(--border-subtle)', paddingTop: '0.75rem' }}>
                    <textarea
                      className="input"
                      rows={3}
                      value={draft}
                      onChange={e => setDraft(e.target.value)}
                      placeholder="Write your reply..."
                      style={{ width: '100%', resize: 'vertical' }}
                    />
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".pdf,.png,.jpg,.jpeg,.webp,.txt,.csv,.xlsx"
                          onChange={handleUploadFile}
                          style={{ display: 'none' }}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={uploading}
                          onClick={() => fileInputRef.current?.click()}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                        >
                          <Paperclip size={13} /> {uploading ? 'Uploading...' : 'Attach File (max 5 MB)'}
                        </button>
                      </div>
                      <button type="submit" className="btn btn-primary btn-sm" disabled={sending || !draft.trim()} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                        <Send size={13} /> {sending ? 'Sending...' : 'Send Reply'}
                      </button>
                    </div>
                  </form>
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {/* New Conversation Modal */}
      {newOpen && (
        <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.68)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem', zIndex: 1000 }}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', maxWidth: 480, width: '100%', padding: '1.25rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Start a New Conversation</h3>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNewOpen(false)} aria-label="Close"><X size={14} /></button>
            </div>
            <form onSubmit={handleCreateConversation} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                Subject
                <input className="input" required maxLength={180} value={newSubject} onChange={e => setNewSubject(e.target.value)} placeholder="e.g., Site visit schedule or document request" style={{ width: '100%', marginTop: 4 }} />
              </label>
              <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                Message
                <textarea className="input" required rows={4} maxLength={4000} value={newInitialMsg} onChange={e => setNewInitialMsg(e.target.value)} placeholder="How can our team help you?" style={{ width: '100%', marginTop: 4 }} />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNewOpen(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={sending}>{sending ? 'Sending...' : 'Start Conversation'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Customer Notifications Modal / History */}
      {notifOpen && (
        <div role="dialog" aria-modal="true" aria-label="Notifications" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.68)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem', zIndex: 1000 }}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', maxWidth: 560, width: '100%', maxHeight: '82vh', display: 'flex', flexDirection: 'column', padding: '1.25rem', gap: '0.85rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Bell size={16} style={{ color: accent }} />
                <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Notifications</h3>
                {unreadCount > 0 && (
                  <span style={{ padding: '0.1rem 0.5rem', borderRadius: 999, background: 'rgba(239,68,68,0.18)', color: '#fca5a5', fontSize: '0.74rem', fontWeight: 700 }}>
                    {unreadCount} unread
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <button type="button" className="btn btn-secondary btn-sm" disabled={notifLoading} onClick={() => void loadNotifications()}>
                  <RefreshCw size={12} /> {notifLoading ? '…' : 'Refresh'}
                </button>
                {unreadCount > 0 && (
                  <button type="button" className="btn btn-primary btn-sm" disabled={markingAllRead} onClick={() => void handleMarkAllNotificationsRead()}>
                    <CheckCheck size={12} /> {markingAllRead ? 'Marking…' : 'Mark all read'}
                  </button>
                )}
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNotifOpen(false)} aria-label="Close">
                  <X size={14} />
                </button>
              </div>
            </div>

            {notifError && (
              <div role="alert" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.6rem', padding: '0.65rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.82rem' }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <AlertCircle size={14} /> {notifError}
                </span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadNotifications()}>
                  Retry
                </button>
              </div>
            )}

            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.5rem', flex: 1 }}>
              {notifications.length === 0 && !notifLoading && !notifError ? (
                <p style={{ margin: '1rem 0', textAlign: 'center', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                  You have no notifications yet.
                </p>
              ) : (
                notifications.map(notif => (
                  <div
                    key={notif.id}
                    style={{
                      padding: '0.75rem 0.85rem',
                      borderRadius: 'var(--radius-sm)',
                      background: notif.isRead ? 'rgba(255,255,255,0.02)' : 'rgba(56,189,248,0.08)',
                      border: notif.isRead ? '1px solid var(--border-subtle)' : `1px solid ${accent}66`,
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      gap: '0.65rem',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => handleNotificationClick(notif)}
                      style={{ flex: 1, textAlign: 'left', background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit' }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', marginBottom: 3 }}>
                        {!notif.isRead && <span style={{ width: 7, height: 7, borderRadius: 999, background: accent, display: 'inline-block' }} />}
                        <strong style={{ fontSize: '0.88rem' }}>{notif.title}</strong>
                        <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                          {notif.createdAt ? new Date(notif.createdAt).toLocaleString() : ''}
                        </span>
                      </div>
                      <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>{notif.body}</p>
                    </button>
                    {!notif.isRead && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={markingNotifId === notif.id}
                        onClick={() => void handleMarkNotificationRead(notif.id)}
                        style={{ flexShrink: 0 }}
                      >
                        <CheckCircle2 size={12} /> {markingNotifId === notif.id ? '…' : 'Read'}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>

            {notifHasMore && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-subtle)', paddingTop: '0.6rem' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  Showing {notifications.length} of {notifTotal}
                </span>
                <button type="button" className="btn btn-secondary btn-sm" disabled={notifLoadingMore} onClick={() => void handleLoadMoreNotifications()}>
                  {notifLoadingMore ? 'Loading…' : 'Load older notifications'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Profile & Notification Preferences Modal */}
      {prefsOpen && (
        <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.68)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem', zIndex: 1000 }}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', maxWidth: 440, width: '100%', padding: '1.25rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Profile & Notification Preferences</h3>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPrefsOpen(false)} aria-label="Close"><X size={14} /></button>
            </div>
            <form onSubmit={handleSavePrefs} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <label style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                Display Name
                <input className="input" required value={prefName} onChange={e => setPrefName(e.target.value)} style={{ width: '100%', marginTop: 4 }} />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.84rem' }}>
                <input type="checkbox" checked={prefEmailReplies} onChange={e => setPrefEmailReplies(e.target.checked)} />
                Email me when staff reply to my conversations
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.84rem' }}>
                <input type="checkbox" checked={prefPortalAlerts} onChange={e => setPrefPortalAlerts(e.target.checked)} />
                Real-time portal alerts when signed in
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.84rem' }}>
                <input type="checkbox" checked={prefCampaigns} onChange={e => setPrefCampaigns(e.target.checked)} />
                Receive product & community announcements
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.35rem' }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPrefsOpen(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary btn-sm">Save Preferences</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
