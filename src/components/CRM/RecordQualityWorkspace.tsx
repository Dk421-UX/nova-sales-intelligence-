import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  History,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldAlert,
  Sparkles,
  Users,
  XCircle,
} from 'lucide-react';
import { api } from '../../services/api.ts';

type QualitySubTab = 'overview' | 'duplicates' | 'conflicts' | 'issues' | 'merges';

const TIER_LABEL: Record<string, { label: string; color: string; bg: string }> = {
  EXACT: { label: 'Exact Match', color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  STRONG_PROBABLE: { label: 'Strong Match', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  POSSIBLE: { label: 'Possible Match', color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  UNCERTAIN: { label: 'Uncertain', color: '#94a3b8', bg: 'rgba(148,163,184,0.14)' },
};

const SEVERITY_STYLE: Record<string, { color: string; bg: string }> = {
  HIGH: { color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  MEDIUM: { color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  LOW: { color: '#94a3b8', bg: 'rgba(148,163,184,0.14)' },
};

export const RecordQualityWorkspace: React.FC = () => {
  const [subTab, setSubTab] = useState<QualitySubTab>('overview');
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [overview, setOverview] = useState<any | null>(null);
  const [candidates, setCandidates] = useState<any[]>([]);
  const [conflicts, setConflicts] = useState<any[]>([]);
  const [issues, setIssues] = useState<any[]>([]);
  const [merges, setMerges] = useState<any[]>([]);

  // Regional Standards form
  const [countryCode, setCountryCode] = useState('IN');
  const [dialCode, setDialCode] = useState('+91');
  const [currency, setCurrency] = useState('INR');
  const [dateFormat, setDateFormat] = useState<'DMY' | 'MDY' | 'YMD'>('DMY');

  // Merge confirmation state
  const [mergeTarget, setMergeTarget] = useState<{
    candidate: any;
    survivingSide: 'left' | 'right';
    preferredName: string;
    preferredCity: string;
    notes: string;
  } | null>(null);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [ovRes, candRes, confRes, issRes, mrgRes] = await Promise.all([
        api.getQualityOverview(),
        api.listDuplicateCandidates(),
        api.listFieldConflicts(),
        api.listQualityIssues(),
        api.listMergeHistory(),
      ]);
      setOverview(ovRes.overview);
      if (ovRes.overview?.cleaningRules) {
        setCountryCode(ovRes.overview.cleaningRules.defaultCountryCode || 'IN');
        setDialCode(ovRes.overview.cleaningRules.phoneDialCode || '+91');
        setCurrency(ovRes.overview.cleaningRules.defaultCurrency || 'INR');
        setDateFormat(ovRes.overview.cleaningRules.dateFormat || 'DMY');
      }
      setCandidates(candRes.candidates || []);
      setConflicts(confRes.conflicts || []);
      setIssues(issRes.issues || []);
      setMerges(mrgRes.merges || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load record quality data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleRunScan = async () => {
    setScanning(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runQualityAssessment();
      setNotice(
        `Quality review complete: checked ${res.summary.assessedCustomers} customers, found ${res.summary.candidatesDetected} duplicate suggestions, ${res.summary.conflictsDetected} information conflicts, and ${res.summary.issuesDetected} record issues.`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to run quality review.');
    } finally {
      setScanning(false);
    }
  };

  const handleSaveRules = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyId('rules');
    setError(null);
    setNotice(null);
    try {
      await api.updateQualityRules({
        defaultCountryCode: countryCode,
        phoneDialCode: dialCode,
        defaultCurrency: currency,
        dateFormat,
      });
      setNotice('Regional standardization preferences updated.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Could not update regional preferences.');
    } finally {
      setBusyId(null);
    }
  };

  const handleCandidateDecision = async (candidateId: string, decision: 'APPROVED' | 'REJECTED' | 'DEFERRED') => {
    setBusyId(candidateId);
    setError(null);
    setNotice(null);
    try {
      await api.updateCandidateDecision(candidateId, decision);
      setNotice(`Duplicate review updated (${decision.replace('_', ' ').toLowerCase()}).`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to update duplicate decision.');
    } finally {
      setBusyId(null);
    }
  };

  const openMergeModal = (candidate: any) => {
    const left = candidate.leftCustomer;
    const right = candidate.rightCustomer;
    if (!left || !right) return;
    setMergeTarget({
      candidate,
      survivingSide: 'left',
      preferredName: left.customer_name || right.customer_name || '',
      preferredCity: left.city || right.city || '',
      notes: '',
    });
  };

  const handleConfirmMerge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mergeTarget) return;
    const { candidate, survivingSide, preferredName, preferredCity, notes } = mergeTarget;
    const surviving = survivingSide === 'left' ? candidate.leftCustomer : candidate.rightCustomer;
    const merged = survivingSide === 'left' ? candidate.rightCustomer : candidate.leftCustomer;
    setBusyId(candidate.id);
    setError(null);
    setNotice(null);
    try {
      await api.executeCustomerMerge({
        survivingCustomerId: surviving.id,
        mergedCustomerId: merged.id,
        candidateId: candidate.id,
        preferredFields: {
          customerName: preferredName.trim() || undefined,
          city: preferredCity.trim() || undefined,
        },
        notes: notes.trim() || undefined,
      });
      setMergeTarget(null);
      setNotice(`Merged "${merged.customer_name}" into "${surviving.customer_name}". All contacts, purchases, and record history were preserved.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to complete customer merge.');
    } finally {
      setBusyId(null);
    }
  };

  const handleResolveConflict = async (conflictId: string, resolution: 'RESOLVED_LEFT' | 'RESOLVED_RIGHT' | 'DISMISSED') => {
    setBusyId(conflictId);
    setError(null);
    setNotice(null);
    try {
      await api.resolveFieldConflict(conflictId, { resolution });
      setNotice('Information conflict decision saved.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to save conflict decision.');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateIssue = async (issueId: string, status: 'RESOLVED' | 'DISMISSED') => {
    setBusyId(issueId);
    setError(null);
    setNotice(null);
    try {
      await api.updateQualityIssueStatus(issueId, status);
      setNotice(`Record issue marked as ${status.toLowerCase()}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to update issue.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRemediateMerge = async (mergeId: string) => {
    setBusyId(mergeId);
    setError(null);
    setNotice(null);
    try {
      await api.remediateCustomerMerge(mergeId, 'Restored by reviewer from Merge History');
      setNotice('Customer merge restored cleanly. Original profile, contacts, and purchases have been separated.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to restore merge.');
    } finally {
      setBusyId(null);
    }
  };

  const pendingCandidates = candidates.filter(c => ['DETECTED', 'PENDING_REVIEW', 'APPROVED', 'DEFERRED'].includes(c.status));
  const openConflicts = conflicts.filter(c => c.status === 'OPEN');
  const openIssues = issues.filter(i => i.status === 'OPEN');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Header Bar */}
      <div
        className="card"
        style={{
          padding: '1.25rem 1.5rem',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '1rem',
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700, color: '#f8fafc' }}>
            Record Quality &amp; Duplicate Review
          </h2>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.88rem', color: '#94a3b8' }}>
            Keep your customer directory accurate by reviewing potential duplicates, resolving conflicting details, and fixing incomplete records.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" onClick={loadAll} disabled={loading || scanning}>
            <RefreshCw size={14} /> Refresh
          </button>
          <button className="btn btn-primary btn-sm" onClick={handleRunScan} disabled={scanning}>
            <Sparkles size={14} /> {scanning ? 'Reviewing Records...' : 'Run Quality Check'}
          </button>
        </div>
      </div>

      {error && (
        <div style={{ padding: '0.85rem 1rem', borderRadius: 10, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.88rem' }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ padding: '0.85rem 1rem', borderRadius: 10, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.88rem' }}>
          {notice}
        </div>
      )}

      {/* Sub-navigation */}
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
        {[
          { id: 'overview', label: 'Quality Overview', icon: CheckCircle2 },
          { id: 'duplicates', label: `Duplicate Customers (${pendingCandidates.length})`, icon: Users },
          { id: 'conflicts', label: `Information Conflicts (${openConflicts.length})`, icon: AlertTriangle },
          { id: 'issues', label: `Record Issues (${openIssues.length})`, icon: ShieldAlert },
          { id: 'merges', label: `Merge History (${merges.length})`, icon: History },
        ].map(tab => {
          const Icon = tab.icon;
          const active = subTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setSubTab(tab.id as QualitySubTab)}
              className={`btn btn-sm ${active ? 'btn-primary' : 'btn-secondary'}`}
            >
              <Icon size={14} /> {tab.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
          Loading record quality summary...
        </div>
      ) : (
        <>
          {/* A. OVERVIEW */}
          {subTab === 'overview' && overview && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.9rem' }}>
                {[
                  { label: 'Records Assessed', value: overview.totalRecordsAssessed, sub: `Average score ${overview.averageQualityScore}%` },
                  { label: 'Potential Duplicates', value: overview.potentialDuplicates, sub: `${overview.mergedDuplicates} merged` },
                  { label: 'Information Conflicts', value: overview.conflictingInformation, sub: `${overview.resolvedConflicts} resolved` },
                  { label: 'Incomplete / Invalid', value: overview.invalidOrSuspiciousRecords, sub: `${overview.highSeverityIssues} high priority` },
                  { label: 'Pending Reviews', value: overview.pendingReviews, sub: 'Awaiting team review' },
                ].map(kpi => (
                  <div key={kpi.label} className="card" style={{ padding: '1.1rem 1.25rem' }}>
                    <div style={{ fontSize: '0.78rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                      {kpi.label}
                    </div>
                    <div style={{ fontSize: '1.85rem', fontWeight: 700, color: '#f8fafc', marginTop: '0.3rem' }}>
                      {kpi.value}
                    </div>
                    <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '0.2rem' }}>{kpi.sub}</div>
                  </div>
                ))}
              </div>

              {/* Regional Standardization Preferences */}
              <form className="card" style={{ padding: '1.25rem 1.5rem' }} onSubmit={handleSaveRules}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.9rem' }}>
                  <Settings2 size={16} color="#38bdf8" />
                  <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 600, color: '#f8fafc' }}>
                    Regional Formatting Preferences
                  </h3>
                </div>
                <p style={{ margin: '0 0 1rem', fontSize: '0.84rem', color: '#94a3b8' }}>
                  Configure how phone numbers, dates, and currency amounts are standardized for your company without overwriting your original uploaded values.
                </p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.85rem' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Country Code
                    <input className="input" value={countryCode} onChange={e => setCountryCode(e.target.value.toUpperCase())} placeholder="IN, US, GB, AE" />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Default Dial Code
                    <input className="input" value={dialCode} onChange={e => setDialCode(e.target.value)} placeholder="+91" />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Default Currency
                    <input className="input" value={currency} onChange={e => setCurrency(e.target.value.toUpperCase())} placeholder="INR, USD" />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Date Order
                    <select className="input" value={dateFormat} onChange={e => setDateFormat(e.target.value as 'DMY' | 'MDY' | 'YMD')}>
                      <option value="DMY">DD/MM/YYYY</option>
                      <option value="MDY">MM/DD/YYYY</option>
                      <option value="YMD">YYYY-MM-DD</option>
                    </select>
                  </label>
                </div>
                <div style={{ marginTop: '1rem' }}>
                  <button className="btn btn-primary btn-sm" type="submit" disabled={busyId === 'rules'}>
                    {busyId === 'rules' ? 'Saving...' : 'Save Preferences'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* B. DUPLICATE CUSTOMERS */}
          {subTab === 'duplicates' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {candidates.length === 0 ? (
                <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                  No duplicate customer suggestions found yet. Click <strong>Run Quality Check</strong> after importing or adding customers.
                </div>
              ) : (
                candidates.map(cand => {
                  const tier = TIER_LABEL[cand.match_tier] || TIER_LABEL.UNCERTAIN;
                  const left = cand.leftCustomer;
                  const right = cand.rightCustomer;
                  const canMerge = left && right && cand.status !== 'MERGED' && cand.status !== 'REJECTED';
                  return (
                    <div key={cand.id} className="card" style={{ padding: '1.25rem 1.4rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                          <span style={{ padding: '0.2rem 0.6rem', borderRadius: 999, fontSize: '0.76rem', fontWeight: 600, color: tier.color, background: tier.bg }}>
                            {tier.label} · Score {cand.confidence_score}/100
                          </span>
                          <span style={{ fontSize: '0.78rem', color: '#94a3b8', textTransform: 'uppercase' }}>
                            Status: {String(cand.status).replace('_', ' ')}
                          </span>
                        </div>
                        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                          {canMerge && (
                            <>
                              <button className="btn btn-primary btn-sm" onClick={() => openMergeModal(cand)} disabled={busyId === cand.id}>
                                <GitMerge size={14} /> Review &amp; Merge
                              </button>
                              <button className="btn btn-secondary btn-sm" onClick={() => handleCandidateDecision(cand.id, 'DEFERRED')} disabled={busyId === cand.id}>
                                Defer
                              </button>
                              <button className="btn btn-secondary btn-sm" onClick={() => handleCandidateDecision(cand.id, 'REJECTED')} disabled={busyId === cand.id}>
                                <XCircle size={14} /> Not a Duplicate
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      <p style={{ margin: 0, fontSize: '0.86rem', color: '#cbd5e1' }}>{cand.explanation}</p>

                      {/* Side-by-side comparison */}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.85rem' }}>
                        {[
                          { title: 'Customer Profile A', data: left },
                          { title: 'Customer Profile B', data: right },
                        ].map(side => (
                          <div key={side.title} style={{ padding: '0.9rem', borderRadius: 10, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.16)' }}>
                            <div style={{ fontSize: '0.74rem', color: '#94a3b8', textTransform: 'uppercase', marginBottom: '0.35rem' }}>{side.title}</div>
                            {side.data ? (
                              <>
                                <div style={{ fontWeight: 600, fontSize: '0.96rem', color: '#f8fafc' }}>{side.data.customer_name}</div>
                                <div style={{ fontSize: '0.82rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                                  {side.data.city || 'No city'} · Status: {side.data.customer_status}
                                </div>
                                <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: '0.5rem' }}>
                                  <strong>Contacts:</strong>{' '}
                                  {(side.data.contacts || []).length > 0
                                    ? side.data.contacts.map((ct: any) => ct.normalized_value || ct.raw_value).join(', ')
                                    : 'None'}
                                </div>
                                <div style={{ fontSize: '0.8rem', color: '#cbd5e1', marginTop: '0.25rem' }}>
                                  <strong>Purchases:</strong> {(side.data.purchases || []).length} record(s)
                                </div>
                              </>
                            ) : (
                              <div style={{ fontSize: '0.82rem', color: '#64748b' }}>Profile unavailable</div>
                            )}
                          </div>
                        ))}
                      </div>

                      {/* Matching & Conflicting evidence */}
                      {(cand.conflicting_signals || []).length > 0 && (
                        <div style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.28)', fontSize: '0.82rem', color: '#fde68a' }}>
                          <strong>Differences to verify:</strong>{' '}
                          {cand.conflicting_signals.map((cs: any, idx: number) => (
                            <span key={idx}>
                              {idx > 0 ? ' · ' : ''}
                              {cs.detail}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* C. INFORMATION CONFLICTS */}
          {subTab === 'conflicts' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              {conflicts.length === 0 ? (
                <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                  No conflicting customer details detected.
                </div>
              ) : (
                conflicts.map(cf => (
                  <div key={cf.id} className="card" style={{ padding: '1.1rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div style={{ fontWeight: 600, color: '#f8fafc', fontSize: '0.92rem' }}>
                        Field: <span style={{ color: '#fbbf24' }}>{cf.field_name.replace('_', ' ')}</span>
                        {' · '}
                        {cf.left_customer_name || cf.entity_id} vs {cf.right_customer_name || cf.related_entity_id}
                      </div>
                      <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>{cf.status}</span>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem', fontSize: '0.84rem' }}>
                      <div style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)' }}>
                        <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Record A ({cf.left_source_ref || 'manual'})</div>
                        <div style={{ color: '#f8fafc', marginTop: '0.2rem' }}>{cf.left_raw_value || '—'}</div>
                        {cf.left_normalized_value && cf.left_normalized_value !== cf.left_raw_value && (
                          <div style={{ fontSize: '0.76rem', color: '#64748b' }}>Standardized: {cf.left_normalized_value}</div>
                        )}
                      </div>
                      <div style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)' }}>
                        <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>Record B ({cf.right_source_ref || 'manual'})</div>
                        <div style={{ color: '#f8fafc', marginTop: '0.2rem' }}>{cf.right_raw_value || '—'}</div>
                        {cf.right_normalized_value && cf.right_normalized_value !== cf.right_raw_value && (
                          <div style={{ fontSize: '0.76rem', color: '#64748b' }}>Standardized: {cf.right_normalized_value}</div>
                        )}
                      </div>
                    </div>
                    {cf.status === 'OPEN' ? (
                      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <button className="btn btn-primary btn-sm" onClick={() => handleResolveConflict(cf.id, 'RESOLVED_LEFT')} disabled={busyId === cf.id}>
                          Keep Record A
                        </button>
                        <button className="btn btn-primary btn-sm" onClick={() => handleResolveConflict(cf.id, 'RESOLVED_RIGHT')} disabled={busyId === cf.id}>
                          Keep Record B
                        </button>
                        <button className="btn btn-secondary btn-sm" onClick={() => handleResolveConflict(cf.id, 'DISMISSED')} disabled={busyId === cf.id}>
                          Dismiss
                        </button>
                      </div>
                    ) : (
                      <div style={{ fontSize: '0.82rem', color: '#6ee7b7' }}>
                        Decision: {cf.status.replace('_', ' ')} {cf.chosen_value ? `("${cf.chosen_value}")` : ''}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {/* D. RECORD ISSUES */}
          {subTab === 'issues' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {issues.length === 0 ? (
                <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                  No missing, invalid, or suspicious record issues found.
                </div>
              ) : (
                issues.map(iss => {
                  const sev = SEVERITY_STYLE[iss.severity] || SEVERITY_STYLE.MEDIUM;
                  return (
                    <div key={iss.id} className="card" style={{ padding: '1rem 1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <span style={{ padding: '0.15rem 0.55rem', borderRadius: 999, fontSize: '0.72rem', fontWeight: 600, color: sev.color, background: sev.bg }}>
                            {iss.severity} · {iss.issue_type}
                          </span>
                          <strong style={{ color: '#f8fafc', fontSize: '0.9rem' }}>{iss.customer_name || iss.entity_id}</strong>
                          <span style={{ fontSize: '0.8rem', color: '#94a3b8' }}>({iss.field_name})</span>
                        </div>
                        <div style={{ fontSize: '0.84rem', color: '#cbd5e1', marginTop: '0.3rem' }}>{iss.explanation}</div>
                        {iss.raw_value && (
                          <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '0.15rem' }}>
                            Original value: <code>{iss.raw_value}</code>
                            {iss.normalized_value ? ` → Standardized: ${iss.normalized_value}` : ''}
                          </div>
                        )}
                      </div>
                      {iss.status === 'OPEN' ? (
                        <div style={{ display: 'flex', gap: '0.45rem' }}>
                          <button className="btn btn-primary btn-sm" onClick={() => handleUpdateIssue(iss.id, 'RESOLVED')} disabled={busyId === iss.id}>
                            Mark Resolved
                          </button>
                          <button className="btn btn-secondary btn-sm" onClick={() => handleUpdateIssue(iss.id, 'DISMISSED')} disabled={busyId === iss.id}>
                            Dismiss
                          </button>
                        </div>
                      ) : (
                        <span style={{ fontSize: '0.78rem', color: '#6ee7b7' }}>{iss.status}</span>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* E. MERGE HISTORY & RECOVERY */}
          {subTab === 'merges' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {merges.length === 0 ? (
                <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                  No customer merges have been executed yet.
                </div>
              ) : (
                merges.map(m => (
                  <div key={m.id} className="card" style={{ padding: '1rem 1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                    <div>
                      <div style={{ fontWeight: 600, color: '#f8fafc', fontSize: '0.92rem' }}>
                        {m.merged_customer_name || m.merged_customer_id} → {m.surviving_customer_name || m.surviving_customer_id}
                      </div>
                      <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                        Preserved {m.reassigned_contacts_count} contact(s), {m.reassigned_purchases_count} purchase(s), and {m.reassigned_provenance_count} history record(s) · Status: <strong>{m.status}</strong>
                      </div>
                    </div>
                    {m.status === 'COMPLETED' ? (
                      <button className="btn btn-secondary btn-sm" onClick={() => handleRemediateMerge(m.id)} disabled={busyId === m.id}>
                        <RotateCcw size={14} /> Restore Merge
                      </button>
                    ) : (
                      <span style={{ fontSize: '0.78rem', color: '#fbbf24' }}>Restored</span>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </>
      )}

      {/* Merge Confirmation Modal */}
      {mergeTarget && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(2,6,23,0.78)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 100,
            padding: '1rem',
          }}
        >
          <form className="card" onSubmit={handleConfirmMerge} style={{ width: '100%', maxWidth: 560, padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <h3 style={{ margin: 0, fontSize: '1.1rem', color: '#f8fafc' }}>Confirm Customer Profile Merge</h3>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#94a3b8' }}>
              Choose which profile remains primary. All phone numbers, emails, purchases, and record history from the other profile will be preserved and can be restored from Merge History if needed.
            </p>
            <div style={{ display: 'flex', gap: '0.65rem' }}>
              <button
                type="button"
                className={`btn btn-sm ${mergeTarget.survivingSide === 'left' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() =>
                  setMergeTarget({
                    ...mergeTarget,
                    survivingSide: 'left',
                    preferredName: mergeTarget.candidate.leftCustomer.customer_name || '',
                    preferredCity: mergeTarget.candidate.leftCustomer.city || mergeTarget.candidate.rightCustomer.city || '',
                  })
                }
              >
                Keep Profile A ({mergeTarget.candidate.leftCustomer.customer_name})
              </button>
              <button
                type="button"
                className={`btn btn-sm ${mergeTarget.survivingSide === 'right' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() =>
                  setMergeTarget({
                    ...mergeTarget,
                    survivingSide: 'right',
                    preferredName: mergeTarget.candidate.rightCustomer.customer_name || '',
                    preferredCity: mergeTarget.candidate.rightCustomer.city || mergeTarget.candidate.leftCustomer.city || '',
                  })
                }
              >
                Keep Profile B ({mergeTarget.candidate.rightCustomer.customer_name})
              </button>
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
              Final Customer Name
              <input
                className="input"
                value={mergeTarget.preferredName}
                onChange={e => setMergeTarget({ ...mergeTarget, preferredName: e.target.value })}
                required
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
              City
              <input
                className="input"
                value={mergeTarget.preferredCity}
                onChange={e => setMergeTarget({ ...mergeTarget, preferredCity: e.target.value })}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
              Reviewer Note (optional)
              <input
                className="input"
                value={mergeTarget.notes}
                onChange={e => setMergeTarget({ ...mergeTarget, notes: e.target.value })}
                placeholder="Reason for merging these records"
              />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '0.25rem' }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMergeTarget(null)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busyId === mergeTarget.candidate.id}>
                <GitMerge size={14} /> {busyId === mergeTarget.candidate.id ? 'Merging...' : 'Confirm Merge'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
