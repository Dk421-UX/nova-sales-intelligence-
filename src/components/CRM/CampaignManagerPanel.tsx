import React, { useEffect, useState } from 'react';
import {
  Archive,
  BarChart3,
  Copy,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { api } from '../../services/api.ts';

interface CampaignManagerPanelProps {
  organizationId: string;
  onChanged?: () => void;
}

const STATUS_BADGE: Record<string, { label: string; color: string; bg: string }> = {
  DRAFT: { label: 'Draft', color: '#cbd5e1', bg: 'rgba(148,163,184,0.16)' },
  SCHEDULED: { label: 'Scheduled', color: '#7dd3fc', bg: 'rgba(56,189,248,0.14)' },
  ACTIVE: { label: 'Active', color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  EXECUTING: { label: 'Active', color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  APPROVED: { label: 'Approved', color: '#6ee7b7', bg: 'rgba(16,185,129,0.14)' },
  PAUSED: { label: 'Paused', color: '#fbbf24', bg: 'rgba(251,191,36,0.15)' },
  COMPLETED: { label: 'Completed', color: '#a5b4fc', bg: 'rgba(99,102,241,0.16)' },
  ARCHIVED: { label: 'Archived', color: '#94a3b8', bg: 'rgba(148,163,184,0.14)' },
  DELETED: { label: 'Deleted', color: '#f87171', bg: 'rgba(239,68,68,0.14)' },
};

export const CampaignManagerPanel: React.FC<CampaignManagerPanelProps> = ({ organizationId, onChanged }) => {
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedPerf, setSelectedPerf] = useState<any | null>(null);
  const [pendingDelete, setPendingDelete] = useState<any | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadCampaigns = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listManagedCampaigns({
        search: search.trim() || undefined,
        status: statusFilter !== 'ALL' ? statusFilter : undefined,
        includeArchived,
        includeDeleted,
      });
      setCampaigns(res.campaigns || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load your campaigns right now.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadCampaigns();
  }, [organizationId, statusFilter, includeArchived, includeDeleted]);

  const runAction = async (id: string, fn: () => Promise<any>, successText: string) => {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(successText);
      await loadCampaigns();
      onChanged?.();
    } catch (err: any) {
      setError(err?.message || 'Unable to complete that action.');
    } finally {
      setBusyId(null);
    }
  };

  const handleViewPerformance = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await api.getManagedCampaignPerformance(id);
      setSelectedPerf(res.performance || null);
    } catch (err: any) {
      setError(err?.message || 'Unable to load campaign details.');
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setPendingDelete(null);
    await runAction(
      target.id,
      () => api.deleteManagedCampaign(target.id, 'Removed by user from Campaigns'),
      `"${target.name}" has been removed from your active campaigns. Your customer records and past message history have been kept safe.`
    );
    if (selectedPerf?.campaignId === target.id) setSelectedPerf(null);
  };

  return (
    <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
        <div>
          <h3 style={{ margin: 0, color: '#fff', fontSize: '1.02rem' }}>Manage Your Campaigns</h3>
          <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: '#94a3b8' }}>
            Search, duplicate, pause, archive, inspect performance, or safely remove unwanted campaigns.
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={loadCampaigns}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>

      {/* Filters */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.55rem', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flex: '1 1 220px' }}>
          <Search size={14} color="#94a3b8" />
          <input
            type="search"
            placeholder="Search campaigns by name or goal..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') void loadCampaigns();
            }}
            style={{ width: '100%' }}
          />
        </div>
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} aria-label="Filter campaigns by status">
          <option value="ALL">All Statuses</option>
          <option value="DRAFT">Draft</option>
          <option value="SCHEDULED">Scheduled</option>
          <option value="ACTIVE">Active</option>
          <option value="PAUSED">Paused</option>
          <option value="COMPLETED">Completed</option>
          <option value="ARCHIVED">Archived</option>
        </select>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.78rem', color: '#cbd5e1' }}>
          <input type="checkbox" checked={includeArchived} onChange={e => setIncludeArchived(e.target.checked)} />
          Show Archived
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.78rem', color: '#cbd5e1' }}>
          <input type="checkbox" checked={includeDeleted} onChange={e => setIncludeDeleted(e.target.checked)} />
          Show Deleted
        </label>
      </div>

      {notice && (
        <div style={{ padding: '0.6rem 0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.32)', color: '#6ee7b7', fontSize: '0.8rem' }}>
          {notice}
        </div>
      )}
      {error && (
        <div style={{ padding: '0.6rem 0.85rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.32)', color: '#fca5a5', fontSize: '0.8rem' }}>
          {error}
        </div>
      )}

      {/* Safe Deletion Confirmation Dialog */}
      {pendingDelete && (
        <div style={{ padding: '0.95rem 1.05rem', borderRadius: 10, background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.4)', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
          <strong style={{ color: '#fff', fontSize: '0.92rem' }}>Delete &ldquo;{pendingDelete.name}&rdquo;?</strong>
          <div style={{ fontSize: '0.8rem', color: '#e2e8f0', lineHeight: 1.5 }}>
            Removing this campaign will cancel any scheduled future messages and hide it from your campaign list. Your customer records, past sent messages, delivery history, and consent settings will remain untouched. You can also restore it later if needed.
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary btn-sm" style={{ background: '#dc2626', borderColor: '#dc2626' }} onClick={handleConfirmDelete}>
              Confirm Delete
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPendingDelete(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Campaign List */}
      {loading ? (
        <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>Loading campaigns...</div>
      ) : campaigns.length === 0 ? (
        <div style={{ padding: '0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.45)', fontSize: '0.82rem', color: '#94a3b8' }}>
          No campaigns match your current view. Create a campaign in Campaign Studio or adjust your filters.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
          {campaigns.map(c => {
            const st = STATUS_BADGE[c.status] || { label: c.status, color: '#cbd5e1', bg: 'rgba(148,163,184,0.16)' };
            const isBusy = busyId === c.id;
            const isDeleted = c.status === 'DELETED' || Boolean(c.deletedAt);
            const isArchived = c.status === 'ARCHIVED';
            const isPaused = c.status === 'PAUSED';
            const isCompleted = c.status === 'COMPLETED';
            return (
              <div key={c.id} style={{ padding: '0.8rem 0.95rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{c.name}</strong>
                    <span style={{ fontSize: '0.72rem', padding: '0.12rem 0.5rem', borderRadius: 999, color: st.color, background: st.bg, fontWeight: 600 }}>
                      {st.label}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: 3 }}>
                    {c.objective || 'Customer outreach'} · Channels: {(c.channels || []).join(', ')} · Created {new Date(c.createdAt).toLocaleDateString()}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={isBusy} onClick={() => handleViewPerformance(c.id)}>
                    <BarChart3 size={13} /> Details
                  </button>
                  {!isDeleted && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => runAction(c.id, () => api.duplicateManagedCampaign(c.id), `Created a draft copy of "${c.name}".`)}
                    >
                      <Copy size={13} /> Duplicate
                    </button>
                  )}
                  {!isDeleted && !isArchived && !isCompleted && !isPaused && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => runAction(c.id, () => api.pauseManagedCampaign(c.id), `"${c.name}" has been paused.`)}
                    >
                      <Pause size={13} /> Pause
                    </button>
                  )}
                  {isPaused && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => runAction(c.id, () => api.resumeManagedCampaign(c.id), `"${c.name}" has been resumed.`)}
                    >
                      <Play size={13} /> Resume
                    </button>
                  )}
                  {!isDeleted && !isArchived && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => runAction(c.id, () => api.archiveManagedCampaign(c.id), `"${c.name}" has been archived.`)}
                    >
                      <Archive size={13} /> Archive
                    </button>
                  )}
                  {(isArchived || isDeleted) && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => runAction(c.id, () => api.restoreManagedCampaign(c.id), `"${c.name}" has been restored as a Draft.`)}
                    >
                      <RotateCcw size={13} /> Restore
                    </button>
                  )}
                  {!isDeleted && (
                    <button type="button" className="btn btn-secondary btn-sm" style={{ color: '#fca5a5' }} disabled={isBusy} onClick={() => setPendingDelete(c)}>
                      <Trash2 size={13} /> Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Campaign Performance Detail Drawer */}
      {selectedPerf && (
        <div style={{ padding: '1rem', borderRadius: 10, background: 'rgba(15,23,42,0.65)', border: '1px solid rgba(56,189,248,0.28)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong style={{ color: '#fff', fontSize: '0.95rem' }}>Campaign Performance — {selectedPerf.name}</strong>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedPerf(null)}>Close</button>
          </div>
          <div style={{ fontSize: '0.8rem', color: '#cbd5e1' }}>{selectedPerf.dataAvailabilityNotice}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.55rem' }}>
            {[
              { label: 'Audience', val: selectedPerf.audienceCount },
              { label: 'Attempted', val: selectedPerf.metrics.attempted },
              { label: 'Sent', val: selectedPerf.metrics.sent },
              { label: 'Confirmed Delivered', val: selectedPerf.metrics.delivered },
              { label: 'Failed', val: selectedPerf.metrics.failed },
              { label: 'Conversions', val: selectedPerf.metrics.measurableConversions ?? 'Not measured yet' },
            ].map(m => (
              <div key={m.label} style={{ padding: '0.6rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)' }}>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{m.label}</div>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff' }}>{m.val}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
