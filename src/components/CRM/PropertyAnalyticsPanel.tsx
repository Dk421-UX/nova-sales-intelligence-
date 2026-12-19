import React, { useMemo } from 'react';
import { Project, Property } from '../../types/models.ts';
import {
  BarChart3,
  Building2,
  CheckCircle2,
  Compass,
  Layers,
  MapPin,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react';

interface PropertyAnalyticsPanelProps {
  organizationDisplayName: string;
  projects: Project[];
  currentProject?: Project;
  properties: Property[];
  projectHealth: any | null;
  layoutAnalysis: any | null;
  onSelectProject: (projectId: string) => void;
  onOpenExplorer?: () => void;
  onOpenImport?: () => void;
}

export const PropertyAnalyticsPanel: React.FC<PropertyAnalyticsPanelProps> = ({
  organizationDisplayName,
  projects,
  currentProject,
  properties,
  projectHealth,
  layoutAnalysis,
  onSelectProject,
  onOpenExplorer,
  onOpenImport,
}) => {
  const activeProps = useMemo(
    () => properties.filter(p => p.is_archived === 0 && p.is_superseded === 0),
    [properties]
  );

  // Portfolio-wide totals from authoritative project stats
  const portfolioStats = useMemo(() => {
    let totalUnits = 0;
    let available = 0;
    let booked = 0;
    let sold = 0;
    let reserved = 0;
    for (const p of projects) {
      const s = p.stats || { total_inventory: 0, available: 0, booked: 0, sold: 0, registered: 0, reserved: 0 };
      totalUnits += Number(s.total_inventory || 0);
      available += Number(s.available || 0);
      booked += Number(s.booked || 0);
      sold += Number(s.sold || 0) + Number(s.registered || 0);
      reserved += Number(s.reserved || 0);
    }
    const soldOrBooked = booked + sold;
    const absorptionPct = totalUnits > 0 ? Math.round((soldOrBooked / totalUnits) * 100) : 0;
    return { totalUnits, available, booked, sold, reserved, absorptionPct };
  }, [projects]);

  // Active project deep analytics from live DB property rows
  const projectMetrics = useMemo(() => {
    const total = activeProps.length;
    const withArea = activeProps.filter(p => Number(p.saleable_area_sqft || p.area_sqft || 0) > 0);
    const totalAreaSqft = withArea.reduce((acc, p) => acc + Number(p.saleable_area_sqft || p.area_sqft || 0), 0);
    const avgAreaSqft = withArea.length > 0 ? Math.round(totalAreaSqft / withArea.length) : 0;

    const withPrice = activeProps.filter(p => p.price !== null && p.price !== undefined && Number(p.price) > 0);
    const totalPriceValue = withPrice.reduce((acc, p) => acc + Number(p.price || 0), 0);
    const pricedWithArea = withPrice.filter(p => Number(p.saleable_area_sqft || p.area_sqft || 0) > 0);
    const avgPricePerSqft =
      pricedWithArea.length > 0
        ? Math.round(
            pricedWithArea.reduce((acc, p) => acc + Number(p.price || 0), 0) /
              pricedWithArea.reduce((acc, p) => acc + Number(p.saleable_area_sqft || p.area_sqft || 0), 0)
          )
        : 0;

    const withFacing = activeProps.filter(p => Boolean(p.facing && p.facing.trim())).length;
    const mappedCoords = activeProps.filter(
      p => Boolean(p.geometry && (p.geometry.center_x != null || p.geometry.polygon_points || p.geometry.svg_path))
    ).length;

    const facingMap = new Map<string, number>();
    for (const p of activeProps) {
      const f = (p.facing || '').trim() || 'Unspecified';
      facingMap.set(f, (facingMap.get(f) || 0) + 1);
    }
    const facingBreakdown = Array.from(facingMap.entries())
      .map(([facing, count]) => ({ facing, count, pct: total > 0 ? Math.round((count / total) * 100) : 0 }))
      .sort((a, b) => b.count - a.count);

    const areaBuckets = [
      { label: '< 1,000 sq.ft', count: 0 },
      { label: '1,000 – 1,499 sq.ft', count: 0 },
      { label: '1,500 – 2,499 sq.ft', count: 0 },
      { label: '2,500+ sq.ft', count: 0 },
      { label: 'Area Pending', count: 0 },
    ];
    for (const p of activeProps) {
      const a = Number(p.saleable_area_sqft || p.area_sqft || 0);
      if (a <= 0) areaBuckets[4].count++;
      else if (a < 1000) areaBuckets[0].count++;
      else if (a < 1500) areaBuckets[1].count++;
      else if (a < 2500) areaBuckets[2].count++;
      else areaBuckets[3].count++;
    }

    const sectionMap = new Map<string, { total: number; available: number }>();
    for (const p of activeProps) {
      const sec = (p.section_or_phase || '').trim() || 'Primary Layout';
      const cur = sectionMap.get(sec) || { total: 0, available: 0 };
      cur.total += 1;
      if (String(p.effective_status || p.status || '').toUpperCase() === 'AVAILABLE') {
        cur.available += 1;
      }
      sectionMap.set(sec, cur);
    }
    const sectionBreakdown = Array.from(sectionMap.entries())
      .map(([section, data]) => ({ section, ...data }))
      .sort((a, b) => b.total - a.total);

    return {
      total,
      totalAreaSqft,
      avgAreaSqft,
      withPriceCount: withPrice.length,
      totalPriceValue,
      avgPricePerSqft,
      areaPct: total > 0 ? Math.round((withArea.length / total) * 100) : 0,
      facingPct: total > 0 ? Math.round((withFacing / total) * 100) : 0,
      pricePct: total > 0 ? Math.round((withPrice.length / total) * 100) : 0,
      mappedPct: total > 0 ? Math.round((mappedCoords / total) * 100) : 0,
      facingBreakdown,
      areaBuckets,
      sectionBreakdown,
    };
  }, [activeProps]);

  if (projects.length === 0) {
    return (
      <div
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-medium)',
          borderRadius: 'var(--radius-md)',
          padding: '2.5rem 1.5rem',
          textAlign: 'center',
        }}
      >
        <BarChart3 size={34} color="var(--brand-gold)" style={{ marginBottom: '0.65rem' }} />
        <h4 style={{ margin: '0 0 0.4rem', color: '#fff' }}>No Property Analytics Yet</h4>
        <p style={{ margin: '0 auto 1rem', maxWidth: 460, fontSize: '0.86rem', color: 'var(--text-muted)' }}>
          Create your first project or import plot inventory from Excel in {organizationDisplayName} to generate real-time inventory analytics and readiness scores.
        </p>
        {onOpenImport && (
          <button type="button" className="btn btn-primary btn-sm" onClick={onOpenImport}>
            Import Properties from Excel
          </button>
        )}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Portfolio KPI Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.75rem' }}>
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', fontWeight: 600 }}>Portfolio Projects</div>
          <div style={{ fontSize: '1.65rem', fontWeight: 800, color: '#fff', marginTop: '0.25rem' }}>{projects.length}</div>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', marginTop: '0.15rem' }}>{portfolioStats.totalUnits.toLocaleString('en-IN')} total units</div>
        </div>

        <div style={{ background: 'var(--bg-surface)', border: '1px solid rgba(16,185,129,0.35)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
          <div style={{ fontSize: '0.7rem', color: 'var(--status-available)', textTransform: 'uppercase', fontWeight: 600 }}>Available Units</div>
          <div style={{ fontSize: '1.65rem', fontWeight: 800, color: 'var(--status-available)', marginTop: '0.25rem' }}>{portfolioStats.available.toLocaleString('en-IN')}</div>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', marginTop: '0.15rem' }}>
            {portfolioStats.totalUnits > 0 ? `${Math.round((portfolioStats.available / portfolioStats.totalUnits) * 100)}% of inventory` : '0%'}
          </div>
        </div>

        <div style={{ background: 'var(--bg-surface)', border: '1px solid rgba(245,158,11,0.35)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
          <div style={{ fontSize: '0.7rem', color: 'var(--status-booked)', textTransform: 'uppercase', fontWeight: 600 }}>Booked &amp; Sold</div>
          <div style={{ fontSize: '1.65rem', fontWeight: 800, color: '#fff', marginTop: '0.25rem' }}>
            {(portfolioStats.booked + portfolioStats.sold).toLocaleString('en-IN')}
          </div>
          <div style={{ fontSize: '0.74rem', color: 'var(--brand-gold)', marginTop: '0.15rem' }}>
            {portfolioStats.absorptionPct}% absorption ({portfolioStats.booked} booked · {portfolioStats.sold} sold)
          </div>
        </div>

        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', fontWeight: 600 }}>
            Avg Plot / Unit Area
          </div>
          <div style={{ fontSize: '1.5rem', fontWeight: 800, color: '#fff', marginTop: '0.25rem' }}>
            {projectMetrics.avgAreaSqft > 0 ? `${projectMetrics.avgAreaSqft.toLocaleString('en-IN')} sq.ft` : '—'}
          </div>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', marginTop: '0.15rem' }}>
            {currentProject?.name || 'Active project'} ({projectMetrics.totalAreaSqft.toLocaleString('en-IN')} total sq.ft)
          </div>
        </div>

        <div style={{ background: 'var(--bg-surface)', border: '1px solid rgba(212,175,55,0.35)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
          <div style={{ fontSize: '0.7rem', color: 'var(--brand-gold)', textTransform: 'uppercase', fontWeight: 600 }}>Avg Price / Sq.Ft</div>
          <div style={{ fontSize: '1.5rem', fontWeight: 800, color: 'var(--brand-gold)', marginTop: '0.25rem' }}>
            {projectMetrics.avgPricePerSqft > 0 ? `₹${projectMetrics.avgPricePerSqft.toLocaleString('en-IN')}` : '—'}
          </div>
          <div style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', marginTop: '0.15rem' }}>
            {projectMetrics.withPriceCount > 0
              ? `${projectMetrics.withPriceCount} priced unit(s)`
              : 'Add pricing via Edit or Excel import'}
          </div>
        </div>
      </div>

      {/* Project-wise Portfolio Performance Table */}
      <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.9rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <TrendingUp size={17} color="var(--brand-gold)" />
            <h4 style={{ margin: 0, color: '#fff', fontSize: '1.02rem' }}>Project-wise Inventory &amp; Absorption</h4>
          </div>
          {onOpenExplorer && currentProject && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenExplorer}>
              <Compass size={13} /> Open {currentProject.name} in Plot Explorer
            </button>
          )}
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Type</th>
                <th>Location</th>
                <th>Total</th>
                <th>Available</th>
                <th>Booked</th>
                <th>Sold / Reg.</th>
                <th>Absorption</th>
              </tr>
            </thead>
            <tbody>
              {projects.map(p => {
                const total = Number(p.stats?.total_inventory || 0);
                const avail = Number(p.stats?.available || 0);
                const booked = Number(p.stats?.booked || 0);
                const sold = Number(p.stats?.sold || 0) + Number(p.stats?.registered || 0);
                const abs = total > 0 ? Math.round(((booked + sold) / total) * 100) : 0;
                const isSelected = currentProject?.id === p.id;
                return (
                  <tr
                    key={p.id}
                    onClick={() => onSelectProject(p.id)}
                    style={{
                      cursor: 'pointer',
                      background: isSelected ? 'rgba(212,175,55,0.08)' : undefined,
                    }}
                  >
                    <td style={{ fontWeight: 700, color: isSelected ? 'var(--brand-gold)' : '#fff' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                        <Building2 size={13} /> {p.name}
                      </span>
                    </td>
                    <td><span className="badge badge-plot">{p.project_type}</span></td>
                    <td style={{ color: 'var(--text-secondary)' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <MapPin size={12} /> {p.location}{p.city ? `, ${p.city}` : ''}
                      </span>
                    </td>
                    <td style={{ fontWeight: 700, color: '#fff' }}>{total}</td>
                    <td style={{ fontWeight: 700, color: 'var(--status-available)' }}>{avail}</td>
                    <td style={{ fontWeight: 600, color: 'var(--status-booked)' }}>{booked}</td>
                    <td style={{ color: '#94a3b8' }}>{sold}</td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 110 }}>
                        <div style={{ flex: 1, height: 6, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                          <div style={{ width: `${abs}%`, height: '100%', background: 'var(--brand-gold)' }} />
                        </div>
                        <span style={{ fontSize: '0.76rem', color: '#fff', fontWeight: 600 }}>{abs}%</span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Active Project Distributions (Facing, Area Tiers, Enclaves, Data Completeness) */}
      {currentProject && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem' }}>
          {/* Facing Orientation Mix */}
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', padding: '1.15rem' }}>
            <h5 style={{ margin: '0 0 0.75rem', color: 'var(--brand-gold)', fontSize: '0.88rem', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Facing Distribution ({currentProject.name})
            </h5>
            {projectMetrics.facingBreakdown.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>No active inventory records in this project.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                {projectMetrics.facingBreakdown.slice(0, 8).map(item => (
                  <div key={item.facing} style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                      <span style={{ color: '#fff', fontWeight: 600 }}>{item.facing}</span>
                      <span style={{ color: 'var(--text-secondary)' }}>{item.count} ({item.pct}%)</span>
                    </div>
                    <div style={{ height: 5, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                      <div style={{ width: `${item.pct}%`, height: '100%', background: 'var(--status-available)' }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Plot Size / Area Tiers */}
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', padding: '1.15rem' }}>
            <h5 style={{ margin: '0 0 0.75rem', color: 'var(--brand-gold)', fontSize: '0.88rem', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Area Size Distribution
            </h5>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
              {projectMetrics.areaBuckets.map(b => {
                const pct = projectMetrics.total > 0 ? Math.round((b.count / projectMetrics.total) * 100) : 0;
                return (
                  <div key={b.label} style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                      <span style={{ color: '#fff', fontWeight: 600 }}>{b.label}</span>
                      <span style={{ color: 'var(--text-secondary)' }}>{b.count} ({pct}%)</span>
                    </div>
                    <div style={{ height: 5, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                      <div style={{ width: `${pct}%`, height: '100%', background: '#38bdf8' }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Data Completeness & Mapping Coverage */}
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', padding: '1.15rem' }}>
            <h5 style={{ margin: '0 0 0.75rem', color: 'var(--brand-gold)', fontSize: '0.88rem', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Data Completeness ({projectMetrics.total} Units)
            </h5>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              {[
                { label: 'Plot / Unit Area Recorded', pct: projectMetrics.areaPct },
                { label: 'Facing Direction Recorded', pct: projectMetrics.facingPct },
                { label: 'Pricing Populated', pct: projectMetrics.pricePct },
                { label: 'Mapped on Interactive Layout', pct: projectMetrics.mappedPct },
              ].map(metric => (
                <div key={metric.label} style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                    <span style={{ color: '#fff' }}>{metric.label}</span>
                    <span style={{ fontWeight: 700, color: metric.pct >= 80 ? 'var(--status-available)' : metric.pct >= 40 ? 'var(--brand-gold)' : '#f87171' }}>
                      {metric.pct}%
                    </span>
                  </div>
                  <div style={{ height: 5, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${metric.pct}%`,
                        height: '100%',
                        background: metric.pct >= 80 ? 'var(--status-available)' : metric.pct >= 40 ? 'var(--brand-gold)' : '#f87171',
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Project Readiness & Layout Intelligence (Preserved Project Health Standard) */}
      {currentProject && (
        <div style={{ background: 'var(--bg-surface)', padding: '1.25rem', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-medium)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem', marginBottom: '1rem' }}>
            <div>
              <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                <ShieldCheck size={13} /> Deterministic Quality Standard
              </span>
              <h4 style={{ fontSize: '1.15rem', color: '#fff', margin: '0.2rem 0 0' }}>
                {currentProject.name} • Project Health &amp; Readiness Assessment
              </h4>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div
                style={{
                  fontSize: '1.65rem',
                  fontWeight: 800,
                  color:
                    (projectHealth?.readinessScore ?? 100) >= 90
                      ? 'var(--status-available)'
                      : (projectHealth?.readinessScore ?? 100) >= 60
                        ? 'var(--brand-gold)'
                        : '#ef4444',
                }}
              >
                {projectHealth?.readinessScore ?? 100}%
              </div>
              <span
                className={`badge ${
                  projectHealth?.readinessStatus === 'READY'
                    ? 'badge-available'
                    : projectHealth?.readinessStatus === 'NEEDS_ATTENTION'
                      ? 'badge-draft'
                      : 'badge-sold'
                }`}
              >
                {projectHealth?.readinessStatus ?? 'READY'}
              </span>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.8rem', background: 'var(--bg-surface-raised)', padding: '1rem', borderRadius: 'var(--radius-sm)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <CheckCircle2 size={17} color={projectHealth?.checklist?.projectInfo ? 'var(--status-available)' : '#ef4444'} />
              <div>
                <div style={{ fontSize: '0.84rem', fontWeight: 600, color: '#fff' }}>Master Metadata</div>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Name, Location, Highlights</div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <CheckCircle2 size={17} color={projectHealth?.checklist?.layoutPublished ? 'var(--status-available)' : '#ef4444'} />
              <div>
                <div style={{ fontSize: '0.84rem', fontWeight: 600, color: '#fff' }}>Official CAD Layout</div>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{projectHealth?.layoutStatus || 'Pending'}</div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <CheckCircle2 size={17} color={projectHealth?.checklist?.layoutAnalysisVerified ? 'var(--status-available)' : 'var(--brand-gold)'} />
              <div>
                <div style={{ fontSize: '0.84rem', fontWeight: 600, color: '#fff' }}>Layout Intelligence</div>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{projectHealth?.layoutAnalysisStatus || 'Pending'}</div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
              <CheckCircle2 size={17} color={projectHealth?.checklist?.cleanDataQuality ? 'var(--status-available)' : '#ef4444'} />
              <div>
                <div style={{ fontSize: '0.84rem', fontWeight: 600, color: '#fff' }}>Clean Data Quality</div>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Duplicate &amp; Extent Check</div>
              </div>
            </div>
          </div>

          {layoutAnalysis && (
            <div style={{ marginTop: '1rem', paddingTop: '1rem', borderTop: '1px solid var(--border-subtle)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <Layers size={15} color="var(--brand-gold)" />
                  <strong style={{ color: '#fff', fontSize: '0.92rem' }}>
                    Layout Intelligence Observations ({layoutAnalysis.projectName || currentProject.name})
                  </strong>
                </div>
                {layoutAnalysis.confidence?.overall != null && (
                  <span className="badge badge-available" style={{ fontSize: '0.72rem' }}>
                    Confidence: {(Number(layoutAnalysis.confidence.overall) * 100).toFixed(0)}%
                  </span>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '0.85rem' }}>
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.4rem' }}>
                    Roads &amp; Corridors ({layoutAnalysis.roads?.length || 0})
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                    {(layoutAnalysis.roads || []).map((r: string, idx: number) => <li key={idx}>{r}</li>)}
                  </ul>
                </div>
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.4rem' }}>
                    Parks &amp; OSR Reserves ({layoutAnalysis.parks?.length || 0})
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                    {(layoutAnalysis.parks || []).map((p: string, idx: number) => <li key={idx}>{p}</li>)}
                  </ul>
                </div>
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)' }}>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.4rem' }}>
                    Approved Utilities &amp; Infrastructure
                  </div>
                  <ul style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                    {(layoutAnalysis.amenities || []).map((a: string, idx: number) => <li key={idx}>{a}</li>)}
                  </ul>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
