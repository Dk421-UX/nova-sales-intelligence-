import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Eye,
  History,
  Link2,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import {
  formatEntityLabel,
  getLifecycleBadge,
  translateIssueToPlainLanguage,
} from '../../utils/dataHubPlainLanguage.ts';

interface DataHubHistoryPanelProps {
  organizationId: string;
  onDataChanged: () => void | Promise<void>;
}

export const DataHubHistoryPanel: React.FC<DataHubHistoryPanelProps> = ({
  organizationId,
  onDataChanged,
}) => {
  const [history, setHistory] = useState<any[]>([]);
  const [relationships, setRelationships] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inspected, setInspected] = useState<any | null>(null);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [histRes, relRes] = await Promise.all([
        api.listIngestionHistory(40, 0),
        api.listDatasetRelationships().catch(() => ({ relationships: [] })),
      ]);
      setHistory(histRes.imports || []);
      setRelationships(relRes.relationships || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load import history.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setInspected(null);
    void loadAll();
  }, [organizationId]);

  const handleInspect = async (importId: string) => {
    setBusyId(importId);
    setError(null);
    try {
      const detail = await api.getIngestionDetail(importId);
      setInspected(detail);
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
        const detail = await api.getIngestionDetail(importId);
        setInspected(detail);
      }
    } catch (err: any) {
      setError(err?.message || 'Retry failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDownload = async (importId: string) => {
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
      setError(err?.message || 'Unable to download report.');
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
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <XCircle size={15} /> {error}
        </div>
      )}
      {notice && (
        <div role="status" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', color: '#6ee7b7', fontSize: '0.84rem', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
          <CheckCircle2 size={15} /> {notice}
        </div>
      )}

      {/* Import History Table */}
      <div className="card" style={{ padding: '1.1rem 1.2rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', marginBottom: '0.85rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.02rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <History size={16} color="var(--brand-gold)" /> Import History &amp; Source Provenance ({history.length})
            </h3>
            <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Inspect past uploads, download CSV audit reports, or safely retry failed rows.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>

        {loading ? (
          <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            Loading import history…
          </div>
        ) : history.length === 0 ? (
          <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
            No imports recorded in this workspace yet. Upload a spreadsheet in Guided Import to get started.
          </div>
        ) : (
          <div className="saas-table-wrap">
            <table className="inventory-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Source File</th>
                  <th>Record Type</th>
                  <th>Status</th>
                  <th>Rows</th>
                  <th>Uploaded</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {history.map(item => {
                  const statusBadge = getLifecycleBadge(item.lifecycle_status || item.status);
                  return (
                    <tr key={item.id}>
                      <td>
                        <div style={{ fontWeight: 600, color: '#fff' }}>{item.filename}</div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{item.id}</div>
                      </td>
                      <td>{formatEntityLabel(item.dataset_category)}</td>
                      <td>
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.16rem 0.5rem', borderRadius: 999, color: statusBadge.color, background: statusBadge.bg }}>
                          {statusBadge.label}
                        </span>
                      </td>
                      <td style={{ fontSize: '0.8rem' }}>
                        {item.total_rows ?? 0} total ({item.valid_rows ?? 0} valid · {item.error_count ?? 0} invalid)
                      </td>
                      <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                        {item.created_at ? new Date(item.created_at).toLocaleString() : '—'}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleInspect(item.id)} disabled={busyId === item.id}>
                            <Eye size={13} /> Inspect
                          </button>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleDownload(item.id)}>
                            <Download size={13} /> CSV
                          </button>
                          {(item.lifecycle_status === 'FAILED' || item.lifecycle_status === 'PARTIALLY_COMPLETED') && (
                            <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleRetry(item.id)} disabled={busyId === item.id}>
                              Retry
                            </button>
                          )}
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

      {/* Inspected Run Provenance Panel */}
      {inspected?.importRecord && (
        <div className="card" style={{ padding: '1.1rem 1.2rem', border: '1px solid rgba(56, 189, 248, 0.35)', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.6rem' }}>
            <div>
              <span style={{ fontSize: '0.72rem', color: '#38bdf8', fontWeight: 700, textTransform: 'uppercase' }}>Import Run Provenance</span>
              <h4 style={{ margin: '0.2rem 0 0', color: '#fff' }}>{inspected.importRecord.filename}</h4>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Type: {formatEntityLabel(inspected.importRecord.dataset_category)} · Status: {getLifecycleBadge(inspected.importRecord.lifecycle_status).label} · Rows inspected: {(inspected.rows || []).length}
              </div>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setInspected(null)} aria-label="Close inspected import">
              <X size={14} />
            </button>
          </div>

          {(inspected.rows || []).length > 0 && (
            <div className="saas-table-wrap">
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Row #</th>
                    <th>Validation</th>
                    <th>Duplicate Check</th>
                    <th>Outcome / Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {(inspected.rows || []).slice(0, 25).map((r: any, idx: number) => (
                    <tr key={r.id || idx}>
                      <td>{r.row_number ?? r.rowNumber ?? idx + 1}</td>
                      <td>{r.validation_tier || r.validationTier || 'VALID'}</td>
                      <td>{String(r.duplicate_status || r.duplicateStatus || 'NO_MATCH').replace(/_/g, ' ')}</td>
                      <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                        {r.error_message ? translateIssueToPlainLanguage(r.error_message) : r.apply_status || 'Ready / Processed'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Cross-Dataset Relationship Suggestions */}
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
              <div key={rel.id} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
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
    </div>
  );
};
