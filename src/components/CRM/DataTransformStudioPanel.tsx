import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, GitBranch, Layers, Plus, RefreshCw, RotateCcw, RotateCw, Trash2, Wand2 } from 'lucide-react';
import { api } from '../../services/api.ts';

interface StepItem {
  id: string;
  op: string;
  params: Record<string, any>;
}

const STEP_CATALOG = [
  { op: 'TRIM_WHITESPACE', label: 'Trim Whitespace' },
  { op: 'REMOVE_EMPTY_ROWS', label: 'Remove Empty Rows' },
  { op: 'CLEAN_TEXT', label: 'Clean Text & Case' },
  { op: 'RENAME_COLUMN', label: 'Rename Column' },
  { op: 'CHANGE_TYPE', label: 'Change Data Type' },
  { op: 'STANDARDIZE_DATES', label: 'Standardize Dates (ISO)' },
  { op: 'NORMALIZE_PHONE', label: 'Normalize Phone Numbers (E.164)' },
  { op: 'CONVERT_CURRENCY_NUMBER', label: 'Convert Currency / Indian Numbers' },
  { op: 'REMOVE_DUPLICATES', label: 'Remove Duplicate Rows' },
  { op: 'HANDLE_NULLS', label: 'Handle Blank / Null Values' },
  { op: 'REPLACE_VALUES', label: 'Replace Values' },
  { op: 'FILTER_ROWS', label: 'Filter Rows' },
  { op: 'SORT_ROWS', label: 'Sort Rows' },
  { op: 'SPLIT_COLUMN', label: 'Split Column' },
  { op: 'MERGE_COLUMNS', label: 'Merge Columns' },
  { op: 'EXTRACT_VALUE', label: 'Extract Value' },
  { op: 'CALCULATED_COLUMN', label: 'Add Calculated Column' },
  { op: 'REMOVE_COLUMNS', label: 'Remove Column' },
  { op: 'MERGE_DATASETS', label: 'Merge Related Worksheet' },
  { op: 'APPEND_DATASET', label: 'Append Compatible Worksheet' },
];

