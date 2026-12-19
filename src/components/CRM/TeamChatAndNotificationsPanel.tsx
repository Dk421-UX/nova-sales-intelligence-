// VIYAAN CONNECT Phase 4 — Internal Team Chat, Unified Notification Feed & SMTP Transactional Monitor
// Strictly STAFF-ONLY. Customers never have access to team channels or messages.

import React, { useEffect, useState } from 'react';
import { Bell, Mail, MessageSquare, Plus, Send, CheckCircle2, Trash2, RefreshCw } from 'lucide-react';
import { connectApi } from '../../services/connectApi.ts';

interface Props {
  organizationId?: string;
  isAdmin?: boolean;
}

export const TeamChatAndNotificationsPanel: React.FC<Props> = ({ organizationId, isAdmin = false }) => {
  const [channels, setChannels] = useState<any[]>([]);
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [newChannelName, setNewChannelName] = useState('');
  const [msgDraft, setMsgDraft] = useState('');
  const [notifications, setNotifications] = useState<any[]>([]);
  const [prefs, setPrefs] = useState({ inAppEnabled: true, emailEnabled: true, pushEnabled: false });
  const [emailLogs, setEmailLogs] = useState<any[]>([]);
  const [smtpResult, setSmtpResult] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAll = async () => {
    try {
      const [chRes, nRes, pRes, eRes] = await Promise.all([
        connectApi.listTeamChannels(),
        connectApi.listNotifications(),
        connectApi.getNotificationPreferences(),
        connectApi.listEmailLogs(),
      ]);
      const chs = chRes.channels || [];
      setChannels(chs);
      if (chs.length > 0) setSelectedChannelId(cur => cur || chs[0].id);
      setNotifications(nRes.notifications || []);
      if (pRes.preferences) {
        setPrefs({
          inAppEnabled: Boolean(pRes.preferences.inAppEnabled),
          emailEnabled: Boolean(pRes.preferences.emailEnabled),
          pushEnabled: Boolean(pRes.preferences.pushEnabled),
        });
      }
      setEmailLogs(eRes.logs || []);
      setErrorMsg(null);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load internal team chat & alerts.');
    }
  };

  const loadMessages = async (channelId: string) => {
    try {
      const res = await connectApi.listTeamMessages(channelId);
      setMessages(res.messages || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load channel messages.');
    }
  };

  useEffect(() => {
    setChannels([]);
    setSelectedChannelId(null);
    setMessages([]);
    void loadAll();
  }, [organizationId]);

  useEffect(() => {
    if (selectedChannelId) void loadMessages(selectedChannelId);
  }, [selectedChannelId]);

  const handleCreateChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newChannelName.trim()) return;
    try {
      const res = await connectApi.createTeamChannel({ name: newChannelName.trim(), channelType: 'TEAM_CHANNEL' });
      setNewChannelName('');
      setNotice(`Created internal channel #${res.channel.name}.`);
      await loadAll();
      setSelectedChannelId(res.channel.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not create team channel.');
    }
  };

  const handleSendTeamMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedChannelId || !msgDraft.trim()) return;
    try {
      await connectApi.postTeamMessage(selectedChannelId, msgDraft.trim());
      setMsgDraft('');
      await loadMessages(selectedChannelId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not send team message.');
    }
  };

  const handleSavePrefs = async (next: typeof prefs) => {
    setPrefs(next);
    try {
      await connectApi.updateNotificationPreferences(next);
      setNotice('Notification preferences updated.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not update preferences.');
    }
  };

  const handleTestSmtp = async () => {
    setSmtpResult(null);
    try {
      const res = await connectApi.testSmtpConnection();
      setSmtpResult(res.message);
    } catch (err: any) {
      setSmtpResult(err?.message || 'SMTP test failed.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%' }}>
      {notice && (
        <div style={{ padding: '0.65rem 0.9rem', borderRadius: 'var(--radius-sm)', background: 'rgba(16,185,129,0.14)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.83rem' }}>
          {notice}
        </div>
      )}
      {errorMsg && (
        <div style={{ padding: '0.65rem 0.9rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.83rem' }}>
          {errorMsg}
        </div>
      )}

      {/* Internal Team Messaging */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem' }}>
        <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff' }}>
              <MessageSquare size={15} style={{ color: 'var(--brand-gold)' }} /> Internal Staff Channels
            </strong>
            <button type="button" className="btn btn-secondary btn-sm" onClick={loadAll} aria-label="Refresh"><RefreshCw size={13} /></button>
          </div>

          <form onSubmit={handleCreateChannel} style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.75rem' }}>
            <input className="input" value={newChannelName} onChange={e => setNewChannelName(e.target.value)} placeholder="New channel (e.g., site-visits)" style={{ flex: 1, minWidth: 0 }} />
            <button type="submit" className="btn btn-primary btn-sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
              <Plus size={13} /> Add
            </button>
          </form>

          {channels.length === 0 ? (
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>No internal team channels yet. Create one above to collaborate privately (never visible to customers).</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
              {channels.map(ch => (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => setSelectedChannelId(ch.id)}
                  style={{
                    textAlign: 'left',
                    padding: '0.6rem 0.75rem',
                    borderRadius: 'var(--radius-sm)',
                    border: selectedChannelId === ch.id ? '1px solid var(--brand-gold)' : '1px solid var(--border-subtle)',
                    background: selectedChannelId === ch.id ? 'rgba(212,175,55,0.12)' : 'var(--bg-surface-raised)',
                    color: '#fff',
                    cursor: 'pointer',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                  }}
                >
                  <span style={{ fontWeight: 600, fontSize: '0.84rem' }}># {ch.name}</span>
                  {Number(ch.unread_count || 0) > 0 && (
                    <span style={{ fontSize: '0.7rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'var(--brand-gold)', color: '#111', fontWeight: 700 }}>
                      {ch.unread_count}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </section>

        <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0 }}>
          <strong style={{ display: 'block', marginBottom: '0.75rem', color: '#fff' }}>Channel Discussion (Staff Only)</strong>
          {!selectedChannelId ? (
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>Select or create a channel to start internal team messaging.</p>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: 300, overflowY: 'auto', marginBottom: '0.75rem' }}>
                {messages.map(m => (
                  <div key={m.id} style={{ padding: '0.6rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: 3 }}>
                      <span><strong style={{ color: '#e2e8f0' }}>{m.sender_name}</strong> · {new Date(m.created_at).toLocaleString()}</span>
                      {!m.deleted_at && (
                        <button
                          type="button"
                          onClick={async () => { await connectApi.deleteTeamMessage(m.id); await loadMessages(selectedChannelId); }}
                          style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: 0 }}
                          aria-label="Delete message"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: '0.84rem', color: m.deleted_at ? 'var(--text-muted)' : '#fff', whiteSpace: 'pre-wrap' }}>{m.body_text}</div>
                  </div>
                ))}
              </div>
              <form onSubmit={handleSendTeamMessage} style={{ display: 'flex', gap: '0.45rem' }}>
                <input className="input" value={msgDraft} onChange={e => setMsgDraft(e.target.value)} placeholder="Message your team privately..." style={{ flex: 1, minWidth: 0 }} />
                <button type="submit" className="btn btn-primary btn-sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                  <Send size={13} /> Send
                </button>
              </form>
            </>
          )}
        </section>
      </div>

      {/* Unified Notifications + SMTP Health */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem' }}>
        <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0 }}>
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff', marginBottom: '0.7rem' }}>
            <Bell size={15} style={{ color: 'var(--brand-gold)' }} /> Notifications & Preferences
          </strong>
          <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.8rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
              <input type="checkbox" checked={prefs.inAppEnabled} onChange={e => handleSavePrefs({ ...prefs, inAppEnabled: e.target.checked })} /> In-App
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
              <input type="checkbox" checked={prefs.emailEnabled} onChange={e => handleSavePrefs({ ...prefs, emailEnabled: e.target.checked })} /> Email Alerts
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
              <input type="checkbox" checked={prefs.pushEnabled} onChange={e => handleSavePrefs({ ...prefs, pushEnabled: e.target.checked })} /> Browser Push
            </label>
          </div>
          {notifications.length === 0 ? (
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>You are all caught up — no unread notifications.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: 220, overflowY: 'auto' }}>
              {notifications.map(n => (
                <div key={n.id} style={{ padding: '0.6rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: '0.82rem', color: '#fff' }}>{n.title}</div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{n.body_text}</div>
                  </div>
                  {n.status !== 'READ' && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={async () => { await connectApi.markNotificationRead(n.id); await loadAll(); }}
                      style={{ flexShrink: 0 }}
                    >
                      <CheckCircle2 size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.7rem', gap: '0.5rem', flexWrap: 'wrap' }}>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff' }}>
              <Mail size={15} style={{ color: 'var(--brand-gold)' }} /> Transactional SMTP & Email Log
            </strong>
            {isAdmin && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleTestSmtp}>Test SMTP Connection</button>
            )}
          </div>
          {smtpResult && (
            <div style={{ marginBottom: '0.65rem', padding: '0.55rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'rgba(59,130,246,0.14)', border: '1px solid rgba(59,130,246,0.35)', fontSize: '0.8rem', color: '#bfdbfe' }}>
              {smtpResult}
            </div>
          )}
          {emailLogs.length === 0 ? (
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>No transactional emails logged yet. Configure SMTP in Channel Setup to enable live email notifications.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', maxHeight: 220, overflowY: 'auto' }}>
              {emailLogs.slice(0, 10).map(log => (
                <div key={log.id} style={{ padding: '0.5rem 0.65rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', fontSize: '0.78rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <strong style={{ color: '#fff' }}>{log.template_key}</strong>
                    <span style={{ color: log.status === 'SENT' ? '#6ee7b7' : '#fcd34d' }}>{log.status}</span>
                  </div>
                  <div style={{ color: 'var(--text-muted)' }}>{log.to_email} · {log.subject}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
