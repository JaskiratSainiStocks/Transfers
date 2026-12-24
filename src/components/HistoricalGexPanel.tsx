import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChartTimezone, GexTimelinePoint, GexTimelineResponse, HistoricalGexLookup } from '../lib/quantMath';
import {
  etWallTimeToUtcMs,
  formatDateTimeLocalValue,
  formatZoneStamp,
  getTimezoneSuffix,
} from './chart/chartTimeAndSession';

interface HistoricalGexPanelProps {
  symbol: string;
  activeReplay: HistoricalGexLookup | null;
  onSelectReplay: (lookup: HistoricalGexLookup | null) => void;
  timezone?: ChartTimezone;
}

const RANGE_OPTIONS: Array<{ label: string; days: number }> = [
  { label: '1W', days: 7 },
  { label: '2W', days: 14 },
  { label: '1M', days: 30 },
  { label: '6M', days: 180 },
  { label: '1Y', days: 365 },
  { label: '2Y', days: 730 },
  { label: '5Y', days: 1825 },
  { label: 'MAX', days: 15_000 },
];

function fmtPx(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return '—';
  const digits = Math.abs(v) < 10 ? 3 : 2;
  return v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtCompactSigned(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v >= 0 ? '+' : '-';
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}k`;
  return `${sign}${abs.toFixed(0)}`;
}

export function HistoricalGexPanel({
  symbol,
  activeReplay,
  onSelectReplay,
  timezone = 'ET',
}: HistoricalGexPanelProps) {
  const [days, setDays] = useState<number>(365);
  const [timeline, setTimeline] = useState<GexTimelineResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [lookupLoading, setLookupLoading] = useState<boolean>(false);
  const [lookupError, setLookupError] = useState<string>('');
  const [jumpDateInput, setJumpDateInput] = useState<string>(() =>
    formatDateTimeLocalValue(Date.now() - 30 * 86_400_000, timezone),
  );
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [canvasW, setCanvasW] = useState<number>(960);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLookupError('');
    fetch(`/api/gex/timeline?symbol=${encodeURIComponent(symbol)}&days=${days}`)
      .then((r) => r.json())
      .then((data: GexTimelineResponse) => {
        if (cancelled) return;
        if (data && Array.isArray(data.points)) {
          setTimeline(data);
        }
      })
      .catch(() => {
        // retain prior timeline on transient error
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [symbol, days]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const initW = Math.max(el.clientWidth, 420);
    setCanvasW((prev) => (prev === initW ? prev : initW));
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 200) setCanvasW((prev) => (prev === w ? prev : w));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const triggerJumpTs = useCallback(
    async (tsMs: number) => {
      setLookupLoading(true);
      setLookupError('');
      try {
        const res = await fetch(`/api/gex/at?symbol=${encodeURIComponent(symbol)}&ts=${Math.floor(tsMs)}`);
        const data: HistoricalGexLookup = await res.json();
        if (!res.ok) throw new Error((data as any).error || `HTTP ${res.status}`);
        setJumpDateInput(formatDateTimeLocalValue(tsMs, timezone));
        onSelectReplay(data);
      } catch (err) {
        setLookupError(err instanceof Error ? err.message : 'Historical lookup failed');
      } finally {
        setLookupLoading(false);
      }
    },
    [symbol, onSelectReplay, timezone],
  );

  const handleManualJump = () => {
    let parsed = NaN;
    if (timezone === 'UTC') {
      parsed = Date.parse(jumpDateInput.endsWith('Z') ? jumpDateInput : `${jumpDateInput}Z`);
    } else if (timezone === 'LOC') {
      parsed = Date.parse(jumpDateInput);
    } else {
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(jumpDateInput);
      if (m) {
        parsed = etWallTimeToUtcMs(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0);
      }
    }
    if (Number.isFinite(parsed) && parsed > 0) {
      void triggerJumpTs(parsed);
    }
  };

  const points = timeline?.points || [];
  const activePoint = useMemo<GexTimelinePoint | null>(() => {
    if (!points.length) return null;
    if (hoverIdx !== null && points[hoverIdx]) return points[hoverIdx];
    return points[points.length - 1];
  }, [points, hoverIdx]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(canvasW, 420);
    const height = 236;
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const isDark = document.documentElement.classList.contains('dark');
    const bgCol = isDark ? '#0b0e14' : '#ffffff';
    const gridCol = isDark ? 'rgba(148, 163, 184, 0.1)' : 'rgba(15, 23, 42, 0.08)';
    const textMuted = isDark ? '#64748b' : '#64748b';
    const spotLineCol = isDark ? '#38bdf8' : '#0284c7';
    const volLineCol = isDark ? '#f59e0b' : '#d97706';
    const emBandCol = isDark ? 'rgba(56, 189, 248, 0.12)' : 'rgba(2, 132, 199, 0.12)';

    ctx.fillStyle = bgCol;
    ctx.fillRect(0, 0, width, height);

    if (points.length < 2) {
      ctx.fillStyle = textMuted;
      ctx.font = '12px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(loading ? 'Loading Cboe + Spot multi-year archive...' : 'No historical timeline data loaded', width / 2, height / 2);
      return;
    }

    const padL = 56;
    const padR = 46;
    const padT = 16;
    const padB = 26;
    const plotW = Math.max(width - padL - padR, 100);
    const plotH = Math.max(height - padT - padB, 60);

    let minSpot = Number.POSITIVE_INFINITY;
    let maxSpot = Number.NEGATIVE_INFINITY;
    let maxVol = 25;
    for (const pt of points) {
      const lo = pt.lower_1sd > 0 ? pt.lower_1sd : pt.spot;
      const hi = pt.upper_1sd > 0 ? pt.upper_1sd : pt.spot;
      minSpot = Math.min(minSpot, lo, pt.spot);
      maxSpot = Math.max(maxSpot, hi, pt.spot);
      const vRef = pt.vxn > 0 ? pt.vxn : pt.vix > 0 ? pt.vix : pt.rv20;
      if (vRef > maxVol) maxVol = vRef;
    }
    const sPad = Math.max((maxSpot - minSpot) * 0.06, 1e-4);
    minSpot -= sPad;
    maxSpot += sPad;
    const spotSpan = Math.max(maxSpot - minSpot, 1e-6);

    const idxToX = (i: number) => padL + (i / Math.max(points.length - 1, 1)) * plotW;
    const spotToY = (s: number) => padT + ((maxSpot - s) / spotSpan) * plotH;
    const volToY = (v: number) => padT + (1 - Math.min(Math.max(v, 0), maxVol * 1.1) / (maxVol * 1.1)) * plotH;

    // Gridlines
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = textMuted;
    ctx.textBaseline = 'middle';
    for (let g = 0; g <= 4; g++) {
      const y = padT + (g / 4) * plotH;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();

      const priceTick = maxSpot - (g / 4) * spotSpan;
      ctx.textAlign = 'right';
      ctx.fillText(fmtPx(priceTick), padL - 6, y);

      const volTick = (1 - g / 4) * maxVol * 1.1;
      ctx.textAlign = 'left';
      ctx.fillText(`${volTick.toFixed(0)}%`, padL + plotW + 6, y);
    }

    // 1-SD Daily Expected Move Band
    ctx.fillStyle = emBandCol;
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const x = idxToX(i);
      const y = spotToY(points[i].upper_1sd > 0 ? points[i].upper_1sd : points[i].spot);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let i = points.length - 1; i >= 0; i--) {
      const x = idxToX(i);
      const y = spotToY(points[i].lower_1sd > 0 ? points[i].lower_1sd : points[i].spot);
      ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();

    // Implied Volatility Line (VXN / VIX / RV20)
    ctx.strokeStyle = volLineCol;
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    let volStarted = false;
    for (let i = 0; i < points.length; i++) {
      const vRef = points[i].vxn > 0 ? points[i].vxn : points[i].vix > 0 ? points[i].vix : points[i].rv20;
      if (vRef <= 0) continue;
      const x = idxToX(i);
      const y = volToY(vRef);
      if (!volStarted) {
        ctx.moveTo(x, y);
        volStarted = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    // Spot Price Line
    ctx.strokeStyle = spotLineCol;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const x = idxToX(i);
      const y = spotToY(points[i].spot);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Exact GEX Vault markers
    for (let i = 0; i < points.length; i++) {
      const gex = points[i].vault_net_gex;
      if (gex === null) continue;
      const x = idxToX(i);
      const y = spotToY(points[i].spot);
      ctx.fillStyle = gex >= 0 ? '#10b981' : '#f43f5e';
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = bgCol;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // Active Replayed Timestamp Vertical Marker
    if (activeReplay) {
      const rTs = Date.parse(activeReplay.resolved_iso) || activeReplay.requested_ts;
      let nearestIdx = 0;
      let bestD = Infinity;
      for (let i = 0; i < points.length; i++) {
        const d = Math.abs(points[i].t - rTs);
        if (d < bestD) {
          bestD = d;
          nearestIdx = i;
        }
      }
      const rx = idxToX(nearestIdx);
      ctx.save();
      ctx.strokeStyle = '#a855f7';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(rx, padT);
      ctx.lineTo(rx, padT + plotH);
      ctx.stroke();
      ctx.restore();
    }

    // Hover crosshair
    if (hoverIdx !== null && points[hoverIdx]) {
      const hx = idxToX(hoverIdx);
      const hy = spotToY(points[hoverIdx].spot);
      ctx.save();
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.35)' : 'rgba(15, 23, 42, 0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = spotLineCol;
      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    // Bottom date ticks
    ctx.fillStyle = textMuted;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xTicks = 6;
    for (let t = 0; t <= xTicks; t++) {
      const i = Math.min(points.length - 1, Math.round((t / xTicks) * (points.length - 1)));
      const x = idxToX(i);
      const lbl = points[i].date;
      ctx.fillText(lbl, Math.max(padL + 28, Math.min(width - padR - 28, x)), padT + plotH + 6);
    }
  }, [points, canvasW, hoverIdx, activeReplay, loading]);

  const handleCanvasMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!points.length || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const padL = 56;
    const padR = 46;
    const plotW = Math.max(rect.width - padL - padR, 100);
    const relX = Math.max(0, Math.min(plotW, e.clientX - rect.left - padL));
    const idx = Math.round((relX / plotW) * (points.length - 1));
    setHoverIdx(Math.max(0, Math.min(points.length - 1, idx)));
  };

  const handleCanvasClick = () => {
    if (hoverIdx !== null && points[hoverIdx]) {
      void triggerJumpTs(points[hoverIdx].t);
    }
  };

  return (
    <section className="dc-panel overflow-hidden">
      {/* Header & Controls */}
      <div className="px-4 py-2.5 border-b border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Historical GEX, Volatility &amp; Time-Travel
            </h2>
            {timeline && (
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                {timeline.vol_source_label} · Spot {timeline.earliest_spot_date || '—'} → Today · {timeline.vault_count} Vault snapshots
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="flex items-center gap-0.5 p-0.5 dc-subpanel">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.label}
                type="button"
                onClick={() => setDays(opt.days)}
                className={`px-2 py-1 rounded text-[11px] font-mono transition-colors whitespace-nowrap shrink-0 ${
                  days === opt.days
                    ? 'bg-sky-600 text-white font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <input
              type="datetime-local"
              value={jumpDateInput}
              onChange={(e) => setJumpDateInput(e.target.value)}
              aria-label={`Jump GEX to historical ${getTimezoneSuffix(timezone)} date and time`}
              className="px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-[11px] font-mono text-slate-800 dark:text-slate-200"
            />
            <button
              type="button"
              onClick={handleManualJump}
              disabled={lookupLoading}
              className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-medium transition-colors disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {lookupLoading ? 'Loading...' : `Jump ${getTimezoneSuffix(timezone)}`}
            </button>
            {activeReplay && (
              <button
                type="button"
                onClick={() => onSelectReplay(null)}
                className="px-2.5 py-1 rounded border border-purple-500/50 bg-purple-500/15 text-purple-300 hover:text-white text-[11px] font-medium whitespace-nowrap shrink-0"
              >
                Back to Live GEX
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Interactive Timeline Canvas */}
      <div ref={containerRef} className="relative px-2 py-2">
        {activePoint && (
          <div className="px-2 pb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sky-400 font-semibold">{activePoint.date}</span>
              <span className="text-slate-700 dark:text-slate-200">Spot {fmtPx(activePoint.spot)}</span>
              <span className="text-amber-400">
                VIX {activePoint.vix > 0 ? activePoint.vix.toFixed(2) : '—'}
                {activePoint.vxn > 0 ? ` · ${symbol === 'NQ' ? 'VXN' : 'IV'} ${activePoint.vxn.toFixed(2)}` : ''}
                {activePoint.vvix > 0 ? ` · VVIX ${activePoint.vvix.toFixed(1)}` : ''}
              </span>
              <span className="text-slate-500 dark:text-slate-400">
                1-SD EM ±{fmtPx(activePoint.em_points)} ({activePoint.em_pct.toFixed(2)}%)
              </span>
              {activePoint.vault_net_gex !== null && (
                <span className={activePoint.vault_net_gex >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                  Vault Net GEX {fmtCompactSigned(activePoint.vault_net_gex)}
                </span>
              )}
            </div>
          </div>
        )}

        <canvas
          ref={canvasRef}
          onMouseMove={handleCanvasMove}
          onMouseLeave={() => setHoverIdx(null)}
          onClick={handleCanvasClick}
          className="block w-full cursor-crosshair"
        />
      </div>

      {/* Bottom Time-Travel Status & Replay Readout */}
      <div className="px-4 py-2 border-t border-[var(--dc-border)] bg-slate-50/70 dark:bg-[#0d1118] flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono tabular-nums">
        {lookupError ? (
          <span className="text-rose-400">{lookupError}</span>
        ) : activeReplay ? (
          <div className="flex flex-wrap items-center justify-between gap-4 w-full">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-purple-400 font-semibold">
                REPLAY {formatZoneStamp(Date.parse(activeReplay.resolved_iso) || activeReplay.requested_ts, timezone)}
              </span>
              {(activeReplay.mode === 'cboe_vol_archive' || activeReplay.mode === 'cboe_vol_only') && (
                <span className="px-1.5 py-0.5 rounded border border-amber-500/40 bg-amber-500/15 text-amber-300 text-[10px] font-semibold">
                  CBOE VOL ONLY (NO FREE OI)
                </span>
              )}
              <span className="text-slate-600 dark:text-slate-300">{activeReplay.source_label}</span>
              <span className="text-sky-400">Spot {fmtPx(activeReplay.spot)}</span>
              <span className="text-amber-400">
                VIX {activeReplay.vix ? activeReplay.vix.toFixed(2) : '—'} / IV {activeReplay.vxn_proxy ? activeReplay.vxn_proxy.toFixed(1) : '—'}%
              </span>
              <span className="text-slate-600 dark:text-slate-300">1-SD ±{fmtPx(activeReplay.em_1sd)}</span>
              {activeReplay.net_gex !== null && (
                <span className={activeReplay.net_gex >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                  Net GEX {fmtCompactSigned(activeReplay.net_gex)}
                </span>
              )}
            </div>
            <span className="text-slate-500 dark:text-slate-400 font-sans truncate max-w-xl">{activeReplay.note}</span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 w-full text-slate-500 dark:text-slate-400">
            <span>
              Blue: Spot + ±1-SD Envelope · Amber: Implied Volatility (%) · Green/Red Dots: Exact Recorded GEX Vault Snapshots
            </span>
            <span>Click any date on timeline or Jump {getTimezoneSuffix(timezone)} to time-travel</span>
          </div>
        )}
      </div>
    </section>
  );
}
