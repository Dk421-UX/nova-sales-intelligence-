import React, { useMemo, useState } from 'react';
import { Building, LayoutPlan, Project, Property } from '../../types/models.ts';
import { InteractiveLayoutViewer } from '../Customer/InteractiveLayoutViewer.tsx';
import { ApartmentExplorer } from '../Customer/ApartmentExplorer.tsx';
import { PropertyDetailSheet } from '../Customer/PropertyDetailSheet.tsx';
import {
  Compass,
  MapPin,
  Filter,
  Layers,
  PlusCircle,
  ExternalLink,
  Search,
  Building2,
} from 'lucide-react';

interface TenantPlotExplorerWorkspaceProps {
  applicationName: string;
  organizationDisplayName: string;
  projects: Project[];
  currentProject?: Project;
  properties: Property[];
  layout: LayoutPlan | null;
  buildings: Building[];
  publicStorefrontSlug?: string;
  publicStorefrontEnabled?: boolean;
  onSelectProject: (projectId: string) => void;
  onOpenCreateProject: () => void;
  onOpenInventoryManagement: () => void;
  onOpenLayoutManager: () => void;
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
  publicStorefrontSlug,
  publicStorefrontEnabled,
  onSelectProject,
  onOpenCreateProject,
  onOpenInventoryManagement,
  onOpenLayoutManager,
  onOpenPublicStorefront,
}) => {
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [facingFilter, setFacingFilter] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [selectedProperty, setSelectedProperty] = useState<Property | null>(null);

  const filteredProperties = useMemo(() => {
    return properties.filter(p => {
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
      if (searchTerm.trim()) {
        const q = searchTerm.trim().toLowerCase();
        const hay = `${p.property_number} ${p.section_or_phase || ''} ${p.facing || ''} ${p.unit_type || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [properties, statusFilter, facingFilter, searchTerm]);

  const filteredIds = useMemo(() => new Set(filteredProperties.map(p => p.id)), [filteredProperties]);
  const isApartment = currentProject?.project_type === 'APARTMENT';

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
            Dedicated real-estate project, plot &amp; apartment discovery module scoped exclusively to {organizationDisplayName}.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button className="btn btn-primary btn-sm" onClick={onOpenCreateProject} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
            <PlusCircle size={14} /> New Project
          </button>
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
              className="btn btn-outline-gold btn-sm"
              onClick={() => onOpenPublicStorefront(publicStorefrontSlug)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
            >
              <ExternalLink size={14} /> Open Public Storefront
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

          {/* Interactive Filter Bar */}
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
              <Filter size={14} /> Filter {currentProject.name}:
            </span>

            <div style={{ position: 'relative', flex: '1 1 180px', minWidth: '160px' }}>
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
              style={{ padding: '0.45rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.84rem' }}
            >
              <option value="ALL">All Statuses</option>
              <option value="AVAILABLE">Available</option>
              <option value="BOOKED">Booked</option>
              <option value="SOLD">Sold / Registered</option>
              <option value="RESERVED">Reserved</option>
            </select>

            <select
              aria-label="Filter by facing"
              value={facingFilter}
              onChange={e => setFacingFilter(e.target.value)}
              style={{ padding: '0.45rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', fontSize: '0.84rem' }}
            >
              <option value="ALL">All Facings</option>
              <option value="North">North</option>
              <option value="South">South</option>
              <option value="East">East</option>
              <option value="West">West</option>
            </select>

            <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginLeft: 'auto' }}>
              Showing <strong style={{ color: '#fff' }}>{filteredProperties.length}</strong> of {properties.length} units
            </span>
          </div>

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
                comparisonIds={[]}
                onToggleCompare={() => {}}
              />
            ) : (
              <InteractiveLayoutViewer
                layout={layout}
                properties={properties}
                selectedProperty={selectedProperty}
                onSelectProperty={setSelectedProperty}
                filteredPropertyIds={filteredIds}
                comparisonIds={[]}
                onToggleCompare={() => {}}
                statusFilter={statusFilter}
                onStatusFilterChange={setStatusFilter}
              />
            )}
          </div>

          {/* Quick Property Cards Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))', gap: '0.65rem' }}>
            {filteredProperties.slice(0, 48).map(p => {
              const st = (p.effective_status || p.status || 'AVAILABLE').toUpperCase();
              const color = st === 'AVAILABLE' ? 'var(--status-available)' : st === 'BOOKED' ? 'var(--status-booked)' : '#94a3b8';
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelectedProperty(p)}
                  style={{
                    textAlign: 'left',
                    padding: '0.75rem',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ color: '#fff', fontSize: '0.88rem' }}>
                      {p.property_type === 'APARTMENT' ? `Unit ${p.property_number}` : `Plot ${p.property_number}`}
                    </strong>
                    <span style={{ fontSize: '0.68rem', fontWeight: 700, color }}>{st}</span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                    {p.area_sqft ? `${p.area_sqft} sq.ft` : 'Area N/A'} {p.facing ? `• ${p.facing}` : ''}
                  </div>
                  {p.price ? (
                    <div style={{ fontSize: '0.78rem', color: 'var(--brand-gold)', fontWeight: 600, marginTop: '0.2rem' }}>
                      ₹{Number(p.price).toLocaleString('en-IN')}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
        </>
      )}

      {selectedProperty && (
        <PropertyDetailSheet
          property={selectedProperty}
          onClose={() => setSelectedProperty(null)}
          onEnquire={() => {
            setSelectedProperty(null);
            onOpenInventoryManagement();
          }}
          onToggleCompare={() => {}}
          isComparing={false}
        />
      )}
    </div>
  );
};
