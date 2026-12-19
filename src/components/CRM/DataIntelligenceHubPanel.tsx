import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  GitBranch,
  Layers,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  UploadCloud,
} from 'lucide-react';
import { api } from '../../services/api.ts';

interface DataIntelligenceHubPanelProps {
  organizationId: string;
}

export const DataIntelligenceHubPanel: React.FC<DataIntelligenceHubPanelProps> = ({ organizationId }) => {
  const loadEpochRef = useRef(0);
  const [tab, setTab] = useState<'INSPECTOR' | 'CATALOG' | 'DRIFT' | 'SCHEMAS'>('INSPECTOR');
  const [observability, setObservability] = useState<any | null>(null);
  const [sources, setSources] = useState<any[]>([]);
  const [catalog, setCatalog] = useState<any[]>([]);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [drifts, setDrifts] = useState<any[]>([]);
  const [schemas, setSchemas] = useState<any | null>(null);

  const [inspectResult, setInspectResult] = useState<any | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Register Source Form
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceClass, setNewSourceClass] = useState('INTERNAL');

  // Custom Schema Form
  const [schemaEntityKey, setSchemaEntityKey] = useState('');
  const [schemaDisplayName, setSchemaDisplayName] = useState('');
  const [schemaFieldKey, setSchemaFieldKey] = useState('');
  const [schemaFieldLabel, setSchemaFieldLabel] = useState('');
  const [schemaFieldType, setSchemaFieldType] = useState('text');

  const loadHub = async (epoch = loadEpochRef.current) => {
    try {
      const [obs, src, cat, drf, sch] = await Promise.all([
        api.getDataObservability(),
        api.listDataSources(),
        api.listDataCatalog({ q: catalogSearch || undefined }),
        api.listSchemaDriftEvents(),
        api.listSemanticSchemas(),
      ]);
      if (epoch !== loadEpochRef.current) return;
      setObservability(obs.summary || null);
      setSources(src.sources || []);
      setCatalog(cat.assets || []);
      setDrifts(drf.events || []);
      setSchemas(sch || null);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setErrorMsg(err?.message || 'Unable to load Data Intelligence Hub.');
    }
  };

  useEffect(() => {
    loadEpochRef.current += 1;
    setInspectResult(null);
    setNotice(null);
    setErrorMsg(null);
    setObservability(null);
    setSources([]);
    setCatalog([]);
    setDrifts([]);
    setSchemas(null);
    void loadHub(loadEpochRef.current);
  }, [organizationId]);

  const handleInspectFile = async (file: File) => {
    setIsInspecting(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await api.analyzeWorkbookIntelligence(file);
      setInspectResult(res);
      setNotice(`Analyzed "${file.name}" (${res.report.sheetCount} sheet(s), ${res.report.totalPopulatedRows} row(s)) and registered in Data Catalog.`);
      await loadHub(loadEpochRef.current);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Workbook analysis failed.');
    } finally {
      setIsInspecting(false);
    }
  };

  const handleCreateSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSourceName.trim()) return;
    setErrorMsg(null);
    try {
      await api.createDataSource({ name: newSourceName.trim(), dataClassification: newSourceClass });
      setNewSourceName('');
      setNotice('Data source registered.');
      await loadHub(loadEpochRef.current);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to register data source.');
    }
  };

  const handleReviewDrift = async (eventId: string, status: 'ACKNOWLEDGED' | 'ACCEPTED' | 'REJECTED') => {
    try {
      await api.reviewSchemaDriftEvent(eventId, status);
      setNotice(`Schema drift marked as ${status}.`);
      await loadHub(loadEpochRef.current);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to review schema drift event.');
    }
  };

  const handleCreateSchema = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schemaEntityKey.trim() || !schemaDisplayName.trim() || !schemaFieldKey.trim()) return;
    setErrorMsg(null);
    try {
      await api.createCustomSchemaVersion({
        entityKey: schemaEntityKey.trim(),
        displayName: schemaDisplayName.trim(),
        fields: [{ key: schemaFieldKey.trim(), label: schemaFieldLabel.trim() || schemaFieldKey.trim(), dataType: schemaFieldType }],
      });
      setSchemaEntityKey('');
      setSchemaDisplayName('');
      setSchemaFieldKey('');
      setSchemaFieldLabel('');
      setNotice('Custom schema version created.');
      await loadHub(loadEpochRef.current);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create custom schema.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
      {/* Top Observability KPIs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.75rem' }}>
        {[
          { label: 'Registered Sources', value: observability?.registeredSourcesCount ?? 0 },
          { label: 'Cataloged Assets', value: observability?.catalogAssetsCount ?? 0 },
          { label: 'Rows Cataloged', value: observability?.totalRowsCataloged ?? 0 },
          { label: 'Pending Schema Drifts', value: observability?.pendingDriftAlertsCount ?? 0 },
          { label: 'Avg Completeness', value: observability?.averageCompletenessScore !== null && observability?.averageCompletenessScore !== undefined ? `${observability.averageCompletenessScore}%` : '—' },
        ].map(kpi => (
          <div key={kpi.label} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '0.9rem 1rem' }}>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{kpi.label}</div>
            <div style={{ fontSize: '1.3rem', fontWeight: 700, color: '#fff', marginTop: 4 }}>{kpi.value}</div>
          </div>
        ))}
      </div>

      {/* Sub-Tabs */}
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
        {[
          { key: 'INSPECTOR', label: 'Workbook Inspector', icon: FileSpreadsheet },
          { key: 'CATALOG', label: `Data Catalog & Sources (${catalog.length})`, icon: Database },
          { key: 'DRIFT', label: `Schema Drift & Health (${drifts.length})`, icon: Activity },
          { key: 'SCHEMAS', label: 'Semantic Schemas', icon: Layers },
        ].map(t => {
          const Icon = t.icon;
          return (
            <button key={t.key} className={`btn btn-sm ${tab === t.key ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setTab(t.key as any)}>
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
        <button className="btn btn-secondary btn-sm" onClick={() => void loadHub(loadEpochRef.current)} style={{ marginLeft: 'auto' }}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {notice && (
        <div style={{ padding: '0.7rem 1rem', borderRadius: 8, background: 'rgba(16, 185, 129, 0.12)', border: '1px solid rgba(16, 185, 129, 0.35)', color: '#6ee7b7', fontSize: '0.85rem' }}>
          {notice}
        </div>
      )}
      {errorMsg && (
        <div style={{ padding: '0.7rem 1rem', borderRadius: 8, background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fca5a5', fontSize: '0.85rem' }}>
          {errorMsg}
        </div>
      )}

      {/* TAB 1: WORKBOOK INSPECTOR */}
      {tab === 'INSPECTOR' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ background: 'var(--bg-surface)', border: '1px dashed var(--border-medium)', borderRadius: 10, padding: '1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Deep Multi-Sheet Workbook Inspection</h4>
              <p style={{ margin: '0.25rem 0 0', fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                Upload any .xlsx, .xls, or .csv file to inspect worksheets, multi-table regions, 16-type column profiles, cross-sheet relationships, 5-dimension quality scores, and schema drift without modifying operational records.
              </p>
            </div>
            <label className="btn btn-primary btn-sm" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
              <UploadCloud size={15} /> {isInspecting ? 'Analyzing...' : 'Inspect Workbook'}
              <input
                type="file"
                accept=".xlsx,.xls,.csv"
                disabled={isInspecting}
                style={{ display: 'none' }}
                onChange={e => {
                  const f = e.target.files?.[0];
                  if (f) void handleInspectFile(f);
                  e.target.value = '';
                }}
              />
            </label>
          </div>

          {inspectResult && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {/* 5-Dimension Quality Breakdown */}
              <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '1rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.75rem' }}>
                  <strong style={{ color: '#fff' }}>5-Dimension Data Quality Assessment — {inspectResult.report.fileName}</strong>
                  <span style={{ fontSize: '0.76rem', color: '#38bdf8' }}>Source Status: {inspectResult.duplicateSourceStatus}</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '0.6rem' }}>
                  {[
                    { k: 'Completeness', v: `${inspectResult.quality.completenessScore}%` },
                    { k: 'Validity', v: `${inspectResult.quality.validityScore}%` },
                    { k: 'Consistency', v: `${inspectResult.quality.consistencyScore}%` },
                    { k: 'Uniqueness', v: `${inspectResult.quality.uniquenessScore}%` },
                    { k: 'Ref. Integrity', v: `${inspectResult.quality.referentialIntegrityScore}%` },
                  ].map(q => (
                    <div key={q.k} style={{ padding: '0.65rem 0.75rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)' }}>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{q.k}</div>
                      <div style={{ fontSize: '1.1rem', fontWeight: 700, color: '#fff' }}>{q.v}</div>
                    </div>
                  ))}
                </div>
                {inspectResult.drift?.driftDetected && (
                  <div style={{ marginTop: '0.75rem', padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(245, 158, 11, 0.12)', border: '1px solid rgba(245, 158, 11, 0.35)', color: '#fcd34d', fontSize: '0.83rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <AlertTriangle size={15} /> {inspectResult.drift.summary}
                  </div>
                )}
              </div>

              {/* Worksheets & Cross-Sheet Relationships */}
              <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '1rem' }}>
                <strong style={{ color: '#fff', display: 'block', marginBottom: '0.65rem' }}>
                  Worksheets Discovered ({inspectResult.report.sheetCount})
                </strong>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.65rem' }}>
                  {inspectResult.report.worksheets.map((ws: any) => (
                    <div key={ws.sheetName} style={{ padding: '0.75rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', fontSize: '0.82rem' }}>
                      <div style={{ fontWeight: 700, color: '#fff' }}>{ws.sheetName}</div>
                      <div style={{ color: 'var(--text-muted)', marginTop: 3 }}>
                        {ws.populatedRows} rows · {ws.populatedColumns} cols · {ws.tableRegions.length} table region(s)
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '0.75rem', marginTop: 3 }}>
                        Visibility: {ws.visibility} · Merged: {ws.mergedCellCount} · Formulas: {ws.formulaCellCount}
                      </div>
                    </div>
                  ))}
                </div>
                {inspectResult.report.crossSheetRelationships?.length > 0 && (
                  <div style={{ marginTop: '0.9rem', paddingTop: '0.75rem', borderTop: '1px solid var(--border-subtle)' }}>
                    <div style={{ fontSize: '0.84rem', fontWeight: 700, color: '#38bdf8', display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.45rem' }}>
                      <GitBranch size={14} /> Cross-Worksheet Relationship Candidates ({inspectResult.report.crossSheetRelationships.length})
                    </div>
                    {inspectResult.report.crossSheetRelationships.map((rel: any, idx: number) => (
                      <div key={idx} style={{ fontSize: '0.82rem', color: '#cbd5e1', marginBottom: 4 }}>
                        • {rel.explanation} (Confidence: {Math.round(rel.confidence * 100)}%)
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: DATA CATALOG & SOURCES */}
      {tab === 'CATALOG' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <form onSubmit={handleCreateSource} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '1rem', display: 'flex', gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <input type="text" value={newSourceName} onChange={e => setNewSourceName(e.target.value)} placeholder="Register new data source (e.g., Monthly Sales Excel)" style={{ flex: '1 1 220px' }} />
            <select value={newSourceClass} onChange={e => setNewSourceClass(e.target.value)}>
              <option value="INTERNAL">Internal</option>
              <option value="CONFIDENTIAL">Confidential</option>
              <option value="PERSONAL_DATA">Personal Data</option>
              <option value="RESTRICTED">Restricted</option>
            </select>
            <button type="submit" className="btn btn-primary btn-sm"><Plus size={14} /> Register Source</button>
          </form>

          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', marginBottom: '0.75rem' }}>
              <strong style={{ color: '#fff' }}>Organization Data Catalog ({catalog.length})</strong>
              <div style={{ display: 'flex', gap: '0.4rem' }}>
                <input type="text" value={catalogSearch} onChange={e => setCatalogSearch(e.target.value)} placeholder="Search catalog..." />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadHub(loadEpochRef.current)}><Search size={14} /></button>
              </div>
            </div>
            {catalog.length === 0 ? (
              <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>No cataloged data assets yet. Inspect a workbook to catalog it with quality &amp; lineage metadata.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {catalog.map((asset: any) => (
                  <div key={asset.id} style={{ padding: '0.75rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div>
                      <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.88rem' }}>{asset.name}</div>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>{asset.description} · Type: {asset.asset_type}</div>
                    </div>
                    <div style={{ fontSize: '0.75rem', color: '#38bdf8' }}>
                      {asset.data_classification} · Completeness: {asset.quality_summary?.completenessScore ?? '—'}%
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: SCHEMA DRIFT & HEALTH */}
      {tab === 'DRIFT' && (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '1rem' }}>
          <strong style={{ color: '#fff', display: 'block', marginBottom: '0.75rem' }}>Schema Drift Review Queue ({drifts.length})</strong>
          {drifts.length === 0 ? (
            <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>No schema drift events detected yet. Uploading a modified version of a previously cataloged workbook will automatically flag column/sheet changes here.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              {drifts.map((d: any) => (
                <div key={d.id} style={{ padding: '0.8rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.86rem' }}>[{d.severity}] {d.summary}</div>
                    <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>Status: {d.review_status}</div>
                  </div>
                  {d.review_status === 'PENDING' && (
                    <div style={{ display: 'flex', gap: '0.4rem' }}>
                      <button className="btn btn-primary btn-sm" onClick={() => void handleReviewDrift(d.id, 'ACCEPTED')}><CheckCircle2 size={13} /> Accept</button>
                      <button className="btn btn-secondary btn-sm" onClick={() => void handleReviewDrift(d.id, 'REJECTED')}>Reject</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: SEMANTIC SCHEMAS */}
      {tab === 'SCHEMAS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '1rem' }}>
            <strong style={{ color: '#fff', display: 'block', marginBottom: '0.6rem' }}>Built-In Semantic Schema Packages</strong>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.65rem' }}>
              {(schemas?.builtInProfiles || []).map((p: any) => (
                <div key={p.key} style={{ padding: '0.75rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.88rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <ShieldCheck size={14} color="#34d399" /> {p.name}
                  </div>
                  <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: 4 }}>
                    Entities: {(p.categories || []).join(', ')}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <form onSubmit={handleCreateSchema} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.92rem' }}>Add Versioned Custom Organization Schema</strong>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.5rem' }}>
              <input type="text" value={schemaEntityKey} onChange={e => setSchemaEntityKey(e.target.value)} placeholder="Entity key (e.g., broker_lead)" required />
              <input type="text" value={schemaDisplayName} onChange={e => setSchemaDisplayName(e.target.value)} placeholder="Display name (e.g., Broker Lead)" required />
              <input type="text" value={schemaFieldKey} onChange={e => setSchemaFieldKey(e.target.value)} placeholder="Field key (e.g., commission_pct)" required />
              <input type="text" value={schemaFieldLabel} onChange={e => setSchemaFieldLabel(e.target.value)} placeholder="Field label" />
              <select value={schemaFieldType} onChange={e => setSchemaFieldType(e.target.value)}>
                <option value="text">Text</option>
                <option value="integer">Integer</option>
                <option value="decimal">Decimal</option>
                <option value="currency">Currency</option>
                <option value="date">Date</option>
                <option value="email">Email</option>
                <option value="phone">Phone</option>
              </select>
            </div>
            <button type="submit" className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }}><Plus size={14} /> Save Schema Version</button>
            {(schemas?.customSchemas || []).length > 0 && (
              <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: 4 }}>
                Custom versions saved: {(schemas.customSchemas || []).map((s: any) => `${s.display_name} (v${s.version})`).join(', ')}
              </div>
            )}
          </form>
        </div>
      )}
    </div>
  );
};

