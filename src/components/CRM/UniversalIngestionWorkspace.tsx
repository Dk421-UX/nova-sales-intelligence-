import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  FileSpreadsheet,
  History,
  RefreshCw,
  Save,
  ShieldCheck,
  UploadCloud,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { DataIntelligenceHubPanel } from './DataIntelligenceHubPanel.tsx';

interface UniversalIngestionWorkspaceProps {
  organizationId: string;
  projects: Project[];
  currentProjectId: string;
  onDataChanged: () => void | Promise<void>;
}

const DATASET_CATEGORY_LABELS: Array<{ key: string; label: string }> = [
  { key: 'PROPERTIES', label: 'Properties / Plots / Units' },
  { key: 'INVENTORY', label: 'Live Inventory Availability' },
  { key: 'CUSTOMERS', label: 'Customers Master' },
  { key: 'CUSTOMER_CONTACTS', label: 'Customer Contacts' },
  { key: 'PURCHASE_RECORDS', label: 'Bookings & Purchase Records' },
  { key: 'PROJECTS', label: 'Real Estate Projects' },
  { key: 'BUILDINGS', label: 'Buildings / Towers' },
  { key: 'FLOORS', label: 'Building Floors' },
  { key: 'ENQUIRIES', label: 'Customer Enquiries & Leads' },
  { key: 'OTHER_UNKNOWN', label: 'Other / Custom Tabular Dataset' },
];

