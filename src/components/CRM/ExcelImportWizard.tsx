import React, { useEffect, useState } from 'react';
import { Project } from '../../types/models.ts';
import { api } from '../../services/api.ts';
import {
  X,
  UploadCloud,
  FileSpreadsheet,
  CheckCircle2,
  AlertCircle,
  ArrowRight,
  Settings,
  RefreshCw,
  Copy,
  Download,
  History,
  AlertTriangle,
  ShieldCheck,
} from 'lucide-react';

interface ExcelImportWizardProps {
  project: Project;
  embedded?: boolean;
  onClose: () => void;
  onImportComplete: () => void;
}

const ACCEPTED_COLUMNS_GUIDE = [
  'Plot Number / Property ID *',
  'Project Name',
  'Layout Name / Phase',
  'Plot Area / Area Sq.ft',
  'Length & Width (auto-calculates area)',
  'Facing',
  'Price / Price Per Sq.ft',
  'Availability (Available, Booked, Sold, Reserved, Blocked)',
  'Property Type / Unit Type',
  'Location',
  'Description',
];

export const ExcelImportWizard: React.FC<ExcelImportWizardProps> = ({
  project,
  embedded = false,
  onClose,
  onImportComplete,
}) => {
  const [file, setFile] = useState<File | null>(null);
  const [sheets, setSheets] = useState<string[]>([]);
  const [selectedSheet, setSelectedSheet] = useState<string>('');
  const [preview, setPreview] = useState<any | null>(null);
  const [showMappingEditor, setShowMappingEditor] = useState(false);
  const [customMapping, setCustomMapping] = useState<Record<string, number>>({});
  const [availableHeaders, setAvailableHeaders] = useState<{ header: string; colIndex: number }[]>([]);
  const [identifierCandidates, setIdentifierCandidates] = useState<any[]>([]);
  const [headerRowIdx, setHeaderRowIdx] = useState<number>(1);
  const [requiresManualMapping, setRequiresManualMapping] = useState(false);
  const [manualMappingPrompt, setManualMappingPrompt] = useState('');

  const [skipInvalidRows, setSkipInvalidRows] = useState(false);
  const [duplicatePolicy, setDuplicatePolicy] = useState<'SKIP' | 'UPDATE' | 'IMPORT_NEW_ONLY'>('UPDATE');
  const [rowActions, setRowActions] = useState<Record<number, { action: 'SKIP' | 'SET_STATUS' | 'KEEP' | 'EXCLUDE'; status?: string }>>({});

  const [isLoading, setIsLoading] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  const [downloadingErrorsId, setDownloadingErrorsId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [importResult, setImportResult] = useState<{
    importId: string;
    message: string;
    appliedCount: number;
    createdCount: number;
    updatedCount: number;
    skippedCount: number;
    failedCount: number;
    errors: Array<{ rowIndex: number; propertyNumber: string; error: string }>;
  } | null>(null);

  const [importHistory, setImportHistory] = useState<any[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const loadImportHistory = async () => {
    if (!project?.id) return;
    setLoadingHistory(true);
    try {
      const items = await api.getPropertyImportHistory(project.id, 15);
      setImportHistory(items || []);
    } catch {
      setImportHistory([]);
    } finally {
      setLoadingHistory(false);
    }
  };

  useEffect(() => {
    void loadImportHistory();
  }, [project?.id]);

  const resetWizard = () => {
    setFile(null);
    setSheets([]);
    setSelectedSheet('');
    setPreview(null);
    setShowMappingEditor(false);
    setCustomMapping({});
    setAvailableHeaders([]);
    setIdentifierCandidates([]);
    setRequiresManualMapping(false);
    setManualMappingPrompt('');
    setSkipInvalidRows(false);
    setRowActions({});
    setErrorMsg('');
    setImportResult(null);
    setStep(1);
  };

  const handleDownloadTemplate = async () => {
    setDownloadingTemplate(true);
    setErrorMsg('');
    try {
      const blob = await api.downloadPropertyImportTemplate();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'viyaan-property-import-template.xlsx';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to download property import template.');
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const handleDownloadErrorReport = async (importId: string) => {
    setDownloadingErrorsId(importId);
    try {
      const csv = await api.downloadPropertyImportErrorsCsv(importId);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `property-import-${importId}-errors.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to download error report.');
    } finally {
      setDownloadingErrorsId(null);
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (!selected) return;

    setFile(selected);
    setErrorMsg('');
    setRequiresManualMapping(false);
    setManualMappingPrompt('');
    setCustomMapping({});
    setPreview(null);
    setImportResult(null);
    setIsLoading(true);

    try {
      const res = await api.uploadExcelForSheets(selected);
      const discoveredSheets = res.sheets || ['Sheet1'];
      setSheets(discoveredSheets);

      const projectNeedle = String(project?.name || '').toLowerCase().replace('nova ', '').trim();
      const matchingSheet =
        discoveredSheets.find((s: string) =>
          projectNeedle ? String(s || '').toLowerCase().includes(projectNeedle) : false
        ) ||
        discoveredSheets[0] ||
        '';

      setSelectedSheet(matchingSheet);
      setStep(2);
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to inspect spreadsheet file.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleGeneratePreview = async (mappingOverrides?: Record<string, number>) => {
    if (!file || !selectedSheet) return;

    setIsLoading(true);
    setErrorMsg('');

    const mappingToUse = mappingOverrides !== undefined ? mappingOverrides : customMapping;

    try {
      const previewData = await api.generateExcelPreview(
        file,
        project.id,
        selectedSheet,
        Object.keys(mappingToUse).length > 0 ? mappingToUse : undefined
      );

      setPreview(previewData);
      setRowActions({});
      setRequiresManualMapping(false);
      setManualMappingPrompt('');

      if (previewData.availableHeaders) {
        setAvailableHeaders(previewData.availableHeaders);
      }
      if (previewData.identifierCandidates) {
        setIdentifierCandidates(previewData.identifierCandidates);
      }
      if (previewData.headerRowIndex) {
        setHeaderRowIdx(previewData.headerRowIndex);
      }

      if (previewData.detectedMapping) {
        const initialMap: Record<string, number> = {};
        const fieldToKey: Record<string, string> = {
          propertyNumber: 'propNumberIdx',
          areaSqft: 'areaIdx',
          facing: 'facingIdx',
          status: 'statusIdx',
          sectionOrPhase: 'sectionIdx',
          unitType: 'unitTypeIdx',
          plinthArea: 'plinthIdx',
          commonArea: 'commonIdx',
          uds: 'udsIdx',
          price: 'priceIdx',
          pricePerSqft: 'pricePerSqftIdx',
          length: 'lengthIdx',
          width: 'widthIdx',
          projectName: 'projectNameIdx',
          location: 'locationIdx',
          description: 'descriptionIdx',
        };
        previewData.detectedMapping.forEach((m: any) => {
          const mapKey = fieldToKey[m.targetField];
          if (mapKey) initialMap[mapKey] = m.colIndex;
        });
        setCustomMapping(prev => ({ ...initialMap, ...prev, ...(mappingOverrides || {}) }));
      }

      if (previewData.hasMultipleCandidates) {
        setShowMappingEditor(true);
      }

      // Default safely to SKIP when updates/existing records are detected so users explicitly opt-in to updates or keep existing records
      const existingUpdates =
        (previewData.summary?.statusChangeCount || 0) + (previewData.summary?.unchangedCount || 0);
      if (existingUpdates > 0 && (previewData.summary?.newCount || 0) === 0) {
        setDuplicatePolicy('UPDATE');
      } else if (existingUpdates > 0) {
        setDuplicatePolicy('SKIP');
      } else {
        setDuplicatePolicy('IMPORT_NEW_ONLY');
      }

      setStep(3);
    } catch (err: any) {
      if (
        err.requiresMapping ||
        err.availableHeaders?.length > 0 ||
        err.message?.includes("couldn't confidently identify")
      ) {
        setRequiresManualMapping(true);
        setManualMappingPrompt(
          err.message || "We couldn't confidently identify the property identifier column. Please select the correct column."
        );
        if (err.availableHeaders) setAvailableHeaders(err.availableHeaders);
        if (err.identifierCandidates) setIdentifierCandidates(err.identifierCandidates);
        setErrorMsg('');
      } else {
        setErrorMsg(err.message || 'Failed to parse spreadsheet rows.');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleApplyImport = async () => {
    if (!preview?.importId) return;

    setIsApplying(true);
    setErrorMsg('');

    try {
      const res = await api.applyExcelImport(preview.importId, {
        skipInvalid: skipInvalidRows,
        rowActions,
        duplicatePolicy,
      });
      setImportResult({
        importId: preview.importId,
        message: res.message || 'Property import completed.',
        appliedCount: Number(res.appliedCount ?? 0),
        createdCount: Number(res.createdCount ?? 0),
        updatedCount: Number(res.updatedCount ?? 0),
        skippedCount: Number(res.skippedCount ?? 0),
        failedCount: Number(res.failedCount ?? 0),
        errors: Array.isArray(res.errors) ? res.errors : [],
      });
      setStep(4);
      await loadImportHistory();
      onImportComplete();
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to apply import.');
    } finally {
      setIsApplying(false);
    }
  };

  const mappingFields: Array<{ key: string; targetField: string; label: string; required?: boolean; emptyLabel: string }> = [
    { key: 'propNumberIdx', targetField: 'propertyNumber', label: 'Plot / Property Number *', required: true, emptyLabel: '-- Select Identifier --' },
    { key: 'statusIdx', targetField: 'status', label: 'Availability / Status', emptyLabel: 'None (Default Available)' },
    { key: 'areaIdx', targetField: 'areaSqft', label: 'Plot Area (sq.ft)', emptyLabel: 'None (or auto from Length × Width)' },
    { key: 'facingIdx', targetField: 'facing', label: 'Facing Direction', emptyLabel: 'None' },
    { key: 'priceIdx', targetField: 'price', label: 'Price (INR)', emptyLabel: 'None' },
    { key: 'pricePerSqftIdx', targetField: 'pricePerSqft', label: 'Price Per Sq.ft', emptyLabel: 'None' },
    { key: 'lengthIdx', targetField: 'length', label: 'Length (ft)', emptyLabel: 'None' },
    { key: 'widthIdx', targetField: 'width', label: 'Width (ft)', emptyLabel: 'None' },
    { key: 'sectionIdx', targetField: 'sectionOrPhase', label: 'Layout / Phase / Block', emptyLabel: 'None' },
    { key: 'unitTypeIdx', targetField: 'unitType', label: 'Property / Unit Type', emptyLabel: 'None' },
    { key: 'locationIdx', targetField: 'location', label: 'Location', emptyLabel: 'None' },
    { key: 'descriptionIdx', targetField: 'description', label: 'Description / Notes', emptyLabel: 'None' },
  ];

  const wizardBody = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.35rem' }}>
      {errorMsg && (
        <div
          role="alert"
          style={{
            background: 'rgba(239, 68, 68, 0.15)',
            border: '1px solid rgba(239, 68, 68, 0.4)',
            color: '#fca5a5',
            padding: '0.85rem 1rem',
            borderRadius: 'var(--radius-sm)',
            fontSize: '0.85rem',
            whiteSpace: 'pre-line',
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* Stepper Header */}
      <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center', flexWrap: 'wrap', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.85rem' }}>
        {[
          { num: 1, label: '1. Upload & Template' },
          { num: 2, label: '2. Sheet & Mapping' },
          { num: 3, label: '3. Preview & Duplicates' },
          { num: 4, label: '4. Import Results' },
        ].map((s, idx) => (
          <React.Fragment key={s.num}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.35rem',
                color: step >= s.num ? 'var(--brand-gold)' : 'var(--text-muted)',
                fontWeight: step === s.num ? 700 : 600,
                fontSize: '0.82rem',
              }}
            >
              <span>{s.label}</span>
            </div>
            {idx < 3 && <ArrowRight size={13} color="var(--text-muted)" />}
          </React.Fragment>
        ))}
      </div>

      {/* STEP 1: Upload + Template + Accepted Columns + Import History */}
      {step === 1 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
          <div
            style={{
              border: '2px dashed rgba(212, 175, 55, 0.4)',
              borderRadius: 'var(--radius-md)',
              padding: '2.25rem 1.5rem',
              textAlign: 'center',
              background: 'var(--bg-surface-raised)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '0.85rem',
            }}
          >
            <UploadCloud size={44} color="var(--brand-gold)" />
            <div>
              <h4 style={{ fontSize: '1.08rem', color: '#fff', margin: '0 0 0.3rem' }}>
                Import Properties &amp; Plots into {project?.name}
              </h4>
              <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', margin: 0 }}>
                Upload <strong>.xlsx</strong>, <strong>.xls</strong>, or <strong>.csv</strong> spreadsheets. Multi-sheet workbooks, custom column names, and duplicate safeguards are built in.
              </p>
            </div>

            <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap', justifyContent: 'center', marginTop: '0.25rem' }}>
              <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
                <FileSpreadsheet size={16} /> {isLoading ? 'Reading File...' : 'Choose Excel / CSV File'}
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={handleFileSelect}
                  disabled={isLoading}
                  style={{ display: 'none' }}
                />
              </label>

              <button
                type="button"
                className="btn btn-outline-gold"
                onClick={handleDownloadTemplate}
                disabled={downloadingTemplate}
              >
                <Download size={15} /> {downloadingTemplate ? 'Preparing Template...' : 'Download Excel Template (.xlsx)'}
              </button>
            </div>
          </div>

          {/* Accepted Column Formats Guide */}
          <div style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.9rem 1rem' }}>
            <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--brand-gold)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '0.5rem' }}>
              Recognized Property Columns (Auto-Mapped + Manually Editable)
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
              {ACCEPTED_COLUMNS_GUIDE.map(col => (
                <span
                  key={col}
                  style={{
                    fontSize: '0.74rem',
                    padding: '0.22rem 0.55rem',
                    borderRadius: '4px',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: col.includes('*') ? '#fff' : 'var(--text-secondary)',
                    fontWeight: col.includes('*') ? 700 : 400,
                  }}
                >
                  {col}
                </span>
              ))}
            </div>
          </div>

          {/* Recent Import History */}
          <div style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.9rem 1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.6rem' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', fontWeight: 700, color: '#fff' }}>
                <History size={14} color="var(--brand-gold)" /> Recent Property Imports ({importHistory.length})
              </span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadImportHistory()} disabled={loadingHistory} style={{ fontSize: '0.72rem' }}>
                <RefreshCw size={11} /> Refresh
              </button>
            </div>

            {importHistory.length === 0 ? (
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                No prior Excel/CSV property imports recorded for this project yet.
              </div>
            ) : (
              <div className="table-wrap" style={{ maxHeight: '190px', overflowY: 'auto' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>File &amp; Sheet</th>
                      <th>Status</th>
                      <th>Rows</th>
                      <th>Summary</th>
                      <th>Date</th>
                      <th>Report</th>
                    </tr>
                  </thead>
                  <tbody>
                    {importHistory.map((imp: any) => (
                      <tr key={imp.id}>
                        <td>
                          <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.8rem' }}>{imp.file_name}</div>
                          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{imp.sheet_name}</div>
                        </td>
                        <td>
                          <span className={`badge ${imp.status === 'APPLIED' ? 'badge-available' : imp.status === 'PREVIEW' ? 'badge-draft' : 'badge-sold'}`} style={{ fontSize: '0.66rem' }}>
                            {imp.status}
                          </span>
                        </td>
                        <td style={{ fontSize: '0.78rem' }}>{imp.total_rows ?? 0}</td>
                        <td style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}>
                          +{imp.new_count ?? 0} new · {imp.updated_count ?? 0} upd · {imp.conflict_count ?? 0} err/conf
                        </td>
                        <td style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                          {imp.created_at ? new Date(imp.created_at).toLocaleDateString() : '—'}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            style={{ fontSize: '0.7rem', padding: '0.2rem 0.45rem' }}
                            onClick={() => void handleDownloadErrorReport(imp.id)}
                            disabled={downloadingErrorsId === imp.id}
                          >
                            <Download size={11} /> CSV
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* STEP 2: Select Sheet & Disambiguate Mapping if Needed */}
      {step === 2 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          <div style={{ background: 'var(--bg-surface-raised)', padding: '1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div>
              <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Target Project</span>
              <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff' }}>
                {project?.name} ({project?.project_type})
              </div>
            </div>
            <div>
              <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Selected File</span>
              <div style={{ fontSize: '0.9rem', fontWeight: 600, color: 'var(--brand-gold)' }}>{file?.name}</div>
            </div>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '0.5rem', fontWeight: 600 }}>
              Select Worksheet ({sheets.length} found)
            </label>
            <select
              value={selectedSheet}
              onChange={e => {
                setSelectedSheet(e.target.value);
                setRequiresManualMapping(false);
                setCustomMapping({});
              }}
              style={{ width: '100%', padding: '0.7rem' }}
            >
              {sheets.map(s => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>

          {requiresManualMapping && (
            <div style={{ background: 'rgba(212, 175, 55, 0.08)', border: '1.5px solid rgba(212, 175, 55, 0.4)', borderRadius: 'var(--radius-md)', padding: '1.2rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', marginBottom: '0.75rem' }}>
                <AlertCircle size={20} color="var(--brand-gold)" />
                <div>
                  <div style={{ fontSize: '0.95rem', fontWeight: 700, color: '#fff' }}>
                    Property Identifier Column Selection Required
                  </div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    {manualMappingPrompt || "We couldn't confidently identify the plot/property identifier column. Choose the right column so no data is mapped incorrectly."}
                  </div>
                </div>
              </div>

              {identifierCandidates.length > 0 && (
                <div style={{ marginBottom: '1rem', background: 'rgba(0,0,0,0.25)', padding: '0.75rem 1rem', borderRadius: 'var(--radius-xs)' }}>
                  <div style={{ fontSize: '0.78rem', color: 'var(--brand-gold)', fontWeight: 600, marginBottom: '0.4rem' }}>
                    Detected Candidate Columns:
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                    {identifierCandidates.map((c, i) => (
                      <button
                        key={i}
                        type="button"
                        className={`btn btn-sm ${customMapping.propNumberIdx === c.colIndex ? 'btn-primary' : 'btn-secondary'}`}
                        style={{ fontSize: '0.78rem' }}
                        onClick={() => setCustomMapping(prev => ({ ...prev, propNumberIdx: c.colIndex }))}
                      >
                        {c.isRecommended ? '★ ' : ''}{c.header} ({c.reason})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
                {mappingFields.slice(0, 6).map(field => (
                  <div key={field.key}>
                    <label style={{ display: 'block', fontSize: '0.78rem', color: field.required ? 'var(--brand-gold)' : '#fff', fontWeight: 600, marginBottom: '0.3rem' }}>
                      {field.label}
                    </label>
                    <select
                      value={customMapping[field.key] !== undefined ? customMapping[field.key] : ''}
                      onChange={e =>
                        setCustomMapping(prev => ({
                          ...prev,
                          [field.key]: e.target.value === '' ? -1 : parseInt(e.target.value, 10),
                        }))
                      }
                      style={{ width: '100%', padding: '0.5rem', fontSize: '0.8rem' }}
                    >
                      <option value="">{field.emptyLabel}</option>
                      {availableHeaders.map(h => (
                        <option key={h.colIndex} value={h.colIndex}>
                          Col {h.colIndex + 1}: {h.header}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.75rem', marginTop: '0.5rem' }}>
            <button type="button" className="btn btn-secondary" onClick={() => setStep(1)}>
              Back
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => handleGeneratePreview()}
              disabled={isLoading || !selectedSheet || (requiresManualMapping && (customMapping.propNumberIdx === undefined || customMapping.propNumberIdx < 0))}
            >
              {isLoading ? 'Analyzing Rows & Mapping...' : 'Generate Validation Preview'}
            </button>
          </div>
        </div>
      )}

      {/* STEP 3: Preview, Column Mapping Correction, Duplicate Policy & Apply */}
      {step === 3 && preview && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
          {/* Column Mapping Box */}
          <div style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.85rem 1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.86rem', fontWeight: 700, color: '#fff' }}>
                  Column Mapping (Header Row {preview.headerRowIndex || headerRowIdx || 1})
                </span>
                {preview.isIdentifierConfident && (
                  <span className="badge badge-available" style={{ fontSize: '0.68rem' }}>
                    ✓ Identifier Verified
                  </span>
                )}
                {preview.hasMultipleCandidates && (
                  <span className="badge badge-booked" style={{ fontSize: '0.68rem' }}>
                    Multiple Candidates — Verify Mapping
                  </span>
                )}
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ fontSize: '0.75rem', padding: '0.25rem 0.6rem' }}
                onClick={() => setShowMappingEditor(!showMappingEditor)}
              >
                <Settings size={12} /> {showMappingEditor ? 'Hide Mapping Editor' : 'Edit Column Mapping'}
              </button>
            </div>

            {showMappingEditor ? (
              <div style={{ marginTop: '0.75rem', paddingTop: '0.75rem', borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(195px, 1fr))', gap: '0.65rem' }}>
                  {mappingFields.map(field => {
                    const detectedCol = preview.detectedMapping?.find((m: any) => m.targetField === field.targetField)?.colIndex;
                    const currentVal =
                      customMapping[field.key] !== undefined
                        ? customMapping[field.key]
                        : detectedCol !== undefined
                          ? detectedCol
                          : field.required
                            ? ''
                            : -1;
                    return (
                      <div key={field.key} style={{ background: 'var(--bg-surface)', padding: '0.55rem 0.7rem', borderRadius: 'var(--radius-xs)', border: '1px solid var(--border-subtle)' }}>
                        <label style={{ display: 'block', fontSize: '0.73rem', color: field.required ? 'var(--brand-gold)' : '#fff', fontWeight: 600, marginBottom: '0.25rem' }}>
                          {field.label}
                        </label>
                        <select
                          value={currentVal}
                          onChange={e =>
                            setCustomMapping(prev => ({
                              ...prev,
                              [field.key]: parseInt(e.target.value, 10),
                            }))
                          }
                          style={{ width: '100%', padding: '0.32rem 0.45rem', fontSize: '0.76rem' }}
                        >
                          {!field.required && <option value="-1">{field.emptyLabel}</option>}
                          {(preview.availableHeaders || availableHeaders).map((h: any) => (
                            <option key={h.colIndex} value={h.colIndex}>
                              Col {h.colIndex + 1}: {h.header}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })}
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => handleGeneratePreview(customMapping)}
                    disabled={isLoading}
                  >
                    <RefreshCw size={12} /> {isLoading ? 'Refreshing...' : 'Apply Mapping & Re-Validate'}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', fontSize: '0.74rem' }}>
                {preview.detectedMapping?.map((m: any, idx: number) => (
                  <span key={idx} style={{ background: 'var(--bg-surface)', padding: '0.22rem 0.55rem', borderRadius: 'var(--radius-xs)', border: '1px solid var(--border-subtle)', color: 'var(--text-secondary)' }}>
                    <strong style={{ color: '#fff' }}>{m.excelHeader}</strong> → <span style={{ color: 'var(--brand-gold)' }}>{m.targetField}</span>
                  </span>
                ))}
              </div>
            )}

            {/* Unrecognized Columns & Warnings */}
            {((preview.unrecognizedColumns && preview.unrecognizedColumns.length > 0) ||
              (preview.warnings && preview.warnings.length > 0)) && (
              <div style={{ marginTop: '0.75rem', paddingTop: '0.65rem', borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.76rem' }}>
                {preview.unrecognizedColumns?.length > 0 && (
                  <div style={{ color: '#fbbf24', display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <AlertTriangle size={13} />
                    <span>
                      <strong>Unrecognized columns</strong> (preserved in source payload; edit mapping to bind):{' '}
                      {preview.unrecognizedColumns.join(', ')}
                    </span>
                  </div>
                )}
                {preview.warnings?.map((w: string, i: number) => (
                  <div key={i} style={{ color: 'var(--text-secondary)' }}>• {w}</div>
                ))}
              </div>
            )}
          </div>

          {/* Duplicate Handling Policy Selector (Tenant-Safe Protection — Never Silently Overwrite) */}
          <div style={{ background: 'rgba(56, 189, 248, 0.06)', border: '1px solid rgba(56, 189, 248, 0.3)', borderRadius: 'var(--radius-sm)', padding: '0.85rem 1rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: '0.5rem' }}>
              <ShieldCheck size={16} color="#38bdf8" />
              <strong style={{ fontSize: '0.85rem', color: '#fff' }}>Existing Record &amp; Duplicate Policy</strong>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.55rem' }}>
              {[
                {
                  key: 'SKIP' as const,
                  title: 'Skip existing duplicates',
                  desc: 'Leave existing plots untouched; only insert brand-new plot numbers.',
                },
                {
                  key: 'UPDATE' as const,
                  title: 'Update existing records',
                  desc: 'Update status, area, facing & pricing on matched plots and add new plots.',
                },
                {
                  key: 'IMPORT_NEW_ONLY' as const,
                  title: 'Import new records only',
                  desc: 'Strictly create new plots; skip all already-existing project properties.',
                },
              ].map(opt => {
                const selected = duplicatePolicy === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setDuplicatePolicy(opt.key)}
                    style={{
                      textAlign: 'left',
                      padding: '0.6rem 0.75rem',
                      borderRadius: 'var(--radius-xs)',
                      background: selected ? 'rgba(56, 189, 248, 0.14)' : 'var(--bg-surface)',
                      border: `1px solid ${selected ? '#38bdf8' : 'var(--border-subtle)'}`,
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ fontSize: '0.8rem', fontWeight: 700, color: selected ? '#7dd3fc' : '#fff' }}>
                      {selected ? '● ' : '○ '}{opt.title}
                    </div>
                    <div style={{ fontSize: '0.71rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
                      {opt.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Invalid Rows Card */}
          {preview.summary.invalidCount > 0 && (
            <div style={{ background: 'rgba(239, 68, 68, 0.12)', border: '1.5px solid rgba(239, 68, 68, 0.4)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', marginBottom: '0.65rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                  <AlertCircle size={18} color="#ef4444" />
                  <div>
                    <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#ef4444' }}>
                      {preview.summary.invalidCount} Invalid Row(s) Detected
                    </div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                      Skip invalid rows or override their status before committing.
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className={`btn btn-sm ${skipInvalidRows ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setSkipInvalidRows(!skipInvalidRows)}
                >
                  {skipInvalidRows ? '✓ Skipping Invalid Rows' : 'Skip All Invalid Rows'}
                </button>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: '180px', overflowY: 'auto' }}>
                {preview.rows
                  .filter((r: any) => r.changeType === 'INVALID')
                  .map((inv: any, idx: number) => {
                    const detail = inv.errorDetails;
                    const action = rowActions[inv.rowIndex];
                    return (
                      <div key={idx} style={{ background: 'rgba(0,0,0,0.3)', padding: '0.65rem 0.85rem', borderRadius: 'var(--radius-xs)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                        <div>
                          <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#fff' }}>
                            Row {inv.rowIndex}: {inv.propertyNumber} • Value: <code style={{ color: '#fca5a5' }}>"{detail?.originalValue || inv.status}"</code>
                          </div>
                          <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
                            {detail?.problem || inv.validationError}
                          </div>
                        </div>
                        <select
                          value={action?.action === 'SET_STATUS' ? action.status : action?.action === 'SKIP' ? 'SKIP' : ''}
                          onChange={e => {
                            const val = e.target.value;
                            if (val === 'SKIP') setRowActions(prev => ({ ...prev, [inv.rowIndex]: { action: 'SKIP' } }));
                            else if (val) setRowActions(prev => ({ ...prev, [inv.rowIndex]: { action: 'SET_STATUS', status: val } }));
                            else {
                              const copy = { ...rowActions };
                              delete copy[inv.rowIndex];
                              setRowActions(copy);
                            }
                          }}
                          style={{ padding: '0.3rem 0.55rem', fontSize: '0.76rem', background: 'var(--bg-surface-raised)', color: '#fff' }}
                        >
                          <option value="">Choose Action...</option>
                          <option value="SKIP">Skip Row</option>
                          <option value="AVAILABLE">Map to AVAILABLE</option>
                          <option value="RESERVED">Map to RESERVED</option>
                          <option value="BLOCKED">Map to BLOCKED</option>
                        </select>
                      </div>
                    );
                  })}
              </div>
            </div>
          )}

          {/* In-File Duplicate Rows Card */}
          {preview.summary.duplicateCount > 0 && (
            <div style={{ background: 'rgba(212, 175, 55, 0.08)', border: '1.5px solid rgba(212, 175, 55, 0.35)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem', marginBottom: '0.6rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                  <Copy size={18} color="var(--brand-gold)" />
                  <div>
                    <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#fff' }}>
                      {preview.summary.duplicateCount} In-File Duplicate Row(s)
                    </div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                      Excluded by default; explicitly mark "Keep" only for separate valid phases/units.
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ fontSize: '0.74rem' }}
                    onClick={() => {
                      const updated = { ...rowActions };
                      preview.rows.filter((r: any) => r.changeType === 'DUPLICATE').forEach((r: any) => {
                        updated[r.rowIndex] = { action: 'KEEP' };
                      });
                      setRowActions(updated);
                    }}
                  >
                    Keep All
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ fontSize: '0.74rem' }}
                    onClick={() => {
                      const updated = { ...rowActions };
                      preview.rows.filter((r: any) => r.changeType === 'DUPLICATE').forEach((r: any) => {
                        updated[r.rowIndex] = { action: 'EXCLUDE' };
                      });
                      setRowActions(updated);
                    }}
                  >
                    Exclude All
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: '160px', overflowY: 'auto' }}>
                {preview.rows
                  .filter((r: any) => r.changeType === 'DUPLICATE')
                  .map((dup: any, idx: number) => {
                    const action = rowActions[dup.rowIndex];
                    const isKept = action?.action === 'KEEP';
                    return (
                      <div key={idx} style={{ background: 'rgba(0,0,0,0.3)', padding: '0.6rem 0.85rem', borderRadius: 'var(--radius-xs)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                        <div style={{ fontSize: '0.8rem', color: '#fff' }}>
                          <strong>Row {dup.rowIndex}: {dup.propertyNumber}</strong>{' '}
                          {dup.sectionOrPhase ? `(${dup.sectionOrPhase}) ` : ''}
                          <span style={{ color: 'var(--text-muted)' }}>— {dup.duplicateDetails?.reason || dup.validationError}</span>
                        </div>
                        <div style={{ display: 'flex', gap: '0.35rem' }}>
                          <button type="button" className={`btn btn-sm ${isKept ? 'btn-primary' : 'btn-secondary'}`} style={{ fontSize: '0.72rem' }} onClick={() => setRowActions(prev => ({ ...prev, [dup.rowIndex]: { action: 'KEEP' } }))}>
                            {isKept ? '✓ Kept' : 'Keep'}
                          </button>
                          <button type="button" className="btn btn-secondary btn-sm" style={{ fontSize: '0.72rem' }} onClick={() => setRowActions(prev => ({ ...prev, [dup.rowIndex]: { action: 'EXCLUDE' } }))}>
                            Exclude
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>
            </div>
          )}

          {/* Summary KPI Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(105px, 1fr))', gap: '0.6rem' }}>
            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.65rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '1.15rem', fontWeight: 700, color: '#fff' }}>{preview.summary.totalRows}</div>
              <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Total Rows</div>
            </div>
            <div style={{ background: 'rgba(16, 185, 129, 0.1)', padding: '0.65rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid rgba(16, 185, 129, 0.3)' }}>
              <div style={{ fontSize: '1.15rem', fontWeight: 700, color: 'var(--status-available)' }}>{preview.summary.newCount}</div>
              <div style={{ fontSize: '0.66rem', color: 'var(--status-available)', textTransform: 'uppercase' }}>New</div>
            </div>
            <div style={{ background: 'rgba(245, 158, 11, 0.1)', padding: '0.65rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid rgba(245, 158, 11, 0.3)' }}>
              <div style={{ fontSize: '1.15rem', fontWeight: 700, color: 'var(--status-booked)' }}>{preview.summary.statusChangeCount}</div>
              <div style={{ fontSize: '0.66rem', color: 'var(--status-booked)', textTransform: 'uppercase' }}>Updates</div>
            </div>
            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.65rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '1.15rem', fontWeight: 700, color: 'var(--text-secondary)' }}>{preview.summary.unchangedCount}</div>
              <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Unchanged</div>
            </div>
            <div style={{ background: 'rgba(212, 175, 55, 0.1)', padding: '0.65rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid rgba(212, 175, 55, 0.35)' }}>
              <div style={{ fontSize: '1.15rem', fontWeight: 700, color: 'var(--brand-gold)' }}>{preview.summary.duplicateCount}</div>
              <div style={{ fontSize: '0.66rem', color: 'var(--brand-gold)', textTransform: 'uppercase' }}>Duplicates</div>
            </div>
            <div style={{ background: 'rgba(239, 68, 68, 0.14)', padding: '0.65rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid rgba(239, 68, 68, 0.4)' }}>
              <div style={{ fontSize: '1.15rem', fontWeight: 700, color: '#ef4444' }}>{preview.summary.invalidCount + (preview.summary.conflictCount || 0)}</div>
              <div style={{ fontSize: '0.66rem', color: '#ef4444', textTransform: 'uppercase' }}>Invalid / Conf.</div>
            </div>
          </div>

          {/* Preview Sample Rows Table */}
          <div className="table-wrap" style={{ maxHeight: '280px', overflowY: 'auto' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Row</th>
                  <th>Plot / Unit #</th>
                  <th>Layout / Phase</th>
                  <th>Status</th>
                  <th>Area (sq.ft)</th>
                  <th>Facing</th>
                  <th>Price</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.slice(0, 150).map((r: any, idx: number) => {
                  const rowAction = rowActions[r.rowIndex];
                  const isDuplicate = r.changeType === 'DUPLICATE';
                  const isDuplicateKept = isDuplicate && rowAction?.action === 'KEEP';
                  const isPolicySkipped =
                    (duplicatePolicy === 'SKIP' || duplicatePolicy === 'IMPORT_NEW_ONLY') &&
                    (r.changeType === 'STATUS_CHANGE' || r.changeType === 'UPDATED' || r.changeType === 'UNCHANGED');
                  const isSkipped =
                    isPolicySkipped ||
                    rowAction?.action === 'SKIP' ||
                    rowAction?.action === 'EXCLUDE' ||
                    (r.changeType === 'INVALID' && skipInvalidRows);
                  const isOverridden = rowAction?.action === 'SET_STATUS';
                  const priceVal = r.price !== null && r.price !== undefined ? Number(r.price) : null;

                  return (
                    <tr key={idx} style={{ opacity: isSkipped ? 0.55 : 1 }}>
                      <td style={{ color: 'var(--text-muted)' }}>{r.rowIndex === -1 ? 'DB' : r.rowIndex}</td>
                      <td style={{ fontWeight: 700, color: '#fff' }}>{r.propertyNumber}</td>
                      <td style={{ color: 'var(--text-secondary)', fontSize: '0.78rem' }}>{r.sectionOrPhase || '—'}</td>
                      <td>
                        <span className={`badge badge-${String(isOverridden ? rowAction.status : r.status || 'available').toLowerCase()}`}>
                          {isOverridden ? `${rowAction.status}` : r.status}
                        </span>
                      </td>
                      <td>{r.areaSqft ? `${r.areaSqft}` : '—'}</td>
                      <td>{r.facing || '—'}</td>
                      <td style={{ color: 'var(--brand-gold)', fontWeight: 600 }}>
                        {priceVal && priceVal > 0 ? `₹${priceVal.toLocaleString('en-IN')}` : '—'}
                      </td>
                      <td>
                        <span style={{ fontSize: '0.72rem', fontWeight: 600, color: isSkipped ? 'var(--text-muted)' : r.changeType === 'NEW' ? 'var(--status-available)' : r.changeType === 'INVALID' ? '#ef4444' : 'var(--brand-gold)' }}>
                          {isPolicySkipped
                            ? 'SKIPPED (POLICY)'
                            : isDuplicateKept
                              ? 'DUPLICATE (KEPT)'
                              : isSkipped
                                ? 'SKIPPED'
                                : r.changeType}
                        </span>
                        {r.validationError && !isSkipped && (
                          <div style={{ fontSize: '0.7rem', color: '#fca5a5' }}>{r.validationError}</div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Action Footer */}
          {(() => {
            const keptDups = preview.rows.filter((r: any) => r.changeType === 'DUPLICATE' && rowActions[r.rowIndex]?.action === 'KEEP').length;
            const activeNew = preview.rows.filter((r: any) => r.changeType === 'NEW' && rowActions[r.rowIndex]?.action !== 'SKIP').length;
            const activeUpdates =
              duplicatePolicy === 'UPDATE'
                ? preview.rows.filter(
                    (r: any) =>
                      (r.changeType === 'STATUS_CHANGE' || r.changeType === 'UPDATED') &&
                      rowActions[r.rowIndex]?.action !== 'SKIP'
                  ).length
                : 0;
            const overriddenInvalid = preview.rows.filter(
              (r: any) => r.changeType === 'INVALID' && rowActions[r.rowIndex]?.action === 'SET_STATUS'
            ).length;
            const totalCommit = activeNew + activeUpdates + keptDups + overriddenInvalid;

            return (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-subtle)', paddingTop: '1rem', flexWrap: 'wrap', gap: '0.75rem' }}>
                <button type="button" className="btn btn-secondary" onClick={() => setStep(2)}>
                  Back to Sheet Selection
                </button>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleDownloadErrorReport(preview.importId)}
                    disabled={downloadingErrorsId === preview.importId}
                  >
                    <Download size={13} /> Download Validation Report
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleApplyImport}
                    disabled={isApplying || preview.summary.totalRows === 0 || totalCommit === 0}
                  >
                    <CheckCircle2 size={16} />{' '}
                    {isApplying
                      ? 'Importing into Database...'
                      : `Commit Import (${totalCommit} Record${totalCommit === 1 ? '' : 's'})`}
                  </button>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* STEP 4: Structured Results Summary */}
      {step === 4 && importResult && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
          <div style={{ background: 'rgba(16, 185, 129, 0.1)', border: '1px solid rgba(16, 185, 129, 0.35)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
            <CheckCircle2 size={30} color="var(--status-available)" />
            <div>
              <h4 style={{ margin: '0 0 0.25rem', color: '#fff', fontSize: '1.08rem' }}>Property Import Completed</h4>
              <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--text-secondary)' }}>{importResult.message}</p>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '0.7rem' }}>
            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid rgba(16,185,129,0.3)' }}>
              <div style={{ fontSize: '1.4rem', fontWeight: 800, color: 'var(--status-available)' }}>{importResult.createdCount}</div>
              <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Imported New</div>
            </div>
            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid rgba(245,158,11,0.3)' }}>
              <div style={{ fontSize: '1.4rem', fontWeight: 800, color: 'var(--status-booked)' }}>{importResult.updatedCount}</div>
              <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Updated</div>
            </div>
            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#cbd5e1' }}>{importResult.skippedCount}</div>
              <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Skipped</div>
            </div>
            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)', textAlign: 'center', border: '1px solid rgba(239,68,68,0.35)' }}>
              <div style={{ fontSize: '1.4rem', fontWeight: 800, color: importResult.failedCount > 0 ? '#ef4444' : '#94a3b8' }}>{importResult.failedCount}</div>
              <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Failed</div>
            </div>
          </div>

          {importResult.errors.length > 0 && (
            <div style={{ background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: 'var(--radius-sm)', padding: '0.9rem 1rem' }}>
              <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#fca5a5', marginBottom: '0.5rem' }}>
                Row Notes &amp; Errors ({importResult.errors.length})
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', maxHeight: '150px', overflowY: 'auto', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                {importResult.errors.map((e, idx) => (
                  <div key={idx}>
                    Row {e.rowIndex} ({e.propertyNumber}): {e.error}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', borderTop: '1px solid var(--border-subtle)', paddingTop: '1rem' }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void handleDownloadErrorReport(importResult.importId)}
              disabled={downloadingErrorsId === importResult.importId}
            >
              <Download size={14} /> Download Error &amp; Audit Report (.csv)
            </button>
            <div style={{ display: 'flex', gap: '0.6rem' }}>
              <button type="button" className="btn btn-secondary" onClick={resetWizard}>
                Import Another Spreadsheet
              </button>
              {!embedded && (
                <button type="button" className="btn btn-primary" onClick={onClose}>
                  Done &amp; View Properties
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (embedded) {
    return (
      <div
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-medium)',
          borderRadius: 'var(--radius-md)',
          padding: '1.25rem',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
            <FileSpreadsheet size={19} color="var(--brand-gold)" />
            <h3 style={{ fontSize: '1.12rem', color: '#fff', margin: 0 }}>
              Excel &amp; CSV Property Importer — {project?.name}
            </h3>
          </div>
          {step > 1 && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={resetWizard}>
              Start New Upload
            </button>
          )}
        </div>
        {wizardBody}
      </div>
    );
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" style={{ maxWidth: '960px', maxHeight: '92vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
            <FileSpreadsheet size={20} color="var(--brand-gold)" />
            <h3 style={{ fontSize: '1.2rem', color: '#fff', margin: 0 }}>
              Import Properties from Excel / CSV
            </h3>
          </div>
          <button type="button" onClick={onClose} style={{ color: 'var(--text-muted)' }} aria-label="Close Excel Import Wizard">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">{wizardBody}</div>
      </div>
    </div>
  );
};
