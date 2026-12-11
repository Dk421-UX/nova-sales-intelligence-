// Stage 6.7 Phase F — Server-Side Plot Polygon Geometry Validation
//
// Validates:
// 1. Minimum 3 finite [x, y] vertices & non-degenerate polygon area
// 2. ViewBox boundary compliance (no out-of-bounds plots)
// 3. No self-intersecting edges
// 4. No interior overlap with sibling plot polygons in the same layout (shared edges allowed via inset/tolerance)

export interface ViewBoxBounds {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

export interface SiblingPlotPolygon {
  propertyId: string;
  propertyNumber: string;
  points: number[][];
}

export interface PlotGeometryValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  areaPxSq: number;
  overlappingPlotNumbers: string[];
}

export function parseViewBox(viewBox?: string | null): ViewBoxBounds {
  const parts = String(viewBox || '0 0 1191 842')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
    return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
  }
  return { minX: 0, minY: 0, width: 1191, height: 842 };
}

export function computePolygonArea(points: number[][]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2;
}

function cross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

/** True only if two segments strictly cross in their interior (touching endpoints or collinear borders do not trigger false overlaps). */
function segmentsStrictlyCross(a: number[], b: number[], c: number[], d: number[], eps = 1e-6): boolean {
  const d1 = cross(a[0], a[1], b[0], b[1], c[0], c[1]);
  const d2 = cross(a[0], a[1], b[0], b[1], d[0], d[1]);
  const d3 = cross(c[0], c[1], d[0], d[1], a[0], a[1]);
  const d4 = cross(c[0], c[1], d[0], d[1], b[0], b[1]);
  return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}

function pointStrictlyInsidePolygon(pt: number[], poly: number[][], eps = 0.5): boolean {
  const [x, y] = pt;
  // First reject points lying right on an edge (within tolerance eps)
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % poly.length];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) continue;
    const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / lenSq));
    const px = x1 + t * dx;
    const py = y1 + t * dy;
    if (Math.hypot(x - px, y - py) <= eps) return false;
  }

  // Standard ray casting
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function getBBox(pts: number[][]) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY };
}

function centroid(pts: number[][]): number[] {
  let x = 0, y = 0;
  for (const p of pts) {
    x += p[0];
    y += p[1];
  }
  return [x / pts.length, y / pts.length];
}

export function polygonsOverlap(a: number[][], b: number[][], tolerancePx = 1): boolean {
  if (a.length < 3 || b.length < 3) return false;
  const ba = getBBox(a);
  const bb = getBBox(b);
  if (ba.maxX <= bb.minX + tolerancePx || bb.maxX <= ba.minX + tolerancePx || ba.maxY <= bb.minY + tolerancePx || bb.maxY <= ba.minY + tolerancePx) {
    return false;
  }
  // Check strict edge crossings
  for (let i = 0; i < a.length; i++) {
    const a1 = a[i];
    const a2 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j++) {
      const b1 = b[j];
      const b2 = b[(j + 1) % b.length];
      if (segmentsStrictlyCross(a1, a2, b1, b2)) return true;
    }
  }
  // Check interior vertices or centroids
  if (pointStrictlyInsidePolygon(centroid(a), b, tolerancePx)) return true;
  if (pointStrictlyInsidePolygon(centroid(b), a, tolerancePx)) return true;
  for (const pt of a) if (pointStrictlyInsidePolygon(pt, b, tolerancePx)) return true;
  for (const pt of b) if (pointStrictlyInsidePolygon(pt, a, tolerancePx)) return true;
  return false;
}

export function validatePlotPolygon(input: {
  points: unknown;
  viewBox?: string | null;
  siblingPolygons?: SiblingPlotPolygon[];
  tolerancePx?: number;
}): PlotGeometryValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const overlappingPlotNumbers: string[] = [];
  const bounds = parseViewBox(input.viewBox);
  const tol = input.tolerancePx ?? 1;

  if (!Array.isArray(input.points) || input.points.length < 3) {
    return {
      valid: false,
      errors: ['Plot geometry must be a valid polygon with at least 3 coordinate vertices.'],
      warnings,
      areaPxSq: 0,
      overlappingPlotNumbers,
    };
  }

  const pts: number[][] = [];
  for (let i = 0; i < input.points.length; i++) {
    const p = input.points[i];
    if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1]))) {
      errors.push(`Vertex #${i + 1} has invalid coordinates.`);
      continue;
    }
    const x = Number(p[0]);
    const y = Number(p[1]);
    pts.push([x, y]);
    if (x < bounds.minX - tol || x > bounds.minX + bounds.width + tol || y < bounds.minY - tol || y > bounds.minY + bounds.height + tol) {
      errors.push(`Vertex #${i + 1} (${x}, ${y}) lies outside the layout canvas bounds (${bounds.minX}..${bounds.minX + bounds.width}, ${bounds.minY}..${bounds.minY + bounds.height}).`);
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings, areaPxSq: 0, overlappingPlotNumbers };
  }

  const areaPxSq = computePolygonArea(pts);
  if (areaPxSq < 4) {
    errors.push(`Polygon area (${areaPxSq.toFixed(1)} px²) is too small or degenerate.`);
  }

  // Self-intersection check on non-adjacent edges
  for (let i = 0; i < pts.length; i++) {
    const a1 = pts[i];
    const a2 = pts[(i + 1) % pts.length];
    for (let j = i + 2; j < pts.length; j++) {
      if (i === 0 && j === pts.length - 1) continue;
      const b1 = pts[j];
      const b2 = pts[(j + 1) % pts.length];
      if (segmentsStrictlyCross(a1, a2, b1, b2)) {
        errors.push(`Polygon boundary is self-intersecting between edge #${i + 1} and edge #${j + 1}.`);
      }
    }
  }

  // Overlap check against sibling plots on same layout
  for (const sib of input.siblingPolygons || []) {
    if (Array.isArray(sib.points) && sib.points.length >= 3 && polygonsOverlap(pts, sib.points, tol)) {
      overlappingPlotNumbers.push(sib.propertyNumber);
    }
  }
  if (overlappingPlotNumbers.length > 0) {
    errors.push(`Polygon overlaps with existing plot(s) on this layout: ${overlappingPlotNumbers.join(', ')}.`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    areaPxSq: Number(areaPxSq.toFixed(2)),
    overlappingPlotNumbers,
  };
}
