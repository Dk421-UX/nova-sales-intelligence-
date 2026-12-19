import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Columns3,
  History,
  Info,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { api } from '../../services/api.ts';

interface RealEstateMatchingPanelProps {
  projectSummaries: Array<{ projectId: string; name: string; city?: string }>;
  inventoryLabel?: string;
  initialCustomerId?: string | null;
  onInitialCustomerConsumed?: () => void;
  onAskAi?: (
    prompt: string,
    context?: { customerId?: string | null; projectId?: string | null; propertyIds?: string[]; contextLabel?: string | null }
  ) => void;
}

const FRESHNESS_BADGE: Record<string, { color: string; bg: string; label: string }> = {
  FRESH: { color: '#34d399', bg: 'rgba(16,185,129,0.14)', label: 'Fresh' },
  AGING: { color: '#fbbf24', bg: 'rgba(251,191,36,0.14)', label: 'Aging' },
  STALE: { color: '#f87171', bg: 'rgba(248,113,113,0.14)', label: 'Stale' },
  UNKNOWN: { color: '#94a3b8', bg: 'rgba(148,163,184,0.16)', label: 'Freshness Unknown' },
};

export const RealEstateMatchingPanel: React.FC<RealEstateMatchingPanelProps> = ({
  projectSummaries,
  inventoryLabel = 'Property',
  initialCustomerId = null,
  onInitialCustomerConsumed,
  onAskAi,
}) => {
  const [customers, setCustomers] = useState<any[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState(initialCustomerId || '');
  const [customerPrefs, setCustomerPrefs] = useState<any | null>(null);
  const [projectScopeId, setProjectScopeId] = useState('');
  const [maxBudgetHard, setMaxBudgetHard] = useState('');
  const [minAreaSqftHard, setMinAreaSqftHard] = useState('');
  const [preferredFacing, setPreferredFacing] = useState('');
  const [excludeStale, setExcludeStale] = useState(false);

  const [loadingInit, setLoadingInit] = useState(true);
  const [running, setRunning] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [config, setConfig] = useState<any | null>(null);
  const [matchOutput, setMatchOutput] = useState<any | null>(null);
  const [historyRuns, setHistoryRuns] = useState<any[]>([]);
  const [showExcluded, setShowExcluded] = useState(false);

  const [selectedCompareIds, setSelectedCompareIds] = useState<string[]>([]);
  const [comparison, setComparison] = useState<any | null>(null);

  // Phase 3: Universal Matching Engine + Inline Preferences + Feedback/Outcome tracking
  const [universalResult, setUniversalResult] = useState<any | null>(null);
  const [editingPrefs, setEditingPrefs] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [prefBudgetMin, setPrefBudgetMin] = useState('');
  const [prefBudgetMax, setPrefBudgetMax] = useState('');
  const [prefAreaMin, setPrefAreaMin] = useState('');
  const [prefAreaMax, setPrefAreaMax] = useState('');
  const [prefCities, setPrefCities] = useState('');
  const [prefFacing, setPrefFacing] = useState('');
  const [feedbackDraft, setFeedbackDraft] = useState<Record<string, { status: string; notes: string }>>({});
  const [savingFeedbackId, setSavingFeedbackId] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);

  const loadInitial = async () => {
    setLoadingInit(true);
    setError(null);
    try {
      const [custRes, cfgRes, histRes] = await Promise.all([
        api.listCustomers(),
        api.getMatchingConfig(),
        api.listMatchingHistory({ limit: 15 }),
      ]);
      const list = custRes.customers || [];
      setCustomers(list);
      if (list.length > 0 && !selectedCustomerId) {
        setSelectedCustomerId(list[0].id);
      }
      setConfig(cfgRes.config || null);
      setHistoryRuns(histRes.runs || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load matching workspace.');
    } finally {
      setLoadingInit(false);
    }
  };

  useEffect(() => {
    loadInitial();
  }, []);

  useEffect(() => {
    if (initialCustomerId) {
      setSelectedCustomerId(initialCustomerId);
      onInitialCustomerConsumed?.();
    }
  }, [initialCustomerId]);

  useEffect(() => {
    if (!selectedCustomerId) {
      setCustomerPrefs(null);
      return;
    }
    let active = true;
    api
      .getCustomer360(selectedCustomerId)
      .then(profile => {
        if (!active) return;
        const p = profile?.preferences || null;
        setCustomerPrefs(p);
        setPrefBudgetMin(p?.budget_min != null ? String(p.budget_min) : '');
        setPrefBudgetMax(p?.budget_max != null ? String(p.budget_max) : '');
        setPrefAreaMin(p?.preferred_area_min_sqft != null ? String(p.preferred_area_min_sqft) : '');
        setPrefAreaMax(p?.preferred_area_max_sqft != null ? String(p.preferred_area_max_sqft) : '');
        setPrefCities(Array.isArray(p?.preferred_cities) ? p.preferred_cities.join(', ') : '');
        setPrefFacing(p?.preferred_facing || '');
      })
      .catch(() => {
        if (active) setCustomerPrefs(null);
      });
    return () => {
      active = false;
    };
  }, [selectedCustomerId]);

  const handleRunMatching = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomerId) {
      setError('Select a customer first to run deterministic property matching.');
      return;
    }
    setRunning(true);
    setError(null);
    setComparison(null);
    setSelectedCompareIds([]);
    try {
      const [res, univRes] = await Promise.all([
        api.runPropertyMatching({
          customerId: selectedCustomerId,
          projectScopeId: projectScopeId || null,
          saveHistory: true,
          overrides: {
            maxBudgetHard: maxBudgetHard.trim() ? Number(maxBudgetHard) : null,
            minAreaSqftHard: minAreaSqftHard.trim() ? Number(minAreaSqftHard) : null,
            preferredFacing: preferredFacing.trim() || null,
            excludeStaleInventory: excludeStale,
          },
        }),
        api
          .runUniversalMatching({
            customerId: selectedCustomerId,
            industry: 'real_estate',
            parentGroupId: projectScopeId || null,
            overrides: {
              maxBudgetHard: maxBudgetHard.trim() ? Number(maxBudgetHard) : null,
              minUnitSizeHard: minAreaSqftHard.trim() ? Number(minAreaSqftHard) : null,
              preferredAttributes: preferredFacing.trim() ? { facing: preferredFacing.trim() } : undefined,
              excludeStaleInventory: excludeStale,
            },
          })
          .catch(() => ({ result: null })),
      ]);
      setMatchOutput(res);
      setUniversalResult(univRes?.result || null);
      const histRes = await api.listMatchingHistory({ limit: 15 });
      setHistoryRuns(histRes.runs || []);
    } catch (err: any) {
      setError(err?.message || 'Matching execution failed.');
    } finally {
      setRunning(false);
    }
  };

  const toggleCompareId = (propertyId: string) => {
    setSelectedCompareIds(prev => {
      if (prev.includes(propertyId)) return prev.filter(id => id !== propertyId);
      if (prev.length >= 5) return prev;
      return [...prev, propertyId];
    });
  };

  const handleCompareSelected = async () => {
    if (selectedCompareIds.length < 2) {
      setError('Select between 2 and 5 properties to compare side by side.');
      return;
    }
    setComparing(true);
    setError(null);
    try {
      const res = await api.compareIntelligenceProperties({
        propertyIds: selectedCompareIds,
        customerId: selectedCustomerId || null,
      });
      setComparison(res.comparison);
    } catch (err: any) {
      setError(err?.message || 'Property comparison failed.');
    } finally {
      setComparing(false);
    }
  };

  const handleSaveQuickPreferences = async () => {
    if (!selectedCustomerId) return;
    setSavingPrefs(true);
    setError(null);
    try {
      const cities = prefCities
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      const saved = await api.upsertCustomerPreferences(selectedCustomerId, {
        budgetMin: prefBudgetMin.trim() ? Number(prefBudgetMin) : null,
        budgetMax: prefBudgetMax.trim() ? Number(prefBudgetMax) : null,
        preferredAreaMinSqft: prefAreaMin.trim() ? Number(prefAreaMin) : null,
        preferredAreaMaxSqft: prefAreaMax.trim() ? Number(prefAreaMax) : null,
        preferredCities: cities,
        preferredFacing: prefFacing.trim() || null,
        preferenceSource: 'CRM_MATCHING_PANEL',
      });
      setCustomerPrefs(saved.preferences || null);
      setEditingPrefs(false);
      setFeedbackBanner('Customer preferences updated. Run matching to refresh scores.');
    } catch (err: any) {
      setError(err?.message || 'Failed to save customer preferences.');
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleRecordFeedback = async (rec: any) => {
    if (!selectedCustomerId) return;
    const itemId = rec.catalogItemId || rec.property?.propertyId;
    if (!itemId) return;
    const draft = feedbackDraft[itemId] || { status: 'INTERESTED', notes: '' };
    setSavingFeedbackId(itemId);
    setError(null);
    setFeedbackBanner(null);
    try {
      const res = await api.recordMatchingFeedback({
        customerId: selectedCustomerId,
        catalogItemId: itemId,
        industry: 'real_estate',
        runId: matchOutput?.runId || null,
        feedbackStatus: draft.status as any,
        notes: draft.notes.trim() || null,
        matchScoreSnapshot: rec.matchScore ?? rec.compatibilityScore ?? null,
        confidenceSnapshot: rec.confidence?.score ?? null,
      });
      setUniversalResult((prev: any) =>
        prev
          ? {
              ...prev,
              recommendations: (prev.recommendations || []).map((r: any) =>
                r.catalogItemId === itemId ? { ...r, latestFeedback: res.feedback } : r
              ),
            }
          : prev
      );
      setFeedbackBanner(`Saved customer feedback (${draft.status.replace(/_/g, ' ')}) for ${rec.catalogItem?.title || itemId}.`);
    } catch (err: any) {
      setError(err?.message || 'Failed to record recommendation feedback.');
    } finally {
      setSavingFeedbackId(null);
    }
  };

  const matches: any[] = matchOutput?.result?.matches || [];
  const excluded: any[] = matchOutput?.result?.excluded || [];
  const universalRecById = new Map<string, any>(
    (universalResult?.recommendations || []).map((r: any) => [r.catalogItemId, r])
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      {error && (
        <div
          style={{
            padding: '0.8rem 1rem',
            borderRadius: 8,
            background: 'rgba(239,68,68,0.12)',
            border: '1px solid rgba(239,68,68,0.35)',
            color: '#fca5a5',
            fontSize: '0.85rem',
          }}
        >
          {error}
        </div>
      )}

      {/* Controls Card */}
      <form onSubmit={handleRunMatching} className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <SlidersHorizontal size={16} color="#d4af37" />
            <h3 style={{ margin: 0, fontSize: '1rem', color: '#f8fafc' }}>
              Deterministic Customer-to-{inventoryLabel} Matching
            </h3>
          </div>
          {config && (
            <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
              Config v{config.configVersion} · Weights: Budget {config.weights?.budget}% / Area {config.weights?.area}% / Location {config.weights?.location}% / Facing {config.weights?.facing}%
            </span>
          )}
        </div>

        {loadingInit ? (
          <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>Loading customers and matching configuration...</div>
        ) : customers.length === 0 ? (
          <div
            style={{
              padding: '0.95rem 1rem',
              borderRadius: 8,
              background: 'rgba(56,189,248,0.08)',
              border: '1px solid rgba(56,189,248,0.24)',
              color: '#cbd5e1',
              fontSize: '0.85rem',
              lineHeight: 1.5,
            }}
          >
            <strong style={{ color: '#fff' }}>No customers recorded in this workspace yet.</strong> Add or import customers in Customer Directory and record their preferences to run customer-to-property matching.
          </div>
        ) : (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))', gap: '0.75rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Customer</label>
                <select
                  aria-label="Select Customer for Matching"
                  value={selectedCustomerId}
                  onChange={e => setSelectedCustomerId(e.target.value)}
                  style={{ width: '100%' }}
                >
                  {customers.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.customer_name} {c.city ? `(${c.city})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Project Scope (Optional)</label>
                <select
                  aria-label="Project Scope"
                  value={projectScopeId}
                  onChange={e => setProjectScopeId(e.target.value)}
                  style={{ width: '100%' }}
                >
                  <option value="">All Organization Projects</option>
                  {projectSummaries.map(p => (
                    <option key={p.projectId} value={p.projectId}>
                      {p.name} {p.city ? `(${p.city})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Hard Max Budget (₹)</label>
                <input
                  type="number"
                  min={0}
                  placeholder="e.g. 3000000"
                  value={maxBudgetHard}
                  onChange={e => setMaxBudgetHard(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Hard Min Area (sq.ft.)</label>
                <input
                  type="number"
                  min={0}
                  placeholder="e.g. 1200"
                  value={minAreaSqftHard}
                  onChange={e => setMinAreaSqftHard(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.75rem', color: '#94a3b8', marginBottom: '0.25rem' }}>Preferred Facing</label>
                <select value={preferredFacing} onChange={e => setPreferredFacing(e.target.value)} style={{ width: '100%' }}>
                  <option value="">Use Recorded Preference</option>
                  <option value="EAST">East</option>
                  <option value="NORTH">North</option>
                  <option value="WEST">West</option>
                  <option value="SOUTH">South</option>
                  <option value="NORTH-EAST">North-East</option>
                </select>
              </div>
            </div>

            {/* Recorded Preferences Preview + Inline Editor */}
            {selectedCustomerId && (
              <div
                style={{
                  padding: '0.65rem 0.85rem',
                  borderRadius: 8,
                  background: 'rgba(15,23,42,0.55)',
                  border: '1px solid rgba(148,163,184,0.18)',
                  fontSize: '0.78rem',
                  color: '#cbd5e1',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.6rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.65rem', alignItems: 'center' }}>
                    <strong style={{ color: '#7dd3fc' }}>Recorded Customer Preferences:</strong>
                    {customerPrefs ? (
                      <>
                        <span>Budget Max: {customerPrefs.budget_max != null ? `₹${Number(customerPrefs.budget_max).toLocaleString()}` : 'Unspecified'}</span>
                        <span>Min Area: {customerPrefs.preferred_area_min_sqft != null ? `${Number(customerPrefs.preferred_area_min_sqft).toLocaleString()} sq.ft.` : 'Unspecified'}</span>
                        <span>Facing: {customerPrefs.preferred_facing || 'Unspecified'}</span>
                        <span>Cities: {Array.isArray(customerPrefs.preferred_cities) && customerPrefs.preferred_cities.length > 0 ? customerPrefs.preferred_cities.join(', ') : 'Unspecified'}</span>
                      </>
                    ) : (
                      <span style={{ color: 'var(--text-muted)' }}>No explicit preferences recorded yet — missing fields will not be treated as negative preferences.</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setEditingPrefs(v => !v)}
                  >
                    {editingPrefs ? 'Close Editor' : 'Update Preferences'}
                  </button>
                </div>

                {editingPrefs && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(140px, 100%), 1fr))', gap: '0.55rem', paddingTop: '0.45rem', borderTop: '1px solid rgba(148,163,184,0.15)' }}>
                    <input type="number" placeholder="Min Budget (₹)" value={prefBudgetMin} onChange={e => setPrefBudgetMin(e.target.value)} />
                    <input type="number" placeholder="Max Budget (₹)" value={prefBudgetMax} onChange={e => setPrefBudgetMax(e.target.value)} />
                    <input type="number" placeholder="Min Area (sq.ft)" value={prefAreaMin} onChange={e => setPrefAreaMin(e.target.value)} />
                    <input type="number" placeholder="Max Area (sq.ft)" value={prefAreaMax} onChange={e => setPrefAreaMax(e.target.value)} />
                    <input type="text" placeholder="Cities (comma-separated)" value={prefCities} onChange={e => setPrefCities(e.target.value)} />
                    <select value={prefFacing} onChange={e => setPrefFacing(e.target.value)}>
                      <option value="">Any Facing</option>
                      <option value="EAST">East</option>
                      <option value="NORTH">North</option>
                      <option value="WEST">West</option>
                      <option value="SOUTH">South</option>
                      <option value="NORTH-EAST">North-East</option>
                    </select>
                    <button type="button" className="btn btn-primary btn-sm" disabled={savingPrefs} onClick={handleSaveQuickPreferences}>
                      {savingPrefs ? 'Saving...' : 'Save Preferences'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {feedbackBanner && (
              <div style={{ padding: '0.55rem 0.85rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.32)', color: '#6ee7b7', fontSize: '0.8rem' }}>
                {feedbackBanner}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.82rem', color: '#cbd5e1', cursor: 'pointer' }}>
                <input type="checkbox" checked={excludeStale} onChange={e => setExcludeStale(e.target.checked)} />
                Exclude stale / unverified inventory freshness
              </label>

              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                {selectedCompareIds.length >= 2 && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handleCompareSelected} disabled={comparing}>
                    <Columns3 size={14} /> {comparing ? 'Comparing...' : `Compare Selected (${selectedCompareIds.length})`}
                  </button>
                )}
                <button type="submit" className="btn btn-primary btn-sm" disabled={running}>
                  <Sparkles size={14} /> {running ? 'Running Match...' : 'Run Deterministic Match'}
                </button>
              </div>
            </div>
          </>
        )}
      </form>

      {/* Results */}
      {matchOutput && (
        <div className="card" style={{ padding: '1.15rem 1.3rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem', color: '#f8fafc' }}>
                Ranked Matches for {matchOutput.customerName} ({matches.length} Eligible · {excluded.length} Excluded)
              </h3>
              <p style={{ margin: '0.25rem 0 0', fontSize: '0.78rem', color: '#94a3b8' }}>
                <Info size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                {matchOutput.result.rankingDisclaimer}
              </p>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              {onAskAi && matches.length > 0 && (
                <>
                  <button
                    type="button"
                    className="btn btn-outline-gold btn-sm"
                    onClick={() =>
                      onAskAi('Why is the first property ranked higher for this customer?', {
                        customerId: selectedCustomerId || null,
                        projectId: projectScopeId || matches[0]?.property?.projectId || null,
                        propertyIds: matches.slice(0, 5).map((m: any) => m.property.propertyId),
                        contextLabel: `Matching Results: ${matchOutput.customerName}`,
                      })
                    }
                  >
                    <Sparkles size={13} /> Ask AI: Why #1 Ranked Higher?
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      onAskAi('What information is missing from this property match?', {
                        customerId: selectedCustomerId || null,
                        projectId: projectScopeId || matches[0]?.property?.projectId || null,
                        propertyIds: matches.slice(0, 5).map((m: any) => m.property.propertyId),
                        contextLabel: `Matching Results: ${matchOutput.customerName}`,
                      })
                    }
                  >
                    Ask AI: What&apos;s Missing?
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowExcluded(v => !v)}
              >
                {showExcluded ? 'Hide Excluded' : `View Excluded (${excluded.length})`}
              </button>
            </div>
          </div>

          {universalResult?.lifecycleContext && (
            <div
              style={{
                padding: '0.65rem 0.9rem',
                borderRadius: 8,
                background: 'rgba(56,189,248,0.08)',
                border: '1px solid rgba(56,189,248,0.22)',
                fontSize: '0.8rem',
                color: '#cbd5e1',
                display: 'flex',
                flexWrap: 'wrap',
                gap: '0.75rem',
                alignItems: 'center',
              }}
            >
              <strong style={{ color: '#7dd3fc' }}>Lifecycle Context:</strong>
              <span>Stage: <strong>{universalResult.lifecycleContext.lifecycleClass}</strong></span>
              <span>Cohort: <strong>{universalResult.lifecycleContext.historicalCohort}</strong></span>
              <span>Follow-up Worthwhile: <strong style={{ color: universalResult.lifecycleContext.followUpWorthwhile ? '#34d399' : '#fca5a5' }}>{universalResult.lifecycleContext.followUpWorthwhile ? 'Yes' : 'Hold'}</strong></span>
              <span style={{ color: '#94a3b8' }}>{universalResult.lifecycleContext.followUpRationale}</span>
            </div>
          )}

          {matches.length === 0 ? (
            <div style={{ padding: '1rem', borderRadius: 8, background: 'rgba(251,191,36,0.1)', color: '#fde68a', fontSize: '0.85rem' }}>
              No confirmed available properties passed all hard constraints for this customer. Inspect the Excluded list for exact reasons.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {matches.slice(0, 15).map((m: any) => {
                const prop = m.property;
                const fresh = FRESHNESS_BADGE[prop.freshness?.tier] || FRESHNESS_BADGE.UNKNOWN;
                const checked = selectedCompareIds.includes(prop.propertyId);
                const uRec = universalRecById.get(prop.propertyId);
                const confTier = uRec?.confidence?.tier as string | undefined;
                const confColor = confTier === 'HIGH' ? '#34d399' : confTier === 'MEDIUM' ? '#fbbf24' : '#94a3b8';
                const draft = feedbackDraft[prop.propertyId] || { status: uRec?.latestFeedback?.feedbackStatus || 'INTERESTED', notes: '' };
                return (
                  <div
                    key={prop.propertyId}
                    style={{
                      padding: '0.95rem 1rem',
                      borderRadius: 10,
                      background: 'rgba(15,23,42,0.55)',
                      border: `1px solid ${checked ? 'rgba(212,175,55,0.65)' : 'rgba(148,163,184,0.18)'}`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.55rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                        <input
                          type="checkbox"
                          aria-label={`Compare ${prop.propertyNumber}`}
                          checked={checked}
                          onChange={() => toggleCompareId(prop.propertyId)}
                        />
                        <span style={{ fontWeight: 700, color: '#d4af37', fontSize: '0.88rem' }}>#{m.rank}</span>
                        <strong style={{ color: '#fff', fontSize: '0.92rem' }}>
                          {prop.projectName} — Unit {prop.propertyNumber}
                        </strong>
                        <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: 999, color: '#34d399', background: 'rgba(16,185,129,0.14)', fontWeight: 600 }}>
                          {prop.availabilityStatus}
                        </span>
                        <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: 999, color: fresh.color, background: fresh.bg, fontWeight: 600 }}>
                          {fresh.label}
                        </span>
                        {uRec?.confidence && (
                          <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: 999, color: confColor, background: 'rgba(148,163,184,0.14)', fontWeight: 600 }}>
                            Confidence: {uRec.confidence.tier} ({uRec.confidence.score}%)
                          </span>
                        )}
                        {uRec?.latestFeedback && (
                          <span style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: 999, color: '#a5b4fc', background: 'rgba(99,102,241,0.18)', fontWeight: 600 }}>
                            Outcome: {uRec.latestFeedback.feedbackStatus.replace(/_/g, ' ')} ({uRec.latestFeedback.outcomeStatus})
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#f8fafc' }}>
                        Match Score: {uRec ? uRec.matchScore : m.compatibilityScore}/100
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.9rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                      <span>Price: {prop.price !== null ? `₹${Number(prop.price).toLocaleString()}` : 'Missing'}</span>
                      <span>Area: {prop.areaSqft !== null ? `${Number(prop.areaSqft).toLocaleString()} sq.ft.` : 'Missing'}</span>
                      {prop.pricePerSqft !== null && <span>Rate: ₹{Number(prop.pricePerSqft).toLocaleString()}/sq.ft.</span>}
                      <span>Facing: {prop.facing || 'Missing'}</span>
                      <span>Location: {prop.projectCity || prop.projectLocation || 'Unspecified'}</span>
                    </div>

                    <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>{m.explanation}</div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
                      {(m.matchedPreferences || []).map((mp: string) => (
                        <span key={mp} style={{ fontSize: '0.72rem', padding: '0.15rem 0.48rem', borderRadius: 6, background: 'rgba(16,185,129,0.12)', color: '#6ee7b7' }}>
                          <CheckCircle2 size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                          {mp}
                        </span>
                      ))}
                      {(m.unmatchedPreferences || []).map((up: string) => (
                        <span key={up} style={{ fontSize: '0.72rem', padding: '0.15rem 0.48rem', borderRadius: 6, background: 'rgba(248,113,113,0.12)', color: '#fca5a5' }}>
                          {up}
                        </span>
                      ))}
                      {(m.missingInformation || []).slice(0, 3).map((mi: string) => (
                        <span key={mi} style={{ fontSize: '0.72rem', padding: '0.15rem 0.48rem', borderRadius: 6, background: 'rgba(251,191,36,0.12)', color: '#fde68a' }}>
                          <AlertTriangle size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                          {mi}
                        </span>
                      ))}
                    </div>

                    {uRec?.suggestedNextAction && (
                      <div style={{ fontSize: '0.78rem', color: '#7dd3fc' }}>
                        <strong>Suggested Next Action:</strong> {uRec.suggestedNextAction}
                      </div>
                    )}

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center', paddingTop: '0.45rem', borderTop: '1px solid rgba(148,163,184,0.14)' }}>
                      <select
                        aria-label={`Feedback for ${prop.propertyNumber}`}
                        value={draft.status}
                        onChange={e =>
                          setFeedbackDraft(prev => ({
                            ...prev,
                            [prop.propertyId]: { ...draft, status: e.target.value },
                          }))
                        }
                        style={{ fontSize: '0.76rem', padding: '0.25rem 0.45rem' }}
                      >
                        <option value="INTERESTED">Interested</option>
                        <option value="SHORTLISTED">Shortlisted</option>
                        <option value="SITE_VISIT_SCHEDULED">Site Visit Scheduled</option>
                        <option value="NOT_INTERESTED">Not Interested</option>
                        <option value="REJECTED_PRICE">Mismatch: Price</option>
                        <option value="REJECTED_LOCATION">Mismatch: Location</option>
                        <option value="REJECTED_SIZE">Mismatch: Size</option>
                        <option value="CONVERTED">Converted / Won</option>
                      </select>
                      <input
                        type="text"
                        placeholder="Customer feedback or mismatch note (optional)"
                        value={draft.notes}
                        onChange={e =>
                          setFeedbackDraft(prev => ({
                            ...prev,
                            [prop.propertyId]: { ...draft, notes: e.target.value },
                          }))
                        }
                        style={{ flex: '1 1 180px', fontSize: '0.76rem', padding: '0.25rem 0.5rem' }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={savingFeedbackId === prop.propertyId}
                        onClick={() => handleRecordFeedback(uRec || m)}
                      >
                        {savingFeedbackId === prop.propertyId ? 'Saving...' : 'Record Feedback'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Excluded properties */}
          {showExcluded && excluded.length > 0 && (
            <div style={{ borderTop: '1px solid rgba(148,163,184,0.2)', paddingTop: '0.85rem' }}>
              <h4 style={{ margin: '0 0 0.55rem', fontSize: '0.88rem', color: '#fca5a5' }}>
                Excluded Properties ({excluded.length})
              </h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', maxHeight: 240, overflowY: 'auto' }}>
                {excluded.slice(0, 30).map((ex: any) => (
                  <div key={ex.propertyId} style={{ fontSize: '0.78rem', color: '#cbd5e1', padding: '0.45rem 0.65rem', borderRadius: 6, background: 'rgba(239,68,68,0.07)' }}>
                    <strong>{ex.projectName} — Unit {ex.propertyNumber}</strong> [{ex.exclusionCategory} · {ex.availabilityStatus}]: {(ex.reasons || []).join('; ')}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Side-by-Side Comparison */}
      {comparison && comparison.items?.length >= 2 && (
        <div className="card" style={{ padding: '1.15rem 1.3rem' }}>
          <h3 style={{ margin: '0 0 0.75rem', fontSize: '1rem', color: '#f8fafc' }}>
            Side-by-Side {inventoryLabel} Comparison ({comparison.comparedCount})
          </h3>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid rgba(148,163,184,0.22)', textAlign: 'left', color: '#94a3b8' }}>
                  <th style={{ padding: '0.5rem' }}>Unit</th>
                  <th style={{ padding: '0.5rem' }}>Status</th>
                  <th style={{ padding: '0.5rem' }}>Price</th>
                  <th style={{ padding: '0.5rem' }}>Area</th>
                  <th style={{ padding: '0.5rem' }}>Rate / sq.ft.</th>
                  <th style={{ padding: '0.5rem' }}>Facing</th>
                  <th style={{ padding: '0.5rem' }}>Freshness</th>
                  <th style={{ padding: '0.5rem' }}>Match Score</th>
                </tr>
              </thead>
              <tbody>
                {comparison.items.map((it: any) => (
                  <tr key={it.propertyId} style={{ borderBottom: '1px solid rgba(148,163,184,0.12)', color: '#e2e8f0' }}>
                    <td style={{ padding: '0.55rem', fontWeight: 600 }}>{it.projectName} — {it.propertyNumber}</td>
                    <td style={{ padding: '0.55rem' }}>{it.availabilityStatus}</td>
                    <td style={{ padding: '0.55rem' }}>{it.price !== null ? `₹${Number(it.price).toLocaleString()}` : 'Missing'}</td>
                    <td style={{ padding: '0.55rem' }}>{it.areaSqft !== null ? `${Number(it.areaSqft).toLocaleString()} sq.ft.` : 'Missing'}</td>
                    <td style={{ padding: '0.55rem' }}>{it.pricePerSqft !== null ? `₹${Number(it.pricePerSqft).toLocaleString()}` : '—'}</td>
                    <td style={{ padding: '0.55rem' }}>{it.facing || 'Missing'}</td>
                    <td style={{ padding: '0.55rem' }}>{it.freshness?.tier || 'UNKNOWN'}</td>
                    <td style={{ padding: '0.55rem', fontWeight: 700, color: '#d4af37' }}>
                      {it.customerMatchScore !== null ? `${it.customerMatchScore}/100` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Reproducible Matching History */}
      <div className="card" style={{ padding: '1.15rem 1.3rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.65rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <History size={15} color="#94a3b8" />
            <h3 style={{ margin: 0, fontSize: '0.95rem', color: '#f8fafc' }}>
              Reproducible Matching History ({historyRuns.length})
            </h3>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadInitial}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
        {historyRuns.length === 0 ? (
          <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No saved matching runs yet.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
            {historyRuns.slice(0, 10).map((r: any) => (
              <div
                key={r.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.5rem',
                  padding: '0.55rem 0.75rem',
                  borderRadius: 8,
                  background: 'rgba(15,23,42,0.45)',
                  fontSize: '0.79rem',
                  color: '#cbd5e1',
                }}
              >
                <span>
                  <strong style={{ color: '#fff' }}>{r.id}</strong> · {r.algorithm_version} (cfg v{r.config_version}) · Matched {r.matched_count} / Excluded {r.excluded_count}
                </span>
                <span style={{ color: '#94a3b8' }}>{new Date(r.created_at).toLocaleString()}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
