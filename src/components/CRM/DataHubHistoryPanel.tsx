import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileDown,
  FileSpreadsheet,
  Filter,
  FlaskConical,
  History,
  Link2,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  StopCircle,
  Trash2,
  Unlock,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import {
  CleanupPreviewResult,
  ImportProgressReport,
  ManagedImportItem,
  ManagedImportsSummary,
  importManagerApi,
} from '../../services/importManagerApi.ts';
import {
  formatEntityLabel,
  getLifecycleBadge,
  translateIssueToPlainLanguage,
} from '../../utils/dataHubPlainLanguage.ts';

interface DataHubHistoryPanelProps {
  organizationId: string;
  isAdmin?: boolean;
  onDataChanged: () => void | Promise<void>;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const ACTIVE_CANCELLABLE_STATUSES = new Set([
  'PROCESSING',
  'READY_FOR_REVIEW',
  'PENDING',
  'STAGED',
  'ANALYZED',
  'UPLOADED',
]);

export const DataHubHistoryPanel: React.FC<DataHubHistoryPanelProps> = ({
  organizationId,
  isAdmin = false,
  onDataChanged,
}) => {
  const [history, setHistory] = useState<ManagedImportItem[]>([]);
  const [summary, setSummary] = useState<ManagedImportsSummary>({
    totalImports: 0,
    testImportsCount: 0,
    protectedCount: 0,
    stuckOrFailedCount: 0,
    duplicateUploadsCount: 0,
    totalRows: 0,
  });
  const [relationships, setRelationships] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [onlyTest, setOnlyTest] = useState(false);

  // Selection
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Inspected dataset preview + progress/error report
  const [inspected, setInspected] = useState<any | null>(null);
  const [inspectedProgress, setInspectedProgress] = useState<ImportProgressReport | null>(null);

  // Safe Delete Preview & Confirmation Modal
  const [cleanupPreview, setCleanupPreview] = useState<CleanupPreviewResult | null>(null);
  const [cleanupTargetIds, setCleanupTargetIds] = useState<string[]>([]);
  const [cleanupMode, setCleanupMode] = useState<'SELECTED' | 'ALL_TEST_IMPORTS'>('SELECTED');
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [cleanupReason, setCleanupReason] = useState('');
  const [executingCleanup, setExecutingCleanup] = useState(false);
  // History filters and cleanup can start overlapping reads. Keep a deleted
  // import from returning when an older history response resolves late.
  const loadRequestRef = useRef(0);

  const loadAll = useCallback(async () => {
    const requestVersion = ++loadRequestRef.current;
    setLoading(true);
    setError(null);
    try {
      const [histRes, relRes] = await Promise.all([
        importManagerApi.listImports({
          q: searchQuery.trim() || undefined,
          status: statusFilter,
          category: categoryFilter,
          onlyTest,
          limit: 80,
          offset: 0,
        }),
        api.listDatasetRelationships().catch(() => ({ relationships: [] })),
      ]);
      if (requestVersion !== loadRequestRef.current) return;
      const items = histRes.imports || [];
      setHistory(items);
      if (histRes.summary) setSummary(histRes.summary);
      setRelationships(relRes.relationships || []);
      // Prune selection to visible still-existing eligible IDs
      const visibleIds = new Set(items.filter(i => !i.is_protected && !i.is_actively_running).map(i => i.id));
      setSelectedIds(prev => prev.filter(id => visibleIds.has(id)));
    } catch (err: any) {
      if (requestVersion !== loadRequestRef.current) return;
      setError(err?.message || 'Unable to load import manager data.');
    } finally {
      if (requestVersion === loadRequestRef.current) setLoading(false);
    }
  }, [searchQuery, statusFilter, categoryFilter, onlyTest]);

  useEffect(() => {
    setInspected(null);
    setInspectedProgress(null);
    setSelectedIds([]);
    void loadAll();
  }, [organizationId, loadAll]);

  // Escape key closes modal
  useEffect(() => {
    if (!cleanupPreview) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !executingCleanup) {
        setCleanupPreview(null);
        setConfirmChecked(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cleanupPreview, executingCleanup]);

  const selectableItems = useMemo(
    () => history.filter(item => !item.is_protected && !item.is_actively_running),
    [history]
  );

  const allSelectableSelected =
    selectableItems.length > 0 && selectableItems.every(item => selectedIds.includes(item.id));

  const selectedTestIds = useMemo(
    () => history.filter(item => selectedIds.includes(item.id) && item.is_test_import && !item.is_protected).map(i => i.id),
    [history, selectedIds]
  );

  const toggleSelectAll = () => {
    if (allSelectableSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(selectableItems.map(i => i.id));
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const handleInspect = async (importId: string) => {
    setBusyId(importId);
    setError(null);
    try {
      const [detail, progRes] = await Promise.all([
        api.getIngestionDetail(importId),
        importManagerApi.getProgress(importId).catch(() => null),
      ]);
      setInspected(detail);
      setInspectedProgress(progRes?.progress || null);
    } catch (err: any) {
      setError(err?.message || 'Unable to inspect import run.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRetry = async (importId: string) => {
    setBusyId(importId);
    setError(null);
    setNotice(null);
    try {
      const res = await api.retryIngestion(importId);
      setNotice(`Recovery finished (${res.lifecycleStatus}): ${res.appliedCount} record(s) applied.`);
      await loadAll();
      await onDataChanged();
      if (inspected?.importRecord?.id === importId) {
        await handleInspect(importId);
      }
    } catch (err: any) {
      setError(err?.message || 'Retry failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (importId: string) => {
    setBusyId(importId);
    setError(null);
    setNotice(null);
    try {
      await importManagerApi.cancelImport(importId);
      setNotice('Import cancelled safely. Any in-flight batch rolls back cleanly.');
      await loadAll();
      if (inspected?.importRecord?.id === importId) {
        await handleInspect(importId);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to cancel import.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRecoverStuck = async (importId: string) => {
    setBusyId(importId);
    setError(null);
    setNotice(null);
    try {
      await importManagerApi.recoverImport(importId);
      setNotice('Stuck import recovered to FAILED state. You can now inspect errors, retry, or safely delete it.');
      await loadAll();
      if (inspected?.importRecord?.id === importId) {
        await handleInspect(importId);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to recover stuck import.');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleProtect = async (item: ManagedImportItem) => {
    setBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      const nextProtected = !item.is_protected;
      await importManagerApi.updateFlags(item.id, { isProtected: nextProtected });
      setNotice(
        nextProtected
          ? `"${item.filename}" marked as Protected production data.`
          : `"${item.filename}" protection removed.`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to update protection flag.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDownloadCsv = async (importId: string) => {
    try {
      const csv = await api.downloadIngestionReportCsv(importId);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `import-report-${importId}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(err?.message || 'Unable to download validation report.');
    }
  };

  const handleDownloadOriginal = async (item: ManagedImportItem) => {
    setBusyId(item.id);
    setError(null);
    try {
      await importManagerApi.downloadOriginalFile(item.id, item.filename);
    } catch (err: any) {
      setError(err?.message || 'Unable to download original uploaded file.');
    } finally {
      setBusyId(null);
    }
  };

  const openCleanupPreview = async (mode: 'SELECTED' | 'ALL_TEST_IMPORTS', importIds?: string[]) => {
    setBusyId('preview');
    setError(null);
    setNotice(null);
    try {
      const payload = mode === 'ALL_TEST_IMPORTS' ? { mode } : { mode: 'SELECTED' as const, importIds };
      const res = await importManagerApi.previewCleanup(payload);
      setCleanupMode(mode);
      setCleanupTargetIds(importIds || []);
      setCleanupPreview(res.preview);
      setConfirmChecked(false);
      setCleanupReason('');
    } catch (err: any) {
      setError(err?.message || 'Could not compute safe deletion preview.');
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmExecuteCleanup = async () => {
    if (!cleanupPreview || !confirmChecked) return;
    setExecutingCleanup(true);
    setError(null);
    setNotice(null);
    try {
      let result;
      if (cleanupMode === 'SELECTED' && cleanupTargetIds.length === 1) {
        result = await importManagerApi.deleteSingle(
          cleanupTargetIds[0],
          cleanupReason.trim() || 'Individual dataset cleanup via Data Import Manager'
        );
      } else {
        result = await importManagerApi.executeBulkCleanup({
          mode: cleanupMode,
          importIds: cleanupMode === 'SELECTED' ? cleanupTargetIds : undefined,
          confirmed: true,
          reason: cleanupReason.trim() || (cleanupMode === 'ALL_TEST_IMPORTS' ? 'Bulk test imports cleanup' : 'Bulk selected imports cleanup'),
        });
      }

      const deletedBiz = result.deletedImports.reduce((a, d) => a + (d.deletedCounts?.totalBusinessRecords || 0), 0);
      const preserved = result.deletedImports.reduce((a, d) => a + (d.preservedCount || 0), 0);
      if (result.deletedCount === 0 && result.failedCount > 0) {
        setError(
          `No imports were deleted. ${result.failedCount} cleanup request(s) failed; customer records and dashboard totals were left unchanged.`
        );
        return;
      }

      setNotice(
        `${result.failedCount > 0 ? 'Cleanup partly completed' : 'Cleanup complete'}: ${result.deletedCount} import(s) deleted (${deletedBiz} exclusive record(s) removed, ${preserved} shared/cross-module record(s) preserved` +
          (result.skippedCount > 0 ? `, ${result.skippedCount} skipped` : '') +
          (result.failedCount > 0 ? `, ${result.failedCount} failed` : '') +
          ').'
      );

      if (inspected?.importRecord?.id && result.deletedImports.some(d => d.importId === inspected.importRecord.id)) {
        setInspected(null);
        setInspectedProgress(null);
      }
      setCleanupPreview(null);
      setConfirmChecked(false);
      setSelectedIds([]);
      await loadAll();
      // Do not invalidate customer workspaces for an all-failed request. A
      // successful or partial deletion is refreshed from server-backed APIs;
      // no counts are inferred from the response in the browser.
      if (result.deletedCount > 0) {
        await onDataChanged();
      }
    } catch (err: any) {
      setError(err?.message || 'Safe deletion failed. No unconfirmed records were removed.');
    } finally {
      setExecutingCleanup(false);
    }
  };

  const handleDiscoverRelationships = async () => {
    setBusyId('discover');
    setError(null);
    setNotice(null);
    try {
      const res = await api.discoverDatasetRelationships();
      setRelationships(res.relationships || []);
      setNotice(`Checked workspace datasets (${res.newlyDiscovered} relationship suggestion(s) evaluated).`);
    } catch (err: any) {
      setError(err?.message || 'Could not analyze dataset relationships.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem', minWidth: 0, width: '100%' }}>
      {error && (
        <div
          role="alert"
          style={{
            padding: '0.75rem 1rem',
            borderRadius: 8,
            background: 'rgba(239,68,68,0.12)',
            border: '1px solid rgba(239,68,68,0.35)',
            color: '#fca5a5',
            fontSize: '0.84rem',
            display: 'flex',
            gap: '0.5rem',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
            <XCircle size={15} /> {error}
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setError(null)} aria-label="Dismiss error">
            <X size={13} />
          </button>
        </div>
      )}

      {notice && (
        <div
          role="status"
          style={{
            padding: '0.75rem 1rem',
            borderRadius: 8,
            background: 'rgba(16,185,129,0.12)',
            border: '1px solid rgba(16,185,129,0.3)',
            color: '#6ee7b7',
            fontSize: '0.84rem',
            display: 'flex',
            gap: '0.5rem',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}>
            <CheckCircle2 size={15} /> {notice}
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNotice(null)} aria-label="Dismiss notice">
            <X size={13} />
          </button>
        </div>
      )}

      {/* 1. KPI Summary Strip & Test Data Cleanup Banner */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: '0.75rem',
          width: '100%',
        }}
      >
        {[
          { label: 'Total Imports', value: summary.totalImports, color: '#fff' },
          { label: 'Test / Sample Imports', value: summary.testImportsCount, color: '#f59e0b' },
          { label: 'Protected Production', value: summary.protectedCount, color: '#38bdf8' },
          { label: 'Stuck / Failed', value: summary.stuckOrFailedCount, color: summary.stuckOrFailedCount > 0 ? '#f87171' : '#6ee7b7' },
          { label: 'Duplicate File Uploads', value: summary.duplicateUploadsCount, color: '#c084fc' },
          { label: 'Total Staged Rows', value: summary.totalRows.toLocaleString(), color: 'var(--brand-gold)' },
        ].map(kpi => (
          <div
            key={kpi.label}
            className="card"
            style={{ padding: '0.8rem 0.95rem', display: 'flex', flexDirection: 'column', gap: '0.2rem', minWidth: 0 }}
          >
            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
              {kpi.label}
            </span>
            <strong style={{ fontSize: '1.25rem', color: kpi.color, lineHeight: 1.2 }}>{kpi.value}</strong>
          </div>
        ))}
      </div>

      {/* Deterministic Context-Aware Test Data Cleanup Recommendation Banner */}
      {summary.testImportsCount > 0 && isAdmin && (
        <div
          className="card"
          style={{
            padding: '0.85rem 1.1rem',
            border: '1px solid rgba(245, 158, 11, 0.35)',
            background: 'rgba(245, 158, 11, 0.08)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '0.75rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', minWidth: 0, flex: '1 1 240px' }}>
            <FlaskConical size={18} color="#f59e0b" style={{ flexShrink: 0 }} />
            <div style={{ fontSize: '0.83rem', color: '#fde68a' }}>
              <strong style={{ color: '#fff' }}>{summary.testImportsCount} test/sample import(s)</strong> detected in this workspace.
              Preview safe cleanup to remove only exclusive test records while preserving shared customers, production imports, and manual CRM records.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busyId === 'preview'}
            onClick={() => void openCleanupPreview('ALL_TEST_IMPORTS')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', flexShrink: 0 }}
          >
            <Trash2 size={14} /> Preview Test Cleanup ({summary.testImportsCount})
          </button>
        </div>
      )}

      {/* 2. Import Manager Table & Filters */}
      <div className="card" style={{ padding: '1.1rem 1.2rem', minWidth: 0 }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: '0.75rem',
            marginBottom: '0.9rem',
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <History size={16} color="var(--brand-gold)" /> Data Import Manager &amp; Safe Cleanup ({history.length})
            </h3>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Manage uploaded spreadsheets, monitor progress, recover stuck runs, download original files, or safely delete datasets with provenance protection.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>

        {/* Search, Filter & Bulk Actions Bar */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '0.55rem',
            alignItems: 'center',
            marginBottom: '0.9rem',
            padding: '0.7rem',
            borderRadius: 8,
            background: 'rgba(15, 23, 42, 0.65)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 0 }}>
            <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
            <input
              type="search"
              aria-label="Search imports by filename or ID"
              placeholder="Search filename or import ID…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="form-input"
              style={{ width: '100%', paddingLeft: '2rem', fontSize: '0.82rem', minHeight: 34 }}
            />
          </div>

          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            className="form-input"
            style={{ fontSize: '0.8rem', minHeight: 34, width: 'auto', minWidth: 130 }}
          >
            <option value="ALL">All Statuses</option>
            <option value="COMPLETED">Completed</option>
            <option value="READY_FOR_REVIEW">Ready for Review</option>
            <option value="PROCESSING">Processing</option>
            <option value="PARTIALLY_COMPLETED">Partial</option>
            <option value="FAILED">Failed</option>
            <option value="CANCELLED">Cancelled</option>
          </select>

          <select
            aria-label="Filter by category"
            value={categoryFilter}
            onChange={e => setCategoryFilter(e.target.value)}
            className="form-input"
            style={{ fontSize: '0.8rem', minHeight: 34, width: 'auto', minWidth: 130 }}
          >
            <option value="ALL">All Types</option>
            <option value="CUSTOMERS">Customers</option>
            <option value="PURCHASES">Purchases</option>
            <option value="PROPERTIES">Properties</option>
            <option value="PROJECTS">Projects</option>
            <option value="ENQUIRIES">Enquiries</option>
            <option value="MIXED">Mixed</option>
          </select>

          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
              fontSize: '0.8rem',
              color: '#cbd5e1',
              cursor: 'pointer',
              padding: '0.3rem 0.55rem',
              borderRadius: 6,
              border: '1px solid var(--border-subtle)',
              background: onlyTest ? 'rgba(245,158,11,0.16)' : 'transparent',
            }}
          >
            <input type="checkbox" checked={onlyTest} onChange={e => setOnlyTest(e.target.checked)} />
            <Filter size={13} /> Test Only
          </label>
        </div>

        {/* Bulk Selection Toolbar */}
        {selectedIds.length > 0 && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '0.6rem',
              padding: '0.65rem 0.9rem',
              marginBottom: '0.8rem',
              borderRadius: 8,
              background: 'rgba(239, 68, 68, 0.1)',
              border: '1px solid rgba(239, 68, 68, 0.35)',
            }}
          >
            <span style={{ fontSize: '0.83rem', color: '#fff', fontWeight: 600 }}>
              {selectedIds.length} dataset(s) selected
            </span>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              {selectedTestIds.length > 0 && isAdmin && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busyId === 'preview'}
                  onClick={() => void openCleanupPreview('SELECTED', selectedTestIds)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <FlaskConical size={13} /> Clear Selected Test ({selectedTestIds.length})
                </button>
              )}
              {(isAdmin || selectedIds.length === 1) && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busyId === 'preview'}
                  onClick={() => void openCleanupPreview('SELECTED', selectedIds)}
                  style={{
                    background: '#dc2626',
                    color: '#fff',
                    border: 'none',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                  }}
                >
                  <Trash2 size={13} /> Delete Selected ({selectedIds.length})
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedIds([])}>
                Clear Selection
              </button>
            </div>
          </div>
        )}

        {/* Import Table */}
        {loading ? (
          <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            Loading workspace imports…
          </div>
        ) : history.length === 0 ? (
          <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            No matching imports found in this workspace. Upload a spreadsheet in Guided Import or adjust your filters.
          </div>
        ) : (
          <div className="saas-table-wrap">
            <table className="inventory-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th style={{ width: 36 }}>
                    <input
                      type="checkbox"
                      aria-label="Select all eligible imports"
                      checked={allSelectableSelected}
                      disabled={selectableItems.length === 0}
                      onChange={toggleSelectAll}
                    />
                  </th>
                  <th>Source File &amp; Flags</th>
                  <th>Type</th>
                  <th>Status &amp; Progress</th>
                  <th>Rows / Size</th>
                  <th>Owner &amp; Date</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {history.map(item => {
                  const statusBadge = getLifecycleBadge(item.lifecycle_status || item.status);
                  const isSelected = selectedIds.includes(item.id);
                  const isBusy = busyId === item.id;
                  const canCancel = ACTIVE_CANCELLABLE_STATUSES.has(item.lifecycle_status);
                  const canRetry = item.lifecycle_status === 'FAILED' || item.lifecycle_status === 'PARTIALLY_COMPLETED';
                  const pct = Math.max(0, Math.min(100, item.progress_percent ?? 0));

                  return (
                    <tr key={item.id} style={isSelected ? { background: 'rgba(212, 175, 55, 0.08)' } : undefined}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select ${item.filename}`}
                          checked={isSelected}
                          disabled={item.is_protected || item.is_actively_running}
                          title={
                            item.is_protected
                              ? 'Protected production import (unprotect first to delete)'
                              : item.is_actively_running
                              ? 'Currently running'
                              : `Select ${item.filename}`
                          }
                          onChange={() => toggleSelectOne(item.id)}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, color: '#fff', wordBreak: 'break-word' }}>{item.filename}</div>
                        <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap', marginTop: '0.25rem', alignItems: 'center' }}>
                          {item.is_test_import && (
                            <span style={{ fontSize: '0.67rem', fontWeight: 700, padding: '0.1rem 0.4rem', borderRadius: 999, background: 'rgba(245,158,11,0.18)', color: '#fbbf24' }}>
                              Test Import
                            </span>
                          )}
                          {item.is_protected && (
                            <span style={{ fontSize: '0.67rem', fontWeight: 700, padding: '0.1rem 0.4rem', borderRadius: 999, background: 'rgba(56,189,248,0.18)', color: '#7dd3fc' }}>
                              Protected
                            </span>
                          )}
                          {item.duplicate_file_copies > 1 && (
                            <span style={{ fontSize: '0.67rem', fontWeight: 700, padding: '0.1rem 0.4rem', borderRadius: 999, background: 'rgba(192,132,252,0.18)', color: '#d8b4fe' }}>
                              Duplicate ×{item.duplicate_file_copies}
                            </span>
                          )}
                          {item.is_stuck && (
                            <span style={{ fontSize: '0.67rem', fontWeight: 700, padding: '0.1rem 0.4rem', borderRadius: 999, background: 'rgba(239,68,68,0.2)', color: '#fca5a5' }}>
                              Stuck
                            </span>
                          )}
                          <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{item.id}</span>
                        </div>
                      </td>
                      <td style={{ fontSize: '0.8rem' }}>{formatEntityLabel(item.dataset_category)}</td>
                      <td style={{ minWidth: 135 }}>
                        <span
                          style={{
                            fontSize: '0.72rem',
                            fontWeight: 700,
                            padding: '0.16rem 0.5rem',
                            borderRadius: 999,
                            color: statusBadge.color,
                            background: statusBadge.bg,
                            display: 'inline-block',
                          }}
                        >
                          {statusBadge.label}
                        </span>
                        <div style={{ marginTop: '0.35rem', width: '100%', maxWidth: 120, height: 5, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
                          <div
                            style={{
                              width: `${pct}%`,
                              height: '100%',
                              background: item.lifecycle_status === 'FAILED' ? '#ef4444' : item.lifecycle_status === 'COMPLETED' ? '#10b981' : 'var(--brand-gold)',
                              transition: 'width 0.25s ease',
                            }}
                          />
                        </div>
                        <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}>
                          {pct}% ({item.processed_rows}/{item.total_rows})
                        </div>
                      </td>
                      <td style={{ fontSize: '0.79rem' }}>
                        <div>
                          <strong style={{ color: '#e2e8f0' }}>{item.total_rows ?? 0}</strong> rows ({item.valid_rows ?? 0} valid · {item.error_count ?? 0} err)
                        </div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{formatBytes(item.source_size_bytes)}</div>
                      </td>
                      <td style={{ fontSize: '0.77rem', color: 'var(--text-muted)' }}>
                        <div style={{ color: '#cbd5e1' }}>{item.uploaded_by || 'System'}</div>
                        <div>{item.created_at ? new Date(item.created_at).toLocaleString() : '—'}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            title="Preview records, progress & error report"
                            onClick={() => void handleInspect(item.id)}
                            disabled={isBusy}
                          >
                            <Eye size={13} /> Preview
                          </button>

                          {item.has_source_file && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              title="Download original uploaded spreadsheet"
                              onClick={() => void handleDownloadOriginal(item)}
                              disabled={isBusy}
                            >
                              <FileDown size={13} /> File
                            </button>
                          )}

                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            title="Download row validation CSV report"
                            onClick={() => void handleDownloadCsv(item.id)}
                          >
                            <Download size={13} /> Report
                          </button>

                          {canCancel && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              title="Safely cancel this import"
                              onClick={() => void handleCancel(item.id)}
                              disabled={isBusy}
                              style={{ color: '#fbbf24' }}
                            >
                              <StopCircle size={13} /> Cancel
                            </button>
                          )}

                          {(item.is_stuck || item.lifecycle_status === 'PROCESSING') && !item.is_actively_running && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              title="Recover stalled import cleanly"
                              onClick={() => void handleRecoverStuck(item.id)}
                              disabled={isBusy}
                              style={{ color: '#38bdf8' }}
                            >
                              <RotateCcw size={13} /> Recover
                            </button>
                          )}

                          {canRetry && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => void handleRetry(item.id)}
                              disabled={isBusy}
                            >
                              Retry
                            </button>
                          )}

                          {isAdmin && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              title={item.is_protected ? 'Remove production protection' : 'Mark as protected production import'}
                              onClick={() => void handleToggleProtect(item)}
                              disabled={isBusy}
                              aria-label={item.is_protected ? `Unprotect ${item.filename}` : `Protect ${item.filename}`}
                            >
                              {item.is_protected ? <Unlock size={13} /> : <Lock size={13} />}
                            </button>
                          )}

                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            title={item.is_protected ? 'Protected production import — unprotect first' : 'Preview safe deletion'}
                            disabled={isBusy || item.is_protected || item.is_actively_running}
                            onClick={() => void openCleanupPreview('SELECTED', [item.id])}
                            style={{ color: item.is_protected ? 'var(--text-muted)' : '#f87171' }}
                            aria-label={`Delete ${item.filename}`}
                          >
                            <Trash2 size={13} /> Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 3. Dataset Preview, Live Progress & Row Error Report Panel */}
      {inspected?.importRecord && (
        <div
          className="card"
          style={{
            padding: '1.1rem 1.2rem',
            border: '1px solid rgba(56, 189, 248, 0.35)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.85rem',
            minWidth: 0,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.6rem', flexWrap: 'wrap' }}>
            <div>
              <span style={{ fontSize: '0.72rem', color: '#38bdf8', fontWeight: 700, textTransform: 'uppercase', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <FileSpreadsheet size={13} /> Dataset Preview &amp; Execution Diagnostics
              </span>
              <h4 style={{ margin: '0.2rem 0 0', color: '#fff' }}>{inspected.importRecord.filename}</h4>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                Type: {formatEntityLabel(inspected.importRecord.dataset_category)} · Status:{' '}
                {getLifecycleBadge(inspected.importRecord.lifecycle_status).label} · Rows inspected: {(inspected.rows || []).length}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleInspect(inspected.importRecord.id)}
                disabled={busyId === inspected.importRecord.id}
              >
                <RefreshCw size={13} /> Refresh Progress
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setInspected(null); setInspectedProgress(null); }} aria-label="Close dataset preview">
                <X size={14} />
              </button>
            </div>
          </div>

          {inspectedProgress && (
            <div
              style={{
                padding: '0.75rem 0.9rem',
                borderRadius: 8,
                background: 'rgba(15,23,42,0.75)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.5rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', fontSize: '0.8rem' }}>
                <span style={{ color: '#e2e8f0' }}>
                  Progress: <strong>{inspectedProgress.progressPercent}%</strong> ({inspectedProgress.processedRows} / {inspectedProgress.totalRows} rows · batch size {inspectedProgress.batchSize})
                </span>
                <span style={{ color: 'var(--text-muted)' }}>
                  Last Heartbeat: {inspectedProgress.lastHeartbeatAt ? new Date(inspectedProgress.lastHeartbeatAt).toLocaleString() : '—'}
                </span>
              </div>
              <div style={{ width: '100%', height: 7, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${inspectedProgress.progressPercent}%`,
                    height: '100%',
                    background: inspectedProgress.lifecycleStatus === 'FAILED' ? '#ef4444' : '#10b981',
                  }}
                />
              </div>
              {inspectedProgress.failureSummary && (
                <div style={{ fontSize: '0.79rem', color: '#fca5a5', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <AlertTriangle size={14} /> {inspectedProgress.failureSummary}
                </div>
              )}
              {inspectedProgress.topErrors.length > 0 && (
                <div style={{ marginTop: '0.25rem' }}>
                  <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#fca5a5', marginBottom: '0.3rem' }}>
                    Row-Level Error Summary ({inspectedProgress.topErrors.length} shown)
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem', maxHeight: 140, overflowY: 'auto' }}>
                    {inspectedProgress.topErrors.map((errItem, idx) => (
                      <div key={idx} style={{ fontSize: '0.76rem', color: '#fecaca' }}>
                        Row {errItem.rowIndex}: {translateIssueToPlainLanguage(errItem.message)}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {(inspected.rows || []).length > 0 && (
            <div className="saas-table-wrap">
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Row #</th>
                    <th>Preview Data</th>
                    <th>Validation</th>
                    <th>Duplicate Check</th>
                    <th>Outcome / Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {(inspected.rows || []).slice(0, 25).map((r: any, idx: number) => {
                    const normObj =
                      typeof r.normalized_data === 'string'
                        ? (() => { try { return JSON.parse(r.normalized_data); } catch { return null; } })()
                        : r.normalized_data || r.raw_data;
                    const previewSummary = normObj && typeof normObj === 'object'
                      ? Object.entries(normObj)
                          .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
                          .slice(0, 4)
                          .map(([k, v]) => `${k}: ${String(v).slice(0, 32)}`)
                          .join(' · ')
                      : '—';

                    return (
                      <tr key={r.id || idx}>
                        <td>{r.row_index ?? r.row_number ?? idx + 1}</td>
                        <td style={{ fontSize: '0.76rem', color: '#cbd5e1', maxWidth: 320, wordBreak: 'break-word' }}>{previewSummary}</td>
                        <td>{r.validation_tier || r.validationTier || 'VALID'}</td>
                        <td>{String(r.duplicate_status || r.duplicateStatus || 'NO_MATCH').replace(/_/g, ' ')}</td>
                        <td style={{ fontSize: '0.77rem', color: 'var(--text-muted)' }}>
                          {r.outcome_message || r.validation_message
                            ? translateIssueToPlainLanguage(r.outcome_message || r.validation_message)
                            : r.outcome_status || 'Ready / Processed'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 4. Connected Dataset Suggestions */}
      <div className="card" style={{ padding: '1.1rem 1.2rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', marginBottom: '0.75rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Link2 size={16} color="var(--brand-gold)" /> Connected Dataset Suggestions ({relationships.length})
            </h3>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Links discovered across your spreadsheets (such as Customers connected to Purchases). Nothing is merged without your confirmation.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleDiscoverRelationships()} disabled={busyId === 'discover'}>
            <RefreshCw size={13} /> {busyId === 'discover' ? 'Checking…' : 'Check Connections'}
          </button>
        </div>

        {relationships.length === 0 ? (
          <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            Upload two or more related spreadsheets (for example, Customers and Purchases) and click Check Connections to discover matching fields.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            {relationships.map(rel => (
              <div
                key={rel.id}
                style={{
                  padding: '0.75rem 0.9rem',
                  borderRadius: 8,
                  background: '#0f172a',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.6rem',
                }}
              >
                <div style={{ fontSize: '0.8rem', color: '#cbd5e1' }}>
                  <strong style={{ color: '#fff' }}>{rel.sourceFilename || rel.sourceImportId}</strong> ({rel.sourceColumn}) ↔{' '}
                  <strong style={{ color: '#fff' }}>{rel.targetFilename || rel.targetImportId}</strong> ({rel.targetColumn}) · Confidence:{' '}
                  <strong>{Math.round((rel.confidence || 0) * 100)}%</strong> ({rel.status})
                </div>
                {rel.status === 'SUGGESTED' && (
                  <div style={{ display: 'flex', gap: '0.4rem' }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={async () => {
                        await api.updateDatasetRelationshipStatus(rel.id, 'CONFIRMED');
                        await loadAll();
                      }}
                    >
                      Confirm Link
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={async () => {
                        await api.updateDatasetRelationshipStatus(rel.id, 'DISMISSED');
                        await loadAll();
                      }}
                    >
                      Dismiss
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 5. Safe Deletion Preview & Explicit Confirmation Modal */}
      {cleanupPreview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="safe-cleanup-modal-title"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1200,
            background: 'rgba(2, 6, 23, 0.78)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
          }}
        >
          <div
            className="card"
            style={{
              width: '100%',
              maxWidth: 660,
              maxHeight: '90vh',
              overflowY: 'auto',
              padding: '1.25rem',
              border: '1px solid rgba(239, 68, 68, 0.45)',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.9rem',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.6rem' }}>
              <div>
                <h3 id="safe-cleanup-modal-title" style={{ margin: 0, fontSize: '1.08rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <ShieldAlert size={18} color="#f87171" /> Safe Provenance-Aware Deletion Preview
                </h3>
                <p style={{ margin: '0.25rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  Review the exact impact before confirming. Only records exclusively owned by these imports are removed.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={executingCleanup}
                onClick={() => { setCleanupPreview(null); setConfirmChecked(false); }}
                aria-label="Close deletion preview"
              >
                <X size={14} />
              </button>
            </div>

            {/* Totals Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.6rem' }}>
              <div style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.25)' }}>
                <div style={{ fontSize: '0.7rem', color: '#fca5a5' }}>Imports to Delete</div>
                <strong style={{ fontSize: '1.15rem', color: '#fff' }}>{cleanupPreview.totals.eligibleImports}</strong>
              </div>
              <div style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.25)' }}>
                <div style={{ fontSize: '0.7rem', color: '#fca5a5' }}>Exclusive Records Removed</div>
                <strong style={{ fontSize: '1.15rem', color: '#fff' }}>{cleanupPreview.totals.exclusiveRecordsToDelete}</strong>
              </div>
              <div style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.3)' }}>
                <div style={{ fontSize: '0.7rem', color: '#6ee7b7' }}>Shared / Preserved Safe</div>
                <strong style={{ fontSize: '1.15rem', color: '#6ee7b7' }}>{cleanupPreview.totals.preservedSharedRecords}</strong>
              </div>
              <div style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(56,189,248,0.1)', border: '1px solid rgba(56,189,248,0.25)' }}>
                <div style={{ fontSize: '0.7rem', color: '#7dd3fc' }}>Protected / Skipped</div>
                <strong style={{ fontSize: '1.15rem', color: '#7dd3fc' }}>{cleanupPreview.totals.blockedImports}</strong>
              </div>
            </div>

            {/* Deterministic Recommendations */}
            {cleanupPreview.recommendations.length > 0 && (
              <div style={{ padding: '0.7rem 0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(16,185,129,0.25)', display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                {cleanupPreview.recommendations.map((rec, i) => (
                  <div key={i} style={{ fontSize: '0.8rem', color: '#a7f3d0', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <ShieldCheck size={14} style={{ flexShrink: 0 }} /> {rec}
                  </div>
                ))}
              </div>
            )}

            {/* Per-Import Breakdown */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: 220, overflowY: 'auto' }}>
              {cleanupPreview.imports.map(plan => (
                <div
                  key={plan.importId}
                  style={{
                    padding: '0.65rem 0.8rem',
                    borderRadius: 8,
                    background: '#0f172a',
                    border: `1px solid ${plan.eligible ? 'var(--border-subtle)' : 'rgba(56,189,248,0.35)'}`,
                    fontSize: '0.79rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <strong style={{ color: '#fff' }}>{plan.filename}</strong>
                    <span style={{ fontWeight: 700, color: plan.eligible ? '#fca5a5' : '#7dd3fc' }}>
                      {plan.eligible ? 'Will Delete' : 'Protected / Skipped'}
                    </span>
                  </div>
                  {plan.blockReason ? (
                    <div style={{ color: '#7dd3fc', marginTop: '0.2rem' }}>{plan.blockReason}</div>
                  ) : (
                    <div style={{ color: 'var(--text-muted)', marginTop: '0.2rem' }}>
                      Exclusive delete: {plan.exclusiveDeleteCounts.customers} customers, {plan.exclusiveDeleteCounts.customerPurchases} purchases,{' '}
                      {plan.exclusiveDeleteCounts.properties} properties, {plan.exclusiveDeleteCounts.projects} projects,{' '}
                      {plan.exclusiveDeleteCounts.importRows} staged rows · Preserved shared:{' '}
                      <strong style={{ color: '#6ee7b7' }}>{plan.preservedSharedCounts.totalPreserved}</strong>
                    </div>
                  )}
                  {plan.preservedSharedCounts.reasons.length > 0 && (
                    <div style={{ color: '#6ee7b7', fontSize: '0.74rem', marginTop: '0.2rem' }}>
                      Preserved: {plan.preservedSharedCounts.reasons.slice(0, 2).join(' · ')}
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* Optional Audit Reason */}
            <div>
              <label htmlFor="cleanup-reason-input" style={{ display: 'block', fontSize: '0.78rem', color: '#cbd5e1', marginBottom: '0.25rem' }}>
                Audit Log Reason (optional)
              </label>
              <input
                id="cleanup-reason-input"
                type="text"
                className="form-input"
                placeholder="e.g. Removing duplicate test CSV upload"
                value={cleanupReason}
                onChange={e => setCleanupReason(e.target.value)}
                style={{ width: '100%', fontSize: '0.82rem' }}
              />
            </div>

            {/* Explicit Confirmation Checkbox */}
            <label
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '0.5rem',
                fontSize: '0.81rem',
                color: '#fecaca',
                cursor: 'pointer',
                padding: '0.6rem 0.75rem',
                borderRadius: 8,
                background: 'rgba(239,68,68,0.09)',
                border: '1px solid rgba(239,68,68,0.28)',
              }}
            >
              <input
                type="checkbox"
                checked={confirmChecked}
                onChange={e => setConfirmChecked(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                I confirm deletion of {cleanupPreview.totals.eligibleImports} eligible import(s) and their{' '}
                {cleanupPreview.totals.exclusiveRecordsToDelete} exclusive business record(s). Shared, manually created, and cross-module CRM records will remain preserved.
              </span>
            </label>

            {/* Modal Footer */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={executingCleanup}
                onClick={() => { setCleanupPreview(null); setConfirmChecked(false); }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!confirmChecked || executingCleanup || cleanupPreview.totals.eligibleImports === 0}
                onClick={() => void handleConfirmExecuteCleanup()}
                style={{
                  background: confirmChecked && cleanupPreview.totals.eligibleImports > 0 ? '#dc2626' : '#475569',
                  color: '#fff',
                  border: 'none',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.35rem',
                }}
              >
                <Trash2 size={14} /> {executingCleanup ? 'Deleting Safely…' : 'Confirm Safe Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
