import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileSpreadsheet,
  History,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  UploadCloud,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import {
  ENTITY_LABELS,
  detectConflictingMappings,
  formatEntityLabel,
  getLifecycleBadge,
  getMappingConfidenceBadge,
  translateDataType,
  translateIssueToPlainLanguage,
  validateSelectedFile,
} from '../../utils/dataHubPlainLanguage.ts';

type WizardStep = 1 | 2 | 3 | 4 | 5;

interface GuidedDataHubWizardProps {
  organizationId: string;
  projects: Project[];
  currentProjectId: string;
  propertiesEnabled?: boolean;
  onDataChanged: () => void | Promise<void>;
  onOpenDuplicatesReview?: () => void;
  onOpenHistoryTab?: () => void;
  onAskAi?: (
    prompt: string,
    context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }
  ) => void;
}

const STEPS: Array<{ step: WizardStep; title: string; subtitle: string }> = [
  { step: 1, title: '1. Upload Data', subtitle: 'Choose Excel or CSV' },
  { step: 2, title: '2. Understand Data', subtitle: 'Sheets & quality check' },
  { step: 3, title: '3. Map & Review', subtitle: 'Connect fields & duplicates' },
  { step: 4, title: '4. Approve & Import', subtitle: 'Confirm & save safely' },
  { step: 5, title: '5. Results & History', subtitle: 'Outcome & provenance' },
];

