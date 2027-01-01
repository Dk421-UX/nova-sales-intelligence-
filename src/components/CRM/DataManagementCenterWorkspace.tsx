import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Database,
  Download,
  HardDrive,
  History,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

type SubView = 'CATEGORIES' | 'TRASH' | 'STORAGE' | 'RETENTION' | 'HISTORY';

interface DataManagementCenterWorkspaceProps {
  organizationId: string;
  isAdmin: boolean;
}

function formatBytes(bytes: number | null | undefined): string {
  const b = Number(bytes || 0);
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const DataManagementCenterWorkspace: React.FC<DataManagementCenterWorkspaceProps> = ({
  organizationId,
  isAdmin,
}) => {
  const [subView, setSubView] = useState<SubView>('CATEGORIES');
  const [overview, setOverview] = useState<any | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>('customers');
  const [records, setRecords] = useState<any[]>([]);
  const [recordsTotal, setRecordsTotal] = useState<number>(0);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const [trashItems, setTrashItems] = useState<any[]>([]);
  const [trashSelected, setTrashSelected] = useState<Array<{ id: string; category: string }>>([]);
  const [storageReport, setStorageReport] = useState<any | null>(null);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [jobs, setJobs] = useState<any[]>([]);

  // Retention policy state
  const [recoveryWindowDays, setRecoveryWindowDays] = useState(30);
  const [notifDays, setNotifDays] = useState(90);
  const [commDays, setCommDays] = useState(180);
  const [tempDays, setTempDays] = useState(14);
  const [protectFinancial, setProtectFinancial] = useState(true);
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [loading, setLoading] = useState(false);
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Impact confirmation modal state
  const [confirmModal, setConfirmModal] = useState<{
    request: any;
    preview: any;
    reason: string;
    typedPhrase: string;
    confirmChecked: boolean;
    submitting: boolean;
  } | null>(null);

  const loadOverview = async () => {
    setLoading(true);
    setError(null);
    try {
      const ov = await api.getDataManagementOverview();
      setOverview(ov);
      if (ov.retentionPolicy) {
        setRecoveryWindowDays(Number(ov.retentionPolicy.recoveryWindowDays || 30));
        setNotifDays(Number(ov.retentionPolicy.notificationHistoryDays || 90));
        setCommDays(Number(ov.retentionPolicy.communicationHistoryDays || 180));
        setTempDays(Number(ov.retentionPolicy.temporaryRecordsDays || 14));
        setProtectFinancial(ov.retentionPolicy.protectFinancialRecords !== false);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to load Data Management overview.');
    } finally {
      setLoading(false);
    }
  };

  const loadRecords = async (cat = selectedCategory) => {
    setLoadingRecords(true);
    setSelectedIds([]);
    try {
      const res = await api.listDataCategoryRecords(cat, {
        search: search.trim() || undefined,
        status: statusFilter || undefined,
        includeDeleted,
        limit: 100,
      });
      setRecords(res.items || []);
      setRecordsTotal(Number(res.total || 0));
    } catch (err: any) {
      setError(err?.message || 'Unable to load records for this section.');
    } finally {
      setLoadingRecords(false);
    }
  };

  const loadTrash = async () => {
    setLoading(true);
    setTrashSelected([]);
    try {
      const res = await api.listDataTrash({ search: search.trim() || undefined, limit: 150 });
      setTrashItems(res.items || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load recently deleted items.');
    } finally {
      setLoading(false);
    }
  };

  const loadStorage = async () => {
    setLoading(true);
    try {
      const res = await api.reconcileDataStorage(false);
      setStorageReport(res.report || null);
    } catch (err: any) {
      setError(err?.message || 'Unable to inspect stored files.');
    } finally {
      setLoading(false);
    }
  };

  const loadHistory = async () => {
    setLoading(true);
    try {
      const [aud, jb] = await Promise.all([
        api.listDeletionAuditLogs(80),
        api.listDataManagementJobs(40),
      ]);
      setAuditLogs(aud.logs || []);
      setJobs(jb.jobs || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load deletion history.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadOverview();
  }, [organizationId]);

  useEffect(() => {
    if (subView === 'CATEGORIES') void loadRecords(selectedCategory);
    else if (subView === 'TRASH') void loadTrash();
    else if (subView === 'STORAGE') void loadStorage();
    else if (subView === 'HISTORY') void loadHistory();
  }, [subView, selectedCategory, statusFilter, includeDeleted, organizationId]);

  const activeCategoryMeta = useMemo(
    () => (overview?.categories || []).find((c: any) => c.key === selectedCategory) || null,
    [overview, selectedCategory]
  );

  const openConfirmation = async (request: {
    category: string;
    operationType: string;
    ids?: string[];
    search?: string;
    statusFilter?: string;
  }) => {
    setError(null);
    setNotice(null);
    try {
      const res = await api.previewDataOperation(request);
      setConfirmModal({
        request,
        preview: res.preview,
        reason: '',
        typedPhrase: '',
        confirmChecked: false,
        submitting: false,
      });
    } catch (err: any) {
      setError(err?.message || 'Could not calculate deletion impact.');
    }
  };

  const handleConfirmExecute = async () => {
    if (!confirmModal) return;
    const { request, preview, reason, typedPhrase, confirmChecked } = confirmModal;
    if (preview.requiresExtraConfirmation) {
      if (typedPhrase.trim().toUpperCase() !== String(preview.confirmationPhrase || '').toUpperCase()) {
        setError(`Please type "${preview.confirmationPhrase}" to continue.`);
        return;
      }
    }
    if (preview.isPermanent && !confirmChecked) {
      setError('Please check the permanent deletion acknowledgement box.');
      return;
    }

    setConfirmModal(prev => (prev ? { ...prev, submitting: true } : null));
    setError(null);
    try {
      const res = await api.executeDataOperation({
        ...request,
        reason: reason.trim() || undefined,
        confirmPermanent: Boolean(preview.isPermanent && confirmChecked),
        confirmationPhrase: preview.requiresExtraConfirmation ? typedPhrase.trim() : undefined,
        idempotencyKey: `dm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      });
      setConfirmModal(null);
      const summaryMsg =
        res.affectedCount > 0
          ? `Done: ${res.affectedCount} record(s) processed${res.filesRemovedCount > 0 ? ` (${res.filesRemovedCount} file(s) cleaned)` : ''}${res.skippedProtectedCount > 0 ? ` · ${res.skippedProtectedCount} protected item(s) skipped` : ''}.${res.restorable ? ' Recoverable from Trash.' : ''}`
          : res.skippedProtectedCount > 0
          ? `No records removed: ${res.skippedProtectedCount} item(s) are protected by retention rules.`
          : 'Operation completed with 0 eligible records.';
      setNotice(summaryMsg);
      await loadOverview();
      if (subView === 'CATEGORIES') await loadRecords(selectedCategory);
      else if (subView === 'TRASH') await loadTrash();
      else if (subView === 'HISTORY') await loadHistory();
    } catch (err: any) {
      setConfirmModal(prev => (prev ? { ...prev, submitting: false } : null));
      setError(err?.message || 'Operation failed.');
    }
  };

  const handleExportBeforeDelete = async () => {
    setError(null);
    try {
      await api.downloadDataCategoryCsv(selectedCategory, {
        ids: selectedIds.length > 0 ? selectedIds : undefined,
        search: search.trim() || undefined,
        includeDeleted,
      });
      setNotice(`Backup CSV exported for ${activeCategoryMeta?.title || selectedCategory}.`);
    } catch (err: any) {
      setError(err?.message || 'Failed to export backup CSV.');
    }
  };

  const handleSaveRetention = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPolicy(true);
    setError(null);
    setNotice(null);
    try {
      await api.updateDataRetentionPolicy({
        recoveryWindowDays,
        notificationHistoryDays: notifDays,
        communicationHistoryDays: commDays,
        temporaryRecordsDays: tempDays,
        protectFinancialRecords: protectFinancial,
      });
      setNotice('Retention & Trash recovery policy saved.');
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Failed to save retention policy.');
    } finally {
      setSavingPolicy(false);
    }
  };

  const allSelected = records.length > 0 && selectedIds.length === records.length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%', minWidth: 0 }}>
      {/* Plain-Language Header */}
      <div className="card" style={{ padding: '1rem 1.2rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <h3 style={{ margin: 0, fontSize: '1.1rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Database size={18} color="var(--brand-gold)" /> Data Management &amp; Recovery Centre
          </h3>
          <p style={{ margin: '0.2rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            Inspect stored workspace data, clear unwanted history safely, export backups before removing records, restore deleted items from Trash, and verify file storage health.
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOverview()} disabled={loading}>
          <RefreshCw size={13} /> Refresh
        </button>
      </div>

      {/* Summary KPI Strip */}
      {overview && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.75rem' }}>
          <div className="card" style={{ padding: '0.85rem 1rem' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Active Stored Records</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 800, color: '#fff' }}>{Number(overview.totals?.activeRecords || 0).toLocaleString()}</div>
          </div>
          <div className="card" style={{ padding: '0.85rem 1rem' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Recently Deleted (Trash)</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 800, color: '#fbbf24' }}>{Number(overview.totals?.deletedInTrash || 0).toLocaleString()}</div>
          </div>
          <div className="card" style={{ padding: '0.85rem 1rem' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Archived Records</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 800, color: '#38bdf8' }}>{Number(overview.totals?.archivedRecords || 0).toLocaleString()}</div>
          </div>
          <div className="card" style={{ padding: '0.85rem 1rem' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Measured File Storage</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 800, color: '#34d399' }}>{formatBytes(overview.totals?.measurableStorageBytes)}</div>
          </div>
          <div className="card" style={{ padding: '0.85rem 1rem' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Recovery Window</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 800, color: '#fff' }}>{overview.retentionPolicy?.recoveryWindowDays || 30} days</div>
          </div>
        </div>
      )}

      {/* Sub-navigation */}
      <div className="viyaan-subtabs" role="tablist" aria-label="Data Management Views">
        {[
          { key: 'CATEGORIES' as SubView, label: 'Data Categories & Cleanup', icon: Database },
          { key: 'TRASH' as SubView, label: `Trash & Restore (${overview?.totals?.deletedInTrash || 0})`, icon: RotateCcw },
          { key: 'STORAGE' as SubView, label: 'File Storage Health', icon: HardDrive },
          { key: 'RETENTION' as SubView, label: 'Retention Policy', icon: SlidersHorizontal },
          { key: 'HISTORY' as SubView, label: 'Deletion History & Jobs', icon: History },
        ].map(t => {
          const Icon = t.icon;
          const active = subView === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              className={`btn btn-sm ${active ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setSubView(t.key)}
            >
              <Icon size={13} /> {t.label}
            </button>
          );
        })}
      </div>

      {notice && (
        <div style={{ padding: '0.7rem 0.95rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', color: '#a7f3d0', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <CheckCircle2 size={15} /> {notice}
        </div>
      )}
      {error && (
        <div style={{ padding: '0.7rem 0.95rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fecaca', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <AlertTriangle size={15} /> {error}
        </div>
      )}

      {/* ==================== 1. CATEGORIES & RECORDS ==================== */}
      {subView === 'CATEGORIES' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(250px, 310px) 1fr', gap: '1rem', alignItems: 'start' }}>
          {/* Category Selector Rail */}
          <div className="card" style={{ padding: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
            <div style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-muted)', padding: '0.25rem 0.45rem', textTransform: 'uppercase' }}>
              Stored Data Areas
            </div>
            {(overview?.categories || []).map((cat: any) => {
              const active = selectedCategory === cat.key;
              return (
                <button
                  key={cat.key}
                  type="button"
                  onClick={() => {
                    setSelectedCategory(cat.key);
                    setSearch('');
                    setStatusFilter('');
                  }}
                  style={{
                    textAlign: 'left',
                    padding: '0.6rem 0.7rem',
                    borderRadius: 8,
                    background: active ? 'var(--brand-gold-subtle)' : 'rgba(255,255,255,0.02)',
                    border: `1px solid ${active ? 'var(--brand-gold)' : 'var(--border-subtle)'}`,
                    color: '#fff',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '0.84rem', fontWeight: 700, color: active ? 'var(--brand-gold)' : '#f1f5f9' }}>{cat.title}</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2 }}>
                      {cat.activeCount} active
                      {cat.deletedCount > 0 ? ` · ${cat.deletedCount} in Trash` : ''}
                      {cat.archivedCount > 0 ? ` · ${cat.archivedCount} archived` : ''}
                    </div>
                  </div>
                  {cat.storageBytes !== null && cat.storageBytes > 0 && (
                    <span className="badge badge-plot" style={{ fontSize: '0.66rem' }}>{formatBytes(cat.storageBytes)}</span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Active Category Workspace */}
          <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.85rem', minWidth: 0 }}>
            {activeCategoryMeta && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
                  <div>
                    <h4 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>{activeCategoryMeta.title}</h4>
                    <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                      {activeCategoryMeta.plainLanguageNote}
                    </p>
                    {activeCategoryMeta.legalProtectionNote && (
                      <div style={{ marginTop: '0.35rem', fontSize: '0.74rem', color: '#38bdf8', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                        <ShieldCheck size={13} /> {activeCategoryMeta.legalProtectionNote}
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleExportBeforeDelete()}>
                      <Download size={13} /> Export Backup CSV
                    </button>
                    {activeCategoryMeta.supportsClearHistory && (
                      <button
                        type="button"
                        className="btn btn-warning btn-sm"
                        onClick={() =>
                          void openConfirmation({
                            category: selectedCategory,
                            operationType: search.trim() ? 'CLEAR_FILTERED' : 'CLEAR_SECTION',
                            search: search.trim() || undefined,
                          })
                        }
                      >
                        <Trash2 size={13} /> {search.trim() ? 'Clear Filtered History' : 'Clear Section History'}
                      </button>
                    )}
                    {isAdmin && (activeCategoryMeta.supportsClearHistory || activeCategoryMeta.supportsSoftDelete) && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() =>
                          void openConfirmation({
                            category: selectedCategory,
                            operationType: 'CLEAR_ALL_ELIGIBLE',
                          })
                        }
                      >
                        <Trash2 size={13} /> Clear All Eligible
                      </button>
                    )}
                  </div>
                </div>

                {/* Search & Filter Toolbar */}
                <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <div style={{ position: 'relative', flex: '1 1 220px', minWidth: 180 }}>
                    <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                    <input
                      type="text"
                      value={search}
                      onChange={e => setSearch(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') void loadRecords(selectedCategory); }}
                      placeholder={`Search ${activeCategoryMeta.title.toLowerCase()}…`}
                      style={{ paddingLeft: '2rem' }}
                    />
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadRecords(selectedCategory)}>
                    Search
                  </button>
                  {(activeCategoryMeta.supportsSoftDelete || activeCategoryMeta.supportsArchive) && (
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.78rem', color: 'var(--text-secondary)', cursor: 'pointer' }}>
                      <input type="checkbox" checked={includeDeleted} onChange={e => setIncludeDeleted(e.target.checked)} style={{ width: 'auto' }} />
                      Show Deleted / Archived
                    </label>
                  )}
                </div>

                {/* Bulk Selection Action Bar */}
                {selectedIds.length > 0 && (
                  <div style={{ padding: '0.55rem 0.85rem', borderRadius: 8, background: 'rgba(212,175,55,0.1)', border: '1px solid rgba(212,175,55,0.35)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <span style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--brand-gold)' }}>
                      {selectedIds.length} item(s) selected
                    </span>
                    <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleExportBeforeDelete()}>
                        <Download size={12} /> Export Selected
                      </button>
                      {activeCategoryMeta.supportsArchive && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void openConfirmation({ category: selectedCategory, operationType: 'ARCHIVE', ids: selectedIds })}
                        >
                          <Archive size={12} /> Archive Selected
                        </button>
                      )}
                      {activeCategoryMeta.supportsRestore && (
                        <button
                          type="button"
                          className="btn btn-success btn-sm"
                          onClick={() => void openConfirmation({ category: selectedCategory, operationType: 'RESTORE', ids: selectedIds })}
                        >
                          <RotateCcw size={12} /> Restore Selected
                        </button>
                      )}
                      {selectedCategory !== 'properties' && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => void openConfirmation({ category: selectedCategory, operationType: 'DELETE_SELECTED', ids: selectedIds })}
                        >
                          <Trash2 size={12} /> Delete Selected
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* Records Table */}
                {loadingRecords ? (
                  <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading records…</div>
                ) : records.length === 0 ? (
                  <div style={{ padding: '1.75rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem', border: '1px dashed var(--border-medium)', borderRadius: 8 }}>
                    No records found in {activeCategoryMeta.title} for the current filter.
                  </div>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                      <thead>
                        <tr style={{ borderBottom: '1px solid var(--border-medium)', color: 'var(--text-muted)', textAlign: 'left' }}>
                          <th style={{ padding: '0.5rem 0.4rem', width: 32 }}>
                            <input
                              type="checkbox"
                              checked={allSelected}
                              onChange={e => setSelectedIds(e.target.checked ? records.map(r => r.id) : [])}
                              aria-label="Select all records"
                              style={{ width: 'auto' }}
                            />
                          </th>
                          <th style={{ padding: '0.5rem 0.4rem' }}>Record</th>
                          <th style={{ padding: '0.5rem 0.4rem' }}>Status</th>
                          <th style={{ padding: '0.5rem 0.4rem' }}>Date</th>
                          <th style={{ padding: '0.5rem 0.4rem', textAlign: 'right' }}>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {records.map(r => {
                          const checked = selectedIds.includes(r.id);
                          return (
                            <tr key={r.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                              <td style={{ padding: '0.55rem 0.4rem' }}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={e =>
                                    setSelectedIds(prev => (e.target.checked ? [...prev, r.id] : prev.filter(x => x !== r.id)))
                                  }
                                  aria-label={`Select ${r.title}`}
                                  style={{ width: 'auto' }}
                                />
                              </td>
                              <td style={{ padding: '0.55rem 0.4rem' }}>
                                <div style={{ fontWeight: 600, color: '#f8fafc' }}>{r.title}</div>
                                <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)' }}>
                                  {r.subtitle}{r.sizeBytes ? ` · ${formatBytes(r.sizeBytes)}` : ''}
                                </div>
                                {r.protectedReason && (
                                  <div style={{ fontSize: '0.7rem', color: '#fbbf24', marginTop: 2 }}>{r.protectedReason}</div>
                                )}
                              </td>
                              <td style={{ padding: '0.55rem 0.4rem' }}>
                                <span className={`badge ${r.isDeleted ? 'badge-missing' : r.isArchived ? 'badge-sold' : 'badge-available'}`}>
                                  {r.status}
                                </span>
                                {r.daysRemaining !== null && r.isDeleted && (
                                  <div style={{ fontSize: '0.68rem', color: '#fbbf24', marginTop: 2 }}>{r.daysRemaining}d left</div>
                                )}
                              </td>
                              <td style={{ padding: '0.55rem 0.4rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                                {new Date(r.createdAt).toLocaleDateString()}
                              </td>
                              <td style={{ padding: '0.55rem 0.4rem', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                <div style={{ display: 'inline-flex', gap: '0.35rem' }}>
                                  {r.canRestore && (
                                    <button
                                      type="button"
                                      className="btn btn-success btn-sm"
                                      onClick={() => void openConfirmation({ category: selectedCategory, operationType: 'RESTORE', ids: [r.id] })}
                                    >
                                      <RotateCcw size={12} /> Restore
                                    </button>
                                  )}
                                  {!r.isDeleted && !r.isArchived && activeCategoryMeta.supportsArchive && (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-sm"
                                      onClick={() => void openConfirmation({ category: selectedCategory, operationType: 'ARCHIVE', ids: [r.id] })}
                                    >
                                      <Archive size={12} /> Archive
                                    </button>
                                  )}
                                  {!r.isDeleted && selectedCategory !== 'properties' && (
                                    <button
                                      type="button"
                                      className="btn btn-danger btn-sm"
                                      onClick={() => void openConfirmation({ category: selectedCategory, operationType: 'DELETE_ONE', ids: [r.id] })}
                                    >
                                      <Trash2 size={12} /> Delete
                                    </button>
                                  )}
                                  {r.isDeleted && isAdmin && r.canPermanentlyDelete && (
                                    <button
                                      type="button"
                                      className="btn btn-danger btn-sm"
                                      onClick={() => void openConfirmation({ category: selectedCategory, operationType: 'PERMANENT_DELETE', ids: [r.id] })}
                                    >
                                      <Trash2 size={12} /> Delete Forever
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.55rem' }}>
                      Showing {records.length} of {recordsTotal} record(s).
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* ==================== 2. TRASH & RECOVERY ==================== */}
      {subView === 'TRASH' && (
        <div className="card" style={{ padding: '1rem 1.2rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Recently Deleted &amp; Archived Items (Trash)</h4>
              <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                Soft-deleted items remain recoverable for {recoveryWindowDays} day(s). Financial purchase records and audit trails are always protected.
              </p>
            </div>
            {isAdmin && (
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                {trashSelected.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-success btn-sm"
                    onClick={async () => {
                      const byCat = new Map<string, string[]>();
                      for (const it of trashSelected) {
                        const arr = byCat.get(it.category) || [];
                        arr.push(it.id);
                        byCat.set(it.category, arr);
                      }
                      for (const [cat, ids] of byCat.entries()) {
                        await api.executeDataOperation({ category: cat, operationType: 'RESTORE', ids });
                      }
                      setNotice(`Restored ${trashSelected.length} selected item(s).`);
                      await loadOverview();
                      await loadTrash();
                    }}
                  >
                    <RotateCcw size={13} /> Restore Selected ({trashSelected.length})
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void openConfirmation({ category: 'customers', operationType: 'PURGE_EXPIRED_TRASH' })}
                >
                  <Trash2 size={13} /> Clear Expired Customer Trash
                </button>
              </div>
            )}
          </div>

          {trashItems.length === 0 ? (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem', border: '1px dashed var(--border-medium)', borderRadius: 8 }}>
              Trash is empty. Deleted records will appear here during your {recoveryWindowDays}-day recovery window.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {trashItems.map(item => {
                const isChecked = trashSelected.some(x => x.id === item.id && x.category === item.category);
                return (
                  <div
                    key={`${item.category}:${item.id}`}
                    style={{
                      padding: '0.7rem 0.85rem',
                      borderRadius: 8,
                      background: 'rgba(15,23,42,0.55)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '0.6rem',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={e =>
                          setTrashSelected(prev =>
                            e.target.checked
                              ? [...prev, { id: item.id, category: item.category }]
                              : prev.filter(x => !(x.id === item.id && x.category === item.category))
                          )
                        }
                        style={{ width: 'auto' }}
                      />
                      <div>
                        <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.85rem' }}>
                          {item.title}{' '}
                          <span className="badge badge-plot" style={{ marginLeft: 4 }}>{item.category.replace(/_/g, ' ')}</span>
                        </div>
                        <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: 2 }}>
                          {item.subtitle}
                          {item.daysRemaining !== null ? ` · Recovery expires in ${item.daysRemaining} day(s)` : ''}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                      {item.canRestore && (
                        <button
                          type="button"
                          className="btn btn-success btn-sm"
                          onClick={() => void openConfirmation({ category: item.category, operationType: 'RESTORE', ids: [item.id] })}
                        >
                          <RotateCcw size={12} /> Restore
                        </button>
                      )}
                      {isAdmin && item.canPermanentlyDelete && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => void openConfirmation({ category: item.category, operationType: 'PERMANENT_DELETE', ids: [item.id] })}
                        >
                          <Trash2 size={12} /> Delete Permanently
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ==================== 3. FILE STORAGE CONSISTENCY ==================== */}
      {subView === 'STORAGE' && (
        <div className="card" style={{ padding: '1rem 1.2rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Document &amp; File Storage Consistency</h4>
              <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                Verifies that stored customer documents, uploaded spreadsheets, and company branding files match database records cleanly.
              </p>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadStorage()} disabled={loading}>
                <RefreshCw size={13} /> Rescan Storage
              </button>
              {isAdmin && (storageReport?.pendingCleanupQueueCount > 0 || storageReport?.failedCleanupQueueCount > 0) && (
                <button
                  type="button"
                  className="btn btn-warning btn-sm"
                  onClick={async () => {
                    const res = await api.retryStorageCleanupQueue();
                    setNotice(`Storage cleanup retried: ${res.succeeded} removed, ${res.failed} failed.`);
                    await loadStorage();
                  }}
                >
                  <RefreshCw size={13} /> Retry Pending File Cleanups
                </button>
              )}
              {isAdmin && (storageReport?.orphanObjects || []).some((o: any) => o.assetKind !== 'BRANDING_ASSET') && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={async () => {
                    const res = await api.reconcileDataStorage(true);
                    setStorageReport(res.report);
                    setNotice(`Removed ${res.report?.removedOrphansCount || 0} verified orphaned private file(s).`);
                  }}
                >
                  <Trash2 size={13} /> Clean Verified Orphan Files
                </button>
              )}
            </div>
          </div>

          {storageReport && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.65rem' }}>
                <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Stored Files Found</div>
                  <div style={{ fontSize: '1.2rem', fontWeight: 800, color: '#fff' }}>{storageReport.totalObjectsFound}</div>
                </div>
                <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Total Storage Used</div>
                  <div style={{ fontSize: '1.2rem', fontWeight: 800, color: '#34d399' }}>{formatBytes(storageReport.totalStoredBytes)}</div>
                </div>
                <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Orphaned Objects</div>
                  <div style={{ fontSize: '1.2rem', fontWeight: 800, color: storageReport.orphanObjects.length > 0 ? '#fbbf24' : '#34d399' }}>
                    {storageReport.orphanObjects.length}
                  </div>
                </div>
                <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Pending Cleanup Retries</div>
                  <div style={{ fontSize: '1.2rem', fontWeight: 800, color: '#38bdf8' }}>
                    {(storageReport.pendingCleanupQueueCount || 0) + (storageReport.failedCleanupQueueCount || 0)}
                  </div>
                </div>
              </div>
              <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>{storageReport.safePolicyNote}</div>
            </>
          )}
        </div>
      )}

      {/* ==================== 4. RETENTION POLICY ==================== */}
      {subView === 'RETENTION' && (
        <form onSubmit={handleSaveRetention} className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '1rem', maxWidth: 700 }}>
          <div>
            <h4 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Recovery &amp; Retention Policies</h4>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Configure how long deleted items remain recoverable in Trash before becoming eligible for cleanup. Financial purchases and security audit records are never auto-expired.
            </p>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <div>
                <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#f8fafc' }}>Trash Recovery Window</div>
                <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>How many days deleted customers, documents, updates, and templates stay recoverable.</div>
              </div>
              <QuantityStepper
                value={recoveryWindowDays}
                onChange={setRecoveryWindowDays}
                min={1}
                max={365}
                unit="days"
                ariaLabel="Trash recovery window days"
                disabled={!isAdmin}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <div>
                <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#f8fafc' }}>Notification History Guideline</div>
                <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Recommended retention period for in-app notification logs.</div>
              </div>
              <QuantityStepper
                value={notifDays}
                onChange={setNotifDays}
                min={7}
                max={3650}
                step={5}
                unit="days"
                ariaLabel="Notification history retention days"
                disabled={!isAdmin}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <div>
                <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#f8fafc' }}>Communication History Guideline</div>
                <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Recommended retention period for completed outbound delivery logs.</div>
              </div>
              <QuantityStepper
                value={commDays}
                onChange={setCommDays}
                min={7}
                max={3650}
                step={10}
                unit="days"
                ariaLabel="Communication history retention days"
                disabled={!isAdmin}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <div>
                <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#f8fafc' }}>Temporary / Expired Records Window</div>
                <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Retention window for revoked device sessions and expired push tokens.</div>
              </div>
              <QuantityStepper
                value={tempDays}
                onChange={setTempDays}
                min={1}
                max={365}
                unit="days"
                ariaLabel="Temporary records retention days"
                disabled={!isAdmin}
              />
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.82rem', color: '#e2e8f0', cursor: isAdmin ? 'pointer' : 'default' }}>
              <input
                type="checkbox"
                checked={protectFinancial}
                onChange={e => setProtectFinancial(e.target.checked)}
                disabled={!isAdmin}
                style={{ width: 'auto' }}
              />
              Protect customers with financial purchase/booking records from permanent deletion
            </label>
          </div>
          {isAdmin ? (
            <div>
              <button type="submit" className="btn btn-primary btn-sm" disabled={savingPolicy}>
                {savingPolicy ? 'Saving…' : 'Save Retention Policy'}
              </button>
            </div>
          ) : (
            <div style={{ fontSize: '0.78rem', color: '#fbbf24' }}>Only workspace Administrators can modify retention policies.</div>
          )}
        </form>
      )}

      {/* ==================== 5. DELETION AUDIT HISTORY & JOBS ==================== */}
      {subView === 'HISTORY' && (
        <div className="card" style={{ padding: '1rem 1.2rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <h4 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Deletion, Restore &amp; Cleanup Audit History</h4>
          {auditLogs.length === 0 ? (
            <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
              No deletion or cleanup operations have been recorded yet.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.79rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border-medium)', color: 'var(--text-muted)', textAlign: 'left' }}>
                    <th style={{ padding: '0.5rem 0.4rem' }}>When</th>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Performed By</th>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Action</th>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Category</th>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Affected</th>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Recoverable</th>
                  </tr>
                </thead>
                <tbody>
                  {auditLogs.map(log => (
                    <tr key={log.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                      <td style={{ padding: '0.5rem 0.4rem', whiteSpace: 'nowrap', color: 'var(--text-muted)' }}>
                        {new Date(log.createdAt).toLocaleString()}
                      </td>
                      <td style={{ padding: '0.5rem 0.4rem', color: '#e2e8f0' }}>{log.actorLabel || log.actorUserId}</td>
                      <td style={{ padding: '0.5rem 0.4rem', fontWeight: 700, color: '#fff' }}>{log.operationType.replace(/_/g, ' ')}</td>
                      <td style={{ padding: '0.5rem 0.4rem', color: 'var(--text-secondary)' }}>{log.category.replace(/_/g, ' ')}</td>
                      <td style={{ padding: '0.5rem 0.4rem', color: '#f8fafc' }}>
                        {log.affectedCount} record(s){log.filesAffectedCount > 0 ? ` · ${log.filesAffectedCount} file(s)` : ''}
                      </td>
                      <td style={{ padding: '0.5rem 0.4rem' }}>
                        <span className={`badge ${log.restorable ? 'badge-available' : 'badge-sold'}`}>
                          {log.restorable ? 'Restorable' : 'Final'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {jobs.length > 0 && (
            <div style={{ marginTop: '0.5rem' }}>
              <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>Recent Cleanup Jobs</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                {jobs.slice(0, 8).map(j => (
                  <div key={j.id} style={{ fontSize: '0.76rem', color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between', padding: '0.4rem 0.65rem', borderRadius: 6, background: 'rgba(15,23,42,0.5)' }}>
                    <span><strong>{j.operationType.replace(/_/g, ' ')}</strong> · {j.category.replace(/_/g, ' ')}</span>
                    <span>{j.status} ({j.processedItems}/{j.totalItems}) · {new Date(j.createdAt).toLocaleTimeString()}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== PRE-DESTRUCTION IMPACT CONFIRMATION MODAL ==================== */}
      {confirmModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Data Operation"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
            zIndex: 1200,
          }}
        >
          <div className="card" style={{ maxWidth: 520, width: '100%', padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h4 style={{ margin: 0, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <AlertTriangle size={18} color={confirmModal.preview.isPermanent ? '#ef4444' : '#fbbf24'} />
                Confirm {confirmModal.request.operationType.replace(/_/g, ' ')}
              </h4>
              <button type="button" onClick={() => setConfirmModal(null)} aria-label="Close confirmation dialog" style={{ color: 'var(--text-muted)' }}>
                <X size={18} />
              </button>
            </div>

            <p style={{ margin: 0, fontSize: '0.85rem', color: '#e2e8f0' }}>{confirmModal.preview.plainLanguageSummary}</p>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem', fontSize: '0.78rem', padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.65)', border: '1px solid var(--border-subtle)' }}>
              <div>Affected records: <strong style={{ color: '#fff' }}>{confirmModal.preview.affectedCount}</strong></div>
              <div>Files affected: <strong style={{ color: '#fff' }}>{confirmModal.preview.filesAffectedCount}</strong></div>
              <div>Protected skipped: <strong style={{ color: '#fbbf24' }}>{confirmModal.preview.protectedBlockedCount}</strong></div>
              <div>Restorable: <strong style={{ color: confirmModal.preview.restorable ? '#34d399' : '#f87171' }}>{confirmModal.preview.restorable ? `Yes (${confirmModal.preview.recoveryWindowDays}d)` : 'No (Permanent)'}</strong></div>
            </div>

            {(confirmModal.preview.warnings || []).map((w: string, idx: number) => (
              <div key={idx} style={{ fontSize: '0.76rem', color: '#fde68a', background: 'rgba(245,158,11,0.1)', padding: '0.45rem 0.65rem', borderRadius: 6, border: '1px solid rgba(245,158,11,0.28)' }}>
                {w}
              </div>
            ))}

            <input
              type="text"
              value={confirmModal.reason}
              onChange={e => setConfirmModal(prev => (prev ? { ...prev, reason: e.target.value } : null))}
              placeholder="Optional reason for audit log (e.g. Cleanup test data)"
            />

            {confirmModal.preview.isPermanent && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#fecaca', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={confirmModal.confirmChecked}
                  onChange={e => setConfirmModal(prev => (prev ? { ...prev, confirmChecked: e.target.checked } : null))}
                  style={{ width: 'auto' }}
                />
                I understand this action is permanent and cannot be undone.
              </label>
            )}

            {confirmModal.preview.requiresExtraConfirmation && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                <label style={{ fontSize: '0.76rem', color: '#fca5a5' }}>
                  Type <strong style={{ color: '#fff' }}>{confirmModal.preview.confirmationPhrase}</strong> to confirm:
                </label>
                <input
                  type="text"
                  value={confirmModal.typedPhrase}
                  onChange={e => setConfirmModal(prev => (prev ? { ...prev, typedPhrase: e.target.value } : null))}
                  placeholder={confirmModal.preview.confirmationPhrase}
                />
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirmModal(null)} disabled={confirmModal.submitting}>
                Cancel
              </button>
              <button
                type="button"
                className={`btn btn-sm ${confirmModal.preview.isPermanent ? 'btn-danger' : 'btn-primary'}`}
                disabled={confirmModal.submitting}
                onClick={() => void handleConfirmExecute()}
              >
                {confirmModal.submitting ? 'Processing…' : 'Confirm & Proceed'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
