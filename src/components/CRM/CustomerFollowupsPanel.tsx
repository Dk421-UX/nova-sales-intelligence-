import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  CheckCircle2,
  Clock,
  RefreshCw,
  Sparkles,
  User,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';

type FollowupFilter = 'ALL' | 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING' | 'COMPLETED';

interface CustomerFollowupsPanelProps {
  organizationId: string;
  dataVersion?: number;
  onOpenCustomer360?: (customerId: string) => void;
  onAskAi?: (prompt: string, context?: { customerId?: string | null; contextLabel?: string | null }) => void;
}

const STATUS_STYLE: Record<string, { label: string; color: string; bg: string }> = {
  OVERDUE: { label: 'Overdue', color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  DUE_TODAY: { label: 'Due Today', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' },
  UPCOMING: { label: 'Upcoming', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  COMPLETED: { label: 'Completed', color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  CANCELLED: { label: 'Cancelled', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
};

function classifyFollowup(f: any): 'OVERDUE' | 'DUE_TODAY' | 'UPCOMING' | 'COMPLETED' | 'CANCELLED' {
  const status = String(f.status || '').toUpperCase();
  if (status === 'COMPLETED') return 'COMPLETED';
  if (status === 'CANCELLED') return 'CANCELLED';

  const due = f.due_at ? new Date(f.due_at) : null;
  if (!due || Number.isNaN(due.getTime())) {
    return f.displayStatus === 'OVERDUE' ? 'OVERDUE' : 'UPCOMING';
  }
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const endOfToday = startOfToday + 86_400_000 - 1;
  const dueMs = due.getTime();
  if (dueMs < now.getTime() && dueMs < startOfToday) return 'OVERDUE';
  if (dueMs >= startOfToday && dueMs <= endOfToday) {
    return dueMs < now.getTime() ? 'OVERDUE' : 'DUE_TODAY';
  }
  return dueMs < now.getTime() ? 'OVERDUE' : 'UPCOMING';
}

export const CustomerFollowupsPanel: React.FC<CustomerFollowupsPanelProps> = ({
  organizationId,
  dataVersion = 0,
  onOpenCustomer360,
  onAskAi,
}) => {
  const [followups, setFollowups] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [teamMembers, setTeamMembers] = useState<any[]>([]);
  const [filter, setFilter] = useState<FollowupFilter>('ALL');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [customerId, setCustomerId] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  const [title, setTitle] = useState('');
  const [dueAt, setDueAt] = useState(() => new Date(Date.now() + 86_400_000).toISOString().slice(0, 16));
  const [notes, setNotes] = useState('');
  const loadRequestRef = useRef(0);

  const loadData = async (requestVersion = ++loadRequestRef.current) => {
    setLoading(true);
    setError(null);
    try {
      const [fupRes, custRes, memRes] = await Promise.all([
        api.listCustomerFollowups(),
        api.listCustomers().catch(() => ({ customers: [] })),
        organizationId
          ? api.listWorkspaceMembers(organizationId).catch(() => ({ members: [] }))
          : Promise.resolve({ members: [] }),
      ]);
      if (requestVersion !== loadRequestRef.current) return;
      setFollowups(fupRes.followups || []);
      setCustomers(custRes.customers || []);
      setTeamMembers((memRes.members || []).filter((m: any) => m.status === 'ACTIVE'));
    } catch (err: any) {
      if (requestVersion !== loadRequestRef.current) return;
      setError(err?.message || 'Unable to load follow-ups.');
    } finally {
      if (requestVersion === loadRequestRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadData(++loadRequestRef.current);
  }, [organizationId, dataVersion]);

  const classified = useMemo(
    () => followups.map(f => ({ ...f, bucket: classifyFollowup(f) })),
    [followups]
  );

  const counts = useMemo(() => {
    let overdue = 0;
    let dueToday = 0;
    let upcoming = 0;
    let completed = 0;
    for (const f of classified) {
      if (f.bucket === 'OVERDUE') overdue += 1;
      else if (f.bucket === 'DUE_TODAY') dueToday += 1;
      else if (f.bucket === 'UPCOMING') upcoming += 1;
      else if (f.bucket === 'COMPLETED') completed += 1;
    }
    return { overdue, dueToday, upcoming, completed, all: classified.length };
  }, [classified]);

  const visibleFollowups = useMemo(() => {
    if (filter === 'ALL') return classified;
    return classified.filter(f => f.bucket === filter);
  }, [classified, filter]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customerId || !title.trim() || !dueAt) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api.createCustomerFollowup({
        customerId,
        assignedToUserId: assigneeId || null,
        title: title.trim(),
        dueAt: new Date(dueAt).toISOString(),
        notes: notes.trim() || undefined,
      });
      setTitle('');
      setNotes('');
      setNotice('Follow-up scheduled and added to the customer relationship timeline.');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to schedule follow-up.');
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateStatus = async (id: string, status: 'COMPLETED' | 'CANCELLED') => {
    setError(null);
    setNotice(null);
    try {
      await api.updateCustomerFollowup(id, { status });
      setNotice(status === 'COMPLETED' ? 'Follow-up marked completed.' : 'Follow-up cancelled.');
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to update follow-up status.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      {/* Summary & Contextual AI */}
      <div
        className="card"
        style={{
          padding: '1rem 1.15rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.75rem',
        }}
      >
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '1.02rem', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <CalendarClock size={17} color="var(--brand-gold)" /> Customer Follow-ups
          </h3>
          <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
            Track due today, overdue, upcoming, and completed customer follow-ups. Absence of a recorded interaction is never treated as confirmed inactivity.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {onAskAi && (
            <button
              type="button"
              className="btn btn-outline-gold btn-sm"
              onClick={() =>
                onAskAi('Which customers have overdue follow-ups and what should we prioritize next?', {
                  contextLabel: 'Customer Follow-ups',
                })
              }
            >
              <Sparkles size={14} /> Ask AI About Follow-ups
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData()} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', color: '#6ee7b7', fontSize: '0.84rem' }}>
          {notice}
        </div>
      )}

      {/* Filter Buckets */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.6rem' }}>
        {[
          { key: 'OVERDUE' as FollowupFilter, label: 'Overdue', count: counts.overdue, color: '#f87171' },
          { key: 'DUE_TODAY' as FollowupFilter, label: 'Due Today', count: counts.dueToday, color: '#fbbf24' },
          { key: 'UPCOMING' as FollowupFilter, label: 'Upcoming', count: counts.upcoming, color: '#38bdf8' },
          { key: 'COMPLETED' as FollowupFilter, label: 'Completed', count: counts.completed, color: '#34d399' },
          { key: 'ALL' as FollowupFilter, label: 'All Follow-ups', count: counts.all, color: '#e2e8f0' },
        ].map(b => {
          const active = filter === b.key;
          return (
            <button
              key={b.key}
              type="button"
              onClick={() => setFilter(b.key)}
              style={{
                textAlign: 'left',
                padding: '0.75rem 0.9rem',
                borderRadius: 'var(--radius-md)',
                background: active ? 'rgba(212, 175, 55, 0.14)' : 'var(--bg-surface)',
                border: `1px solid ${active ? 'rgba(212, 175, 55, 0.45)' : 'var(--border-medium)'}`,
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.2rem',
              }}
            >
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: 600 }}>{b.label}</span>
              <span style={{ fontSize: '1.3rem', fontWeight: 700, color: b.color }}>{b.count}</span>
            </button>
          );
        })}
      </div>

      {/* Quick Schedule Form */}
      <form
        onSubmit={handleCreate}
        className="card"
        style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
      >
        <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#f8fafc' }}>Schedule a Customer Follow-up</div>
        {customers.length === 0 ? (
          <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            Add or import a customer in <strong>Directory &amp; 360°</strong> before scheduling follow-ups.
          </div>
        ) : (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))', gap: '0.65rem' }}>
              <div style={{ minWidth: 0 }}>
                <label style={{ display: 'block', fontSize: '0.73rem', color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Customer *</label>
                <select aria-label="Follow-up Customer" required value={customerId} onChange={e => setCustomerId(e.target.value)} style={{ width: '100%' }}>
                  <option value="">Select customer…</option>
                  {customers.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.customer_name} {c.city ? `(${c.city})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ display: 'block', fontSize: '0.73rem', color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Purpose / Task *</label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder="e.g. Call to review East-facing options"
                  style={{ width: '100%' }}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ display: 'block', fontSize: '0.73rem', color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Due Date &amp; Time *</label>
                <input
                  type="datetime-local"
                  required
                  value={dueAt}
                  onChange={e => setDueAt(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>
              <div style={{ minWidth: 0 }}>
                <label style={{ display: 'block', fontSize: '0.73rem', color: 'var(--text-muted)', marginBottom: '0.2rem' }}>Assign To</label>
                <select aria-label="Assign Follow-up To" value={assigneeId} onChange={e => setAssigneeId(e.target.value)} style={{ width: '100%' }}>
                  <option value="">Assign to Myself</option>
                  {teamMembers.map(m => (
                    <option key={m.userId} value={m.userId}>
                      {m.displayName || m.email}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                type="text"
                value={notes}
                onChange={e => setNotes(e.target.value)}
                placeholder="Context or follow-up notes (optional)"
                style={{ flex: '1 1 220px', minWidth: 0 }}
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
                <CalendarClock size={14} /> {saving ? 'Scheduling…' : 'Schedule Follow-up'}
              </button>
            </div>
          </>
        )}
      </form>

      {/* Follow-up List */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
        {loading ? (
          <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem' }}>
            Loading follow-ups…
          </div>
        ) : visibleFollowups.length === 0 ? (
          <div className="card" style={{ padding: '1.75rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem' }}>
            No follow-ups match the selected filter.
          </div>
        ) : (
          visibleFollowups.map(f => {
            const st = STATUS_STYLE[f.bucket] || STATUS_STYLE.UPCOMING;
            return (
              <div
                key={f.id}
                className="card"
                style={{
                  padding: '0.95rem 1.1rem',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.75rem',
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <span style={{ padding: '0.16rem 0.55rem', borderRadius: 999, fontSize: '0.72rem', fontWeight: 700, color: st.color, background: st.bg }}>
                      {st.label}
                    </span>
                    <strong style={{ color: '#f8fafc', fontSize: '0.92rem' }}>{f.title}</strong>
                  </div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.28rem', display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                      <User size={12} /> <strong style={{ color: '#e2e8f0' }}>{f.customer_name || f.customer_id}</strong>
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                      <Clock size={12} /> Due: {new Date(f.due_at).toLocaleString()}
                    </span>
                    {f.assigned_to_name && <span>· Assigned to {f.assigned_to_name}</span>}
                  </div>
                  {f.notes && <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: '0.25rem' }}>{f.notes}</div>}
                </div>

                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {onOpenCustomer360 && f.customer_id && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onOpenCustomer360(f.customer_id)}
                    >
                      Customer 360
                    </button>
                  )}
                  {f.status === 'PENDING' && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleUpdateStatus(f.id, 'COMPLETED')}
                      >
                        <CheckCircle2 size={14} /> Complete
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleUpdateStatus(f.id, 'CANCELLED')}
                      >
                        <XCircle size={14} /> Cancel
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
