import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Calendar,
  Download,
  Megaphone,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Users,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { SkeletonKpiRow } from './PerformancePrimitives.tsx';

interface AnalyticsChartsPanelProps {
  organizationId: string;
  propertiesEnabled?: boolean;
  onLaunchSegmentCampaign?: (segmentPreset: string) => void;
}

type PresetRange = '7' | '30' | '90' | '365' | 'CUSTOM';

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function escapeCsvCell(v: unknown): string {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const AnalyticsChartsPanel: React.FC<AnalyticsChartsPanelProps> = ({
  organizationId,
  propertiesEnabled = true,
  onLaunchSegmentCampaign,
}) => {
  const [range, setRange] = useState<PresetRange>('30');
  const [customFrom, setCustomFrom] = useState(() => {
    const d = new Date(Date.now() - 30 * 86_400_000);
    return d.toISOString().slice(0, 10);
  });
  const [customTo, setCustomTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [seriesMode, setSeriesMode] = useState<'GROWTH' | 'ENGAGEMENT'>('GROWTH');
  const [data, setData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    try {
      const params =
        range === 'CUSTOM'
          ? { from: customFrom, to: customTo }
          : { days: Number(range) };
      const res = await api.getAdvancedAnalyticsSeries(params);
      setData(res.series || null);
    } catch (err: any) {
      setError(err?.message || 'Unable to load time-series analytics.');
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [organizationId, range]);

  const growthPoints: Array<{ bucket: string; newCustomers: number; cumulativeCustomers: number }> =
    data?.customerGrowthSeries || [];
  const engagementPoints: Array<{ bucket: string; activities: number; purchases: number }> =
    data?.engagementSeries || [];
  const funnel = data?.campaignFunnel || {
    recipients: 0,
    accepted: 0,
    delivered: 0,
    failed: 0,
    read: null,
    readTrackingAvailable: false,
    replies: 0,
    unsubscribes: 0,
    deliveryRatePct: 0,
    acceptanceRatePct: 0,
    failureRatePct: 0,
  };
  const channels: Array<{
    channel: string;
    total: number;
    accepted: number;
    delivered: number;
    failed: number;
    deliveryRatePct: number;
  }> = data?.channelPerformance || [];
  const segments: Array<{
    key: string;
    label: string;
    description: string;
    count: number;
    filterPreset: string;
  }> = data?.customerSegments || [];
  const propertyDist: Array<{
    projectName: string;
    totalUnits: number;
    availableUnits: number;
    bookedOrSoldUnits: number;
    customerInterestCount: number;
  }> = data?.propertyInterestDistribution || [];
  const facts: string[] = data?.factsVsInterpretation?.measuredFacts || [];
  const interpretations: string[] = data?.factsVsInterpretation?.interpretations || [];

  // Responsive SVG Line/Area geometry for Time-Series
  const chartSvg = useMemo(() => {
    const W = 680;
    const H = 200;
    const padL = 42;
    const padR = 16;
    const padT = 16;
    const padB = 30;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;

    if (seriesMode === 'GROWTH') {
      const pts = growthPoints;
      if (pts.length === 0) return null;
      const maxVal = Math.max(1, ...pts.map(p => p.cumulativeCustomers));
      const maxNew = Math.max(1, ...pts.map(p => p.newCustomers));
      const stepX = pts.length > 1 ? innerW / (pts.length - 1) : innerW;
      const lineCoords = pts.map((p, i) => {
        const x = padL + (pts.length > 1 ? i * stepX : innerW / 2);
        const y = padT + innerH - (p.cumulativeCustomers / maxVal) * innerH;
        return { x, y, p };
      });
      const linePath = lineCoords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
      const areaPath = `${linePath} L ${lineCoords[lineCoords.length - 1].x.toFixed(1)} ${(padT + innerH).toFixed(1)} L ${lineCoords[0].x.toFixed(1)} ${(padT + innerH).toFixed(1)} Z`;
      return { W, H, padL, padT, innerW, innerH, maxVal, maxNew, lineCoords, linePath, areaPath, pts };
    } else {
      const pts = engagementPoints;
      if (pts.length === 0) return null;
      const maxVal = Math.max(1, ...pts.map(p => Math.max(p.activities, p.purchases)));
      const stepX = pts.length > 1 ? innerW / (pts.length - 1) : innerW;
      const actCoords = pts.map((p, i) => ({
        x: padL + (pts.length > 1 ? i * stepX : innerW / 2),
        y: padT + innerH - (p.activities / maxVal) * innerH,
        p,
      }));
      const purchCoords = pts.map((p, i) => ({
        x: padL + (pts.length > 1 ? i * stepX : innerW / 2),
        y: padT + innerH - (p.purchases / maxVal) * innerH,
        p,
      }));
      const actPath = actCoords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
      const purchPath = purchCoords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
      return { W, H, padL, padT, innerW, innerH, maxVal, actCoords, purchCoords, actPath, purchPath, pts };
    }
  }, [growthPoints, engagementPoints, seriesMode]);

  const handleExportCsv = () => {
    if (!data) return;
    const lines: string[] = [];
    lines.push('SECTION,KEY,METRIC_1,METRIC_2,METRIC_3,METRIC_4');
    lines.push(
      `CAMPAIGN_FUNNEL,SUMMARY,Recipients=${funnel.recipients},ProviderAccepted=${funnel.accepted},ConfirmedDelivered=${funnel.delivered},Failed=${funnel.failed}`
    );
    for (const c of channels) {
      lines.push(
        ['CHANNEL_PERFORMANCE', c.channel, `Total=${c.total}`, `Accepted=${c.accepted}`, `Delivered=${c.delivered}`, `Failed=${c.failed}`]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    for (const s of segments) {
      lines.push(['CUSTOMER_SEGMENT', s.key, s.label, s.count, s.description, ''].map(escapeCsvCell).join(','));
    }
    for (const g of growthPoints) {
      lines.push(['GROWTH_SERIES', g.bucket, `New=${g.newCustomers}`, `Cumulative=${g.cumulativeCustomers}`, '', ''].map(escapeCsvCell).join(','));
    }
    downloadTextFile(`viyaan-analytics-${range}d-${new Date().toISOString().slice(0, 10)}.csv`, lines.join('\n'), 'text/csv;charset=utf-8');
  };

  const handleExportJson = () => {
    if (!data) return;
    downloadTextFile(
      `viyaan-analytics-${range}d-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(data, null, 2),
      'application/json'
    );
  };

  const maxSegmentCount = Math.max(1, ...segments.map(s => s.count));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0 }}>
      {/* Filter & Export Toolbar */}
      <div className="card" style={{ padding: '0.9rem 1.1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
          <Calendar size={15} color="var(--brand-gold)" />
          <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#cbd5e1' }}>Range:</span>
          {(
            [
              ['7', '7 Days'],
              ['30', '30 Days'],
              ['90', '90 Days'],
              ['365', '12 Months'],
              ['CUSTOM', 'Custom'],
            ] as Array<[PresetRange, string]>
          ).map(([val, lbl]) => (
            <button
              key={val}
              type="button"
              className={`btn btn-sm ${range === val ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setRange(val)}
            >
              {lbl}
            </button>
          ))}
          {range === 'CUSTOM' && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
              <input
                type="date"
                value={customFrom}
                onChange={e => setCustomFrom(e.target.value)}
                aria-label="Analytics start date"
                style={{ padding: '0.3rem 0.5rem', fontSize: '0.78rem' }}
              />
              <span style={{ color: 'var(--text-muted)', fontSize: '0.78rem' }}>to</span>
              <input
                type="date"
                value={customTo}
                onChange={e => setCustomTo(e.target.value)}
                aria-label="Analytics end date"
                style={{ padding: '0.3rem 0.5rem', fontSize: '0.78rem' }}
              />
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void loadData()} disabled={loading}>
                Apply
              </button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportCsv} disabled={!data}>
            <Download size={13} /> Export CSV
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportJson} disabled={!data}>
            <Download size={13} /> Export JSON
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData()} disabled={loading}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}

      {loading && !data ? (
        <SkeletonKpiRow count={4} />
      ) : !data ? (
        <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.86rem' }}>
          No analytics data available for the selected range.
        </div>
      ) : (
        <>
          {/* Row 1: Time-Series SVG Chart + Campaign Delivery Funnel */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(360px, 100%), 1fr))', gap: '1rem' }}>
            {/* Time-Series SVG */}
            <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <TrendingUp size={16} color="var(--brand-gold)" />
                  <strong style={{ color: '#fff', fontSize: '0.96rem' }}>
                    {seriesMode === 'GROWTH' ? 'Customer Growth Trajectory' : 'Engagement & Purchases Trend'}
                  </strong>
                </div>
                <div style={{ display: 'flex', gap: '0.3rem' }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${seriesMode === 'GROWTH' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setSeriesMode('GROWTH')}
                  >
                    Growth
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${seriesMode === 'ENGAGEMENT' ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setSeriesMode('ENGAGEMENT')}
                  >
                    Engagement
                  </button>
                </div>
              </div>

              {chartSvg ? (
                <svg
                  viewBox={`0 0 ${chartSvg.W} ${chartSvg.H}`}
                  role="img"
                  aria-label={seriesMode === 'GROWTH' ? 'Customer Growth Time-Series Chart' : 'Engagement and Purchases Chart'}
                  style={{ width: '100%', height: 'auto', maxHeight: 230, display: 'block' }}
                >
                  <defs>
                    <linearGradient id="viyaanGoldGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#d4af37" stopOpacity="0.35" />
                      <stop offset="100%" stopColor="#d4af37" stopOpacity="0.02" />
                    </linearGradient>
                  </defs>
                  {/* Horizontal gridlines */}
                  {[0, 0.5, 1].map((frac, idx) => {
                    const y = chartSvg.padT + chartSvg.innerH * (1 - frac);
                    const lblVal = Math.round(chartSvg.maxVal * frac);
                    return (
                      <g key={idx}>
                        <line x1={chartSvg.padL} y1={y} x2={chartSvg.padL + chartSvg.innerW} y2={y} stroke="rgba(148,163,184,0.18)" strokeDasharray="3,3" />
                        <text x={chartSvg.padL - 6} y={y + 3} textAnchor="end" fontSize="10" fill="#94a3b8">
                          {lblVal}
                        </text>
                      </g>
                    );
                  })}

                  {seriesMode === 'GROWTH' && 'linePath' in chartSvg && (
                    <>
                      <path d={chartSvg.areaPath} fill="url(#viyaanGoldGrad)" />
                      <path d={chartSvg.linePath} fill="none" stroke="#d4af37" strokeWidth="2.4" strokeLinecap="round" />
                      {chartSvg.lineCoords!.map((c, idx) => (
                        <circle key={idx} cx={c.x} cy={c.y} r="3" fill="#d4af37">
                          <title>{`${c.p.bucket}: ${c.p.cumulativeCustomers} total (+${c.p.newCustomers} new)`}</title>
                        </circle>
                      ))}
                    </>
                  )}

                  {seriesMode === 'ENGAGEMENT' && 'actPath' in chartSvg && (
                    <>
                      <path d={chartSvg.actPath} fill="none" stroke="#38bdf8" strokeWidth="2.2" strokeLinecap="round" />
                      <path d={chartSvg.purchPath} fill="none" stroke="#34d399" strokeWidth="2.2" strokeLinecap="round" />
                      {chartSvg.actCoords!.map((c, idx) => (
                        <circle key={`a-${idx}`} cx={c.x} cy={c.y} r="2.6" fill="#38bdf8">
                          <title>{`${c.p.bucket}: ${c.p.activities} activities, ${c.p.purchases} purchases`}</title>
                        </circle>
                      ))}
                    </>
                  )}

                  {/* X-axis start, middle, end labels */}
                  {chartSvg.pts.length > 0 &&
                    [0, Math.floor(chartSvg.pts.length / 2), chartSvg.pts.length - 1]
                      .filter((v, i, arr) => arr.indexOf(v) === i)
                      .map(idx => {
                        const x =
                          chartSvg.padL +
                          (chartSvg.pts.length > 1 ? (idx / (chartSvg.pts.length - 1)) * chartSvg.innerW : chartSvg.innerW / 2);
                        return (
                          <text key={idx} x={x} y={chartSvg.H - 8} textAnchor="middle" fontSize="10" fill="#94a3b8">
                            {chartSvg.pts[idx].bucket}
                          </text>
                        );
                      })}
                </svg>
              ) : (
                <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.82rem' }}>
                  No time-series records found in this date window.
                </div>
              )}

              <div style={{ display: 'flex', gap: '1rem', fontSize: '0.74rem', color: '#94a3b8', flexWrap: 'wrap' }}>
                {seriesMode === 'GROWTH' ? (
                  <span>
                    <span style={{ color: '#d4af37', fontWeight: 700 }}>●</span> Cumulative Customers ({data.dateRange?.granularity?.toLowerCase() || 'day'} buckets)
                  </span>
                ) : (
                  <>
                    <span>
                      <span style={{ color: '#38bdf8', fontWeight: 700 }}>●</span> Recorded Customer Activities
                    </span>
                    <span>
                      <span style={{ color: '#34d399', fontWeight: 700 }}>●</span> Recorded Purchases
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* Campaign Delivery Funnel SVG (Truthful: Accepted != Confirmed Delivered) */}
            <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <BarChart3 size={16} color="#38bdf8" />
                  <strong style={{ color: '#fff', fontSize: '0.96rem' }}>Campaign Delivery Funnel</strong>
                </div>
                <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                  Accepted ≠ Confirmed Delivered
                </span>
              </div>

              {(() => {
                const denom = Math.max(1, funnel.recipients);
                const stages = [
                  { label: 'Total Recipients Queued', count: funnel.recipients, pct: funnel.recipients > 0 ? 100 : 0, color: '#6366f1' },
                  { label: 'Provider Accepted / Submitted', count: funnel.accepted, pct: Math.round((funnel.accepted / denom) * 100), color: '#38bdf8' },
                  { label: 'Confirmed Delivered (Webhook)', count: funnel.delivered, pct: funnel.deliveryRatePct, color: '#34d399' },
                  { label: 'Failed / Undeliverable', count: funnel.failed, pct: funnel.failureRatePct, color: '#f87171' },
                ];
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                    {stages.map(st => (
                      <div key={st.label} style={{ display: 'flex', flexDirection: 'column', gap: '0.22rem' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                          <span style={{ color: '#cbd5e1' }}>{st.label}</span>
                          <span style={{ color: '#fff', fontWeight: 600 }}>
                            {st.count} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({st.pct}%)</span>
                          </span>
                        </div>
                        <div style={{ height: 10, borderRadius: 999, background: 'rgba(148,163,184,0.15)', overflow: 'hidden' }}>
                          <div style={{ width: `${Math.min(100, Math.max(st.count > 0 ? 4 : 0, st.pct))}%`, height: '100%', background: st.color, borderRadius: 999 }} />
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()}

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.5rem', marginTop: '0.25rem' }}>
                <div style={{ background: '#0f172a', padding: '0.55rem 0.65rem', borderRadius: 8 }}>
                  <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>Read Receipts</div>
                  <div style={{ fontSize: '0.85rem', fontWeight: 600, color: funnel.readTrackingAvailable ? '#34d399' : '#94a3b8' }}>
                    {funnel.readTrackingAvailable ? funnel.read : 'Not supplied'}
                  </div>
                </div>
                <div style={{ background: '#0f172a', padding: '0.55rem 0.65rem', borderRadius: 8 }}>
                  <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>Inbound Replies</div>
                  <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#fff' }}>{funnel.replies}</div>
                </div>
                <div style={{ background: '#0f172a', padding: '0.55rem 0.65rem', borderRadius: 8 }}>
                  <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)' }}>Unsubscribes</div>
                  <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#fbbf24' }}>{funnel.unsubscribes}</div>
                </div>
              </div>
            </div>
          </div>

          {/* Row 2: Actionable Customer Segmentation (1-click into Campaign Wizard) */}
          <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <Users size={16} color="var(--brand-gold)" />
                <strong style={{ color: '#fff', fontSize: '0.96rem' }}>Customer Intelligence &amp; Actionable Segments</strong>
              </div>
              <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                Launch a targeted campaign directly from any live customer segment
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(265px, 100%), 1fr))', gap: '0.65rem' }}>
              {segments.map(seg => {
                const widthPct = Math.round((seg.count / maxSegmentCount) * 100);
                return (
                  <div
                    key={seg.key}
                    style={{
                      background: '#0f172a',
                      borderRadius: 9,
                      padding: '0.8rem 0.9rem',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.42rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.5rem' }}>
                      <strong style={{ color: '#fff', fontSize: '0.86rem' }}>{seg.label}</strong>
                      <span style={{ fontSize: '1.05rem', fontWeight: 700, color: 'var(--brand-gold)' }}>{seg.count}</span>
                    </div>
                    <div style={{ height: 6, borderRadius: 999, background: 'rgba(148,163,184,0.16)', overflow: 'hidden' }}>
                      <div style={{ width: `${Math.min(100, Math.max(seg.count > 0 ? 5 : 0, widthPct))}%`, height: '100%', background: 'linear-gradient(90deg, #d4af37, #38bdf8)' }} />
                    </div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>{seg.description}</div>
                    {onLaunchSegmentCampaign && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        style={{ marginTop: 'auto', alignSelf: 'flex-start', fontSize: '0.74rem' }}
                        onClick={() => onLaunchSegmentCampaign(seg.filterPreset)}
                      >
                        <Megaphone size={12} /> Create Campaign
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Row 3: Channel Performance + Property Interest Distribution */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: '1rem' }}>
            <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
              <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Channel Delivery Performance</strong>
              {channels.length === 0 ? (
                <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  No outbound campaign messages recorded during this period yet.
                </div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                    <thead>
                      <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-subtle)', textAlign: 'left' }}>
                        <th style={{ padding: '0.45rem 0.4rem' }}>Channel</th>
                        <th style={{ padding: '0.45rem 0.4rem' }}>Total</th>
                        <th style={{ padding: '0.45rem 0.4rem' }}>Accepted</th>
                        <th style={{ padding: '0.45rem 0.4rem' }}>Delivered</th>
                        <th style={{ padding: '0.45rem 0.4rem' }}>Failed</th>
                        <th style={{ padding: '0.45rem 0.4rem' }}>Rate</th>
                      </tr>
                    </thead>
                    <tbody>
                      {channels.map(ch => (
                        <tr key={ch.channel} style={{ borderBottom: '1px solid rgba(148,163,184,0.1)' }}>
                          <td style={{ padding: '0.45rem 0.4rem', color: '#fff', fontWeight: 600 }}>{ch.channel}</td>
                          <td style={{ padding: '0.45rem 0.4rem', color: '#cbd5e1' }}>{ch.total}</td>
                          <td style={{ padding: '0.45rem 0.4rem', color: '#38bdf8' }}>{ch.accepted}</td>
                          <td style={{ padding: '0.45rem 0.4rem', color: '#34d399' }}>{ch.delivered}</td>
                          <td style={{ padding: '0.45rem 0.4rem', color: ch.failed > 0 ? '#f87171' : '#94a3b8' }}>{ch.failed}</td>
                          <td style={{ padding: '0.45rem 0.4rem', color: '#fff', fontWeight: 600 }}>{ch.deliveryRatePct}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {propertiesEnabled && (
              <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
                <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Property &amp; Project Interest Distribution</strong>
                {propertyDist.length === 0 ? (
                  <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                    No projects or property interest records found yet.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                    {propertyDist.map(p => {
                      const soldPct = p.totalUnits > 0 ? Math.round((p.bookedOrSoldUnits / p.totalUnits) * 100) : 0;
                      return (
                        <div key={p.projectName} style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem', gap: '0.5rem' }}>
                            <strong style={{ color: '#fff' }}>{p.projectName}</strong>
                            <span style={{ color: '#cbd5e1' }}>
                              {p.availableUnits} avail · {p.bookedOrSoldUnits}/{p.totalUnits} sold ({soldPct}%) · {p.customerInterestCount} buyer records
                            </span>
                          </div>
                          <div style={{ height: 8, borderRadius: 999, background: 'rgba(148,163,184,0.16)', overflow: 'hidden' }}>
                            <div style={{ width: `${Math.min(100, soldPct)}%`, height: '100%', background: '#34d399' }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Row 4: Strict Separation of Measured Facts vs Advisory Interpretations */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(300px, 100%), 1fr))', gap: '1rem' }}>
            <div className="card" style={{ padding: '1rem 1.15rem', border: '1px solid rgba(52,211,153,0.3)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: '0.55rem' }}>
                <ShieldCheck size={16} color="#34d399" />
                <strong style={{ color: '#fff', fontSize: '0.92rem' }}>Measured Database Facts</strong>
              </div>
              <ul style={{ margin: 0, paddingLeft: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.81rem', color: '#e2e8f0' }}>
                {facts.map((f, i) => <li key={i}>{f}</li>)}
              </ul>
            </div>

            <div className="card" style={{ padding: '1rem 1.15rem', border: '1px solid rgba(212,175,55,0.32)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', marginBottom: '0.55rem' }}>
                <Sparkles size={16} color="#d4af37" />
                <strong style={{ color: '#fff', fontSize: '0.92rem' }}>Business Interpretations &amp; Recommended Next Steps</strong>
              </div>
              {interpretations.length === 0 ? (
                <div style={{ fontSize: '0.81rem', color: 'var(--text-muted)' }}>
                  No urgent anomalies detected in the selected time window.
                </div>
              ) : (
                <ul style={{ margin: 0, paddingLeft: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.81rem', color: '#fde68a' }}>
                  {interpretations.map((f, i) => <li key={i}>{f}</li>)}
                </ul>
              )}
              <div style={{ marginTop: '0.55rem', fontSize: '0.72rem', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                <AlertTriangle size={12} /> Interpretations are rule-based advisories derived from measured facts above; never fabricated provider stats.
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