export const GuidedDataHubWizard: React.FC<GuidedDataHubWizardProps> = ({
  organizationId,
  projects,
  currentProjectId,
  propertiesEnabled = false,
  onDataChanged,
  onOpenDuplicatesReview,
  onOpenHistoryTab,
  onAskAi,
}) => {
  const [step, setStep] = useState<WizardStep>(1);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(currentProjectId || '');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('');
  const [templates, setTemplates] = useState<any[]>([]);
  const [canonicalFields, setCanonicalFields] = useState<any[]>([]);
  const [recentHistory, setRecentHistory] = useState<any[]>([]);
  const [pendingDuplicateCount, setPendingDuplicateCount] = useState<number>(0);

  const [dragActive, setDragActive] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [uploadedFileRef, setUploadedFileRef] = useState<File | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [analysis, setAnalysis] = useState<any | null>(null);
  const [workbookIntel, setWorkbookIntel] = useState<any | null>(null);
  const [selectedSheet, setSelectedSheet] = useState('');
  const [overrideCategory, setOverrideCategory] = useState('CUSTOMERS');
  const [manualMappings, setManualMappings] = useState<Record<string, string>>({});
  const [templateName, setTemplateName] = useState('');
  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);

  // Step 4 approval state
  const [skipInvalid, setSkipInvalid] = useState(true);
  const [allowWarnings, setAllowWarnings] = useState(true);
  const [approvalConfirmed, setApprovalConfirmed] = useState(false);

  // Step 5 results state
  const [importResult, setImportResult] = useState<any | null>(null);

  const availableCategories = useMemo(
    () => ENTITY_LABELS.filter(e => !e.realEstateOnly || propertiesEnabled),
    [propertiesEnabled]
  );

  const loadMetadata = async () => {
    try {
      const [schemaRes, tplRes, histRes, dupRes] = await Promise.all([
        api.getIngestionSchema(),
        api.listIngestionTemplates().catch(() => ({ templates: [] })),
        api.listIngestionHistory(10, 0).catch(() => ({ imports: [] })),
        api.listDuplicateCandidates('PENDING_REVIEW').catch(() => ({ candidates: [] })),
      ]);
      setCanonicalFields(schemaRes.canonicalFields || []);
      setTemplates(tplRes.templates || []);
      setRecentHistory(histRes.imports || []);
      setPendingDuplicateCount((dupRes.candidates || []).length);
    } catch (err: any) {
      if (err?.status === 403) setErrorMsg(err.message);
    }
  };

  useEffect(() => {
    setSelectedProjectId(currentProjectId || '');
  }, [currentProjectId]);

  useEffect(() => {
    setStep(1);
    setAnalysis(null);
    setWorkbookIntel(null);
    setImportResult(null);
    setErrorMsg(null);
    setNoticeMsg(null);
    setApprovalConfirmed(false);
    void loadMetadata();
  }, [organizationId]);

  const syncFromAnalysis = (data: any) => {
    setAnalysis(data);
    setOverrideCategory(data?.classification?.category || 'OTHER_UNKNOWN');
    setSelectedSheet(data?.selectedSheet || '');
    const initialMap: Record<string, string> = {};
    for (const m of data?.mapping?.mappings || []) {
      initialMap[m.sourceHeader] = m.canonicalField || 'unmapped';
    }
    setManualMappings(initialMap);
    setApprovalConfirmed(false);
  };

  const handleFileUpload = async (file: File) => {
    const validationError = validateSelectedFile(file);
    if (validationError) {
      setErrorMsg(validationError);
      return;
    }

    setIsAnalyzing(true);
    setUploadedFileRef(file);
    setErrorMsg(null);
    setNoticeMsg(null);
    setImportResult(null);
    setWorkbookIntel(null);

    try {
      // Run authoritative staging/analysis plus optional Stage 5.2 deep workbook intelligence in parallel
      const [analyzeRes, intelRes] = await Promise.all([
        api.uploadAndAnalyzeIngestion(file, {
          projectId: propertiesEnabled ? selectedProjectId || null : null,
          templateId: selectedTemplateId || null,
        }),
        api.analyzeWorkbookIntelligence(file).catch(() => null),
      ]);
      syncFromAnalysis(analyzeRes.analysis);
      if (intelRes?.success) {
        setWorkbookIntel(intelRes);
      }
      setStep(2);
      await loadMetadata();
    } catch (err: any) {
      setErrorMsg(translateIssueToPlainLanguage(err?.message) || 'Could not analyze this file.');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleReanalyze = async (overrides?: { sheetName?: string; category?: string; mappings?: Record<string, string> }) => {
    if (!analysis?.importId) return;
    setIsAnalyzing(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const res = await api.reanalyzeIngestion(analysis.importId, {
        projectId: propertiesEnabled ? selectedProjectId || null : null,
        sheetName: overrides?.sheetName ?? selectedSheet,
        explicitCategory: overrides?.category ?? overrideCategory,
        manualMappings: overrides?.mappings ?? manualMappings,
        templateId: selectedTemplateId || null,
      });
      syncFromAnalysis(res.analysis);
      setNoticeMsg('Updated worksheet selection and field mappings have been re-validated.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to re-validate dataset.');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleRemoveStagedFile = async () => {
    if (!analysis?.importId) {
      setStep(1);
      return;
    }
    setErrorMsg(null);
    try {
      await api.cancelIngestion(analysis.importId);
      setAnalysis(null);
      setWorkbookIntel(null);
      setImportResult(null);
      setStep(1);
      setNoticeMsg('Staged file removed without modifying your workspace records.');
      await loadMetadata();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not remove staged file.');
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
        datasetCategory: overrideCategory || analysis.classification?.category || 'OTHER_UNKNOWN',
        columnMappings: cleanMap,
      });
      setTemplateName('');
      setNoticeMsg('Saved reusable mapping template for future uploads.');
      await loadMetadata();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not save mapping template.');
    }
  };

  const handleExecuteImport = async () => {
    if (!analysis?.importId || !approvalConfirmed) return;
    setIsExecuting(true);
    setErrorMsg(null);
    setNoticeMsg(null);
    try {
      const result = await api.approveIngestion(analysis.importId, { skipInvalid, allowWarnings });
      const detail = await api.getIngestionDetail(analysis.importId).catch(() => null);
      setImportResult({
        ...result,
        filename: analysis.filename,
        category: overrideCategory || analysis.classification?.category,
        completedAt: new Date().toISOString(),
        rows: detail?.rows || analysis.rows || [],
      });
      setStep(5);
      await loadMetadata();
      await onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Import could not be completed.');
    } finally {
      setIsExecuting(false);
    }
  };

  const handleRetryFailed = async (importId: string) => {
    setIsExecuting(true);
    setErrorMsg(null);
    try {
      const res = await api.retryIngestion(importId);
      setImportResult((prev: any) =>
        prev
          ? {
              ...prev,
              lifecycleStatus: res.lifecycleStatus,
              appliedCount: Number(prev.appliedCount || 0) + Number(res.appliedCount || 0),
              failedCount: res.failedCount ?? prev.failedCount,
            }
          : res
      );
      setNoticeMsg(`Recovery finished (${res.lifecycleStatus}): ${res.appliedCount} record(s) applied.`);
      await loadMetadata();
      await onDataChanged();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Retry failed.');
    } finally {
      setIsExecuting(false);
    }
  };

  const handleDownloadCsvReport = async (importId: string) => {
    try {
      const csv = await api.downloadIngestionReportCsv(importId);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `data-hub-report-${importId}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to download CSV report.');
    }
  };

  // Derived summaries
  const conflictingTargets = useMemo(() => detectConflictingMappings(manualMappings), [manualMappings]);
  const rows: any[] = analysis?.rows || [];
  const rowStats = useMemo(() => {
    let valid = 0;
    let warning = 0;
    let invalid = 0;
    let needsReview = 0;
    let duplicates = 0;
    for (const r of rows) {
      const tier = String(r.validationTier || r.validation_tier || 'VALID').toUpperCase();
      const dup = String(r.duplicateStatus || r.duplicate_status || 'NO_MATCH').toUpperCase();
      if (tier === 'VALID') valid += 1;
      else if (tier === 'WARNING') warning += 1;
      else if (tier === 'INVALID') invalid += 1;
      else if (tier === 'NEEDS_REVIEW') needsReview += 1;
      if (dup !== 'NO_MATCH') duplicates += 1;
    }
    return { total: rows.length, valid, warning, invalid, needsReview, duplicates };
  }, [rows]);

  const unmappedCount = useMemo(
    () => Object.values(manualMappings).filter(v => !v || v === 'unmapped').length,
    [manualMappings]
  );

  const mappedCount = useMemo(
    () => Object.values(manualMappings).filter(v => v && v !== 'unmapped').length,
    [manualMappings]
  );

  const canNavigateToStep = (target: WizardStep) => {
    if (target === 1) return true;
    if (target === 5) return Boolean(importResult);
    return Boolean(analysis);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem', minWidth: 0, width: '100%' }}>
      {/* Guided 5-Step Progress Bar */}
      <nav aria-label="Guided Data Import Steps" className="card" style={{ padding: '0.85rem 1rem' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(145px, 100%), 1fr))', gap: '0.5rem' }}>
          {STEPS.map(s => {
            const isCurrent = step === s.step;
            const isCompleted = step > s.step;
            const enabled = canNavigateToStep(s.step);
            return (
              <button
                key={s.step}
                type="button"
                disabled={!enabled}
                onClick={() => enabled && setStep(s.step)}
                aria-current={isCurrent ? 'step' : undefined}
                style={{
                  textAlign: 'left',
                  padding: '0.6rem 0.75rem',
                  borderRadius: 'var(--radius-sm)',
                  border: `1px solid ${isCurrent ? 'rgba(212, 175, 55, 0.55)' : isCompleted ? 'rgba(16, 185, 129, 0.35)' : 'var(--border-subtle)'}`,
                  background: isCurrent
                    ? 'rgba(212, 175, 55, 0.14)'
                    : isCompleted
                      ? 'rgba(16, 185, 129, 0.08)'
                      : 'var(--bg-surface-raised)',
                  opacity: enabled ? 1 : 0.45,
                  cursor: enabled ? 'pointer' : 'not-allowed',
                  minWidth: 0,
                }}
              >
                <div style={{ fontSize: '0.8rem', fontWeight: 700, color: isCurrent ? 'var(--brand-gold)' : isCompleted ? '#34d399' : '#f8fafc', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  {isCompleted && <CheckCircle2 size={13} />}
                  <span>{s.title}</span>
                </div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>{s.subtitle}</div>
              </button>
            );
          })}
        </div>
      </nav>

      {errorMsg && (
        <div role="alert" style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <XCircle size={16} style={{ flexShrink: 0 }} /> <span>{errorMsg}</span>
        </div>
      )}

      {noticeMsg && (
        <div role="status" style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', color: '#6ee7b7', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <CheckCircle2 size={16} style={{ flexShrink: 0 }} /> <span>{noticeMsg}</span>
        </div>
      )}

      {/* ==================== STEP 1: UPLOAD DATA ==================== */}
      {step === 1 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="card" style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Step 1 — Upload Your Business Spreadsheet</h3>
                <p style={{ margin: '0.25rem 0 0', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                  Upload an Excel workbook (.xlsx, .xls) or CSV file (.csv). VIYAAN AI inspects sheets, identifies fields, flags problems in plain language, and waits for your approval before saving anything.
                </p>
              </div>
              {onOpenHistoryTab && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenHistoryTab}>
                  <History size={14} /> Previous Imports ({recentHistory.length})
                </button>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))', gap: '0.85rem' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                {propertiesEnabled && (
                  <div>
                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '0.3rem' }}>
                      Target Project (Optional — leave blank for Customers or Multi-Project files)
                    </label>
                    <select
                      aria-label="Target Project for Upload"
                      value={selectedProjectId}
                      onChange={e => setSelectedProjectId(e.target.value)}
                      style={{ width: '100%' }}
                    >
                      <option value="">Workspace-Wide / Auto-Detect</option>
                      {projects.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.project_type})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '0.3rem' }}>
                    Saved Column Mapping Template (Optional)
                  </label>
                  <select
                    aria-label="Saved Mapping Template"
                    value={selectedTemplateId}
                    onChange={e => setSelectedTemplateId(e.target.value)}
                    style={{ width: '100%' }}
                  >
                    <option value="">Auto-Detect Columns Automatically</option>
                    {templates.map(t => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({formatEntityLabel(t.dataset_category)})
                      </option>
                    ))}
                  </select>
                </div>

                <div style={{ padding: '0.7rem 0.85rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', fontSize: '0.78rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
                  <strong style={{ color: '#e2e8f0' }}>Safety Guarantees:</strong>
                  <div>• Original uploaded file is never altered.</div>
                  <div>• Leading zeros in customer codes &amp; plot IDs are preserved.</div>
                  <div>• Uncertain duplicate matches are never merged automatically.</div>
                </div>
              </div>

              <label
                onDragOver={e => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={e => {
                  e.preventDefault();
                  setDragActive(false);
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) void handleFileUpload(dropped);
                }}
                style={{
                  background: dragActive ? 'rgba(212, 175, 55, 0.12)' : '#0f172a',
                  border: `2px dashed ${dragActive ? 'var(--brand-gold)' : 'var(--border-medium)'}`,
                  borderRadius: 'var(--radius-md)',
                  padding: '1.75rem 1.25rem',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  textAlign: 'center',
                  cursor: isAnalyzing ? 'wait' : 'pointer',
                  gap: '0.55rem',
                  minHeight: 190,
                }}
              >
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  disabled={isAnalyzing}
                  style={{ display: 'none' }}
                  onChange={e => {
                    const chosen = e.target.files?.[0];
                    if (chosen) void handleFileUpload(chosen);
                    e.target.value = '';
                  }}
                />
                {isAnalyzing ? (
                  <RefreshCw size={30} className="animate-spin" color="var(--brand-gold)" />
                ) : (
                  <UploadCloud size={30} color="var(--brand-gold)" />
                )}
                <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.95rem' }}>
                  {isAnalyzing ? 'Inspecting worksheets, columns & data quality…' : 'Drop Excel (.xlsx, .xls) or CSV (.csv) here, or click to select'}
                </div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  Supported formats: .xlsx, .xls, .csv · Max file size: 15 MB · Private company storage
                </div>
              </label>
            </div>
          </div>

          {pendingDuplicateCount > 0 && onOpenDuplicatesReview && (
            <div className="card" style={{ padding: '0.9rem 1.15rem', border: '1px solid rgba(251,191,36,0.3)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
              <div style={{ fontSize: '0.84rem', color: '#fde68a' }}>
                <strong>{pendingDuplicateCount} possible duplicate customer suggestion(s)</strong> are waiting for human review in your workspace.
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenDuplicatesReview}>
                Review Possible Duplicates
              </button>
            </div>
          )}
        </div>
      )}

      {/* ==================== STEP 2: UNDERSTAND DATA ==================== */}
      {step === 2 && analysis && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="card" style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Step 2 — What We Discovered in Your File</h3>
                <p style={{ margin: '0.25rem 0 0', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                  Review the detected sheets, record type, and data quality before connecting columns.
                </p>
              </div>
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                {analysis.sheets?.length > 1 && uploadedFileRef && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={isExecuting}
                    onClick={async () => {
                      setIsExecuting(true);
                      setErrorMsg(null);
                      try {
                        const res = await api.importMultiSheetWorkbook(uploadedFileRef, { skipInvalid: true, allowWarnings: true });
                        setImportResult({
                          lifecycleStatus: res.totalFailed > 0 ? 'PARTIALLY_COMPLETED' : 'COMPLETED',
                          appliedCount: res.totalApplied,
                          skippedCount: res.totalSkipped,
                          failedCount: res.totalFailed,
                          filename: analysis.filename,
                          category: 'MULTI_SHEET_WORKBOOK',
                          completedAt: new Date().toISOString(),
                          sheetResults: res.sheetResults,
                        });
                        setStep(5);
                        setNoticeMsg(`Imported ${res.totalApplied} record(s) across ${res.sheetsProcessed} worksheet(s).`);
                        await loadMetadata();
                        await onDataChanged();
                      } catch (err: any) {
                        setErrorMsg(err?.message || 'Could not import all worksheets.');
                      } finally {
                        setIsExecuting(false);
                      }
                    }}
                  >
                    {isExecuting ? 'Importing All Sheets…' : `Import All ${analysis.sheets.length} Sheets`}
                  </button>
                )}
                {onAskAi && (
                  <button
                    type="button"
                    className="btn btn-outline-gold btn-sm"
                    onClick={() =>
                      onAskAi(
                        `Explain what data-quality issues exist in my workspace and what I should check before importing a ${formatEntityLabel(overrideCategory)} file (${analysis.filename}, ${rowStats.total} rows, ${rowStats.invalid} invalid, ${rowStats.duplicates} potential duplicates).`,
                        { contextLabel: `Data Hub: ${analysis.filename}` }
                      )
                    }
                  >
                    <Sparkles size={14} /> Ask AI to Explain
                  </button>
                )}
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleRemoveStagedFile()} style={{ color: '#f87171' }}>
                  <Trash2 size={14} /> Remove Unprocessed File
                </button>
              </div>
            </div>

            {analysis.duplicateUploadWarning && (
              <div style={{ padding: '0.75rem 0.95rem', borderRadius: 8, background: 'rgba(245,158,11,0.12)', border: '1px solid rgba(245,158,11,0.35)', color: '#fcd34d', fontSize: '0.83rem', display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <AlertTriangle size={16} style={{ flexShrink: 0 }} />
                <span>
                  An identical file was previously uploaded ({analysis.duplicateUploadWarning.lifecycleStatus}). Re-importing remains protected against duplicate creation.
                </span>
              </div>
            )}

            {/* Plain-Language Overview KPIs */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: '0.65rem' }}>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>File Name</div>
                <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.86rem', wordBreak: 'break-word' }}>{analysis.filename}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Worksheets Found</div>
                <div style={{ fontWeight: 700, color: '#fff', fontSize: '1.2rem' }}>{analysis.sheets?.length || 1}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Rows / Columns</div>
                <div style={{ fontWeight: 700, color: '#fff', fontSize: '1.2rem' }}>
                  {rowStats.total} / {(analysis.mapping?.mappings || []).length}
                </div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Detected Record Type</div>
                <div style={{ fontWeight: 700, color: 'var(--brand-gold)', fontSize: '0.92rem' }}>
                  {formatEntityLabel(overrideCategory)}
                </div>
              </div>
            </div>

            {/* Sheet & Record Type Selectors */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: '0.75rem' }}>
              {analysis.sheets?.length > 1 && (
                <div>
                  <label style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>
                    Active Worksheet ({analysis.sheets.length} available)
                  </label>
                  <select
                    aria-label="Select Worksheet"
                    value={selectedSheet}
                    onChange={e => {
                      setSelectedSheet(e.target.value);
                      void handleReanalyze({ sheetName: e.target.value });
                    }}
                    style={{ width: '100%' }}
                  >
                    {analysis.sheets.map((s: string) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>
                  What kind of business records are in this sheet?
                </label>
                <select
                  aria-label="Business Record Type"
                  value={overrideCategory}
                  onChange={e => {
                    setOverrideCategory(e.target.value);
                    void handleReanalyze({ category: e.target.value });
                  }}
                  style={{ width: '100%' }}
                >
                  {availableCategories.map(c => (
                    <option key={c.key} value={c.key}>{c.label}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* Plain-Language Quality Summary (Multi-Dimension, Never One Misleading Score) */}
            <div style={{ padding: '0.9rem 1rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
              <div style={{ fontWeight: 700, fontSize: '0.88rem', color: '#f8fafc' }}>Data Quality Summary</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                <span style={{ fontSize: '0.76rem', fontWeight: 700, padding: '0.22rem 0.6rem', borderRadius: 999, color: '#34d399', background: 'rgba(16,185,129,0.14)' }}>
                  Complete &amp; Ready: {rowStats.valid}
                </span>
                <span style={{ fontSize: '0.76rem', fontWeight: 700, padding: '0.22rem 0.6rem', borderRadius: 999, color: '#fbbf24', background: 'rgba(251,191,36,0.14)' }}>
                  Needs Review / Warnings: {rowStats.warning + rowStats.needsReview}
                </span>
                <span style={{ fontSize: '0.76rem', fontWeight: 700, padding: '0.22rem 0.6rem', borderRadius: 999, color: '#f87171', background: 'rgba(248,113,113,0.14)' }}>
                  Invalid Data: {rowStats.invalid}
                </span>
                <span style={{ fontSize: '0.76rem', fontWeight: 700, padding: '0.22rem 0.6rem', borderRadius: 999, color: '#38bdf8', background: 'rgba(56,189,248,0.14)' }}>
                  Possible Duplicates: {rowStats.duplicates}
                </span>
              </div>

              {/* Multi-Sheet & Workbook Intelligence Highlights when available */}
              {workbookIntel?.report?.sheets && (
                <div style={{ fontSize: '0.79rem', color: '#cbd5e1', display: 'flex', flexDirection: 'column', gap: '0.3rem', marginTop: '0.25rem' }}>
                  <strong style={{ color: '#e2e8f0' }}>Workbook Inspection Highlights:</strong>
                  <div>
                    • Detected {workbookIntel.report.sheets.length} worksheet(s)
                    {workbookIntel.report.sheets.some((s: any) => s.isHidden)
                      ? ' (includes hidden worksheets that are flagged cleanly).'
                      : '.'}
                  </div>
                  {workbookIntel.report.sheets.some((s: any) => s.hasFormulas) && (
                    <div>• Formula cells were detected and evaluated safely without altering your original file.</div>
                  )}
                  {workbookIntel.quality?.dimensions && (
                    <div>
                      • Quality Breakdown — Completeness: {Math.round(workbookIntel.quality.dimensions.completeness ?? 0)}%, Validity: {Math.round(workbookIntel.quality.dimensions.validity ?? 0)}%, Uniqueness: {Math.round(workbookIntel.quality.dimensions.uniqueness ?? 0)}%.
                    </div>
                  )}
                </div>
              )}

              {/* Expandable Technical Details for Admins */}
              <div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowTechnicalDetails(v => !v)}
                  style={{ fontSize: '0.75rem' }}
                >
                  {showTechnicalDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  {showTechnicalDetails ? 'Hide Technical Details' : 'View Technical Details'}
                </button>
                {showTechnicalDetails && (
                  <div style={{ marginTop: '0.6rem', fontSize: '0.75rem', color: 'var(--text-muted)', display: 'grid', gap: '0.25rem' }}>
                    <div>Import ID: {analysis.importId}</div>
                    <div>Format &amp; Encoding: {String(analysis.format || '').toUpperCase()} ({analysis.encoding || 'UTF-8'})</div>
                    <div>Classification Confidence: {Math.round((analysis.classification?.confidence || 0) * 100)}%</div>
                    {workbookIntel?.assetId && <div>Catalog Asset ID: {workbookIntel.assetId}</div>}
                  </div>
                )}
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(1)}>
                <ArrowLeft size={14} /> Upload Another File
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setStep(3)}>
                Continue to Map &amp; Review <ArrowRight size={14} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== STEP 3: MAP & REVIEW ==================== */}
      {step === 3 && analysis && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="card" style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Step 3 — Connect Columns &amp; Review Duplicates</h3>
                <p style={{ margin: '0.25rem 0 0', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                  Match each uploaded column to the right business field. Conflicting or uncertain mappings are highlighted so nothing is guessed silently.
                </p>
              </div>
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.76rem', color: '#34d399', fontWeight: 600 }}>{mappedCount} Mapped</span>
                <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>· {unmappedCount} Unmapped</span>
                {conflictingTargets.size > 0 && (
                  <span style={{ fontSize: '0.76rem', color: '#f87171', fontWeight: 700 }}>
                    · {conflictingTargets.size} Conflicting Mapping(s)
                  </span>
                )}
              </div>
            </div>

            {conflictingTargets.size > 0 && (
              <div role="alert" style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.82rem' }}>
                Two or more columns are mapped to the same business field. Please assign each business field once before continuing.
              </div>
            )}

            <div className="saas-table-wrap">
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Uploaded Column</th>
                    <th>Detected Type</th>
                    <th>Sample Values (PII Masked)</th>
                    <th>Business Field</th>
                    <th>Confidence</th>
                  </tr>
                </thead>
                <tbody>
                  {(analysis.mapping?.mappings || []).map((m: any) => {
                    const chosen = manualMappings[m.sourceHeader] || 'unmapped';
                    const isConflict = chosen !== 'unmapped' && conflictingTargets.has(chosen);
                    const badge = getMappingConfidenceBadge(chosen, m.confidence, isConflict);
                    return (
                      <tr key={m.sourceIndex}>
                        <td style={{ fontWeight: 600, color: '#fff' }}>{m.sourceHeader}</td>
                        <td style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{translateDataType(m.inferredType)}</td>
                        <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{(m.sampleValues || []).slice(0, 3).join(', ') || '—'}</td>
                        <td>
                          <select
                            aria-label={`Map column ${m.sourceHeader}`}
                            value={chosen}
                            onChange={e => setManualMappings(prev => ({ ...prev, [m.sourceHeader]: e.target.value }))}
                            style={{ width: '100%', minWidth: 165 }}
                          >
                            <option value="unmapped">— Leave Unmapped —</option>
                            {canonicalFields.map((cf: any) => (
                              <option key={cf.key} value={cf.key}>
                                {cf.label}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.16rem 0.5rem', borderRadius: 999, color: badge.color, background: badge.bg }}>
                            {badge.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center', flex: '1 1 240px', minWidth: 0 }}>
                <input
                  type="text"
                  value={templateName}
                  onChange={e => setTemplateName(e.target.value)}
                  placeholder="Save mapping as template (optional)"
                  style={{ flex: '1 1 180px', minWidth: 0 }}
                />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleSaveTemplate()} disabled={!templateName.trim()}>
                  <Save size={14} /> Save Template
                </button>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleReanalyze()}
                disabled={isAnalyzing || conflictingTargets.size > 0}
              >
                <RefreshCw size={14} /> {isAnalyzing ? 'Validating…' : 'Apply Mappings & Revalidate'}
              </button>
            </div>

            {/* Duplicate & Identity Protection Notice */}
            <div style={{ padding: '0.85rem 1rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
              <div style={{ fontSize: '0.8rem', color: '#cbd5e1', minWidth: 0, flex: '1 1 240px' }}>
                <strong style={{ color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                  <ShieldCheck size={14} color="#34d399" /> Duplicate &amp; Identity Review
                </strong>
                <div style={{ color: 'var(--text-muted)', marginTop: '0.2rem' }}>
                  Detected <strong>{rowStats.duplicates}</strong> potential duplicate row(s) in this upload. Similar names alone are never merged automatically — uncertain matches require explicit human review in Duplicates &amp; Conflicts.
                </div>
              </div>
              {onOpenDuplicatesReview && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenDuplicatesReview}>
                  Open Duplicates Review
                </button>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(2)}>
                <ArrowLeft size={14} /> Back to Understand Data
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={conflictingTargets.size > 0 || mappedCount === 0}
                onClick={() => setStep(4)}
              >
                Continue to Approve &amp; Import <ArrowRight size={14} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== STEP 4: APPROVE & IMPORT ==================== */}
      {step === 4 && analysis && (
        <div className="card" style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Step 4 — Review Summary &amp; Approve Import</h3>
            <p style={{ margin: '0.25rem 0 0', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
              Confirm exactly what will be saved into your workspace. Existing customer and property records remain protected.
            </p>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(145px, 100%), 1fr))', gap: '0.65rem' }}>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Total Detected</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fff' }}>{rowStats.total}</div>
            </div>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Ready to Import</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#34d399' }}>{rowStats.valid}</div>
            </div>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Needs Review</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fbbf24' }}>{rowStats.warning + rowStats.needsReview}</div>
            </div>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Invalid (Excluded)</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#f87171' }}>{rowStats.invalid}</div>
            </div>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Potential Duplicates</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#38bdf8' }}>{rowStats.duplicates}</div>
            </div>
          </div>

          <div style={{ padding: '0.85rem 1rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.55rem', fontSize: '0.83rem', color: '#cbd5e1' }}>
            <div>
              <strong style={{ color: '#fff' }}>Target Entity:</strong> {formatEntityLabel(overrideCategory)} ·{' '}
              <strong style={{ color: '#fff' }}>Source File:</strong> {analysis.filename} ({selectedSheet})
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
              <input type="checkbox" checked={skipInvalid} onChange={e => setSkipInvalid(e.target.checked)} />
              Safely exclude invalid rows while importing valid records
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
              <input type="checkbox" checked={allowWarnings} onChange={e => setAllowWarnings(e.target.checked)} />
              Include rows with non-blocking warnings (preserve warnings in provenance)
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', paddingTop: '0.4rem', borderTop: '1px solid var(--border-subtle)', color: '#fff', fontWeight: 600 }}>
              <input type="checkbox" checked={approvalConfirmed} onChange={e => setApprovalConfirmed(e.target.checked)} />
              I have reviewed the summary and approve importing these records into my workspace.
            </label>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(3)}>
              <ArrowLeft size={14} /> Back to Map &amp; Review
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!approvalConfirmed || isExecuting}
              onClick={() => void handleExecuteImport()}
            >
              <CheckCircle2 size={15} /> {isExecuting ? 'Importing Records Safely…' : 'Approve & Import Records'}
            </button>
          </div>
        </div>
      )}

      {/* ==================== STEP 5: RESULTS & HISTORY ==================== */}
      {step === 5 && importResult && (
        <div className="card" style={{ padding: '1.15rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <h3 style={{ margin: 0, fontSize: '1.08rem', color: '#fff' }}>Step 5 — Import Results &amp; Provenance</h3>
                {(() => {
                  const badge = getLifecycleBadge(importResult.lifecycleStatus);
                  return (
                    <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '0.18rem 0.55rem', borderRadius: 999, color: badge.color, background: badge.bg }}>
                      {badge.label}
                    </span>
                  );
                })()}
              </div>
              <p style={{ margin: '0.25rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                Source: {importResult.filename} · Target: {formatEntityLabel(importResult.category)} · Recorded at {new Date(importResult.completedAt).toLocaleString()}
              </p>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              {analysis?.importId && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleDownloadCsvReport(analysis.importId)}>
                  <Download size={14} /> Download Report (CSV)
                </button>
              )}
              {(importResult.lifecycleStatus === 'FAILED' || importResult.lifecycleStatus === 'PARTIALLY_COMPLETED') && analysis?.importId && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleRetryFailed(analysis.importId)} disabled={isExecuting}>
                  <RefreshCw size={14} /> Retry Failed Records
                </button>
              )}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(150px, 100%), 1fr))', gap: '0.65rem' }}>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Records Imported</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#34d399' }}>{importResult.appliedCount ?? 0}</div>
            </div>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Records Skipped</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fbbf24' }}>{importResult.skippedCount ?? 0}</div>
            </div>
            <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Failed Records</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: (importResult.failedCount ?? 0) > 0 ? '#f87171' : '#e2e8f0' }}>
                {importResult.failedCount ?? 0}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setAnalysis(null);
                setWorkbookIntel(null);
                setImportResult(null);
                setStep(1);
              }}
            >
              <FileSpreadsheet size={14} /> Upload Another File
            </button>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              {onOpenDuplicatesReview && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenDuplicatesReview}>
                  Review Duplicates &amp; Conflicts
                </button>
              )}
              {onOpenHistoryTab && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenHistoryTab}>
                  View Full Import History
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
