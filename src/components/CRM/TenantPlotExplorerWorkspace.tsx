import React, { useEffect, useMemo, useState } from 'react';
import { Building, LayoutPlan, Project, Property } from '../../types/models.ts';
import { InteractiveLayoutViewer } from '../Customer/InteractiveLayoutViewer.tsx';
import { ApartmentExplorer } from '../Customer/ApartmentExplorer.tsx';
import { PropertyDetailSheet } from '../Customer/PropertyDetailSheet.tsx';
import { PropertyComparisonModal } from '../Customer/PropertyComparisonModal.tsx';
import {
  Compass,
  MapPin,
  Filter,
  Layers,
  PlusCircle,
  ExternalLink,
  Search,
  Building2,
  Scale,
  RotateCcw,
  FileSpreadsheet,
  Edit3,
  Check,
  Sparkles,
} from 'lucide-react';

interface TenantPlotExplorerWorkspaceProps {
  applicationName: string;
  organizationDisplayName: string;
  projects: Project[];
  currentProject?: Project;
  properties: Property[];
  layout: LayoutPlan | null;
  buildings: Building[];
  layoutAnalysis?: any | null;
  publicStorefrontSlug?: string;
  publicStorefrontEnabled?: boolean;
  onSelectProject: (projectId: string) => void;
  onOpenCreateProject: () => void;
  onOpenInventoryManagement: () => void;
  onOpenLayoutManager: () => void;
  onOpenExcelImport?: () => void;
  onEditProperty?: (property: Property) => void;
  onOpenMapper?: (property: Property) => void;
  onOpenPublicStorefront?: (slug: string) => void;
}