export const UniversalIngestionWorkspace: React.FC<UniversalIngestionWorkspaceProps> = ({
  organizationId,
  projects,
  currentProjectId,
  onDataChanged,
}) => {
  const [subView, setSubView] = useState<'WORKSPACE' | 'INTELLIGENCE_HUB' | 'RELATIONSHIPS' | 'HISTORY'>('WORKSPACE');
  const [relationships, setRelationships] = useState<any[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(currentProjectId || '');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [templates, setTemplates] = useState<any[]>([]);
  const [canonicalFields, setCanonicalFields] = useState<any[]>([]);
  const [history, setHistory] = useState<any[]>([]);

  const [dragActive, setDragActive] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [analysis, setAnalysis] = useState<any | null>(null);
  const [inspectedDetail, setInspectedDetail] = useState<any | null>(null);
  const [manualMappings, setManualMappings] = useState<Record<string, string>>({});
  const [overrideCategory, setOverrideCategory] = useState<string>('');
  const [selectedSheet, setSelectedSheet] = useState<string>('');
  const [rowFilter, setRowFilter] = useState<'ALL' | 'VALID' | 'WARNING' | 'INVALID' | 'NEEDS_REVIEW' | 'DUPLICATES'>('ALL');
  const [skipInvalid, setSkipInvalid] = useState(true);
  const [allowWarnings, setAllowWarnings] = useState(true);
  const [templateName, setTemplateName] = useState('');

  useEffect(() => {
    setSelectedProjectId(currentProjectId || '');
  }, [currentProjectId]);

  const loadMetadata = async () => {
    try {
      const [schemaRes, tplRes, histRes, relRes] = await Promise.all([
        api.getIngestionSchema(),
        api.listIngestionTemplates(),
        api.listIngestionHistory(30, 0),
        api.listDatasetRelationships().catch(() => ({ relationships: [] })),
      ]);
      setCanonicalFields(schemaRes.canonicalFields || []);
      setTemplates(tplRes.templates || []);
      setHistory(histRes.imports || []);
      setRelationships(relRes.relationships || []);
    } catch (err: any) {
      // Leave user error clean if permissions/RBAC block access
      if (err?.status === 403) {
        setErrorMsg(err.message);
      }
    }
  };

  useEffect(() => {
    setAnalysis(null);
    setInspectedDetail(null);
    setErrorMsg(null);
    setSuccessMsg(null);
    loadMetadata();
  }, [organizationId]);

  const syncFromAnalysis = (data: any) => {
    setAnalysis(data);
    setInspectedDetail(null);
    setOverrideCategory(data?.classification?.category || 'OTHER_UNKNOWN');
    setSelectedSheet(data?.selectedSheet || '');
    const initialMap: Record<string, string> = {};
    for (const m of data?.mapping?.mappings || []) {
      initialMap[m.sourceHeader] = m.canonicalField || 'unmapped';
    }
    setManualMappings(initialMap);
    setRowFilter('ALL');
  };

  const handleFileUpload = async (file: File) => {
    setIsAnalyzing(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await api.uploadAndAnalyzeIngestion(file, {
        projectId: selectedProjectId || null,
        templateId: selectedTemplateId || null,
      });
      syncFromAnalysis(res.analysis);
      await loadMetadata();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to upload and analyze file.');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleReanalyze = async (overrides?: { sheetName?: string; category?: string; mappings?: Record<string, string>; templateId?: string | null }) => {
    if (!analysis?.importId) return;
    setIsAnalyzing(true);
    setErrorMsg(null);
    try {
      const res = await api.reanalyzeIngestion(analysis.importId, {
        projectId: selectedProjectId || null,
        sheetName: overrides?.sheetName ?? selectedSheet,
        explicitCategory: overrides?.category ?? overrideCategory,
        manualMappings: overrides?.mappings ?? manualMappings,
        templateId: overrides?.templateId !== undefined ? overrides.templateId : (selectedTemplateId || null),
      });
      syncFromAnalysis(res.analysis);
      await loadMetadata();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to reanalyze dataset.');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleSaveTemplate = async () => {
    if (!templateName.trim() || !analysis) return;
    setErrorMsg(null);
    try {
      const cleanMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(manualMappings)) {
        if (v && v !== 'unmapped') cleanMap[k] = v;
      }
      await api.saveIngestionTemplate({
        name: templateName.trim(),
        datasetCategory: overrideCategory || analysis.classification.category,
        columnMappings: cleanMap,
      });
      setTemplateName('');
      setSuccessMsg('Saved reusable organization column mapping template.');
      await loadMetadata();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save mapping template.');
    }
  };

  const handleApproveImport = async () => {
    const targetId = analysis?.importId || inspectedDetail?.importRecord?.id;
    if (!targetId) return;
    setIsExecuting(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const result = await api.approveIngestion(targetId, { skipInvalid, allowWarnings });
      setSuccessMsg(
        `Import ${result.lifecycleStatus}: ${result.appliedCount} applied, ${result.skippedCount} skipped, ${result.failedCount} failed.`
      );
      await loadMetadata();
      await onDataChanged();
      if (inspectedDetail?.importRecord?.id === targetId || analysis?.importId === targetId) {
        const detail = await api.getIngestionDetail(targetId);
        setInspectedDetail(detail);
        if (analysis) {
          setAnalysis((prev: any) => prev ? { ...prev, lifecycleStatus: result.lifecycleStatus, rows: detail.rows } : prev);
        }
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to execute import.');
    } finally {
      setIsExecuting(false);
    }
  };

  const handleRetryImport = async (importId: string) => {
    setIsExecuting(true);
    setErrorMsg(null);
    try {
      const result = await api.retryIngestion(importId);
      setSuccessMsg(`Retry finished (${result.lifecycleStatus}): ${result.appliedCount} newly applied.`);
      await loadMetadata();
      await onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Retry failed.');
    } finally {
      setIsExecuting(false);
    }
  };

  const handleCancelImport = async (importId: string) => {
    setErrorMsg(null);
    try {
      await api.cancelIngestion(importId);
      setSuccessMsg(`Import ${importId} cancelled.`);
      setAnalysis(null);
      setInspectedDetail(null);
      await loadMetadata();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to cancel import.');
    }
  };

  const handleInspectHistoryItem = async (importId: string) => {
    setErrorMsg(null);
    try {
      const detail = await api.getIngestionDetail(importId);
      setInspectedDetail(detail);
      setAnalysis(null);
      setSubView('WORKSPACE');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to inspect import detail.');
    }
  };

  const handleDownloadReport = async (importId: string) => {
    try {
      const csv = await api.downloadIngestionReportCsv(importId);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ingestion-report-${importId}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to download CSV report.');
    }
  };

  const activeRows = useMemo(() => {
    const rawList = analysis?.rows || inspectedDetail?.rows || [];
    return rawList.filter((r: any) => {
      const tier = r.validationTier || r.validation_tier || 'VALID';
      const dup = r.duplicateStatus || r.duplicate_status || 'NO_MATCH';
      if (rowFilter === 'ALL') return true;
      if (rowFilter === 'DUPLICATES') return dup !== 'NO_MATCH';
      return tier === rowFilter;
    });
  }, [analysis, inspectedDetail, rowFilter]);

  const activeProfile = analysis?.profile || inspectedDetail?.importRecord?.profile_summary;
  const activeImportId = analysis?.importId || inspectedDetail?.importRecord?.id;
  const activeLifecycle = analysis?.lifecycleStatus || inspectedDetail?.importRecord?.lifecycle_status;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Workspace Header & Sub-Navigation */}
      <div
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-medium)',
          borderRadius: 'var(--radius-md)',
          padding: '1.25rem 1.5rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '1rem',
        }}
      >
        <div>
          <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase' }}>
            Universal Data Intelligence &amp; Ingestion Hub
          </span>
          <h3 style={{ margin: '0.2rem 0 0', fontSize: '1.25rem', color: '#fff' }}>
            Workbook Inspection, Validation, Data Catalog &amp; Safe Import Pipeline
          </h3>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button
            className={`btn btn-sm ${subView === 'WORKSPACE' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setSubView('WORKSPACE')}
          >
            <UploadCloud size={15} /> Ingestion Studio
          </button>
          <button
            className={`btn btn-sm ${subView === 'INTELLIGENCE_HUB' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setSubView('INTELLIGENCE_HUB')}
          >
            <FileSpreadsheet size={15} /> Workbook Inspector &amp; Catalog
          </button>
          <button
            className={`btn btn-sm ${subView === 'RELATIONSHIPS' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => { setSubView('RELATIONSHIPS'); loadMetadata(); }}
          >
            <Database size={15} /> Relationships ({relationships.length})
          </button>
          <button
            className={`btn btn-sm ${subView === 'HISTORY' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => { setSubView('HISTORY'); loadMetadata(); }}
          >
            <History size={15} /> Import History ({history.length})
          </button>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          style={{
            padding: '0.85rem 1rem',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(239, 68, 68, 0.12)',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            color: '#fca5a5',
            display: 'flex',
            alignItems: 'center',
            gap: '0.6rem',
            fontSize: '0.88rem',
          }}
        >
          <XCircle size={17} /> <span>{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div
          role="status"
          style={{
            padding: '0.85rem 1rem',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(16, 185, 129, 0.12)',
            border: '1px solid rgba(16, 185, 129, 0.35)',
            color: '#6ee7b7',
            display: 'flex',
            alignItems: 'center',
            gap: '0.6rem',
            fontSize: '0.88rem',
          }}
        >
          <CheckCircle2 size={17} /> <span>{successMsg}</span>
        </div>
      )}

      {subView === 'INTELLIGENCE_HUB' && (
        <DataIntelligenceHubPanel organizationId={organizationId} />
      )}

      {subView === 'RELATIONSHIPS' ? (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff' }}>Cross-Dataset Relationship Suggestions</h4>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Evidence-based links inferred across your uploaded datasets. Suggestions are never merged automatically without human confirmation.
              </div>
            </div>
            <button
              className="btn btn-primary btn-sm"
              onClick={async () => {
                setErrorMsg(null);
                try {
                  const res = await api.discoverDatasetRelationships();
                  setRelationships(res.relationships || []);
                  setSuccessMsg(`Analyzed workspace datasets (${res.newlyDiscovered} candidate links evaluated).`);
                } catch (err: any) {
                  setErrorMsg(err?.message || 'Relationship discovery failed.');
                }
              }}
            >
              <RefreshCw size={14} /> Run Cross-Dataset Discovery
            </button>
          </div>
          {relationships.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', margin: 0 }}>
              Upload at least two related datasets (for example, Customers + Purchases or Purchases + Properties) and click Run Cross-Dataset Discovery.
            </p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Relationship</th>
                    <th>Datasets</th>
                    <th>Matched Key</th>
                    <th>Confidence & Evidence</th>
                    <th>Status</th>
                    <th>Review</th>
                  </tr>
                </thead>
                <tbody>
                  {relationships.map(rel => (
                    <tr key={rel.id}>
                      <td style={{ fontWeight: 600, color: '#fff' }}>{rel.relationshipType}</td>
                      <td style={{ fontSize: '0.8rem' }}>
                        {rel.sourceFilename || rel.sourceImportId} ({rel.sourceCategory}) ↔ {rel.targetFilename || rel.targetImportId} ({rel.targetCategory})
                      </td>
                      <td>{rel.sourceColumn} ↔ {rel.targetColumn}</td>
                      <td style={{ fontSize: '0.8rem' }}>
                        <strong>{Math.round((rel.confidence || 0) * 100)}%</strong> • {rel.evidence?.explanation || `${rel.evidence?.overlapCount || 0} shared values`}
                      </td>
                      <td><span className="badge badge-draft">{rel.status}</span></td>
                      <td style={{ display: 'flex', gap: '0.35rem' }}>
                        {rel.status === 'SUGGESTED' && (
                          <>
                            <button
                              className="btn btn-primary btn-sm"
                              onClick={async () => {
                                await api.updateDatasetRelationshipStatus(rel.id, 'CONFIRMED');
                                await loadMetadata();
                              }}
                            >
                              Confirm
                            </button>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={async () => {
                                await api.updateDatasetRelationshipStatus(rel.id, 'DISMISSED');
                                await loadMetadata();
                              }}
                            >
                              Dismiss
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : subView === 'HISTORY' ? (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
            <h4 style={{ margin: 0, color: '#fff' }}>Organization Import Audit & History</h4>
            <button className="btn btn-secondary btn-sm" onClick={loadMetadata}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
          {history.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', margin: 0 }}>No imports recorded in this organization yet.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>File</th>
                    <th>Category</th>
                    <th>Lifecycle Status</th>
                    <th>Rows (Valid / Errors / Warnings)</th>
                    <th>Created</th>
                    <th>Duration</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map(item => (
                    <tr key={item.id}>
                      <td>
                        <div style={{ fontWeight: 600, color: '#fff' }}>{item.filename}</div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{item.id}</div>
                      </td>
                      <td>{item.dataset_category || 'PROPERTIES'}</td>
                      <td>
                        <span className={`badge ${item.lifecycle_status === 'COMPLETED' ? 'badge-available' : (item.lifecycle_status === 'FAILED' || item.lifecycle_status === 'CANCELLED' ? 'badge-sold' : 'badge-draft')}`}>
                          {item.lifecycle_status || item.status}
                        </span>
                      </td>
                      <td>
                        {item.total_rows} total ({item.valid_rows} valid / {item.error_count || 0} err / {item.warning_count || 0} warn)
                      </td>
                      <td style={{ fontSize: '0.8rem' }}>{item.created_at ? new Date(item.created_at).toLocaleString() : '—'}</td>
                      <td>{item.duration_ms ? `${item.duration_ms} ms` : '—'}</td>
                      <td style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                        <button className="btn btn-secondary btn-sm" onClick={() => handleInspectHistoryItem(item.id)}>
                          Inspect
                        </button>
                        <button className="btn btn-secondary btn-sm" onClick={() => handleDownloadReport(item.id)}>
                          <Download size={13} /> CSV
                        </button>
                        {(item.lifecycle_status === 'FAILED' || item.lifecycle_status === 'PARTIALLY_COMPLETED') && (
                          <button className="btn btn-primary btn-sm" onClick={() => handleRetryImport(item.id)}>
                            Retry
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Step 1: Configuration & Drag-Drop Upload */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem' }}>
            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '0.4rem' }}>
                Target Project Context (Optional for Customer / Contact Files)
              </label>
              <select
                value={selectedProjectId}
                onChange={e => setSelectedProjectId(e.target.value)}
                style={{ width: '100%', padding: '0.55rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-sm)', marginBottom: '0.9rem' }}
              >
                <option value="">Organization-Wide / Auto-Resolve from Column</option>
                {projects.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.project_type})
                  </option>
                ))}
              </select>

              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '0.4rem' }}>
                Saved Column Mapping Template (Optional)
              </label>
              <select
                value={selectedTemplateId}
                onChange={e => setSelectedTemplateId(e.target.value)}
                style={{ width: '100%', padding: '0.55rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-sm)' }}
              >
                <option value="">Auto-Detect Schema & Synonyms</option>
                {templates.map(t => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.dataset_category})
                  </option>
                ))}
              </select>
            </div>

            <label
              onDragOver={e => { e.preventDefault(); setDragActive(true); }}
              onDragLeave={() => setDragActive(false)}
              onDrop={e => {
                e.preventDefault();
                setDragActive(false);
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) handleFileUpload(dropped);
              }}
              style={{
                background: dragActive ? 'rgba(212, 175, 55, 0.12)' : 'var(--bg-surface)',
                border: `2px dashed ${dragActive ? 'var(--brand-gold)' : 'var(--border-medium)'}`,
                borderRadius: 'var(--radius-md)',
                padding: '1.5rem',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                textAlign: 'center',
                cursor: 'pointer',
                gap: '0.5rem',
              }}
            >
              <input
                type="file"
                accept=".xlsx,.xls,.csv,.tsv"
                style={{ display: 'none' }}
                onChange={e => {
                  const chosen = e.target.files?.[0];
                  if (chosen) handleFileUpload(chosen);
                  e.target.value = '';
                }}
              />
              {isAnalyzing ? <RefreshCw size={28} className="animate-spin" color="var(--brand-gold)" /> : <FileSpreadsheet size={28} color="var(--brand-gold)" />}
              <div style={{ fontWeight: 700, color: '#fff' }}>
                {isAnalyzing ? 'Analyzing file contents, headers & quality...' : 'Drop .xlsx, .xls, .csv, or .tsv here or click to browse'}
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Max 15MB • Private tenant-scoped storage • Zero automatic entity merging
              </div>
            </label>
          </div>

          {/* Step 2: Classification, Mapping & Quality Workspace */}
          {analysis && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              {analysis.duplicateUploadWarning && (
                <div style={{ padding: '0.75rem 1rem', background: 'rgba(245, 158, 11, 0.12)', border: '1px solid rgba(245, 158, 11, 0.35)', borderRadius: 'var(--radius-sm)', color: '#fcd34d', fontSize: '0.84rem', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                  <AlertTriangle size={16} />
                  <span>
                    Identical file content (SHA-256) was previously staged as <strong>{analysis.duplicateUploadWarning.existingImportId}</strong> ({analysis.duplicateUploadWarning.lifecycleStatus}). Target persistence remains idempotent.
                  </span>
                </div>
              )}

              {/* Dataset Understanding Card */}
              <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem' }}>
                  <div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase' }}>
                      Dataset Classification • {analysis.format.toUpperCase()} ({analysis.encoding})
                    </div>
                    <h4 style={{ margin: '0.2rem 0', color: '#fff' }}>
                      {analysis.filename} • Sheet: {analysis.selectedSheet}
                    </h4>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                      Confidence: <strong>{Math.round((analysis.classification.confidence || 0) * 100)}%</strong>
                      {analysis.classification.uncertain && ' (Uncertain — manual confirmation recommended)'}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center' }}>
                    {analysis.sheets?.length > 1 && (
                      <select
                        value={selectedSheet}
                        onChange={e => {
                          setSelectedSheet(e.target.value);
                          handleReanalyze({ sheetName: e.target.value });
                        }}
                        style={{ padding: '0.45rem 0.6rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-sm)' }}
                      >
                        {analysis.sheets.map((s: string) => <option key={s} value={s}>{s}</option>)}
                      </select>
                    )}

                    <select
                      value={overrideCategory}
                      onChange={e => {
                        setOverrideCategory(e.target.value);
                        handleReanalyze({ category: e.target.value });
                      }}
                      style={{ padding: '0.45rem 0.6rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-sm)' }}
                    >
                      {DATASET_CATEGORY_LABELS.map(c => (
                        <option key={c.key} value={c.key}>{c.label}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Column Mapping Editor */}
                <div style={{ overflowX: 'auto' }}>
                  <table className="inventory-table" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>Uploaded Column</th>
                        <th>Inferred Type</th>
                        <th>Sample Values (Masked)</th>
                        <th>Canonical Target Field</th>
                        <th>Method & Confidence</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(analysis.mapping?.mappings || []).map((m: any) => (
                        <tr key={m.sourceIndex}>
                          <td style={{ fontWeight: 600, color: '#fff' }}>{m.sourceHeader}</td>
                          <td>{m.inferredType}</td>
                          <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{(m.sampleValues || []).join(', ') || '—'}</td>
                          <td>
                            <select
                              value={manualMappings[m.sourceHeader] || 'unmapped'}
                              onChange={e => setManualMappings(prev => ({ ...prev, [m.sourceHeader]: e.target.value }))}
                              style={{ padding: '0.35rem 0.5rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-sm)', width: '100%' }}
                            >
                              <option value="unmapped">-- Leave Unmapped --</option>
                              {canonicalFields.map((cf: any) => (
                                <option key={cf.key} value={cf.key}>{cf.label} ({cf.key})</option>
                              ))}
                            </select>
                          </td>
                          <td style={{ fontSize: '0.78rem' }}>
                            {m.matchMethod} ({Math.round((m.confidence || 0) * 100)}%)
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      placeholder="Template name (e.g. Monthly Customer CSV)"
                      value={templateName}
                      onChange={e => setTemplateName(e.target.value)}
                      style={{ padding: '0.45rem 0.65rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-sm)', minWidth: '240px' }}
                    />
                    <button className="btn btn-secondary btn-sm" onClick={handleSaveTemplate} disabled={!templateName.trim()}>
                      <Save size={14} /> Save Template
                    </button>
                  </div>

                  <button className="btn btn-secondary btn-sm" onClick={() => handleReanalyze()}>
                    <RefreshCw size={14} /> Apply Updated Mappings & Revalidate
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Profile Metrics & Approval Bar (for active upload OR inspected historical batch) */}
          {(activeProfile || activeImportId) && (
            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                <div>
                  <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase' }}>
                    Quality Profile & Human Review • {activeLifecycle}
                  </span>
                  <h4 style={{ margin: '0.2rem 0 0', color: '#fff' }}>
                    Quality Score: {activeProfile?.qualityScore ?? '—'}/100 • Completeness: {activeProfile?.overallCompletenessPct ?? '—'}%
                  </h4>
                </div>

                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <button className="btn btn-secondary btn-sm" onClick={() => activeImportId && handleDownloadReport(activeImportId)}>
                    <Download size={14} /> Export Report CSV
                  </button>
                  {activeLifecycle !== 'COMPLETED' && activeLifecycle !== 'CANCELLED' && (
                    <>
                      <button className="btn btn-secondary btn-sm" onClick={() => activeImportId && handleCancelImport(activeImportId)}>
                        Cancel
                      </button>
                      <button className="btn btn-primary btn-sm" onClick={handleApproveImport} disabled={isExecuting}>
                        <ShieldCheck size={14} /> {isExecuting ? 'Executing Import...' : 'Approve & Execute Import'}
                      </button>
                    </>
                  )}
                </div>
              </div>

              {activeProfile && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: '0.65rem' }}>
                  {[
                    { label: 'Total Rows', val: activeProfile.totalRows },
                    { label: 'Valid', val: activeProfile.validRows },
                    { label: 'Warnings', val: activeProfile.warningRows },
                    { label: 'Invalid', val: activeProfile.invalidRows },
                    { label: 'Needs Review', val: activeProfile.needsReviewRows },
                    { label: 'Exact Duplicates', val: activeProfile.exactDuplicateRows },
                    { label: 'Probable Dup.', val: activeProfile.probableDuplicateRows },
                  ].map(stat => (
                    <div key={stat.label} style={{ background: 'var(--bg-surface-raised)', padding: '0.65rem 0.85rem', borderRadius: 'var(--radius-sm)' }}>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{stat.label}</div>
                      <div style={{ fontSize: '1.15rem', fontWeight: 700, color: '#fff' }}>{stat.val}</div>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  {(['ALL', 'VALID', 'WARNING', 'INVALID', 'NEEDS_REVIEW', 'DUPLICATES'] as const).map(f => (
                    <button
                      key={f}
                      className={`btn btn-sm ${rowFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setRowFilter(f)}
                    >
                      {f.replace('_', ' ')}
                    </button>
                  ))}
                </div>

                <div style={{ display: 'flex', gap: '1rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                  <label style={{ display: 'flex', gap: '0.35rem', alignItems: 'center', cursor: 'pointer' }}>
                    <input type="checkbox" checked={skipInvalid} onChange={e => setSkipInvalid(e.target.checked)} />
                    Skip Invalid Rows
                  </label>
                  <label style={{ display: 'flex', gap: '0.35rem', alignItems: 'center', cursor: 'pointer' }}>
                    <input type="checkbox" checked={allowWarnings} onChange={e => setAllowWarnings(e.target.checked)} />
                    Include Warning Rows
                  </label>
                </div>
              </div>

              <div style={{ overflowX: 'auto', maxHeight: '420px' }}>
                <table className="inventory-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Row</th>
                      <th>Validation</th>
                      <th>Duplicate Signal</th>
                      <th>Normalized Record Preview</th>
                      <th>Issues & Explanations</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeRows.length === 0 ? (
                      <tr>
                        <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '1.5rem' }}>
                          No rows match filter &ldquo;{rowFilter}&rdquo;.
                        </td>
                      </tr>
                    ) : (
                      activeRows.slice(0, 100).map((r: any) => {
                        const rowIdx = r.rowIndex ?? r.row_index;
                        const tier = r.validationTier ?? r.validation_tier ?? 'VALID';
                        const dup = r.duplicateStatus ?? r.duplicate_status ?? 'NO_MATCH';
                        const norm = r.normalizedObject ?? r.normalized_data ?? {};
                        const issues = r.issues || [];
                        return (
                          <tr key={rowIdx}>
                            <td>#{rowIdx}</td>
                            <td>
                              <span className={`badge ${tier === 'VALID' ? 'badge-available' : (tier === 'INVALID' ? 'badge-sold' : 'badge-draft')}`}>
                                {tier}
                              </span>
                            </td>
                            <td style={{ fontSize: '0.78rem' }}>{dup}</td>
                            <td style={{ fontSize: '0.78rem', maxWidth: '340px' }}>
                              {Object.entries(norm)
                                .filter(([, v]) => v !== null && v !== undefined && v !== '')
                                .slice(0, 5)
                                .map(([k, v]) => `${k}: ${String(v)}`)
                                .join(' • ') || '—'}
                            </td>
                            <td style={{ fontSize: '0.78rem', color: issues.length ? '#fcd34d' : 'var(--text-muted)' }}>
                              {issues.length === 0
                                ? 'Clean'
                                : issues.map((iss: any) => `${iss.code}: ${iss.message}`).join(' | ')}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
