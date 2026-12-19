import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Clock,
  Compass,
  Eye,
  Info,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';

interface PropertyDiscoveryPanelProps {
  organizationId: string;
  projects: Project[];
  plotExplorerEnabled?: boolean;
  onOpenProjectInExplorer?: (projectId: string) => void;
  onAskAi?: (
    prompt: string,
    context?: { customerId?: string | null; projectId?: string | null; propertyIds?: string[]; contextLabel?: string | null }
  ) => void;
}

const STATUS_BADGE: Record<string, { color: string; bg: string }> = {
  AVAILABLE: { color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  BOOKED: { color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  REGISTERED: { color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  SOLD: { color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
  RESERVED: { color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
  BLOCKED: { color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
};

const COMPLETENESS_BADGE: Record<string, { color: string; bg: string }> = {
  VERIFIED: { color: '#34d399', bg: 'rgba(16,185,129,0.14)' },
  INCOMPLETE: { color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' },
  OUTDATED: { color: '#f59e0b', bg: 'rgba(245,158,11,0.16)' },
  CONFLICT: { color: '#f87171', bg: 'rgba(248,113,113,0.14)' },
};

function assessFreshness(updatedAt?: string | null): { tier: string; label: string; color: string; bg: string } {
  if (!updatedAt) {
    return { tier: 'UNKNOWN', label: 'Verification Date Unknown', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };
  }
  const dt = new Date(updatedAt);
  if (Number.isNaN(dt.getTime())) {
    return { tier: 'UNKNOWN', label: 'Verification Date Unknown', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };
  }
  const ageDays = Math.floor((Date.now() - dt.getTime()) / 86_400_000);
  if (ageDays <= 14) return { tier: 'FRESH', label: `Updated ${ageDays}d ago`, color: '#34d399', bg: 'rgba(16,185,129,0.14)' };
  if (ageDays <= 45) return { tier: 'AGING', label: `Updated ${ageDays}d ago (Aging)`, color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' };
  return { tier: 'STALE', label: `Updated ${ageDays}d ago (Needs Verification)`, color: '#f87171', bg: 'rgba(248,113,113,0.14)' };
}

export const PropertyDiscoveryPanel: React.FC<PropertyDiscoveryPanelProps> = ({
  organizationId,
  projects,
  plotExplorerEnabled = false,
  onOpenProjectInExplorer,
  onAskAi,
}) => {
  const [overview, setOverview] = useState<any | null>(null);
  const [items, setItems] = useState<any[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters supported by existing property model
  const [searchQ, setSearchQ] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [facingFilter, setFacingFilter] = useState('');
  const [minAreaFilter, setMinAreaFilter] = useState('');
  const [maxPriceFilter, setMaxPriceFilter] = useState('');

  // Property Details state (InventoryItemAssessment + history + linkedCustomers)
  const [selectedDetail, setSelectedDetail] = useState<{ item: any; history: any[]; linkedCustomers: any[] } | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const loadDiscovery = async () => {
    setLoading(true);
    setError(null);
    try {
      const [ovRes, invRes] = await Promise.all([
        api.getIntelligenceOverview().catch(() => ({ overview: null })),
        api.searchIntelligenceInventory({
          projectId: projectFilter || undefined,
          status: statusFilter || undefined,
          q: searchQ.trim() || undefined,
          limit: 200,
          offset: 0,
        }),
      ]);
      setOverview(ovRes.overview || null);
      setItems(invRes.items || []);
      setTotalItems(invRes.total ?? (invRes.items || []).length);
    } catch (err: any) {
      setError(err?.message || 'Unable to load property discovery inventory.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setSelectedDetail(null);
    void loadDiscovery();
  }, [organizationId, projectFilter, statusFilter]);

  const filteredItems = useMemo(() => {
    const minArea = minAreaFilter.trim() ? Number(minAreaFilter) : null;
    const maxPrice = maxPriceFilter.trim() ? Number(maxPriceFilter) : null;
    const facing = facingFilter.trim().toLowerCase();
    return items.filter(entry => {
      const p = entry?.property || entry;
      if (facing && !String(p.facing || '').toLowerCase().includes(facing)) return false;
      const areaVal = Number(p.areaSqft ?? p.saleable_area_sqft ?? p.area_sqft ?? 0);
      if (minArea !== null && !Number.isNaN(minArea) && (areaVal <= 0 || areaVal < minArea)) return false;
      const priceVal = p.price !== null && p.price !== undefined ? Number(p.price) : null;
      if (maxPrice !== null && !Number.isNaN(maxPrice) && (priceVal === null || priceVal > maxPrice)) return false;
      return true;
    });
  }, [items, facingFilter, minAreaFilter, maxPriceFilter]);

  const handleOpenDetail = async (propertyId: string) => {
    setLoadingDetail(true);
    setError(null);
    try {
      const res = await api.getIntelligenceInventoryDetail(propertyId);
      setSelectedDetail({
        item: res.item,
        history: res.history || [],
        linkedCustomers: res.linkedCustomers || [],
      });
    } catch (err: any) {
      setError(err?.message || 'Unable to load property details.');
    } finally {
      setLoadingDetail(false);
    }
  };

  const invOverview = overview?.inventoryOverview || null;
  const detailProp = selectedDetail?.item?.property || selectedDetail?.item || null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem', minWidth: 0, width: '100%' }}>
      {error && (
        <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}

      {/* Property Overview KPIs (Never presents unavailable metrics as 0) */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(170px, 100%), 1fr))', gap: '0.75rem' }}>
        <div className="card" style={{ padding: '0.9rem 1.05rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Active Projects</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#fff', marginTop: '0.15rem' }}>
            {invOverview?.totalProjects ?? projects.length}
          </div>
        </div>
        <div className="card" style={{ padding: '0.9rem 1.05rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Available Properties</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#34d399', marginTop: '0.15rem' }}>
            {invOverview ? invOverview.availableCount : 'Unavailable'}
          </div>
        </div>
        <div className="card" style={{ padding: '0.9rem 1.05rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Booked / Sold</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#fbbf24', marginTop: '0.15rem' }}>
            {invOverview ? Number(invOverview.bookedCount || 0) + Number(invOverview.soldOrRegisteredCount || 0) : 'Unavailable'}
          </div>
        </div>
        <div className="card" style={{ padding: '0.9rem 1.05rem' }}>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>Incomplete Records</div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: (overview?.dataGapsCount ?? 0) > 0 ? '#f87171' : '#e2e8f0', marginTop: '0.15rem' }}>
            {overview ? overview.dataGapsCount : 'Unavailable'}
          </div>
          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Missing area, facing, or pricing</div>
        </div>
      </div>

      {/* Discovery Filter Bar */}
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ fontWeight: 700, fontSize: '0.95rem', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Building2 size={16} color="var(--brand-gold)" /> Property Discovery ({filteredItems.length} of {totalItems})
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadDiscovery()} disabled={loading}>
            <RefreshCw size={13} /> {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(165px, 100%), 1fr))', gap: '0.55rem' }}>
          <div style={{ position: 'relative', minWidth: 0 }}>
            <Search size={14} style={{ position: 'absolute', left: '0.7rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
            <input
              type="text"
              aria-label="Search properties"
              value={searchQ}
              onChange={e => setSearchQ(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && void loadDiscovery()}
              placeholder="Plot / unit #, project…"
              style={{ width: '100%', paddingLeft: '2.1rem' }}
            />
          </div>

          <select aria-label="Filter by project" value={projectFilter} onChange={e => setProjectFilter(e.target.value)} style={{ width: '100%' }}>
            <option value="">All Projects ({projects.length})</option>
            {projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} {p.city ? `(${p.city})` : ''}
              </option>
            ))}
          </select>

          <select aria-label="Filter by availability" value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ width: '100%' }}>
            <option value="">All Availability</option>
            <option value="AVAILABLE">Available</option>
            <option value="BOOKED">Booked</option>
            <option value="REGISTERED">Registered</option>
            <option value="SOLD">Sold</option>
            <option value="RESERVED">Reserved</option>
          </select>

          <select aria-label="Filter by facing" value={facingFilter} onChange={e => setFacingFilter(e.target.value)} style={{ width: '100%' }}>
            <option value="">All Facings</option>
            <option value="East">East</option>
            <option value="North">North</option>
            <option value="West">West</option>
            <option value="South">South</option>
            <option value="North-East">North-East</option>
          </select>

          <input
            type="number"
            min={0}
            aria-label="Minimum area sq.ft."
            value={minAreaFilter}
            onChange={e => setMinAreaFilter(e.target.value)}
            placeholder="Min area (sq.ft.)"
            style={{ width: '100%' }}
          />

          <input
            type="number"
            min={0}
            aria-label="Maximum price INR"
            value={maxPriceFilter}
            onChange={e => setMaxPriceFilter(e.target.value)}
            placeholder="Max price (₹)"
            style={{ width: '100%' }}
          />
        </div>
      </div>

      {/* Results + Detail Split Layout */}
      <div className={`saas-customer-layout ${selectedDetail ? '' : 'single'}`}>
        <div className="card" style={{ padding: '1rem', minWidth: 0 }}>
          {loading ? (
            <div style={{ padding: '1.75rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem' }}>
              Loading property inventory…
            </div>
          ) : filteredItems.length === 0 ? (
            <div style={{ padding: '1.75rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem' }}>
              No properties match the selected discovery filters.
            </div>
          ) : (
            <div className="saas-table-wrap">
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Property</th>
                    <th>Status</th>
                    <th>Area</th>
                    <th>Facing</th>
                    <th>Price</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredItems.slice(0, 80).map(entry => {
                    const p = entry?.property || entry;
                    const stKey = String(p.status || 'AVAILABLE').toUpperCase();
                    const badge = STATUS_BADGE[stKey] || STATUS_BADGE.BLOCKED;
                    return (
                      <tr key={p.id}>
                        <td>
                          <div style={{ fontWeight: 700, color: '#fff' }}>{p.propertyNumber}</div>
                          <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)' }}>
                            {entry.projectName || 'Project'} {entry.projectCity ? `· ${entry.projectCity}` : ''}
                          </div>
                        </td>
                        <td>
                          <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.16rem 0.5rem', borderRadius: 999, color: badge.color, background: badge.bg }}>
                            {stKey}
                          </span>
                        </td>
                        <td>{p.areaSqft ? `${Number(p.areaSqft).toLocaleString()} sq.ft.` : 'Missing'}</td>
                        <td>{p.facing || 'Missing'}</td>
                        <td>{p.price !== null && p.price !== undefined ? `₹${Number(p.price).toLocaleString()}` : 'Not Listed'}</td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => void handleOpenDetail(p.id)}
                          >
                            <Eye size={13} /> Details
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Property Details Panel */}
        {selectedDetail && detailProp && (
          <div
            className="card"
            style={{
              padding: '1.15rem',
              border: '1px solid rgba(212, 175, 55, 0.38)',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.9rem',
              minWidth: 0,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
              <div style={{ minWidth: 0 }}>
                <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase' }}>
                  Property Details
                </span>
                <h4 style={{ margin: '0.2rem 0 0', color: '#fff', fontSize: '1.12rem' }}>
                  Unit {detailProp.propertyNumber}
                </h4>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {selectedDetail.item.projectName} {selectedDetail.item.projectCity ? `· ${selectedDetail.item.projectCity}` : ''}
                </div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedDetail(null)} aria-label="Close property details">
                <X size={14} />
              </button>
            </div>

            {loadingDetail ? (
              <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>Loading details…</div>
            ) : (
              <>
                {/* Contextual Actions */}
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', paddingBottom: '0.6rem', borderBottom: '1px solid var(--border-subtle)' }}>
                  {onAskAi && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() =>
                          onAskAi(
                            `Which previous customers may be interested in Unit ${detailProp.propertyNumber} in ${selectedDetail.item.projectName}?`,
                            {
                              projectId: detailProp.projectId,
                              propertyIds: [detailProp.id],
                              contextLabel: `Property: ${selectedDetail.item.projectName} — Unit ${detailProp.propertyNumber}`,
                            }
                          )
                        }
                      >
                        <Sparkles size={13} /> Ask AI: Interested Customers
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() =>
                          onAskAi(
                            `What customer preferences match ${selectedDetail.item.projectName}?`,
                            {
                              projectId: detailProp.projectId,
                              propertyIds: [detailProp.id],
                              contextLabel: `Project: ${selectedDetail.item.projectName}`,
                            }
                          )
                        }
                      >
                        Ask AI: Project Fit
                      </button>
                    </>
                  )}
                  {plotExplorerEnabled && onOpenProjectInExplorer && detailProp.projectId && (
                    <button
                      type="button"
                      className="btn btn-outline-gold btn-sm"
                      onClick={() => onOpenProjectInExplorer(detailProp.projectId)}
                    >
                      Open in Plot Explorer
                    </button>
                  )}
                </div>

                {/* Core Attributes */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.55rem', fontSize: '0.82rem' }}>
                  <div style={{ background: '#0f172a', padding: '0.6rem 0.7rem', borderRadius: 8 }}>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Availability Status</div>
                    <strong style={{ color: '#fff' }}>{detailProp.status}</strong>
                  </div>
                  <div style={{ background: '#0f172a', padding: '0.6rem 0.7rem', borderRadius: 8 }}>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Property Type</div>
                    <strong style={{ color: '#fff' }}>{detailProp.propertyType || 'Standard'}</strong>
                  </div>
                  <div style={{ background: '#0f172a', padding: '0.6rem 0.7rem', borderRadius: 8 }}>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Area</div>
                    <strong style={{ color: '#fff' }}>
                      {detailProp.areaSqft ? `${Number(detailProp.areaSqft).toLocaleString()} sq.ft.` : 'Missing'}
                    </strong>
                  </div>
                  <div style={{ background: '#0f172a', padding: '0.6rem 0.7rem', borderRadius: 8 }}>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                      <Compass size={11} /> Facing
                    </div>
                    <strong style={{ color: '#fff' }}>{detailProp.facing || 'Missing'}</strong>
                  </div>
                  <div style={{ background: '#0f172a', padding: '0.6rem 0.7rem', borderRadius: 8 }}>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Price</div>
                    <strong style={{ color: '#fff' }}>
                      {detailProp.price !== null && detailProp.price !== undefined
                        ? `₹${Number(detailProp.price).toLocaleString()}`
                        : 'Not Recorded'}
                    </strong>
                  </div>
                  <div style={{ background: '#0f172a', padding: '0.6rem 0.7rem', borderRadius: 8 }}>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Record Completeness</div>
                    {(() => {
                      const cs = String(selectedDetail.item.completenessState || 'INCOMPLETE').toUpperCase();
                      const cb = COMPLETENESS_BADGE[cs] || COMPLETENESS_BADGE.INCOMPLETE;
                      return (
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '0.14rem 0.45rem', borderRadius: 999, color: cb.color, background: cb.bg }}>
                          {cs}
                        </span>
                      );
                    })()}
                  </div>
                </div>

                {/* Freshness & Reliability Notice */}
                {(() => {
                  const fresh = assessFreshness(detailProp.updatedAt);
                  return (
                    <div style={{ padding: '0.65rem 0.75rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', fontSize: '0.76rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem', marginBottom: '0.25rem' }}>
                        <span style={{ color: '#e2e8f0', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                          <Clock size={12} /> Inventory Freshness
                        </span>
                        <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.14rem 0.45rem', borderRadius: 999, color: fresh.color, background: fresh.bg }}>
                          {fresh.label}
                        </span>
                      </div>
                      <div style={{ color: 'var(--text-muted)', lineHeight: 1.4 }}>
                        <Info size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                        Record updated: {detailProp.updatedAt ? new Date(detailProp.updatedAt).toLocaleString() : 'Unknown'}. A database update timestamp alone does not prove current physical site availability.
                      </div>
                    </div>
                  );
                })()}

                {/* Linked Customers */}
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                    Linked Customer Records ({selectedDetail.linkedCustomers.length})
                  </div>
                  {selectedDetail.linkedCustomers.length === 0 ? (
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>No linked customer purchase records on this property.</div>
                  ) : (
                    selectedDetail.linkedCustomers.map((lc: any, idx: number) => (
                      <div key={idx} style={{ padding: '0.45rem 0.6rem', borderRadius: 6, background: '#0f172a', marginBottom: '0.3rem', fontSize: '0.76rem', color: '#cbd5e1' }}>
                        <strong style={{ color: '#fff' }}>{lc.customerName || lc.customer_name}</strong> · {lc.lifecycleStage ? String(lc.lifecycleStage).replace(/_/g, ' ') : 'Linked'}
                      </div>
                    ))
                  )}
                </div>

                {/* Inventory Status History */}
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                    Inventory Status History ({selectedDetail.history.length})
                  </div>
                  {selectedDetail.history.length === 0 ? (
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>No historical status changes recorded yet.</div>
                  ) : (
                    selectedDetail.history.slice(0, 6).map((h: any) => (
                      <div key={h.id} style={{ padding: '0.45rem 0.6rem', borderRadius: 6, background: '#0f172a', marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                        <strong style={{ color: '#e2e8f0' }}>{h.previous_status || 'Initial'} → {h.new_status}</strong>
                        {h.change_reason ? ` · ${h.change_reason}` : ''} · {h.changed_at ? new Date(h.changed_at).toLocaleDateString() : ''}
                      </div>
                    ))
                  )}
                </div>

                {Array.isArray(selectedDetail.item.missingFields) && selectedDetail.item.missingFields.length > 0 && (
                  <div style={{ padding: '0.55rem 0.7rem', borderRadius: 6, background: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.25)', color: '#fde68a', fontSize: '0.75rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                    <span>Missing attributes ({selectedDetail.item.missingFields.join(', ')}) are flagged cleanly during property matching rather than treated as negative values.</span>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