export const TenantPlotExplorerWorkspace: React.FC<TenantPlotExplorerWorkspaceProps> = ({
  applicationName,
  organizationDisplayName,
  projects,
  currentProject,
  properties,
  layout,
  buildings,
  layoutAnalysis,
  publicStorefrontSlug,
  publicStorefrontEnabled,
  onSelectProject,
  onOpenCreateProject,
  onOpenInventoryManagement,
  onOpenLayoutManager,
  onOpenExcelImport,
  onEditProperty,
  onOpenMapper,
  onOpenPublicStorefront,
}) => {
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [facingFilter, setFacingFilter] = useState<string>('ALL');
  const [sectionFilter, setSectionFilter] = useState<string>('ALL');
  const [minArea, setMinArea] = useState<string>('');
  const [maxArea, setMaxArea] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [selectedProperty, setSelectedProperty] = useState<Property | null>(null);
  const [comparisonIds, setComparisonIds] = useState<string[]>([]);
  const [isComparingOpen, setIsComparingOpen] = useState(false);
  const [compareNotice, setCompareNotice] = useState<string | null>(null);
  const [showAllCards, setShowAllCards] = useState(false);

  // Active non-archived / non-superseded inventory for interactive layout exploration
  const activeProperties = useMemo(
    () => properties.filter(p => p.is_archived === 0 && p.is_superseded === 0),
    [properties]
  );

  // Reset project-local selections when switching projects
  useEffect(() => {
    setSelectedProperty(null);
    setComparisonIds([]);
    setIsComparingOpen(false);
    setSectionFilter('ALL');
    setShowAllCards(false);
  }, [currentProject?.id]);

  // Keep selectedProperty synced if properties list refreshes (e.g. after editing a plot)
  useEffect(() => {
    if (!selectedProperty) return;
    const updated = activeProperties.find(p => p.id === selectedProperty.id);
    if (updated && updated !== selectedProperty) {
      setSelectedProperty(updated);
    }
  }, [activeProperties, selectedProperty]);

  const uniqueSections = useMemo(
    () =>
      Array.from(
        new Set(
          activeProperties
            .map(p => (p.section_or_phase || '').trim())
            .filter(Boolean)
        )
      ).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    [activeProperties]
  );

  const uniqueFacings = useMemo(() => {
    const defaults = ['East', 'North', 'West', 'South'];
    const found = activeProperties.map(p => (p.facing || '').trim()).filter(Boolean);
    return Array.from(new Set([...defaults, ...found]));
  }, [activeProperties]);

  const statusCounts = useMemo(() => {
    let available = 0;
    let booked = 0;
    let sold = 0;
    let reserved = 0;
    for (const p of activeProperties) {
      const eff = String(p.effective_status || p.status || '').toUpperCase();
      if (eff === 'AVAILABLE') available++;
      else if (eff === 'BOOKED') booked++;
      else if (eff === 'SOLD' || eff === 'REGISTERED') sold++;
      else if (eff === 'RESERVED' || eff === 'BLOCKED') reserved++;
    }
    return { available, booked, sold, reserved, total: activeProperties.length };
  }, [activeProperties]);

  const filteredProperties = useMemo(() => {
    const minVal = minArea.trim() !== '' ? Number(minArea) : null;
    const maxVal = maxArea.trim() !== '' ? Number(maxArea) : null;

    return activeProperties.filter(p => {
      if (statusFilter !== 'ALL') {
        const eff = (p.effective_status || p.status || '').toUpperCase();
        if (statusFilter === 'SOLD') {
          if (eff !== 'SOLD' && eff !== 'REGISTERED') return false;
        } else if (eff !== statusFilter) {
          return false;
        }
      }
      if (facingFilter !== 'ALL' && !(p.facing || '').toLowerCase().includes(facingFilter.toLowerCase())) {
        return false;
      }
      if (sectionFilter !== 'ALL' && (p.section_or_phase || '').trim() !== sectionFilter) {
        return false;
      }
      const areaVal = Number(p.saleable_area_sqft || p.area_sqft || 0);
      if (minVal !== null && !Number.isNaN(minVal) && areaVal < minVal) {
        return false;
      }
      if (maxVal !== null && !Number.isNaN(maxVal) && (areaVal <= 0 || areaVal > maxVal)) {
        return false;
      }
      if (searchTerm.trim()) {
        const q = searchTerm.trim().toLowerCase();
        const hay = `${p.property_number} ${p.section_or_phase || ''} ${p.facing || ''} ${p.unit_type || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeProperties, statusFilter, facingFilter, sectionFilter, minArea, maxArea, searchTerm]);

  const filteredIds = useMemo(() => new Set(filteredProperties.map(p => p.id)), [filteredProperties]);
  const comparedProperties = useMemo(
    () => activeProperties.filter(p => comparisonIds.includes(p.id)),
    [activeProperties, comparisonIds]
  );

  const hasActiveFilters =
    statusFilter !== 'ALL' ||
    facingFilter !== 'ALL' ||
    sectionFilter !== 'ALL' ||
    minArea.trim() !== '' ||
    maxArea.trim() !== '' ||
    searchTerm.trim() !== '';

  const handleResetFilters = () => {
    setStatusFilter('ALL');
    setFacingFilter('ALL');
    setSectionFilter('ALL');
    setMinArea('');
    setMaxArea('');
    setSearchTerm('');
  };

  const handleToggleCompare = (propertyId: string) => {
    setCompareNotice(null);
    setComparisonIds(prev => {
      if (prev.includes(propertyId)) {
        return prev.filter(id => id !== propertyId);
      }
      if (prev.length >= 4) {
        setCompareNotice('You can compare up to 4 plots/units side-by-side at once.');
        return prev;
      }
      return [...prev, propertyId];
    });
  };

  const isApartment = currentProject?.project_type === 'APARTMENT';
  const visibleCards = showAllCards ? filteredProperties : filteredProperties.slice(0, 48);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', width: '100%' }}>
      {/* Dedicated Tenant Plot Explorer Header */}
      <div
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid rgba(212, 175, 55, 0.35)',
          borderRadius: 'var(--radius-md)',
          padding: '1.25rem',
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '1rem',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.25rem' }}>
            <Compass size={18} style={{ color: 'var(--brand-gold)' }} />
            <h3 style={{ margin: 0, fontSize: '1.2rem', color: '#fff' }}>{applicationName}</h3>
          </div>
          <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            Interactive real-estate layout, plot &amp; apartment explorer with side-by-side comparison — scoped exclusively to {organizationDisplayName}.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button className="btn btn-primary btn-sm" onClick={onOpenCreateProject} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
            <PlusCircle size={14} /> New Project
          </button>
          {currentProject && onOpenExcelImport && (
            <button className="btn btn-outline-gold btn-sm" onClick={onOpenExcelImport} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
              <FileSpreadsheet size={14} /> Import Excel
            </button>
          )}
          {currentProject && (
            <>
              <button className="btn btn-secondary btn-sm" onClick={onOpenInventoryManagement}>
                Manage Inventory
              </button>
              <button className="btn btn-secondary btn-sm" onClick={onOpenLayoutManager} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <Layers size={14} /> Layouts
              </button>
            </>
          )}
          {publicStorefrontEnabled && publicStorefrontSlug && onOpenPublicStorefront && (
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => onOpenPublicStorefront(publicStorefrontSlug)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
            >
              <ExternalLink size={14} /> Public Storefront
            </button>
          )}
        </div>
      </div>

      {/* Empty State when org has 0 projects */}
      {projects.length === 0 || !currentProject ? (
        <div
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-medium)',
            borderRadius: 'var(--radius-md)',
            padding: '2.5rem 1.5rem',
            textAlign: 'center',
          }}
        >
          <Building2 size={32} style={{ color: 'var(--brand-gold)', marginBottom: '0.65rem' }} />
          <h4 style={{ margin: '0 0 0.4rem', color: '#fff' }}>No Real-Estate Projects Registered Yet</h4>
          <p style={{ margin: '0 auto 1.1rem', maxWidth: '480px', fontSize: '0.86rem', color: 'var(--text-muted)' }}>
            Create your first plotted layout or apartment project in {organizationDisplayName} to launch interactive plot discovery and availability tracking.
          </p>
          <button className="btn btn-primary btn-sm" onClick={onOpenCreateProject}>
            + Create First Project
          </button>
        </div>
      ) : (
        <>
          {/* Project Portfolio Strip */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem' }}>
            {projects.map(p => {
              const active = p.id === currentProject.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelectProject(p.id)}
                  style={{
                    textAlign: 'left',
                    padding: '0.9rem 1rem',
                    borderRadius: 'var(--radius-md)',
                    background: active ? 'rgba(212, 175, 55, 0.14)' : 'var(--bg-surface)',
                    border: `1px solid ${active ? 'var(--brand-gold)' : 'var(--border-subtle)'}`,
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                    <span style={{ fontWeight: 700, color: '#fff', fontSize: '0.92rem' }}>{p.name}</span>
                    <span style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--brand-gold)' }}>{p.project_type}</span>
                  </div>
                  <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: '0.2rem', display: 'flex', alignItems: 'center', gap: '0.25rem' }}>
                    <MapPin size={12} /> {p.location}{p.city ? `, ${p.city}` : ''}
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.45rem' }}>
                    <strong style={{ color: 'var(--status-available)' }}>{p.stats?.available ?? 0}</strong> avail ·{' '}
                    <strong>{p.stats?.total_inventory ?? 0}</strong> total
                  </div>
                </button>
              );
            })}
          </div>

          {/* Clickable Live Availability Summary Strip */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.6rem' }}>
            {[
              { key: 'ALL', label: 'Total Units', count: statusCounts.total, color: '#fff' },
              { key: 'AVAILABLE', label: 'Available', count: statusCounts.available, color: 'var(--status-available)' },
              { key: 'BOOKED', label: 'Booked', count: statusCounts.booked, color: 'var(--status-booked)' },
              { key: 'SOLD', label: 'Sold / Reg.', count: statusCounts.sold, color: '#94a3b8' },
              { key: 'RESERVED', label: 'Reserved', count: statusCounts.reserved, color: '#38bdf8' },
            ].map(pill => {
              const active = statusFilter === pill.key;
              return (
                <button
                  key={pill.key}
                  type="button"
                  onClick={() => setStatusFilter(pill.key)}
                  style={{
                    background: active ? 'rgba(212, 175, 55, 0.12)' : 'var(--bg-surface)',
                    border: `1px solid ${active ? 'var(--brand-gold)' : 'var(--border-subtle)'}`,
                    borderRadius: 'var(--radius-sm)',
                    padding: '0.65rem 0.75rem',
                    textAlign: 'center',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ fontSize: '1.2rem', fontWeight: 800, color: pill.color }}>{pill.count}</div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                    {pill.label}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Interactive Deterministic Filter Bar (Restored Full Original Filter Set) */}
          <div
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-md)',
              padding: '0.9rem 1rem',
              display: 'flex',
              flexWrap: 'wrap',
              gap: '0.65rem',
              alignItems: 'center',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-muted)' }}>
              <Filter size={14} color="var(--brand-gold)" /> Filter {currentProject.name}:
            </span>

            <div style={{ position: 'relative', flex: '1 1 170px', minWidth: '150px' }}>
              <Search size={14} style={{ position: 'absolute', left: '0.65rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                type="text"
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                placeholder="Search plot/unit #, phase, facing..."
                style={{ width: '100%', padding: '0.45rem 0.65rem 0.45rem 2rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.84rem' }}
              />
            </div>

            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value)}
              style={{ padding: '0.45rem 0.7rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.82rem' }}
            >
              <option value="ALL">All Statuses</option>
              <option value="AVAILABLE">Available</option>
              <option value="BOOKED">Booked</option>
              <option value="SOLD">Sold / Registered</option>
              <option value="RESERVED">Reserved</option>
              <option value="BLOCKED">Blocked</option>
            </select>

            <select
              aria-label="Filter by facing"
              value={facingFilter}
              onChange={e => setFacingFilter(e.target.value)}
              style={{ padding: '0.45rem 0.7rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.82rem' }}
            >
              <option value="ALL">All Facings</option>
              {uniqueFacings.map(f => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>

            {uniqueSections.length > 0 && (
              <select
                aria-label="Filter by section or enclave"
                value={sectionFilter}
                onChange={e => setSectionFilter(e.target.value)}
                style={{ padding: '0.45rem 0.7rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.82rem' }}
              >
                <option value="ALL">All Sections / Enclaves</option>
                {uniqueSections.map(s => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            )}

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
              <input
                type="number"
                aria-label="Minimum area in sq.ft"
                placeholder="Min Sq.Ft"
                value={minArea}
                onChange={e => setMinArea(e.target.value)}
                style={{ width: '92px', padding: '0.45rem 0.55rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.82rem' }}
              />
              <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>–</span>
              <input
                type="number"
                aria-label="Maximum area in sq.ft"
                placeholder="Max Sq.Ft"
                value={maxArea}
                onChange={e => setMaxArea(e.target.value)}
                style={{ width: '92px', padding: '0.45rem 0.55rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.82rem' }}
              />
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleResetFilters}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.78rem' }}
              >
                <RotateCcw size={12} /> Reset
              </button>
            )}

            {comparisonIds.length > 0 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setIsComparingOpen(true)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
              >
                <Scale size={14} /> Compare ({comparisonIds.length})
              </button>
            )}

            <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginLeft: 'auto' }}>
              Showing <strong style={{ color: '#fff' }}>{filteredProperties.length}</strong> of {activeProperties.length} units
            </span>
          </div>

          {compareNotice && (
            <div style={{ padding: '0.55rem 0.85rem', borderRadius: 'var(--radius-sm)', background: 'rgba(212,175,55,0.12)', border: '1px solid rgba(212,175,55,0.35)', color: 'var(--brand-gold)', fontSize: '0.8rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>{compareNotice}</span>
              <button type="button" onClick={() => setCompareNotice(null)} style={{ color: 'var(--brand-gold)', fontSize: '0.75rem' }}>Dismiss</button>
            </div>
          )}

          {/* Interactive Plot Map or Apartment Tower Explorer */}
          <div
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-medium)',
              borderRadius: 'var(--radius-md)',
              padding: '1rem',
            }}
          >
            {isApartment ? (
              <ApartmentExplorer
                buildings={buildings}
                properties={filteredProperties}
                layout={layout}
                selectedProperty={selectedProperty}
                onSelectProperty={setSelectedProperty}
                comparisonIds={comparisonIds}
                onToggleCompare={handleToggleCompare}
              />
            ) : (
              <InteractiveLayoutViewer
                layout={layout}
                properties={activeProperties}
                selectedProperty={selectedProperty}
                onSelectProperty={setSelectedProperty}
                filteredPropertyIds={filteredIds}
                comparisonIds={comparisonIds}
                onToggleCompare={handleToggleCompare}
                statusFilter={statusFilter}
                onStatusFilterChange={setStatusFilter}
              />
            )}
          </div>

          {/* Quick Property Cards Grid with Compare, ₹/sq.ft, Edit & Map Pin */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#fff' }}>
                Interactive Unit Cards ({filteredProperties.length} matching)
              </span>
              {filteredProperties.length > 48 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowAllCards(v => !v)}
                  style={{ fontSize: '0.76rem' }}
                >
                  {showAllCards ? 'Show First 48' : `Show All ${filteredProperties.length} Units`}
                </button>
              )}
            </div>

            {filteredProperties.length === 0 ? (
              <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
                No plots or units match the active filters.
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(195px, 1fr))', gap: '0.65rem' }}>
                {visibleCards.map(p => {
                  const st = (p.effective_status || p.status || 'AVAILABLE').toUpperCase();
                  const color =
                    st === 'AVAILABLE'
                      ? 'var(--status-available)'
                      : st === 'BOOKED'
                        ? 'var(--status-booked)'
                        : st === 'RESERVED'
                          ? '#38bdf8'
                          : '#94a3b8';
                  const isComp = comparisonIds.includes(p.id);
                  const isSel = selectedProperty?.id === p.id;
                  const areaVal = Number(p.saleable_area_sqft || p.area_sqft || 0);
                  const priceVal = p.price !== null && p.price !== undefined ? Number(p.price) : null;
                  const ppsf = priceVal && areaVal > 0 ? Math.round(priceVal / areaVal) : null;

                  return (
                    <div
                      key={p.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedProperty(p)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedProperty(p);
                        }
                      }}
                      style={{
                        textAlign: 'left',
                        padding: '0.75rem',
                        borderRadius: 'var(--radius-sm)',
                        background: isSel ? 'rgba(212,175,55,0.12)' : 'var(--bg-surface)',
                        border: `1px solid ${isSel ? 'var(--brand-gold)' : isComp ? 'rgba(56,189,248,0.55)' : 'var(--border-subtle)'}`,
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '0.28rem',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.35rem' }}>
                        <strong style={{ color: '#fff', fontSize: '0.88rem' }}>
                          {p.property_type === 'APARTMENT' ? `Unit ${p.property_number}` : `Plot ${p.property_number}`}
                        </strong>
                        <span style={{ fontSize: '0.66rem', fontWeight: 700, color }}>{st}</span>
                      </div>

                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                        {areaVal > 0 ? `${areaVal.toLocaleString('en-IN')} sq.ft` : 'Area N/A'}
                        {p.facing ? ` • ${p.facing}` : ''}
                      </div>

                      {p.section_or_phase && (
                        <div style={{ fontSize: '0.7rem', color: '#7dd3fc' }}>{p.section_or_phase}</div>
                      )}

                      {priceVal && priceVal > 0 ? (
                        <div style={{ fontSize: '0.78rem', color: 'var(--brand-gold)', fontWeight: 600 }}>
                          ₹{priceVal.toLocaleString('en-IN')}
                          {ppsf ? (
                            <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 400, marginLeft: '0.3rem' }}>
                              (₹{ppsf.toLocaleString('en-IN')}/sq.ft)
                            </span>
                          ) : null}
                        </div>
                      ) : null}

                      <div style={{ display: 'flex', gap: '0.35rem', marginTop: '0.3rem', paddingTop: '0.35rem', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            handleToggleCompare(p.id);
                          }}
                          style={{
                            flex: 1,
                            fontSize: '0.68rem',
                            padding: '0.2rem 0.35rem',
                            borderRadius: '4px',
                            border: `1px solid ${isComp ? '#38bdf8' : 'var(--border-subtle)'}`,
                            background: isComp ? 'rgba(56,189,248,0.18)' : 'transparent',
                            color: isComp ? '#7dd3fc' : 'var(--text-secondary)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '0.25rem',
                            cursor: 'pointer',
                          }}
                          title="Compare up to 4 units"
                        >
                          {isComp ? <Check size={10} /> : <Scale size={10} />}
                          {isComp ? 'Comparing' : 'Compare'}
                        </button>
                        {onEditProperty && (
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              onEditProperty(p);
                            }}
                            style={{
                              fontSize: '0.68rem',
                              padding: '0.2rem 0.45rem',
                              borderRadius: '4px',
                              border: '1px solid var(--border-subtle)',
                              background: 'transparent',
                              color: 'var(--text-secondary)',
                              cursor: 'pointer',
                            }}
                            title="Edit plot details"
                          >
                            <Edit3 size={11} />
                          </button>
                        )}
                        {onOpenMapper && (
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              onOpenMapper(p);
                            }}
                            style={{
                              fontSize: '0.68rem',
                              padding: '0.2rem 0.45rem',
                              borderRadius: '4px',
                              border: '1px solid var(--border-subtle)',
                              background: 'transparent',
                              color: 'var(--brand-gold)',
                              cursor: 'pointer',
                            }}
                            title="Map plot coordinates on layout"
                          >
                            <MapPin size={11} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Restored Original Layout Intelligence Observations Panel */}
          {layoutAnalysis && (
            <div style={{ background: 'var(--bg-surface)', padding: '1.25rem', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <span style={{ fontSize: '0.7rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                    <Sparkles size={12} /> Official Layout Visual Grounding
                  </span>
                  <h4 style={{ fontSize: '1.02rem', color: '#fff', margin: '0.15rem 0 0' }}>
                    Layout Intelligence ({layoutAnalysis.projectName || currentProject.name})
                  </h4>
                </div>
                {layoutAnalysis.confidence?.overall != null && (
                  <span className="badge badge-available" style={{ fontSize: '0.72rem' }}>
                    Confidence: {(Number(layoutAnalysis.confidence.overall) * 100).toFixed(0)}%
                  </span>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '0.85rem' }}>
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.9rem', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.4rem' }}>
                    Roads &amp; Corridors ({layoutAnalysis.roads?.length || 0})
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.15rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    {(layoutAnalysis.roads || []).map((r: string, idx: number) => <li key={idx}>{r}</li>)}
                  </ul>
                </div>
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.9rem', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.4rem' }}>
                    Parks &amp; OSR Reserves ({layoutAnalysis.parks?.length || 0})
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.15rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    {(layoutAnalysis.parks || []).map((pk: string, idx: number) => <li key={idx}>{pk}</li>)}
                  </ul>
                </div>
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.9rem', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.4rem' }}>
                    Approved Utilities &amp; Infrastructure
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.15rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    {(layoutAnalysis.amenities || []).map((a: string, idx: number) => <li key={idx}>{a}</li>)}
                  </ul>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {selectedProperty && (
        <PropertyDetailSheet
          property={selectedProperty}
          onClose={() => setSelectedProperty(null)}
          enquireLabel="Open in Plot Inventory"
          onEnquire={() => {
            setSelectedProperty(null);
            onOpenInventoryManagement();
          }}
          onEditProperty={
            onEditProperty
              ? p => {
                  setSelectedProperty(null);
                  onEditProperty(p);
                }
              : undefined
          }
          onMapCoordinates={
            onOpenMapper
              ? p => {
                  setSelectedProperty(null);
                  onOpenMapper(p);
                }
              : undefined
          }
          onToggleCompare={handleToggleCompare}
          isComparing={comparisonIds.includes(selectedProperty.id)}
        />
      )}

      {isComparingOpen && comparedProperties.length > 0 && (
        <PropertyComparisonModal
          properties={comparedProperties}
          onClose={() => setIsComparingOpen(false)}
          onRemove={id => setComparisonIds(prev => prev.filter(item => item !== id))}
          onClear={() => {
            setComparisonIds([]);
            setIsComparingOpen(false);
          }}
          onEnquire={prop => {
            setIsComparingOpen(false);
            if (onEditProperty) onEditProperty(prop);
            else onOpenInventoryManagement();
          }}
        />
      )}
    </div>
  );
};
