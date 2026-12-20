import React, { useMemo, useState } from 'react';

export const SkeletonBlock: React.FC<{
  height?: number | string;
  width?: number | string;
  borderRadius?: number | string;
  style?: React.CSSProperties;
}> = ({ height = 16, width = '100%', borderRadius = 6, style }) => (
  <div
    aria-hidden="true"
    style={{
      height,
      width,
      borderRadius,
      background: 'linear-gradient(90deg, rgba(255,255,255,0.04) 0%, rgba(255,255,255,0.09) 50%, rgba(255,255,255,0.04) 100%)',
      ...style,
    }}
  />
);

export const SkeletonKpiRow: React.FC<{ count?: number }> = ({ count = 4 }) => (
  <div
    role="status"
    aria-label="Loading metrics"
    style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fit, minmax(170px, 1fr))`, gap: '0.75rem' }}
  >
    {Array.from({ length: count }).map((_, idx) => (
      <div
        key={idx}
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-md)',
          padding: '1rem',
          display: 'flex',
          flexDirection: 'column',
          gap: '0.55rem',
        }}
      >
        <SkeletonBlock height={11} width="55%" />
        <SkeletonBlock height={26} width="40%" />
        <SkeletonBlock height={10} width="75%" />
      </div>
    ))}
  </div>
);

export const SkeletonTable: React.FC<{ rows?: number; cols?: number }> = ({ rows = 6, cols = 5 }) => (
  <div
    role="status"
    aria-label="Loading table rows"
    style={{
      background: 'var(--bg-surface)',
      border: '1px solid var(--border-subtle)',
      borderRadius: 'var(--radius-md)',
      padding: '0.85rem',
      display: 'flex',
      flexDirection: 'column',
      gap: '0.65rem',
    }}
  >
    {Array.from({ length: rows }).map((_, r) => (
      <div
        key={r}
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gap: '0.75rem',
          padding: '0.45rem 0',
          borderBottom: r < rows - 1 ? '1px solid rgba(255,255,255,0.04)' : 'none',
        }}
      >
        {Array.from({ length: cols }).map((__, c) => (
          <SkeletonBlock key={c} height={13} width={c === 0 ? '85%' : '65%'} />
        ))}
      </div>
    ))}
  </div>
);

interface VirtualizedListProps<T> {
  items: T[];
  rowHeight: number;
  maxHeight?: number;
  overscan?: number;
  renderRow: (item: T, index: number) => React.ReactNode;
  getKey: (item: T, index: number) => string;
  emptyState?: React.ReactNode;
}

/**
 * Lightweight fixed-height DOM windowing list for high-row-count tables/logs.
 * Keeps DOM node count O(visible rows) with zero external library overhead.
 */
export function VirtualizedList<T>({
  items,
  rowHeight,
  maxHeight = 460,
  overscan = 6,
  renderRow,
  getKey,
  emptyState,
}: VirtualizedListProps<T>) {
  const [scrollTop, setScrollTop] = useState(0);

  const { startIdx, endIdx, totalHeight, offsetY } = useMemo(() => {
    const total = items.length * rowHeight;
    const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    const visibleCount = Math.ceil(maxHeight / rowHeight) + overscan * 2;
    const end = Math.min(items.length, start + visibleCount);
    return {
      startIdx: start,
      endIdx: end,
      totalHeight: total,
      offsetY: start * rowHeight,
    };
  }, [items.length, rowHeight, scrollTop, maxHeight, overscan]);

  if (items.length === 0) {
    return <>{emptyState || null}</>;
  }

  const visibleSlice = items.slice(startIdx, endIdx);

  return (
    <div
      onScroll={e => setScrollTop(e.currentTarget.scrollTop)}
      style={{
        maxHeight,
        overflowY: 'auto',
        position: 'relative',
        willChange: 'transform',
      }}
    >
      <div style={{ height: totalHeight, position: 'relative' }}>
        <div style={{ transform: `translateY(${offsetY}px)` }}>
          {visibleSlice.map((item, idx) => (
            <div key={getKey(item, startIdx + idx)} style={{ height: rowHeight }}>
              {renderRow(item, startIdx + idx)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
