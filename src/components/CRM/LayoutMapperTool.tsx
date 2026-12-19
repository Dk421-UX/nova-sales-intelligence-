import React, { useEffect, useState, useRef } from 'react';
import { Property, LayoutPlan } from '../../types/models.ts';
import { api } from '../../services/api.ts';
import { sanitizeSvgForRender } from '../../utils/sanitizeSvg.ts';
import { X, Save, CheckCircle2, Crosshair, AlertTriangle, RotateCcw } from 'lucide-react';

interface LayoutMapperToolProps {
  property: Property;
  layout: LayoutPlan | null;
  onClose: () => void;
  onSaved: () => void;
}

export const LayoutMapperTool: React.FC<LayoutMapperToolProps> = ({
  property,
  layout,
  onClose,
  onSaved
}) => {
  const initialGeom = property.geometry;
  const vbParts = String(layout?.viewbox || '0 0 1191 842').trim().split(/[\s,]+/).map(Number);
  const vbW = vbParts.length === 4 && vbParts[2] > 0 ? vbParts[2] : 1191;
  const vbH = vbParts.length === 4 && vbParts[3] > 0 ? vbParts[3] : 842;

  const [mode, setMode] = useState<'RECT' | 'POLYGON'>(
    Array.isArray(initialGeom?.polygon_points) && initialGeom.polygon_points.length >= 3 ? 'POLYGON' : 'RECT'
  );
  const [polygonPts, setPolygonPts] = useState<number[][]>(
    Array.isArray(initialGeom?.polygon_points) && initialGeom.polygon_points.length >= 3
      ? initialGeom.polygon_points
      : []
  );
  const [centerX, setCenterX] = useState(initialGeom?.center_x || Math.round(vbW / 2));
  const [centerY, setCenterY] = useState(initialGeom?.center_y || Math.round(vbH / 2));
  const [width, setWidth] = useState(50);
  const [height, setHeight] = useState(40);
  const [isSaving, setIsSaving] = useState(false);
  const [successMsg, setSuccessMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isSaving, onClose]);

  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const clickX = Math.round(((e.clientX - rect.left) / rect.width) * vbW);
    const clickY = Math.round(((e.clientY - rect.top) / rect.height) * vbH);
    setErrorMsg('');

    if (mode === 'POLYGON') {
      setPolygonPts(prev => [...prev, [clickX, clickY]]);
    } else {
      setCenterX(clickX);
      setCenterY(clickY);
    }
  };

  const activePoints =
    mode === 'POLYGON'
      ? polygonPts
      : [
          [centerX - Math.round(width / 2), centerY - Math.round(height / 2)],
          [centerX + Math.round(width / 2), centerY - Math.round(height / 2)],
          [centerX + Math.round(width / 2), centerY + Math.round(height / 2)],
          [centerX - Math.round(width / 2), centerY + Math.round(height / 2)],
        ];

  const computedCenter =
    activePoints.length > 0
      ? [
          Math.round(activePoints.reduce((s, p) => s + p[0], 0) / activePoints.length),
          Math.round(activePoints.reduce((s, p) => s + p[1], 0) / activePoints.length),
        ]
      : [centerX, centerY];

  const handleSave = async () => {
    if (!layout) return;
    if (activePoints.length < 3) {
      setErrorMsg('Please plot at least 3 polygon vertices before saving.');
      return;
    }
    setIsSaving(true);
    setErrorMsg('');

    try {
      await api.savePropertyGeometry(property.id, layout.id, {
        geometry_type: 'POLYGON',
        polygon_points: activePoints,
        center_x: computedCenter[0],
        center_y: computedCenter[1],
        label_x: computedCenter[0],
        label_y: computedCenter[1]
      });

      setSuccessMsg('Validated plot geometry saved successfully.');
      setTimeout(() => {
        onSaved();
        onClose();
      }, 800);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save geometry. Check polygon bounds and sibling plot overlaps.');
    } finally {
      setIsSaving(false);
    }
  };

  const rasterUrl = layout?.image_url && !layout.image_url.toLowerCase().endsWith('.pdf') ? layout.image_url : null;

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="layout-mapper-title"
      onClick={() => !isSaving && onClose()}
    >
      <div className="modal-content" style={{ maxWidth: '980px' }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
            <Crosshair size={20} color="var(--brand-gold)" />
            <div>
              <h3 id="layout-mapper-title" style={{ fontSize: '1.15rem', color: '#fff', margin: 0 }}>
                Plot Layout Geometry Mapper: {property.property_number}
              </h3>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                Server-validated polygon mapping (bounds, self-intersection &amp; sibling overlap protected)
              </span>
            </div>
          </div>
          <button type="button" aria-label="Close Layout Mapper" onClick={onClose} style={{ color: 'var(--text-muted)' }}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <button
                type="button"
                className={`btn btn-sm ${mode === 'RECT' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setMode('RECT')}
              >
                Rectangle Quick-Place
              </button>
              <button
                type="button"
                className={`btn btn-sm ${mode === 'POLYGON' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setMode('POLYGON')}
              >
                Custom Polygon ({polygonPts.length} pts)
              </button>
              {mode === 'POLYGON' && polygonPts.length > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setPolygonPts([])}
                >
                  <RotateCcw size={13} /> Clear Points
                </button>
              )}
            </div>
            <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
              Canvas: {vbW} × {vbH} px {rasterUrl ? '• Raster Layout Active' : layout?.svg_content ? '• Vector SVG Active' : '• Reference Grid'}
            </span>
          </div>

          {successMsg && (
            <div style={{ background: 'var(--status-available-bg)', color: 'var(--status-available)', padding: '0.6rem 0.9rem', borderRadius: 'var(--radius-sm)', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <CheckCircle2 size={16} /> {successMsg}
            </div>
          )}

          {errorMsg && (
            <div role="alert" style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', padding: '0.6rem 0.9rem', borderRadius: 'var(--radius-sm)', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <AlertTriangle size={16} /> {errorMsg}
            </div>
          )}

          {/* Interactive Layout Plan Canvas (Supports Raster PNG & SVG) */}
          <div style={{ background: '#0b0f17', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.75rem', overflow: 'auto', maxHeight: '460px', display: 'flex', justifyContent: 'center' }}>
            <svg
              ref={svgRef}
              viewBox={`0 0 ${vbW} ${vbH}`}
              style={{ width: '100%', maxHeight: '420px', cursor: 'crosshair' }}
              onClick={handleSvgClick}
            >
              {rasterUrl && (
                <image href={rasterUrl} x={0} y={0} width={vbW} height={vbH} preserveAspectRatio="xMidYMid meet" opacity={0.85} />
              )}
              {!rasterUrl && layout?.svg_content && (
                <g
                  dangerouslySetInnerHTML={{ __html: sanitizeSvgForRender(layout.svg_content).replace(/<svg[^>]*>/, '').replace(/<\/svg>/, '') }}
                  style={{ opacity: 0.35 }}
                />
              )}

              {activePoints.length >= 3 && (
                <polygon
                  points={activePoints.map(p => `${p[0]},${p[1]}`).join(' ')}
                  fill="rgba(212, 175, 55, 0.45)"
                  stroke="#d4af37"
                  strokeWidth="2.5"
                  strokeDasharray="5 3"
                />
              )}
              {activePoints.map((pt, idx) => (
                <circle key={idx} cx={pt[0]} cy={pt[1]} r="4" fill="#fff" stroke="#d4af37" strokeWidth="1.5" />
              ))}
              <text
                x={computedCenter[0]}
                y={computedCenter[1] + 4}
                textAnchor="middle"
                fill="#ffffff"
                fontSize="12"
                fontWeight="700"
              >
                {property.property_number}
              </text>
            </svg>
          </div>

          {mode === 'RECT' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '0.75rem', background: 'var(--bg-surface-raised)', padding: '0.75rem', borderRadius: 'var(--radius-sm)' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-muted)' }}>Center X</label>
                <input type="number" value={centerX} onChange={e => setCenterX(parseInt(e.target.value, 10) || 0)} style={{ width: '100%', padding: '0.4rem' }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-muted)' }}>Center Y</label>
                <input type="number" value={centerY} onChange={e => setCenterY(parseInt(e.target.value, 10) || 0)} style={{ width: '100%', padding: '0.4rem' }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-muted)' }}>Width</label>
                <input type="number" value={width} onChange={e => setWidth(parseInt(e.target.value, 10) || 10)} style={{ width: '100%', padding: '0.4rem' }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', color: 'var(--text-muted)' }}>Height</label>
                <input type="number" value={height} onChange={e => setHeight(parseInt(e.target.value, 10) || 10)} style={{ width: '100%', padding: '0.4rem' }} />
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={isSaving}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSave} disabled={isSaving}>
            <Save size={15} /> {isSaving ? 'Validating & Saving...' : 'Validate & Save Geometry'}
          </button>
        </div>
      </div>
    </div>
  );
};