export const DataTransformStudioPanel: React.FC<{ organizationId: string }> = ({ organizationId }) => {
  const [imports, setImports] = useState<any[]>([]);
  const [selectedImportId, setSelectedImportId] = useState('');
  const [steps, setSteps] = useState<StepItem[]>([]);
  const [undoStack, setUndoStack] = useState<StepItem[][]>([]);
  const [redoStack, setRedoStack] = useState<StepItem[][]>([]);
  const [newOp, setNewOp] = useState('TRIM_WHITESPACE');
  const [paramCol, setParamCol] = useState('');
  const [paramExtra, setParamExtra] = useState('');
  const [preview, setPreview] = useState<any | null>(null);
  const [relationships, setRelationships] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.listIngestionHistory(20, 0)
      .then(res => {
        const list = (res.imports || []).filter((i: any) => i.filename?.toLowerCase().endsWith('.xlsx'));
        setImports(list);
        if (list[0]?.id) setSelectedImportId(list[0].id);
      })
      .catch(() => setImports([]));
  }, [organizationId]);

  const runPreview = async (targetImportId: string, nextSteps: StepItem[]) => {
    if (!targetImportId) return;
    setLoading(true);
    setError(null);
    try {
      const [prevRes, relRes] = await Promise.all([
        api.previewDataTransform({ importId: targetImportId, steps: nextSteps }),
        api.discoverWorkbookRelationships(targetImportId).catch(() => ({ relationships: [] })),
      ]);
      setPreview(prevRes);
      setRelationships(relRes.relationships || []);
      if (!paramCol && prevRes.columns?.[0]) setParamCol(prevRes.columns[0]);
    } catch (err: any) {
      setError(err?.message || 'Unable to inspect dataset.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (selectedImportId) void runPreview(selectedImportId, steps);
  }, [selectedImportId]);

  const commitSteps = (next: StepItem[]) => {
    setUndoStack(prev => [...prev.slice(-19), steps]);
    setRedoStack([]);
    setSteps(next);
    void runPreview(selectedImportId, next);
  };

  const handleAddStep = () => {
    const id = `stp_${Date.now()}`;
    const params: Record<string, any> = {};
    if (['STANDARDIZE_DATES', 'NORMALIZE_PHONE', 'CONVERT_CURRENCY_NUMBER', 'SORT_ROWS', 'HANDLE_NULLS'].includes(newOp)) {
      params.column = paramCol;
      if (newOp === 'HANDLE_NULLS') { params.strategy = 'FILL_VALUE'; params.fillValue = paramExtra || 'Unknown'; }
    } else if (newOp === 'RENAME_COLUMN') {
      params.from = paramCol;
      params.to = paramExtra || `${paramCol}_renamed`;
    } else if (newOp === 'CHANGE_TYPE') {
      params.column = paramCol;
      params.targetType = paramExtra || 'TEXT';
    } else if (newOp === 'REMOVE_COLUMNS' || newOp === 'REMOVE_DUPLICATES') {
      params.columns = paramCol ? [paramCol] : [];
    } else if (newOp === 'FILTER_ROWS') {
      params.column = paramCol;
      params.operator = paramExtra ? 'CONTAINS' : 'NOT_EMPTY';
      params.value = paramExtra;
    } else if (newOp === 'REPLACE_VALUES') {
      const [find, rep] = paramExtra.split('=>');
      params.column = paramCol;
      params.find = (find || '').trim();
      params.replaceWith = (rep || '').trim();
    } else if (newOp === 'SPLIT_COLUMN') {
      params.column = paramCol;
      params.delimiter = paramExtra || ' ';
    } else if (newOp === 'CLEAN_TEXT') {
      params.columns = paramCol ? [paramCol] : [];
      params.casing = paramExtra || 'TITLE';
    }
    commitSteps([...steps, { id, op: newOp, params }]);
  };

  const handleMove = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= steps.length) return;
    const copy = [...steps];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item);
    commitSteps(copy);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setRedoStack(r => [...r, steps]);
    setUndoStack(u => u.slice(0, -1));
    setSteps(prev);
    void runPreview(selectedImportId, prev);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setUndoStack(u => [...u, steps]);
    setRedoStack(r => r.slice(0, -1));
    setSteps(next);
    void runPreview(selectedImportId, next);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="card" style={{ padding: '1.05rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Wand2 size={16} color="#d4af37" /> Data Preparation &amp; Transformation Studio
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
              Profile columns, clean formats, detect worksheet relationships, and preview every step before loading.
            </div>
          </div>
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleUndo} disabled={undoStack.length === 0}><RotateCcw size={13} /> Undo</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleRedo} disabled={redoStack.length === 0}><RotateCw size={13} /> Redo</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void runPreview(selectedImportId, steps)} disabled={!selectedImportId || loading}>
              <RefreshCw size={13} /> Refresh Preview
            </button>
          </div>
        </div>

        {imports.length === 0 ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)', padding: '0.5rem 0' }}>
            Upload an Excel (.xlsx) workbook in <strong>Guided Import</strong> first to profile columns and build transformation steps.
          </div>
        ) : (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(210px, 100%), 1fr))', gap: '0.55rem' }}>
              <select value={selectedImportId} onChange={e => { setSelectedImportId(e.target.value); setSteps([]); }} aria-label="Select uploaded workbook">
                {imports.map(i => (
                  <option key={i.id} value={i.id}>{i.filename} ({i.total_rows || 0} rows)</option>
                ))}
              </select>
              <select value={newOp} onChange={e => setNewOp(e.target.value)} aria-label="Choose transformation step">
                {STEP_CATALOG.map(s => <option key={s.op} value={s.op}>{s.label}</option>)}
              </select>
              <select value={paramCol} onChange={e => setParamCol(e.target.value)} aria-label="Select target column">
                <option value="">All / Not required</option>
                {(preview?.columns || []).map((c: string) => <option key={c} value={c}>{c}</option>)}
              </select>
              <div style={{ display: 'flex', gap: '0.4rem' }}>
                <input
                  type="text"
                  value={paramExtra}
                  onChange={e => setParamExtra(e.target.value)}
                  placeholder="Optional value (e.g. new name, filter)"
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button type="button" className="btn btn-primary btn-sm" onClick={handleAddStep}><Plus size={13} /> Add</button>
              </div>
            </div>

            {error && <div role="alert" style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.8rem' }}>{error}</div>}

            {/* Applied Steps Panel */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.16)' }}>
              <strong style={{ fontSize: '0.8rem', color: '#cbd5e1', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                <Layers size={14} color="#d4af37" /> Applied Steps ({steps.length})
              </strong>
              {steps.length === 0 ? (
                <div style={{ fontSize: '0.77rem', color: '#94a3b8' }}>No transformation steps added yet. Choose an operation above to clean or reshape your data.</div>
              ) : (
                steps.map((s, idx) => (
                  <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', padding: '0.4rem 0.6rem', borderRadius: 6, background: 'rgba(30,41,59,0.75)', fontSize: '0.78rem', color: '#e2e8f0' }}>
                    <span>{idx + 1}. <strong>{STEP_CATALOG.find(c => c.op === s.op)?.label || s.op}</strong> {s.params?.column || s.params?.from ? `— ${s.params.column || s.params.from}` : ''}</span>
                    <div style={{ display: 'flex', gap: '0.25rem' }}>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleMove(idx, -1)} disabled={idx === 0}><ArrowUp size={12} /></button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleMove(idx, 1)} disabled={idx === steps.length - 1}><ArrowDown size={12} /></button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => commitSteps(steps.filter(x => x.id !== s.id))}><Trash2 size={12} /></button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Column Profiling Summary */}
            {preview?.profile?.columns && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(185px, 100%), 1fr))', gap: '0.5rem' }}>
                {preview.profile.columns.slice(0, 12).map((c: any) => (
                  <div key={c.name} style={{ padding: '0.6rem 0.7rem', borderRadius: 8, background: '#0f172a', border: '1px solid rgba(148,163,184,0.16)', fontSize: '0.75rem' }}>
                    <div style={{ fontWeight: 700, color: '#fff' }}>{c.name}</div>
                    <div style={{ color: '#38bdf8', fontWeight: 600, marginTop: 2 }}>{c.inferredType} {c.isIdentifierCandidate ? '· Key Candidate' : ''}</div>
                    <div style={{ color: '#94a3b8', marginTop: 2 }}>
                      Distinct: {c.distinctCount} · Blank: {c.nullCount + c.emptyCount} · Invalid: {c.invalidCount}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Multi-Sheet Relationship Suggestions */}
            {relationships.length > 0 && (
              <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(16,185,129,0.08)', border: '1px solid rgba(52,211,153,0.28)', display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                <strong style={{ fontSize: '0.82rem', color: '#6ee7b7', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <GitBranch size={14} /> Suggested Worksheet Relationships ({relationships.length})
                </strong>
                {relationships.slice(0, 6).map((rel: any) => (
                  <div key={rel.id} style={{ fontSize: '0.77rem', color: '#e2e8f0' }}>
                    <strong>{rel.parentTable}.{rel.parentColumn}</strong> → <strong>{rel.childTable}.{rel.childColumn}</strong>{' '}
                    ({rel.cardinality.replace(/_/g, ' ')}, matched {rel.matchedChildRows}/{rel.totalChildNonEmptyRows}
                    {rel.orphanChildRows > 0 ? `, ${rel.orphanChildRows} unmatched` : ''})
                  </div>
                ))}
              </div>
            )}

            {/* Transformed Preview Table (bounded to first 15 rows in UI) */}
            {preview?.previewRows && preview.previewRows.length > 0 && (
              <div style={{ overflowX: 'auto', borderRadius: 8, border: '1px solid rgba(148,163,184,0.18)' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.76rem' }}>
                  <thead>
                    <tr style={{ background: '#0f172a', color: '#cbd5e1', textAlign: 'left' }}>
                      {preview.columns.slice(0, 8).map((col: string) => (
                        <th key={col} style={{ padding: '0.5rem 0.65rem', borderBottom: '1px solid rgba(148,163,184,0.2)' }}>{col}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.previewRows.slice(0, 15).map((row: any, rIdx: number) => (
                      <tr key={rIdx} style={{ borderBottom: '1px solid rgba(148,163,184,0.1)' }}>
                        {preview.columns.slice(0, 8).map((col: string) => (
                          <td key={col} style={{ padding: '0.45rem 0.65rem', color: '#e2e8f0' }}>{String(row[col] ?? '—')}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
