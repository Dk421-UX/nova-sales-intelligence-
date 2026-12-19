import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Inbox,
  Lock,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { connectApi } from '../../services/connectApi.ts';

interface SharedInboxWorkspaceProps {
  organizationId?: string;
  isAdmin?: boolean;
}

const CHANNEL_LABELS: Record<string, string> = {
  PORTAL_CHAT: 'Portal Chat',
  WHATSAPP_OFFICIAL: 'WhatsApp',
  EMAIL_SMTP: 'Email',
  SMS_DLT: 'SMS DLT',
  TELEGRAM_BOT: 'Telegram',
};

export const SharedInboxWorkspace: React.FC<SharedInboxWorkspaceProps> = ({
  organizationId,
  isAdmin = false,
}) => {
  const epochRef = useRef(0);
  const wsRef = useRef<WebSocket | null>(null);

  const [summary, setSummary] = useState<any | null>(null);
  const [teams, setTeams] = useState<any[]>([]);
  const [conversations, setConversations] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<{ conversation: any; messages: any[] } | null>(null);
  const [statusFilter, setStatusFilter] = useState<string>('OPEN');
  const [assignedFilter, setAssignedFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [wsConnected, setWsConnected] = useState(false);

  // Composer state
  const [composerMode, setComposerMode] = useState<'PUBLIC' | 'INTERNAL_NOTE'>('PUBLIC');
  const [draftText, setDraftText] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // New conversation modal
  const [newConvOpen, setNewConvOpen] = useState(false);
  const [customers, setCustomers] = useState<any[]>([]);
  const [newCustomerId, setNewCustomerId] = useState('');
  const [newChannel, setNewChannel] = useState('PORTAL_CHAT');
  const [newSubject, setNewSubject] = useState('');
  const [newTeamId, setNewTeamId] = useState('');
  const [newInitialMsg, setNewInitialMsg] = useState('');
  const [creatingConv, setCreatingConv] = useState(false);

  // New team quick form
  const [teamName, setTeamName] = useState('');
  const [creatingTeam, setCreatingTeam] = useState(false);

  const loadInbox = async (epoch = epochRef.current) => {
    try {
      const [sumRes, teamRes, listRes] = await Promise.all([
        connectApi.getHubSummary(),
        connectApi.listTeams(),
        connectApi.listInbox({
          status: statusFilter,
          assignedTo: assignedFilter,
          q: searchQuery,
        }),
      ]);
      if (epoch !== epochRef.current) return;
      setSummary(sumRes.summary || null);
      setTeams(teamRes.teams || []);
      const rows = listRes.conversations || [];
      setConversations(rows);
      if (rows.length > 0) {
        setSelectedId(cur => cur || rows[0].id);
      }
      setErrorMsg(null);
    } catch (err: any) {
      if (epoch !== epochRef.current) return;
      setErrorMsg(err?.message || 'Unable to load Shared Business Inbox.');
    }
  };

  const loadThread = async (convId: string, epoch = epochRef.current) => {
    try {
      const res = await connectApi.getConversation(convId);
      if (epoch !== epochRef.current) return;
      setSelectedDetail({ conversation: res.conversation, messages: res.messages || [] });
    } catch (err: any) {
      if (epoch !== epochRef.current) return;
      setErrorMsg(err?.message || 'Unable to load conversation thread.');
    }
  };

  // Reset state cleanly on organization switch + establish ticket-authenticated WebSocket
  useEffect(() => {
    const epoch = ++epochRef.current;
    setSummary(null);
    setTeams([]);
    setConversations([]);
    setSelectedId(null);
    setSelectedDetail(null);
    setNotice(null);
    setErrorMsg(null);
    void loadInbox(epoch);

    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReconnect = () => {
      if (cancelled || epoch !== epochRef.current || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!cancelled && epoch === epochRef.current) {
          void connectWs();
        }
      }, 5000);
    };
    const connectWs = async () => {
      try {
        const ticketRes = await connectApi.getWsTicket();
        if (cancelled || epoch !== epochRef.current) return;
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${proto}//${window.location.host}${ticketRes.wsPath}?ticket=${encodeURIComponent(ticketRes.ticket)}`);
        wsRef.current = ws;
        ws.onopen = () => {
          if (!cancelled) setWsConnected(true);
        };
        ws.onclose = () => {
          if (!cancelled) {
            setWsConnected(false);
            scheduleReconnect();
          }
        };
        ws.onerror = () => {
          if (!cancelled) setWsConnected(false);
        };
        ws.onmessage = ev => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg?.type === 'message.created' || msg?.type === 'conversation.updated') {
              void loadInbox(epoch);
              if (msg?.conversationId) {
                setSelectedId(cur => {
                  if (cur && cur === msg.conversationId) void loadThread(cur, epoch);
                  return cur;
                });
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
    void connectWs();

    return () => {
      cancelled = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (wsRef.current) {
        try { wsRef.current.close(); } catch {}
        wsRef.current = null;
      }
      setWsConnected(false);
    };
  }, [organizationId]);

  useEffect(() => {
    void loadInbox(epochRef.current);
  }, [statusFilter, assignedFilter, searchQuery]);

  useEffect(() => {
    if (selectedId) void loadThread(selectedId, epochRef.current);
  }, [selectedId]);

  useEffect(() => {
    if (!newConvOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !creatingConv) setNewConvOpen(false);
    };
    window.addEventListener('keydown', onKey);
    api.listCustomers({}).then(r => setCustomers(r.customers || [])).catch(() => setCustomers([]));
    return () => window.removeEventListener('keydown', onKey);
  }, [newConvOpen, creatingConv]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || !draftText.trim()) return;
    setSending(true);
    setErrorMsg(null);
    const clientMsgId = `ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      if (composerMode === 'INTERNAL_NOTE') {
        await connectApi.addInternalNote(selectedId, draftText.trim(), clientMsgId);
        setNotice('Internal staff note saved (never visible to customers).');
      } else {
        await connectApi.sendReply(selectedId, draftText.trim(), clientMsgId);
        setNotice('Customer reply recorded in conversation.');
      }
      setDraftText('');
      await Promise.all([loadThread(selectedId), loadInbox()]);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to send message.');
    } finally {
      setSending(false);
    }
  };

  const handleCreateConversation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCustomerId) return;
    setCreatingConv(true);
    setErrorMsg(null);
    try {
      const res = await connectApi.createConversation({
        customerId: newCustomerId,
        channelType: newChannel,
        subject: newSubject.trim() || undefined,
        assignedTeamId: newTeamId || null,
        initialMessage: newInitialMsg.trim() || undefined,
      });
      setNewConvOpen(false);
      setNewCustomerId('');
      setNewSubject('');
      setNewInitialMsg('');
      await loadInbox();
      if (res.conversation?.id) setSelectedId(res.conversation.id);
      setNotice('Conversation created in Shared Business Inbox.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create conversation.');
    } finally {
      setCreatingConv(false);
    }
  };

  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!teamName.trim()) return;
    setCreatingTeam(true);
    setErrorMsg(null);
    try {
      await connectApi.createTeam({ name: teamName.trim() });
      setTeamName('');
      await loadInbox();
      setNotice('Inbox team queue created.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create team.');
    } finally {
      setCreatingTeam(false);
    }
  };

  const handleTeamAssign = async (teamId: string) => {
    if (!selectedDetail?.conversation) return;
    try {
      await connectApi.assignConversation(selectedDetail.conversation.id, {
        assignedTeamId: teamId || null,
        expectedUpdatedAt: selectedDetail.conversation.updated_at || null,
      });
      await Promise.all([loadThread(selectedDetail.conversation.id), loadInbox()]);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to assign team.');
    }
  };

  const handleStatusChange = async (nextStatus: string) => {
    if (!selectedDetail?.conversation) return;
    try {
      await connectApi.updateStatus(selectedDetail.conversation.id, { status: nextStatus });
      await Promise.all([loadThread(selectedDetail.conversation.id), loadInbox()]);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update status.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem', minWidth: 0, width: '100%' }}>
      {/* Top KPI & Live Status Bar */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.6rem',
          padding: '0.75rem 0.9rem',
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-md)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <Inbox size={18} color="var(--brand-gold)" />
          <strong style={{ color: '#fff', fontSize: '0.96rem' }}>VIYAAN CONNECT — Shared Business Inbox</strong>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.25rem',
              fontSize: '0.72rem',
              padding: '0.18rem 0.5rem',
              borderRadius: 999,
              background: wsConnected ? 'rgba(16,185,129,0.14)' : 'rgba(148,163,184,0.14)',
              color: wsConnected ? '#6ee7b7' : '#cbd5e1',
              border: `1px solid ${wsConnected ? 'rgba(16,185,129,0.35)' : 'var(--border-subtle)'}`,
            }}
          >
            {wsConnected ? <Wifi size={12} /> : <WifiOff size={12} />}
            {wsConnected ? 'Live WebSocket' : 'Standard Sync'}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
          {summary && (
            <>
              <span style={{ fontSize: '0.74rem', color: '#cbd5e1' }}>Open: <strong>{summary.openCount}</strong></span>
              <span style={{ fontSize: '0.74rem', color: '#fde68a' }}>Unassigned: <strong>{summary.unassignedCount}</strong></span>
              <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Resolved: <strong>{summary.resolvedCount}</strong></span>
            </>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadInbox()}>
            <RefreshCw size={13} /> Refresh
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setNewConvOpen(true)}>
            <Plus size={14} /> New Thread
          </button>
        </div>
      </div>

      {notice && (
        <div style={{ padding: '0.55rem 0.85rem', background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', borderRadius: 8, color: '#6ee7b7', fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <CheckCircle2 size={14} /> {notice}
        </div>
      )}
      {errorMsg && (
        <div role="alert" style={{ padding: '0.55rem 0.85rem', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 8, color: '#fca5a5', fontSize: '0.8rem' }}>
          {errorMsg}
        </div>
      )}

      {/* Main Split Inbox Layout (Responsive Stack on Mobile) */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
          gap: '0.85rem',
          minWidth: 0,
        }}
      >
        {/* Left Pane: Thread List & Queue Filters */}
        <div
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-md)',
            padding: '0.8rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.65rem',
            minWidth: 0,
          }}
        >
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
            {['OPEN', 'PENDING_CUSTOMER', 'RESOLVED', 'ALL'].map(st => (
              <button
                key={st}
                type="button"
                className={`btn btn-sm ${statusFilter === st ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setStatusFilter(st)}
                style={{ fontSize: '0.72rem', padding: '0.25rem 0.55rem' }}
              >
                {st.replace('_', ' ')}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: '0.4rem' }}>
            <input
              type="search"
              aria-label="Search inbox conversations"
              placeholder="Search customer or subject..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              style={{ flex: 1, padding: '0.42rem 0.65rem', fontSize: '0.8rem' }}
            />
            <select
              aria-label="Filter inbox assignment"
              value={assignedFilter}
              onChange={e => setAssignedFilter(e.target.value)}
              style={{ width: 'auto', padding: '0.42rem 0.55rem', fontSize: '0.78rem' }}
            >
              <option value="ALL">All Agents</option>
              <option value="unassigned">Unassigned</option>
              <option value="me">Assigned to Me</option>
            </select>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: '460px', overflowY: 'auto' }}>
            {conversations.length === 0 ? (
              <div style={{ padding: '1.25rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.82rem' }}>
                No conversations match this queue yet. Click <strong>New Thread</strong> or wait for verified inbound customer replies.
              </div>
            ) : (
              conversations.map(c => {
                const active = selectedId === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedId(c.id)}
                    style={{
                      textAlign: 'left',
                      padding: '0.65rem 0.75rem',
                      borderRadius: 'var(--radius-sm)',
                      background: active ? 'rgba(212,175,55,0.12)' : 'var(--bg-surface-raised)',
                      border: `1px solid ${active ? 'var(--brand-gold)' : 'var(--border-subtle)'}`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.22rem',
                      width: '100%',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.35rem' }}>
                      <strong style={{ color: '#fff', fontSize: '0.84rem' }}>{c.customer_name || 'Customer'}</strong>
                      <span style={{ fontSize: '0.68rem', color: 'var(--brand-gold)' }}>
                        {CHANNEL_LABELS[c.channel_type] || c.channel_type}
                      </span>
                    </div>
                    {c.subject && <div style={{ fontSize: '0.76rem', color: '#e2e8f0' }}>{c.subject}</div>}
                    <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {c.last_message_preview || 'No messages yet'}
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', fontSize: '0.68rem', color: '#94a3b8' }}>
                      <span>Status: {c.status}</span>
                      {c.assigned_team_name && <span>• Team: {c.assigned_team_name}</span>}
                      {c.unread_staff_count > 0 && <strong style={{ color: '#38bdf8' }}>• {c.unread_staff_count} unread</strong>}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {isAdmin && (
            <form onSubmit={handleCreateTeam} style={{ display: 'flex', gap: '0.4rem', borderTop: '1px solid var(--border-subtle)', paddingTop: '0.6rem' }}>
              <input
                type="text"
                aria-label="New team queue name"
                placeholder="Add team queue (e.g. Sales)..."
                value={teamName}
                onChange={e => setTeamName(e.target.value)}
                style={{ flex: 1, padding: '0.38rem 0.6rem', fontSize: '0.76rem' }}
              />
              <button type="submit" className="btn btn-secondary btn-sm" disabled={creatingTeam || !teamName.trim()}>
                <Users size={13} /> Add Team
              </button>
            </form>
          )}
        </div>

        {/* Right Pane: Active Conversation Thread & Composer */}
        <div
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-md)',
            padding: '0.85rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.75rem',
            minWidth: 0,
            gridColumn: 'span 1',
          }}
        >
          {!selectedDetail?.conversation ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
              <MessageSquare size={26} style={{ margin: '0 auto 0.5rem', opacity: 0.5 }} />
              Select a conversation thread to reply, add internal team notes, or assign to a team queue.
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.6rem' }}>
                <div>
                  <strong style={{ color: '#fff', fontSize: '0.95rem' }}>{selectedDetail.conversation.customer_name || 'Customer'}</strong>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                    {selectedDetail.conversation.subject || 'General Thread'} · {CHANNEL_LABELS[selectedDetail.conversation.channel_type] || selectedDetail.conversation.channel_type}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <select
                    aria-label="Assign conversation team"
                    value={selectedDetail.conversation.assigned_team_id || ''}
                    onChange={e => void handleTeamAssign(e.target.value)}
                    style={{ width: 'auto', padding: '0.32rem 0.55rem', fontSize: '0.76rem' }}
                  >
                    <option value="">No Team</option>
                    {teams.map(t => (
                      <option key={t.id} value={t.id}>{t.name}</option>
                    ))}
                  </select>
                  <select
                    aria-label="Conversation status"
                    value={selectedDetail.conversation.status}
                    onChange={e => void handleStatusChange(e.target.value)}
                    style={{ width: 'auto', padding: '0.32rem 0.55rem', fontSize: '0.76rem' }}
                  >
                    <option value="OPEN">OPEN</option>
                    <option value="PENDING_CUSTOMER">PENDING CUSTOMER</option>
                    <option value="SNOOZED">SNOOZED</option>
                    <option value="RESOLVED">RESOLVED</option>
                  </select>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: '340px', overflowY: 'auto', paddingRight: '0.2rem' }}>
                {selectedDetail.messages.length === 0 ? (
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>No messages yet.</div>
                ) : (
                  selectedDetail.messages.map(m => {
                    const isNote = m.visibility === 'INTERNAL_NOTE';
                    const isCustomer = m.sender_type === 'CUSTOMER';
                    return (
                      <div
                        key={m.id}
                        style={{
                          padding: '0.6rem 0.75rem',
                          borderRadius: 'var(--radius-sm)',
                          background: isNote
                            ? 'rgba(245,158,11,0.1)'
                            : isCustomer
                              ? 'var(--bg-surface-raised)'
                              : 'rgba(56,189,248,0.1)',
                          border: isNote
                            ? '1px dashed rgba(245,158,11,0.5)'
                            : '1px solid var(--border-subtle)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.7rem', marginBottom: '0.25rem', gap: '0.4rem' }}>
                          <strong style={{ color: isNote ? '#fde68a' : isCustomer ? '#6ee7b7' : '#7dd3fc' }}>
                            {isNote && <Lock size={11} style={{ display: 'inline', marginRight: 4 }} />}
                            {m.sender_name || m.sender_type}
                            {isNote ? ' — Internal Note (Staff Only)' : ''}
                          </strong>
                          <span style={{ color: 'var(--text-muted)' }}>{new Date(m.created_at).toLocaleString()}</span>
                        </div>
                        <div style={{ fontSize: '0.83rem', color: '#f1f5f9', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {m.body_text}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <form onSubmit={handleSend} style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', borderTop: '1px solid var(--border-subtle)', paddingTop: '0.6rem' }}>
                <div style={{ display: 'flex', gap: '0.4rem' }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${composerMode === 'PUBLIC' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setComposerMode('PUBLIC')}
                  >
                    Customer Reply
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${composerMode === 'INTERNAL_NOTE' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setComposerMode('INTERNAL_NOTE')}
                    style={composerMode === 'INTERNAL_NOTE' ? { background: '#b45309', borderColor: '#f59e0b' } : undefined}
                  >
                    <Lock size={12} /> Internal Note (Staff Only)
                  </button>
                </div>
                <textarea
                  rows={2}
                  aria-label={composerMode === 'INTERNAL_NOTE' ? 'Internal staff note' : 'Customer reply message'}
                  placeholder={composerMode === 'INTERNAL_NOTE' ? 'Write a private team note (never visible to customers)...' : 'Write a reply to the customer...'}
                  value={draftText}
                  onChange={e => setDraftText(e.target.value)}
                  style={{ width: '100%', fontSize: '0.84rem', resize: 'vertical' }}
                />
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button type="submit" className="btn btn-primary btn-sm" disabled={sending || !draftText.trim()}>
                    <Send size={13} /> {sending ? 'Sending...' : composerMode === 'INTERNAL_NOTE' ? 'Save Internal Note' : 'Send Reply'}
                  </button>
                </div>
              </form>
            </>
          )}
        </div>
      </div>

      {/* Create Conversation Modal */}
      {newConvOpen && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connect-new-conv-title"
          onClick={() => !creatingConv && setNewConvOpen(false)}
        >
          <div className="modal-content" style={{ maxWidth: '500px' }} onClick={e => e.stopPropagation()}>
            <form onSubmit={handleCreateConversation}>
              <div className="modal-header">
                <h3 id="connect-new-conv-title" style={{ margin: 0, color: '#fff', fontSize: '1.1rem' }}>
                  Start New Shared Inbox Conversation
                </h3>
                <button type="button" aria-label="Close modal" onClick={() => setNewConvOpen(false)} style={{ color: 'var(--text-muted)' }}>
                  <X size={18} />
                </button>
              </div>
              <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 4 }}>Customer *</label>
                  <select required value={newCustomerId} onChange={e => setNewCustomerId(e.target.value)}>
                    <option value="">Select customer...</option>
                    {customers.map(c => (
                      <option key={c.id} value={c.id}>{c.customer_name} {c.city ? `(${c.city})` : ''}</option>
                    ))}
                  </select>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.6rem' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 4 }}>Channel</label>
                    <select value={newChannel} onChange={e => setNewChannel(e.target.value)}>
                      <option value="PORTAL_CHAT">Portal Chat</option>
                      <option value="EMAIL_SMTP">Email</option>
                      <option value="WHATSAPP_OFFICIAL">WhatsApp Official</option>
                      <option value="SMS_DLT">SMS DLT</option>
                      <option value="TELEGRAM_BOT">Telegram</option>
                    </select>
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 4 }}>Assign Team</label>
                    <select value={newTeamId} onChange={e => setNewTeamId(e.target.value)}>
                      <option value="">Unassigned</option>
                      {teams.map(t => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 4 }}>Subject</label>
                  <input type="text" placeholder="e.g. Site visit scheduling" value={newSubject} onChange={e => setNewSubject(e.target.value)} />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 4 }}>Opening Message</label>
                  <textarea rows={3} placeholder="Write initial message..." value={newInitialMsg} onChange={e => setNewInitialMsg(e.target.value)} />
                </div>
              </div>
              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={() => setNewConvOpen(false)} disabled={creatingConv}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={creatingConv || !newCustomerId}>
                  {creatingConv ? 'Creating...' : 'Create Conversation'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
