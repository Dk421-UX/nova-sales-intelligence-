import React, { useEffect, useState } from 'react';
import {
  Bell,
  Building2,
  CheckCircle2,
  FileText,
  Lock,
  Mail,
  MessageSquare,
  Phone,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { api } from '../../services/api.ts';

interface CustomerRelationshipSpaceViewProps {
  token: string;
  onOpenPortal: (orgSlug: string) => void;
  onReturnHome: () => void;
}

const PORTAL_TOKEN_STORAGE_KEY = 'viyaan_portal_access_token';

export const CustomerRelationshipSpaceView: React.FC<CustomerRelationshipSpaceViewProps> = ({
  token,
  onOpenPortal,
  onReturnHome,
}) => {
  const [overview, setOverview] = useState<any | null>(null);
  const [workspace, setWorkspace] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [activeTab, setActiveTab] = useState<'purchases' | 'projects' | 'documents' | 'messages' | 'assistant' | 'notifications'>('purchases');
  const [portalJwtState, setPortalJwtState] = useState<string>('');
  const [aiMessages, setAiMessages] = useState<any[]>([]);
  const [aiConvId, setAiConvId] = useState<string | null>(null);
  const [aiQuestion, setAiQuestion] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [custNotifications, setCustNotifications] = useState<any[]>([]);
  const [custUnread, setCustUnread] = useState(0);
  const [custPrefs, setCustPrefs] = useState<any | null>(null);
  const [pushBanner, setPushBanner] = useState<string | null>(null);
  const [pushPermDenied, setPushPermDenied] = useState(() => typeof Notification !== 'undefined' && Notification.permission === 'denied');

  const loadCustomerAuxData = async (jwt: string) => {
    const [hist, notifRes] = await Promise.all([
      api.getCustomerCompanionHistory(token, jwt).catch(() => ({ conversationId: null, messages: [] })),
      api.getCustomerRelationshipNotifications(token, jwt).catch(() => ({ notifications: [], unreadCount: 0, preferences: null })),
    ]);
    setAiConvId(hist.conversationId || null);
    setAiMessages(hist.messages || []);
    setCustNotifications(notifRes.notifications || []);
    setCustUnread(notifRes.unreadCount || 0);
    setCustPrefs(notifRes.preferences || null);
  };

  const tryLoadVerifiedWorkspace = async (portalJwt: string) => {
    try {
      const res = await api.getVerifiedRelationshipSpace(token, portalJwt);
      setWorkspace(res.workspace);
      setPortalJwtState(portalJwt);
      setAuthError(null);
      void loadCustomerAuxData(portalJwt);
      return true;
    } catch {
      return false;
    }
  };

  const handleAskCompanion = async (e: React.FormEvent, preset?: string) => {
    e.preventDefault();
    const q = (preset || aiQuestion).trim();
    if (!q || !portalJwtState) return;
    setAiLoading(true);
    setHandoffNotice(null);
    try {
      const res = await api.askCustomerCompanion(token, portalJwtState, { question: q, conversationId: aiConvId });
      setAiConvId(res.conversationId);
      setAiMessages(prev => [
        ...prev,
        { id: `u_${Date.now()}`, role: 'CUSTOMER', content: q, evidence: [] },
        { id: res.messageId, role: 'ASSISTANT', content: res.reply, evidence: res.evidence || [] },
      ]);
      setAiQuestion('');
    } finally {
      setAiLoading(false);
    }
  };

  const handleRequestHuman = async () => {
    if (!portalJwtState) return;
    const res = await api.requestCustomerHumanHandoff(token, portalJwtState, 'Customer requested human representative from Relationship Space.');
    setHandoffNotice(res.message || 'Our team has been notified.');
  };

  const handleEnableBrowserPush = async () => {
    if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
      setPushBanner('Browser notifications are not supported on this device; updates remain available in your in-app Notification Center.');
      return;
    }
    if (Notification.permission === 'denied') {
      setPushPermDenied(true);
      setPushBanner('Browser notifications were previously blocked in browser settings. You can still read all updates here.');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      if (perm === 'denied') setPushPermDenied(true);
      setPushBanner('Browser notifications remain disabled. Your updates are always available in-app.');
      return;
    }
    try {
      await navigator.serviceWorker.register('/sw.js');
      await api.updateCustomerRelationshipPrefs(token, portalJwtState, { webPushEnabled: true });
      setPushBanner('Browser notifications enabled for this device.');
      await loadCustomerAuxData(portalJwtState);
    } catch {
      setPushBanner('Enabled in-app preference; push subscription will activate on HTTPS origin.');
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api
      .getPublicRelationshipSpace(token)
      .then(async res => {
        if (!active) return;
        setOverview(res.overview);
        const storedJwt = sessionStorage.getItem(PORTAL_TOKEN_STORAGE_KEY) || localStorage.getItem(PORTAL_TOKEN_STORAGE_KEY);
        if (storedJwt) {
          await tryLoadVerifiedWorkspace(storedJwt);
        }
      })
      .catch((err: any) => {
        if (active) setError(err?.message || 'This relationship link is invalid or no longer active.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);

  const handleVerifySignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!overview?.organization?.slug) return;
    setVerifying(true);
    setAuthError(null);
    try {
      const loginRes = await fetch(`/api/portal/${encodeURIComponent(overview.organization.slug)}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const loginData = await loginRes.json();
      const portalJwt = loginData?.token || loginData?.accessToken;
      if (!loginRes.ok || !portalJwt) {
        throw new Error(loginData?.error?.message || 'Verification sign-in failed.');
      }
      sessionStorage.setItem(PORTAL_TOKEN_STORAGE_KEY, portalJwt);
      const ok = await tryLoadVerifiedWorkspace(portalJwt);
      if (!ok) {
        throw new Error('This account is not authorized to view this customer relationship space.');
      }
      setPassword('');
    } catch (err: any) {
      setAuthError(err?.message || 'Unable to verify customer identity.');
    } finally {
      setVerifying(false);
    }
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem', color: '#cbd5e1' }}>
        Loading your relationship space...
      </div>
    );
  }

  if (error || !overview) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}>
        <div className="card" style={{ maxWidth: 460, width: '100%', padding: '1.5rem', textAlign: 'center' }}>
          <Lock size={28} color="#f87171" style={{ marginBottom: '0.75rem' }} />
          <h2 style={{ margin: '0 0 0.5rem', fontSize: '1.15rem', color: '#fff' }}>Relationship Link Unavailable</h2>
          <p style={{ margin: '0 0 1rem', fontSize: '0.88rem', color: '#94a3b8' }}>
            {error || 'This link may have been rotated, revoked, or mistyped.'}
          </p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onReturnHome}>
            Return Home
          </button>
        </div>
      </div>
    );
  }

  const org = workspace?.organization || overview.organization;

  return (
    <div style={{ minHeight: '100vh', padding: '1.25rem', maxWidth: 960, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      {/* Header Banner */}
      <div
        className="card"
        style={{
          padding: '1.25rem 1.4rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.75rem',
          borderLeft: `4px solid ${org.primaryColor || '#d4af37'}`,
        }}
      >
        <div>
          <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#94a3b8' }}>
            Permanent Customer Relationship Space
          </div>
          <h1 style={{ margin: '0.2rem 0 0', fontSize: '1.35rem', color: '#f8fafc' }}>{org.displayName}</h1>
          {org.tagline && <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: '#94a3b8' }}>{org.tagline}</p>}
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {org.supportPhone && (
            <a href={`tel:${org.supportPhone}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
              <Phone size={13} /> {org.supportPhone}
            </a>
          )}
          {org.supportEmail && (
            <a href={`mailto:${org.supportEmail}`} className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
              <Mail size={13} /> Support
            </a>
          )}
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenPortal(org.slug)}>
            <MessageSquare size={13} /> Open Support Portal
          </button>
        </div>
      </div>

      {/* Unverified Safe Overview + Verification Gate */}
      {!workspace ? (
        <div className="card" style={{ padding: '1.4rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <ShieldCheck size={20} color="#34d399" />
            <h2 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>
              Welcome, {overview.greetingName}
            </h2>
          </div>
          <p style={{ margin: 0, fontSize: '0.86rem', color: '#cbd5e1', lineHeight: 1.55 }}>
            {overview.securityNotice}
          </p>

          <form onSubmit={handleVerifySignIn} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', maxWidth: 420 }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.76rem', color: '#94a3b8', marginBottom: '0.25rem' }}>
                Customer Portal Email
              </label>
              <input
                type="email"
                required
                placeholder="you@example.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
                style={{ width: '100%' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.76rem', color: '#94a3b8', marginBottom: '0.25rem' }}>
                Password
              </label>
              <input
                type="password"
                required
                placeholder="Enter your portal password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                style={{ width: '100%' }}
              />
            </div>
            {authError && (
              <div style={{ fontSize: '0.8rem', color: '#fca5a5', padding: '0.5rem 0.75rem', borderRadius: 6, background: 'rgba(239,68,68,0.12)' }}>
                {authError}
              </div>
            )}
            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
              <button type="submit" className="btn btn-primary btn-sm" disabled={verifying}>
                <Lock size={13} /> {verifying ? 'Verifying...' : 'Verify & Open My Space'}
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpenPortal(org.slug)}>
                New Customer? Register in Portal
              </button>
            </div>
          </form>
        </div>
      ) : (
        <>
          {/* Verified Customer Profile Bar */}
          <div className="card" style={{ padding: '1rem 1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
              <CheckCircle2 size={18} color="#34d399" />
              <strong style={{ color: '#fff', fontSize: '0.98rem' }}>{workspace.profile.displayName}</strong>
              {workspace.profile.city && <span style={{ fontSize: '0.8rem', color: '#94a3b8' }}>• {workspace.profile.city}</span>}
              <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: 999, background: 'rgba(16,185,129,0.14)', color: '#34d399' }}>
                Verified Relationship
              </span>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              {[
                { id: 'purchases', label: `Purchases & Bookings (${workspace.purchasesAndBookings.length})`, icon: Sparkles },
                { id: 'projects', label: `Projects (${workspace.relevantItems.length})`, icon: Building2 },
                { id: 'documents', label: `Documents & Updates (${workspace.authorizedDocuments.length + workspace.updates.length})`, icon: FileText },
                { id: 'messages', label: `Messages (${workspace.communicationHistory.length})`, icon: MessageSquare },
                { id: 'assistant', label: 'AI Companion', icon: Sparkles },
                { id: 'notifications', label: `Notifications${custUnread > 0 ? ` (${custUnread})` : ''}`, icon: Bell },
              ].map(t => (
                <button
                  key={t.id}
                  type="button"
                  className={activeTab === t.id ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'}
                  onClick={() => setActiveTab(t.id as any)}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          {/* Tab Content */}
          {activeTab === 'purchases' && (
            <div className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
              <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>Your Purchases & Bookings</h3>
              {workspace.purchasesAndBookings.length === 0 ? (
                <p style={{ margin: 0, fontSize: '0.84rem', color: '#94a3b8' }}>No purchases or bookings recorded yet.</p>
              ) : (
                workspace.purchasesAndBookings.map((pb: any) => (
                  <div key={pb.id} style={{ padding: '0.8rem 0.95rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div>
                      <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{pb.projectOrGroupName} — {pb.referenceLabel}</strong>
                      <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                        {pb.category || 'Unit'} · Status: <strong style={{ color: '#34d399' }}>{pb.status}</strong>
                        {pb.purchaseDate ? ` · ${pb.purchaseDate}` : ''}
                      </div>
                    </div>
                    {pb.amount != null && (
                      <div style={{ fontWeight: 700, color: '#d4af37', fontSize: '0.9rem' }}>
                        ₹{Number(pb.amount).toLocaleString()}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'projects' && (
            <div className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
              <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>Relevant Projects & Properties</h3>
              {workspace.relevantItems.length === 0 ? (
                <p style={{ margin: 0, fontSize: '0.84rem', color: '#94a3b8' }}>No linked projects available yet.</p>
              ) : (
                workspace.relevantItems.map((it: any) => (
                  <div key={it.id} style={{ padding: '0.8rem 0.95rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)' }}>
                    <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{it.title}</strong>
                    <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                      {[it.category, it.location, it.city, it.status].filter(Boolean).join(' • ')}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'documents' && (
            <div className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>Authorized Documents & Important Updates</h3>
              {workspace.authorizedDocuments.length === 0 && workspace.updates.length === 0 ? (
                <p style={{ margin: 0, fontSize: '0.84rem', color: '#94a3b8' }}>No published documents or updates yet.</p>
              ) : (
                <>
                  {workspace.authorizedDocuments.map((doc: any) => (
                    <div key={doc.id} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div>
                        <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{doc.title}</strong>
                        <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>{doc.projectOrGroupName || doc.documentType}</div>
                      </div>
                      <a href={doc.url} target="_blank" rel="noreferrer" className="btn btn-secondary btn-sm" style={{ textDecoration: 'none' }}>
                        View Document
                      </a>
                    </div>
                  ))}
                  {workspace.updates.map((u: any) => (
                    <div key={u.id} style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)' }}>
                      <strong style={{ color: '#e2e8f0', fontSize: '0.86rem' }}>{u.title}</strong>
                      <div style={{ fontSize: '0.78rem', color: '#cbd5e1', marginTop: '0.2rem' }}>{u.summary}</div>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}

          {activeTab === 'messages' && (
            <div className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>Communication History</h3>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenPortal(org.slug)}>
                  Message Support Team
                </button>
              </div>
              {workspace.communicationHistory.length === 0 ? (
                <p style={{ margin: 0, fontSize: '0.84rem', color: '#94a3b8' }}>No public messages recorded yet.</p>
              ) : (
                workspace.communicationHistory.map((m: any) => (
                  <div key={m.id} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', color: '#94a3b8', marginBottom: '0.25rem' }}>
                      <span><strong style={{ color: m.senderRole === 'CUSTOMER' ? '#7dd3fc' : '#34d399' }}>{m.senderRole === 'CUSTOMER' ? 'You' : org.displayName}</strong> · {m.subject}</span>
                      <span>{new Date(m.createdAt).toLocaleString()}</span>
                    </div>
                    <div style={{ fontSize: '0.84rem', color: '#e2e8f0' }}>{m.bodyText}</div>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'assistant' && (
            <div className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>{org.displayName} Relationship Assistant</h3>
                  <p style={{ margin: '0.2rem 0 0', fontSize: '0.78rem', color: '#94a3b8' }}>
                    Grounded strictly in your verified bookings, authorized documents, and company knowledge.
                  </p>
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={handleRequestHuman}>
                  Request Human Representative
                </button>
              </div>
              {handoffNotice && (
                <div style={{ padding: '0.6rem 0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', color: '#6ee7b7', fontSize: '0.8rem' }}>
                  {handoffNotice}
                </div>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                {['What is my current booking status?', 'Show my authorized documents', 'Summarize my linked projects'].map(q => (
                  <button key={q} type="button" className="btn btn-secondary btn-sm" disabled={aiLoading} onClick={e => handleAskCompanion(e as any, q)}>
                    {q}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem', maxHeight: 340, overflowY: 'auto' }}>
                {aiMessages.length === 0 ? (
                  <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>Ask a question about your bookings, updates, documents, or projects.</div>
                ) : (
                  aiMessages.map(m => (
                    <div key={m.id} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: m.role === 'CUSTOMER' ? 'rgba(56,189,248,0.1)' : 'rgba(15,23,42,0.6)', border: '1px solid rgba(148,163,184,0.16)' }}>
                      <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginBottom: 4 }}>{m.role === 'CUSTOMER' ? 'You' : `${org.displayName} Assistant`}</div>
                      <div style={{ fontSize: '0.84rem', color: '#f8fafc', lineHeight: 1.5 }}>{m.content}</div>
                      {Array.isArray(m.evidence) && m.evidence.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginTop: 6 }}>
                          {m.evidence.map((ev: any, idx: number) => (
                            <span key={idx} style={{ fontSize: '0.68rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(148,163,184,0.14)', color: '#cbd5e1' }}>
                              Source: {ev.detail}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
              <form onSubmit={handleAskCompanion} style={{ display: 'flex', gap: '0.5rem' }}>
                <input
                  type="text"
                  placeholder="Ask about your bookings, documents, or updates..."
                  value={aiQuestion}
                  onChange={e => setAiQuestion(e.target.value)}
                  style={{ flex: 1 }}
                />
                <button type="submit" className="btn btn-primary btn-sm" disabled={aiLoading}>
                  <Send size={13} /> {aiLoading ? 'Thinking...' : 'Ask'}
                </button>
              </form>
            </div>
          )}

          {activeTab === 'notifications' && (
            <div className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>Your Notifications &amp; Preferences</h3>
                {custUnread > 0 && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={async () => {
                      await api.markAllCustomerNotificationsRead(token, portalJwtState);
                      await loadCustomerAuxData(portalJwtState);
                    }}
                  >
                    Mark All Read
                  </button>
                )}
              </div>

              {/* Non-intrusive Value-First Browser Notification Opt-In */}
              {!pushPermDenied && !custPrefs?.webPushEnabled && (
                <div style={{ padding: '0.85rem 1rem', borderRadius: 8, background: 'rgba(56,189,248,0.09)', border: '1px solid rgba(56,189,248,0.25)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                  <div style={{ fontSize: '0.8rem', color: '#e0f2fe', maxWidth: 560 }}>
                    <strong>Stay updated with instant browser notifications (optional):</strong> Receive real-time alerts when your booking status changes, new documents are published, or our team replies. You can turn this off anytime.
                  </div>
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleEnableBrowserPush}>
                    <Bell size={13} /> Enable Browser Alerts
                  </button>
                </div>
              )}
              {pushBanner && <div style={{ fontSize: '0.8rem', color: '#7dd3fc' }}>{pushBanner}</div>}

              {custPrefs && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', fontSize: '0.8rem', color: '#cbd5e1', padding: '0.7rem 0.85rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)' }}>
                  {[
                    ['webPushEnabled', 'Browser Push'],
                    ['emailEnabled', 'Email'],
                    ['whatsappEnabled', 'WhatsApp'],
                    ['smsEnabled', 'SMS'],
                  ].map(([k, lbl]) => (
                    <label key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(custPrefs[k])}
                        onChange={async e => {
                          await api.updateCustomerRelationshipPrefs(token, portalJwtState, { [k]: e.target.checked });
                          await loadCustomerAuxData(portalJwtState);
                        }}
                      />
                      {lbl}
                    </label>
                  ))}
                </div>
              )}

              {custNotifications.length === 0 ? (
                <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No notifications yet.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {custNotifications.map(n => (
                    <div key={n.id} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: n.isRead ? 'rgba(15,23,42,0.4)' : 'rgba(16,185,129,0.08)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <div>
                        <strong style={{ color: '#fff', fontSize: '0.86rem' }}>{n.title}</strong>
                        <div style={{ fontSize: '0.79rem', color: '#cbd5e1' }}>{n.body}</div>
                      </div>
                      {!n.isRead && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={async () => {
                            await api.markCustomerNotificationRead(token, portalJwtState, n.id);
                            await loadCustomerAuxData(portalJwtState);
                          }}
                        >
                          Read
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
