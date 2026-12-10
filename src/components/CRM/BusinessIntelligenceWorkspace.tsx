import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Building2,
  CheckCircle2,
  Compass,
  History,
  Layers,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { RealEstateMatchingPanel } from './RealEstateMatchingPanel.tsx';

type BiSubTab = 'dashboard' | 'inventory_overview' | 'projects' | 'explorer' | 'matching' | 'opportunities';

const PRIO_STYLE: Record<string, { color: string; bg: string }> = {
  HIGH: { color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  MEDIUM: { color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  LOW: { color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
};

const COMP_STYLE: Record<string, { color: string; bg: string; label: string }> = {
  VERIFIED: { color: '#34d399', bg: 'rgba(16,185,129,0.14)', label: 'Verified' },
  INCOMPLETE: { color: '#fbbf24', bg: 'rgba(251,191,36,0.14)', label: 'Incomplete' },
  CONFLICT: { color: '#f87171', bg: 'rgba(248,113,113,0.14)', label: 'Conflict' },
  OUTDATED: { color: '#94a3b8', bg: 'rgba(148,163,184,0.14)', label: 'Needs Review' },
};

export const BusinessIntelligenceWorkspace: React.FC = () => {
  const [subTab, setSubTab] = useState<BiSubTab>('dashboard');
  const [loading, setLoading] = useState(true);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [overview, setOverview] = useState<any | null>(null);
  const [opportunities, setOpportunities] = useState<any[]>([]);
  const [inventoryItems, setInventoryItems] = useState<any[]>([]);
  const [inventoryTotal, setInventoryTotal] = useState(0);

  // Filters
  const [searchQ, setSearchQ] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [compFilter, setCompFilter] = useState('');

  // Detail drawer + status update
  const [selectedDetail, setSelectedDetail] = useState<any | null>(null);
  const [nextStatus, setNextStatus] = useState('AVAILABLE');
  const [nextPrice, setNextPrice] = useState('');
  const [changeReason, setChangeReason] = useState('');

  // Industry labels form
  const [projectLabel, setProjectLabel] = useState('Project');
  const [inventoryLabel, setInventoryLabel] = useState('Property');
  const [unitLabel, setUnitLabel] = useState('Unit');

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [ovRes, oppRes, invRes] = await Promise.all([
        api.getIntelligenceOverview(),
        api.listBusinessOpportunities(),
        api.searchIntelligenceInventory({
          projectId: projectFilter || undefined,
          status: statusFilter || undefined,
          completeness: compFilter || undefined,
          q: searchQ.trim() || undefined,
          limit: 60,
        }),
      ]);
      setOverview(ovRes.overview);
      if (ovRes.overview?.labels) {
        setProjectLabel(ovRes.overview.labels.projectLabel || 'Project');
        setInventoryLabel(ovRes.overview.labels.inventoryLabel || 'Property');
        setUnitLabel(ovRes.overview.labels.unitLabel || 'Unit');
      }
      setOpportunities(oppRes.opportunities || []);
      setInventoryItems(invRes.items || []);
      setInventoryTotal(invRes.total || 0);
    } catch (err: any) {
      setError(err?.message || 'Unable to load business intelligence.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleDiscoverOpportunities = async () => {
    setDiscovering(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.discoverBusinessOpportunities();
      setNotice(
        `Opportunity scan complete: identified ${res.summary.discoveredCount} evidence-supported business opportunity item(s) (${res.summary.highPriorityCount} high priority).`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to run opportunity discovery.');
    } finally {
      setDiscovering(false);
    }
  };

  const handleOpenDetail = async (propertyId: string) => {
    setError(null);
    try {
      const detail = await api.getIntelligenceInventoryDetail(propertyId);
      setSelectedDetail(detail);
      setNextStatus(detail.item.property.status || 'AVAILABLE');
      setNextPrice(detail.item.property.price !== null && detail.item.property.price !== undefined ? String(detail.item.property.price) : '');
      setChangeReason('');
    } catch (err: any) {
      setError(err?.message || 'Unable to load item details.');
    }
  };

  const handleUpdateStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDetail) return;
    setError(null);
    try {
      await api.updateIntelligenceInventoryStatus(selectedDetail.item.property.id, {
        newStatus: nextStatus,
        newPrice: nextPrice.trim() ? Number(nextPrice) : null,
        reason: changeReason.trim() || undefined,
      });
      setNotice('Inventory status and change history recorded.');
      await handleOpenDetail(selectedDetail.item.property.id);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to update inventory status.');
    }
  };

  const handleReviewOpportunity = async (id: string, status: 'REVIEWED' | 'ACTIONED' | 'DISMISSED') => {
    setError(null);
    try {
      await api.reviewBusinessOpportunity(id, { status });
      setNotice(`Opportunity marked ${status.toLowerCase()}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to save opportunity decision.');
    }
  };

  const handleSaveLabels = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.updateIntelligenceLabels({ projectLabel, inventoryLabel, unitLabel });
      setNotice('Business terminology preferences saved.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to save terminology preferences.');
    }
  };

  const invOv = overview?.inventoryOverview;
  const projectSummaries: any[] = overview?.projectSummaries || [];
  const openOpps = opportunities.filter(o => o.status === 'NEW' || o.status === 'REVIEWED');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Header */}
      <div className="card" style={{ padding: '1.25rem 1.4rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700, color: '#f8fafc' }}>
            Business &amp; {inventoryLabel} Intelligence
          </h2>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.86rem', color: '#94a3b8' }}>
            Monitor {projectLabel.toLowerCase()} availability, inspect {inventoryLabel.toLowerCase()} completeness and history, and review evidence-backed business opportunities.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" onClick={loadAll} disabled={loading || discovering}>
            <RefreshCw size={14} /> Refresh
          </button>
          <button className="btn btn-primary btn-sm" onClick={handleDiscoverOpportunities} disabled={discovering}>
            <Sparkles size={14} /> {discovering ? 'Scanning...' : 'Discover Opportunities'}
          </button>
        </div>
      </div>

      {error && <div style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.86rem' }}>{error}</div>}
      {notice && <div style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.86rem' }}>{notice}</div>}

      {/* Sub-navigation */}
      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
        {[
          { id: 'dashboard', label: 'BI Dashboard', icon: BarChart3 },
          { id: 'inventory_overview', label: `${inventoryLabel} Overview`, icon: Layers },
          { id: 'projects', label: `${projectLabel} Intelligence (${projectSummaries.length})`, icon: Building2 },
          { id: 'explorer', label: `${inventoryLabel} Explorer (${inventoryTotal})`, icon: Search },
          { id: 'matching', label: `${inventoryLabel} Matching`, icon: SlidersHorizontal },
          { id: 'opportunities', label: `Opportunity Centre (${openOpps.length})`, icon: Compass },
        ].map(t => {
          const Icon = t.icon;
          return (
            <button key={t.id} className={`btn btn-sm ${subTab === t.id ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab(t.id as BiSubTab)}>
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>Loading business intelligence...</div>
      ) : (
        <>
          {/* A. BI DASHBOARD */}
          {subTab === 'dashboard' && invOv && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.85rem' }}>
                {[
                  { label: `Total ${projectLabel}s`, value: invOv.totalProjects },
                  { label: `Total ${unitLabel}s`, value: invOv.totalInventory },
                  { label: 'Available', value: invOv.availableInventory },
                  { label: 'Booked / Sold', value: invOv.bookedInventory + invOv.soldOrRegisteredInventory },
                  { label: 'Data Gaps / Conflicts', value: overview.dataGapsCount },
                  { label: 'Open Opportunities', value: overview.opportunitiesSummary.totalOpen },
                ].map(kpi => (
                  <div key={kpi.label} className="card" style={{ padding: '1rem 1.15rem' }}>
                    <div style={{ fontSize: '0.74rem', color: '#94a3b8', textTransform: 'uppercase' }}>{kpi.label}</div>
                    <div style={{ fontSize: '1.65rem', fontWeight: 700, color: '#f8fafc', marginTop: '0.25rem' }}>{kpi.value}</div>
                  </div>
                ))}
              </div>

              {/* Emerging Opportunities */}
              <div className="card" style={{ padding: '1.2rem 1.35rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <h3 style={{ margin: 0, fontSize: '1rem', color: '#f8fafc' }}>Top Reviewable Opportunities</h3>
                  <button className="btn btn-secondary btn-sm" onClick={() => setSubTab('opportunities')}>Open Opportunity Centre</button>
                </div>
                {(overview.opportunitiesSummary.topOpportunities || []).length === 0 ? (
                  <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>No open opportunities yet. Click <strong>Discover Opportunities</strong> to evaluate current records.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                    {overview.opportunitiesSummary.topOpportunities.slice(0, 5).map((opp: any) => {
                      const pStyle = PRIO_STYLE[opp.priority] || PRIO_STYLE.MEDIUM;
                      return (
                        <div key={opp.id} style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.16)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                            <span style={{ padding: '0.12rem 0.5rem', borderRadius: 999, fontSize: '0.7rem', fontWeight: 700, color: pStyle.color, background: pStyle.bg }}>{opp.priority}</span>
                            <strong style={{ color: '#f8fafc', fontSize: '0.9rem' }}>{opp.title}</strong>
                          </div>
                          <div style={{ fontSize: '0.82rem', color: '#94a3b8', marginTop: '0.25rem' }}>{opp.explanation}</div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Recent Status Changes */}
              <div className="card" style={{ padding: '1.2rem 1.35rem' }}>
                <h3 style={{ margin: '0 0 0.75rem', fontSize: '1rem', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <History size={16} color="#38bdf8" /> Recent Inventory Changes
                </h3>
                {(overview.recentChanges || []).length === 0 ? (
                  <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>No status or pricing updates recorded yet.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    {overview.recentChanges.slice(0, 8).map((ch: any) => (
                      <div key={ch.id} style={{ padding: '0.65rem 0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.45)', fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                        <span>
                          <strong style={{ color: '#f8fafc' }}>{ch.project_name || ch.project_id} · {ch.property_number || ch.property_id}</strong>: {ch.previous_status || '—'} → <strong style={{ color: '#38bdf8' }}>{ch.new_status}</strong>
                          {ch.new_price ? ` (₹${Number(ch.new_price).toLocaleString()})` : ''}
                        </span>
                        <span style={{ color: '#64748b' }}>{new Date(ch.occurred_at).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* B. INVENTORY OVERVIEW & TERMINOLOGY */}
          {subTab === 'inventory_overview' && invOv && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.2rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.85rem' }}>
                {[
                  { label: 'Available', value: invOv.availableInventory },
                  { label: 'Booked', value: invOv.bookedInventory },
                  { label: 'Sold / Registered', value: invOv.soldOrRegisteredInventory },
                  { label: 'Reserved / Blocked', value: invOv.reservedOrBlockedInventory },
                  { label: 'Incomplete Details', value: invOv.incompleteRecords },
                  { label: 'Data Completeness', value: `${invOv.completenessPercent}%` },
                ].map(card => (
                  <div key={card.label} className="card" style={{ padding: '1rem 1.15rem' }}>
                    <div style={{ fontSize: '0.74rem', color: '#94a3b8', textTransform: 'uppercase' }}>{card.label}</div>
                    <div style={{ fontSize: '1.55rem', fontWeight: 700, color: '#f8fafc', marginTop: '0.25rem' }}>{card.value}</div>
                  </div>
                ))}
              </div>

              <form className="card" style={{ padding: '1.25rem 1.4rem' }} onSubmit={handleSaveLabels}>
                <h3 style={{ margin: '0 0 0.75rem', fontSize: '1rem', color: '#f8fafc' }}>Business Terminology Preferences</h3>
                <p style={{ margin: '0 0 0.9rem', fontSize: '0.84rem', color: '#94a3b8' }}>
                  Customize how your company labels portfolios and inventory items (for example, Real Estate uses Project / Property / Plot; Retail uses Catalog / Product / Item).
                </p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Collection Label
                    <input value={projectLabel} onChange={e => setProjectLabel(e.target.value)} required />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Inventory Label
                    <input value={inventoryLabel} onChange={e => setInventoryLabel(e.target.value)} required />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: '#cbd5e1' }}>
                    Item / Unit Label
                    <input value={unitLabel} onChange={e => setUnitLabel(e.target.value)} required />
                  </label>
                </div>
                <div style={{ marginTop: '0.9rem' }}>
                  <button type="submit" className="btn btn-primary btn-sm">Save Terminology</button>
                </div>
              </form>
            </div>
          )}

          {/* C. PROJECT INTELLIGENCE */}
          {subTab === 'projects' && (
            <div className="card" style={{ padding: '1.2rem 1.35rem' }}>
              <h3 style={{ margin: '0 0 0.9rem', fontSize: '1rem', color: '#f8fafc' }}>{projectLabel} Performance &amp; Completeness</h3>
              {projectSummaries.length === 0 ? (
                <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>No {projectLabel.toLowerCase()}s created yet.</div>
              ) : (
                <div className="saas-table-wrap">
                  <table className="inventory-table" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>{projectLabel}</th>
                        <th>City</th>
                        <th>Total</th>
                        <th>Available</th>
                        <th>Booked / Sold</th>
                        <th>Completeness</th>
                        <th>Verified Purchases</th>
                        <th>Open Enquiries</th>
                      </tr>
                    </thead>
                    <tbody>
                      {projectSummaries.map(ps => (
                        <tr key={ps.projectId}>
                          <td><strong>{ps.name}</strong><div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>{ps.projectType}</div></td>
                          <td>{ps.city || '—'}</td>
                          <td>{ps.totalInventory}</td>
                          <td style={{ color: '#34d399', fontWeight: 600 }}>{ps.availableCount}</td>
                          <td>{ps.bookedCount + ps.soldOrRegisteredCount}</td>
                          <td>{ps.completenessPercent}% {ps.incompleteCount > 0 ? `(${ps.incompleteCount} incomplete)` : ''}</td>
                          <td>{ps.verifiedPurchasesCount}</td>
                          <td>{ps.unresolvedEnquiriesCount}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* D. INVENTORY EXPLORER */}
          {subTab === 'explorer' && (
            <div className={`saas-customer-layout ${selectedDetail ? '' : 'single'}`}>
              <div className="card" style={{ padding: '1.15rem 1.25rem', minWidth: 0 }}>
                <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap', marginBottom: '0.9rem' }}>
                  <input value={searchQ} onChange={e => setSearchQ(e.target.value)} placeholder={`Search ${unitLabel.toLowerCase()} number or ${projectLabel.toLowerCase()}...`} style={{ flex: 1, minWidth: 160 }} />
                  <select value={projectFilter} onChange={e => setProjectFilter(e.target.value)} style={{ width: 170 }}>
                    <option value="">All {projectLabel}s</option>
                    {projectSummaries.map(p => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
                  </select>
                  <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ width: 145 }}>
                    <option value="">All Statuses</option>
                    <option value="AVAILABLE">AVAILABLE</option>
                    <option value="BOOKED">BOOKED</option>
                    <option value="REGISTERED">REGISTERED</option>
                    <option value="SOLD">SOLD</option>
                  </select>
                  <select value={compFilter} onChange={e => setCompFilter(e.target.value)} style={{ width: 145 }}>
                    <option value="">All Quality</option>
                    <option value="VERIFIED">Verified</option>
                    <option value="INCOMPLETE">Incomplete</option>
                    <option value="CONFLICT">Conflict</option>
                  </select>
                  <button className="btn btn-primary btn-sm" onClick={loadAll}>Apply</button>
                </div>

                <div className="saas-table-wrap">
                  <table className="inventory-table" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>{unitLabel}</th>
                        <th>{projectLabel}</th>
                        <th>Status</th>
                        <th>Area / Price</th>
                        <th>Quality</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {inventoryItems.map(it => {
                        const cs = COMP_STYLE[it.completenessState] || COMP_STYLE.VERIFIED;
                        return (
                          <tr key={it.property.id}>
                            <td><strong>{it.property.propertyNumber}</strong></td>
                            <td>{it.projectName}</td>
                            <td>{it.property.status}</td>
                            <td>{it.property.areaSqft ? `${it.property.areaSqft} sqft` : '—'} · {it.property.price ? `₹${Number(it.property.price).toLocaleString()}` : 'No price'}</td>
                            <td><span style={{ padding: '0.15rem 0.5rem', borderRadius: 999, fontSize: '0.72rem', color: cs.color, background: cs.bg }}>{cs.label}</span></td>
                            <td><button className="btn btn-secondary btn-sm" onClick={() => handleOpenDetail(it.property.id)}>Inspect</button></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {selectedDetail && (
                <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '0.9rem', borderColor: 'rgba(56,189,248,0.35)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <div>
                      <div style={{ fontSize: '0.74rem', color: '#38bdf8', fontWeight: 700, textTransform: 'uppercase' }}>{selectedDetail.item.projectName}</div>
                      <h4 style={{ margin: '0.2rem 0 0', color: '#f8fafc' }}>{unitLabel} {selectedDetail.item.property.propertyNumber}</h4>
                    </div>
                    <button className="btn btn-secondary btn-sm" onClick={() => setSelectedDetail(null)}><X size={14} /></button>
                  </div>

                  {selectedDetail.item.missingFields.length > 0 && (
                    <div style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(251,191,36,0.1)', color: '#fde68a', fontSize: '0.8rem' }}>
                      <AlertTriangle size={13} style={{ display: 'inline', marginRight: 5 }} />
                      Missing verified fields: {selectedDetail.item.missingFields.join(', ')}
                    </div>
                  )}

                  <form onSubmit={handleUpdateStatus} style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                    <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#cbd5e1' }}>Update Status &amp; Record History</div>
                    <select value={nextStatus} onChange={e => setNextStatus(e.target.value)}>
                      <option value="AVAILABLE">AVAILABLE</option>
                      <option value="BOOKED">BOOKED</option>
                      <option value="REGISTERED">REGISTERED</option>
                      <option value="SOLD">SOLD</option>
                      <option value="RESERVED">RESERVED</option>
                      <option value="BLOCKED">BLOCKED</option>
                    </select>
                    <input type="number" step="0.01" value={nextPrice} onChange={e => setNextPrice(e.target.value)} placeholder="Verified price (optional)" />
                    <input type="text" value={changeReason} onChange={e => setChangeReason(e.target.value)} placeholder="Reason for update..." />
                    <button type="submit" className="btn btn-primary btn-sm">Save Status Update</button>
                  </form>

                  <div>
                    <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>Status History ({selectedDetail.history.length})</div>
                    {selectedDetail.history.length === 0 ? (
                      <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>No changes recorded yet.</div>
                    ) : (
                      selectedDetail.history.map((h: any) => (
                        <div key={h.id} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.76rem', color: '#94a3b8' }}>
                          <strong style={{ color: '#e2e8f0' }}>{h.previous_status || '—'} → {h.new_status}</strong> · {h.reason || h.change_source} · {new Date(h.occurred_at).toLocaleDateString()}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* E. OPPORTUNITY CENTRE */}
          {subTab === 'opportunities' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              {opportunities.length === 0 ? (
                <div className="card" style={{ padding: '2rem', textAlign: 'center', color: '#94a3b8' }}>
                  No opportunities discovered yet. Click <strong>Discover Opportunities</strong> to evaluate verified customer, project, and inventory records.
                </div>
              ) : (
                opportunities.map(opp => {
                  const pStyle = PRIO_STYLE[opp.priority] || PRIO_STYLE.MEDIUM;
                  return (
                    <div key={opp.id} className="card" style={{ padding: '1.1rem 1.3rem', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.9rem' }}>
                      <div style={{ flex: 1, minWidth: 240 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <span style={{ padding: '0.15rem 0.55rem', borderRadius: 999, fontSize: '0.72rem', fontWeight: 700, color: pStyle.color, background: pStyle.bg }}>
                            {opp.priority}
                          </span>
                          <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>{String(opp.opportunity_type).replace(/_/g, ' ')}</span>
                          <span style={{ fontSize: '0.72rem', color: '#64748b' }}>· {String(opp.evidence_strength).replace(/_/g, ' ')}</span>
                        </div>
                        <div style={{ fontWeight: 700, color: '#f8fafc', fontSize: '0.96rem', marginTop: '0.35rem' }}>{opp.title}</div>
                        <p style={{ margin: '0.3rem 0', fontSize: '0.85rem', color: '#cbd5e1' }}>{opp.explanation}</p>
                        <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                          <strong>Recommended Action:</strong> {opp.recommended_action}
                        </div>
                      </div>
                      {opp.status === 'NEW' || opp.status === 'REVIEWED' ? (
                        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                          {opp.status === 'NEW' && (
                            <button className="btn btn-secondary btn-sm" onClick={() => handleReviewOpportunity(opp.id, 'REVIEWED')}>Mark Reviewed</button>
                          )}
                          <button className="btn btn-primary btn-sm" onClick={() => handleReviewOpportunity(opp.id, 'ACTIONED')}>
                            <CheckCircle2 size={14} /> Mark Actioned
                          </button>
                          <button className="btn btn-secondary btn-sm" onClick={() => handleReviewOpportunity(opp.id, 'DISMISSED')}>Dismiss</button>
                        </div>
                      ) : (
                        <span style={{ fontSize: '0.78rem', color: '#6ee7b7', fontWeight: 600 }}>{opp.status}</span>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
          {/* D2. STAGE 5.4 DETERMINISTIC PROPERTY MATCHING & COMPARISON */}
          {subTab === 'matching' && (
            <RealEstateMatchingPanel projectSummaries={projectSummaries} inventoryLabel={inventoryLabel} />
          )}

        </>
      )}
    </div>
  );
};
