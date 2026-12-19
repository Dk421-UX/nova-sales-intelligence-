import React, { useMemo, useState } from 'react';
import { Property, Project } from '../../types/models.ts';
import { Search, Plus, Edit2, Archive, RotateCcw, Map, Clock, Check, Download, ChevronLeft, ChevronRight } from 'lucide-react';

interface InventoryTableProps {
  properties: Property[];
  project: Project;
  onAddProperty: () => void;
  onEditProperty: (property: Property) => void;
  onStageStatus: (propertyId: string, status: string) => Promise<void>;
  onArchiveProperty: (propertyId: string) => Promise<void>;
  onRestoreProperty?: (propertyId: string) => Promise<void>;
  onOpenMapper: (property: Property) => void;
}

export const InventoryTable: React.FC<InventoryTableProps> = ({
  properties,
  project,
  onAddProperty,
  onEditProperty,
  onStageStatus,
  onArchiveProperty,
  onRestoreProperty,
  onOpenMapper,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [sortBy, setSortBy] = useState<'NUMBER_ASC' | 'AREA_DESC' | 'PRICE_ASC' | 'PRICE_DESC' | 'STATUS'>('NUMBER_ASC');
  const [activeTab, setActiveTab] = useState<'ACTIVE' | 'ARCHIVED' | 'SUPERSEDED'>('ACTIVE');
  const [page, setPage] = useState(1);
  const PAGE_SIZE = 50;

  const isApartment = project.project_type === 'APARTMENT';

  const activeCount = useMemo(
    () => properties.filter(p => p.is_superseded === 0 && p.is_archived === 0).length,
    [properties]
  );
  const archivedCount = useMemo(
    () => properties.filter(p => p.is_archived === 1 && p.is_superseded === 0).length,
    [properties]
  );
  const supersededCount = useMemo(
    () => properties.filter(p => p.is_superseded === 1).length,
    [properties]
  );

  const filteredProperties = useMemo(() => {
    const filtered = properties.filter(p => {
      if (activeTab === 'ACTIVE' && (p.is_superseded === 1 || p.is_archived === 1)) return false;
      if (activeTab === 'ARCHIVED' && (p.is_archived !== 1 || p.is_superseded === 1)) return false;
      if (activeTab === 'SUPERSEDED' && p.is_superseded !== 1) return false;

      if (statusFilter !== 'ALL' && p.effective_status !== statusFilter) return false;

      if (searchTerm) {
        const term = searchTerm.toLowerCase();
        const numMatch = p.property_number.toLowerCase().includes(term);
        const phaseMatch = (p.section_or_phase || '').toLowerCase().includes(term);
        const facingMatch = (p.facing || '').toLowerCase().includes(term);
        return numMatch || phaseMatch || facingMatch;
      }

      return true;
    });

    return [...filtered].sort((a, b) => {
      const areaA = Number(a.saleable_area_sqft || a.area_sqft || 0);
      const areaB = Number(b.saleable_area_sqft || b.area_sqft || 0);
      const priceA = a.price !== null && a.price !== undefined ? Number(a.price) : Number.POSITIVE_INFINITY;
      const priceB = b.price !== null && b.price !== undefined ? Number(b.price) : Number.POSITIVE_INFINITY;
      switch (sortBy) {
        case 'AREA_DESC':
          return areaB - areaA;
        case 'PRICE_ASC':
          return priceA - priceB;
        case 'PRICE_DESC':
          return (Number.isFinite(priceB) ? priceB : -1) - (Number.isFinite(priceA) ? priceA : -1);
        case 'STATUS':
          return String(a.effective_status || a.status || '').localeCompare(String(b.effective_status || b.status || ''));
        case 'NUMBER_ASC':
        default:
          return a.property_number.localeCompare(b.property_number, undefined, { numeric: true });
      }
    });
  }, [properties, activeTab, statusFilter, searchTerm, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filteredProperties.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedProperties = filteredProperties.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const handleExportCsv = () => {
    const safeCell = (val: unknown) => {
      const str = String(val ?? '');
      const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
      return `"${neutralized.replace(/"/g, '""')}"`;
    };
    const headers = ['Project', 'Number', 'Type', 'Status', 'Facing', 'Area (sq.ft)', 'Price (INR)', 'Price/sq.ft', 'Phase/Section', 'Archived'];
    const lines = [
      headers.map(safeCell).join(','),
      ...filteredProperties.map(p => {
        const area = Number(p.saleable_area_sqft || p.area_sqft || 0);
        const price = p.price !== null && p.price !== undefined ? Number(p.price) : null;
        const ppsf = price !== null && area > 0 ? Math.round(price / area) : '';
        return [
          project.name,
          p.property_number,
          p.property_type,
          p.effective_status || p.status,
          p.facing || '',
          area > 0 ? area : '',
          price !== null ? price : '',
          ppsf,
          p.section_or_phase || '',
          p.is_archived ? 'YES' : 'NO',
        ].map(safeCell).join(',');
      }),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.slug || 'project'}-inventory-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      {/* Lifecycle Tabs (Active / Archived / Superseded) */}
      {(archivedCount > 0 || supersededCount > 0) && (
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', background: 'var(--bg-surface)', padding: '0.5rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
          <button
            type="button"
            className={`btn btn-sm ${activeTab === 'ACTIVE' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => { setActiveTab('ACTIVE'); setPage(1); }}
          >
            Active Inventory ({activeCount})
          </button>
          {archivedCount > 0 && (
            <button
              type="button"
              className={`btn btn-sm ${activeTab === 'ARCHIVED' ? 'btn-outline-gold' : 'btn-secondary'}`}
              onClick={() => { setActiveTab('ARCHIVED'); setPage(1); }}
            >
              Archived ({archivedCount})
            </button>
          )}
          {supersededCount > 0 && (
            <button
              type="button"
              className={`btn btn-sm ${activeTab === 'SUPERSEDED' ? 'btn-outline-gold' : 'btn-secondary'}`}
              onClick={() => { setActiveTab('SUPERSEDED'); setPage(1); }}
            >
              Historical / Superseded ({supersededCount})
            </button>
          )}
        </div>
      )}

      {/* Action Bar & Filters */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ display: 'flex', gap: '0.65rem', flex: 1, minWidth: '280px', flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', flex: '1 1 200px' }}>
            <Search size={16} color="var(--text-muted)" style={{ position: 'absolute', left: '0.85rem', top: '50%', transform: 'translateY(-50%)' }} />
            <input
              type="text"
              placeholder={`Search ${isApartment ? 'flat / unit' : 'plot'} number, facing, phase...`}
              value={searchTerm}
              onChange={e => { setSearchTerm(e.target.value); setPage(1); }}
              style={{ width: '100%', paddingLeft: '2.4rem' }}
            />
          </div>

          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
            style={{ width: '155px' }}
          >
            <option value="ALL">All Statuses</option>
            <option value="AVAILABLE">Available</option>
            <option value="BOOKED">Booked</option>
            <option value="REGISTERED">Registered</option>
            <option value="SOLD">Sold</option>
            <option value="RESERVED">Reserved</option>
          </select>

          <select
            aria-label="Sort inventory"
            value={sortBy}
            onChange={e => { setSortBy(e.target.value as any); setPage(1); }}
            style={{ width: '175px' }}
          >
            <option value="NUMBER_ASC">Sort: Number</option>
            <option value="AREA_DESC">Sort: Size (Largest)</option>
            <option value="PRICE_ASC">Sort: Price (Low → High)</option>
            <option value="PRICE_DESC">Sort: Price (High → Low)</option>
            <option value="STATUS">Sort: Status</option>
          </select>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportCsv} disabled={filteredProperties.length === 0}>
            <Download size={14} /> Export CSV
          </button>
          <button type="button" className="btn btn-primary" onClick={onAddProperty}>
            <Plus size={16} /> Add {isApartment ? 'Apartment' : 'Plot'}
          </button>
        </div>
      </div>

      {/* Table */}
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>{isApartment ? 'Flat / Unit' : 'Plot No'}</th>
              <th>Status (1-Click Update)</th>
              <th>Facing</th>
              <th>{isApartment ? 'Saleable Area' : 'Extent'}</th>
              <th>Price &amp; Rate</th>
              {isApartment && <th>Unit Type</th>}
              {isApartment && <th>UDS</th>}
              <th>Location / Phase</th>
              <th>Geometry</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {pagedProperties.length === 0 ? (
              <tr>
                <td colSpan={10} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                  No properties found matching the selected filters.
                </td>
              </tr>
            ) : (
              pagedProperties.map(prop => {
                const hasPendingDraft = prop.draft_status !== null && prop.draft_status !== prop.status;
                const areaNum = Number(prop.saleable_area_sqft || prop.area_sqft || 0);
                const priceNum = prop.price !== null && prop.price !== undefined ? Number(prop.price) : null;
                const ratePerSqft = priceNum !== null && areaNum > 0 ? Math.round(priceNum / areaNum) : null;

                return (
                  <tr key={prop.id} style={{ background: hasPendingDraft ? 'rgba(212, 175, 55, 0.05)' : undefined }}>
                    <td style={{ fontWeight: 700, color: '#fff' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                        <span>{prop.property_number}</span>
                        {hasPendingDraft && (
                          <span title="Status staged in draft mode" style={{ color: 'var(--brand-gold)' }}>
                            <Clock size={13} />
                          </span>
                        )}
                        {prop.is_archived === 1 && (
                          <span className="badge" style={{ background: 'rgba(245, 158, 11, 0.16)', color: '#fbbf24', fontSize: '0.65rem' }}>
                            Archived
                          </span>
                        )}
                        {prop.is_superseded === 1 && (
                          <span className="badge" style={{ background: 'rgba(100, 116, 139, 0.2)', color: 'var(--text-muted)', fontSize: '0.65rem' }}>
                            Superseded
                          </span>
                        )}
                      </div>
                    </td>

                    <td>
                      {prop.is_superseded === 1 || prop.is_archived === 1 ? (
                        <span className="badge badge-sold">{prop.is_archived === 1 ? 'Archived' : 'Historical'}</span>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                          <select
                            value={prop.effective_status}
                            onChange={e => onStageStatus(prop.id, e.target.value)}
                            style={{
                              fontSize: '0.8rem',
                              padding: '0.25rem 0.6rem',
                              fontWeight: 600,
                              borderColor: hasPendingDraft ? 'var(--brand-gold)' : undefined,
                              background: hasPendingDraft ? 'var(--brand-gold-subtle)' : undefined,
                            }}
                          >
                            <option value="AVAILABLE">AVAILABLE</option>
                            <option value="BOOKED">BOOKED</option>
                            <option value="REGISTERED">REGISTERED</option>
                            <option value="SOLD">SOLD</option>
                            <option value="RESERVED">RESERVED</option>
                            <option value="BLOCKED">BLOCKED</option>
                          </select>

                          {hasPendingDraft && (
                            <span style={{ fontSize: '0.7rem', color: 'var(--brand-gold)', fontWeight: 600 }}>
                              (Draft)
                            </span>
                          )}
                        </div>
                      )}
                    </td>

                    <td>{prop.facing || '—'}</td>

                    <td style={{ fontWeight: 600, color: '#fff' }}>
                      {areaNum > 0 ? `${areaNum.toLocaleString()} sq.ft` : '—'}
                    </td>

                    <td>
                      {priceNum !== null ? (
                        <div>
                          <div style={{ fontWeight: 600, color: 'var(--brand-gold)', fontSize: '0.84rem' }}>
                            ₹{priceNum.toLocaleString('en-IN')}
                          </div>
                          {ratePerSqft && (
                            <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                              ₹{ratePerSqft.toLocaleString('en-IN')}/sq.ft
                            </div>
                          )}
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>

                    {isApartment && <td>{prop.unit_type || '—'}</td>}
                    {isApartment && <td>{prop.uds_sqft ? `${prop.uds_sqft} sq.ft` : '—'}</td>}

                    <td>
                      <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                        {prop.section_or_phase || 'Main Section'}
                      </span>
                    </td>

                    <td>
                      {prop.geometry ? (
                        <span style={{ fontSize: '0.75rem', color: 'var(--status-available)', display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                          <Check size={12} /> Mapped
                        </span>
                      ) : (
                        <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                          Unmapped
                        </span>
                      )}
                    </td>

                    <td>
                      <div style={{ display: 'flex', gap: '0.4rem' }}>
                        {prop.is_archived === 1 ? (
                          onRestoreProperty && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => onRestoreProperty(prop.id)}
                              title="Restore Archived Property"
                            >
                              <RotateCcw size={13} /> Restore
                            </button>
                          )
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onEditProperty(prop)}
                              title="Edit Attributes"
                            >
                              <Edit2 size={13} />
                            </button>

                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onOpenMapper(prop)}
                              title="Map / Calibrate Layout Coordinates"
                            >
                              <Map size={13} />
                            </button>

                            {prop.is_superseded === 0 && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  if (window.confirm(`Are you sure you want to archive ${prop.property_number}?`)) {
                                    onArchiveProperty(prop.id);
                                  }
                                }}
                                title="Safe Archive"
                                style={{ color: '#ef4444' }}
                              >
                                <Archive size={13} />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {filteredProperties.length > PAGE_SIZE && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
          <span>
            Showing {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filteredProperties.length)} of {filteredProperties.length}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
            <button type="button" className="btn btn-secondary btn-sm" disabled={safePage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>
              <ChevronLeft size={13} /> Prev
            </button>
            <span style={{ color: '#fff', fontWeight: 600 }}>Page {safePage} / {totalPages}</span>
            <button type="button" className="btn btn-secondary btn-sm" disabled={safePage >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))}>
              Next <ChevronRight size={13} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
