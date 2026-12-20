import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BasisHistoryPoint, BasisHistoryResponse, ChartTimezone, CrossBasisPoint } from '../lib/quantMath';
import { formatZoneStamp, getZoneParts } from './chart/chartTimeAndSession';

type BasisTf = '1m' | '5m' | '15m' | '1h' | '1d';

const TF_OPTIONS: Array<{ id: BasisTf; label: string }> = [
  { id: '1m', label: '1m Live' },
  { id: '5m', label: '5m' },
  { id: '15m', label: '15m' },
  { id: '1h', label: '1H' },
  { id: '1d', label: '1D' },
];

interface CrossProxyBasisChartProps {
  symbol: string;
  proxyLabel: string;
  liveRatio?: number;
  liveBasisPts?: number;
  liveSeries?: CrossBasisPoint[];
  timezone: ChartTimezone;
}

function fmtPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return '—';
  const digits = Math.abs(v) < 10 ? 3 : 2;
  return v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtSigned(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

export function CrossProxyBasisChart({
  symbol,
  proxyLabel,
  liveRatio = 0,
  liveBasisPts,
  liveSeries = [],
  timezone,
}: CrossProxyBasisChartProps) {
  const [timeframe, setTimeframe] = useState<BasisTf>('5m');
  const [apiData, setApiData] = useState<BasisHistoryResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [err, setErr] = useState<string>('');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(840);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeKeyRef = useRef<string>(`${symbol}|${timeframe}`);
  activeKeyRef.current = `${symbol}|${timeframe}`;
  const abortRef = useRef<AbortController | null>(null);

  const fetchBasis = useCallback(async () => {
    const reqKey = `${symbol}|${timeframe}`;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setErr('');
    try {
      const res = await fetch(`/api/basis-history?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}`, {
        signal: controller.signal,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      if (activeKeyRef.current !== reqKey) return;
      setApiData(json as BasisHistoryResponse);
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return;
      if (activeKeyRef.current === reqKey) {
        setErr(e instanceof Error ? e.message : 'Unable to load basis series');
      }
    } finally {
      if (activeKeyRef.current === reqKey && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [symbol, timeframe]);

  useEffect(() => {
    setHoverIdx(null);
    setLoading(true);
    void fetchBasis();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchBasis();
    }, 30_000);
    return () => {
      clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [fetchBasis]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const initW = Math.max(el.clientWidth, 360);
    setContainerWidth((prev) => (prev === initW ? prev : initW));
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 240) setContainerWidth((prev) => (prev === w ? prev : w));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Merge API historical series with live SSE cross_basis_series on 1m timeframe
  const points = useMemo<BasisHistoryPoint[]>(() => {
    const base = apiData?.symbol === symbol && apiData?.timeframe === timeframe ? apiData.points : [];
    if (timeframe === '1m' && liveSeries.length > 0) {
      const lastT = base.length > 0 ? base[base.length - 1].t : 0;
      const merged = [...base];
      for (const s of liveSeries) {
        if (s.t > lastT && s.future_px > 0) {
          const refPx = s.future_px - s.basis_pts;
          merged.push({
            t: s.t,
            future_px: s.future_px,
            proxy_px: Number(refPx.toFixed(2)),
            etf_px: s.etf_px,
            basis_pts: s.basis_pts,
            basis_pct: refPx > 0 ? Number(((s.basis_pts / refPx) * 100).toFixed(4)) : 0,
          });
        }
      }
      if (merged.length >= 2) return merged.slice(-220);
      return liveSeries.map((s) => {
        const refPx = s.future_px - s.basis_pts;
        return {
          t: s.t,
          future_px: s.future_px,
          proxy_px: Number(refPx.toFixed(2)),
          etf_px: s.etf_px,
          basis_pts: s.basis_pts,
          basis_pct: refPx > 0 ? Number(((s.basis_pts / refPx) * 100).toFixed(4)) : 0,
        };
      });
    }
    return base;
  }, [apiData, symbol, timeframe, liveSeries]);

  const stats = useMemo(() => {
    if (!points.length) {
      return {
        current: liveBasisPts ?? apiData?.current_basis_pts ?? 0,
        mean: apiData?.mean_basis_pts ?? 0,
        min: apiData?.min_basis_pts ?? 0,
        max: apiData?.max_basis_pts ?? 0,
        zScore: apiData?.z_score ?? 0,
      };
    }
    const vals = points.map((p) => p.basis_pts);
    const n = vals.length;
    const mean = vals.reduce((a, b) => a + b, 0) / n;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const current = liveBasisPts ?? vals[n - 1];
    const variance = n > 1 ? vals.reduce((a, b) => a + (b - mean) ** 2, 0) / n : 0;
    const std = Math.sqrt(Math.max(variance, 0));
    const zScore = std > 1e-6 ? (current - mean) / std : 0;
    return { current, mean, min, max, zScore };
  }, [points, liveBasisPts, apiData]);

  const activePoint = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1] ?? null;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(containerWidth, 360);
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
    const bg = isDark ? '#0b0e14' : '#ffffff';
    const gridCol = isDark ? '#161d29' : '#e2e8f0';
    const textMuted = isDark ? '#94a3b8' : '#64748b';
    const lineCol = '#38bdf8';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    const padLeft = 14;
    const padRight = 70;
    const padTop = 18;
    const padBottom = 26;
    const plotW = Math.max(width - padLeft - padRight, 120);
    const plotH = Math.max(height - padTop - padBottom, 80);

    if (points.length < 2) {
      ctx.fillStyle = textMuted;
      ctx.font = '12px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText(loading ? `Loading ${symbol} basis history (${timeframe})...` : err || 'Waiting for overlapping proxy bars...', 24, 48);
      return;
    }

    let minY = Math.min(...points.map((p) => p.basis_pts), stats.mean);
    let maxY = Math.max(...points.map((p) => p.basis_pts), stats.mean);
    if (minY <= 0 && maxY >= 0) {
      // zero already inside range
    } else if (Math.abs(minY) < (maxY - minY) * 0.45) {
      minY = Math.min(minY, 0);
    } else if (Math.abs(maxY) < (maxY - minY) * 0.45) {
      maxY = Math.max(maxY, 0);
    }
    const rawSpan = Math.max(maxY - minY, 0.25);
    const yPad = Math.max(rawSpan * 0.14, 0.25);
    minY -= yPad;
    maxY += yPad;
    const ySpan = Math.max(maxY - minY, 0.5);

    const xFor = (i: number) => padLeft + (i / (points.length - 1)) * plotW;
    const yFor = (v: number) => padTop + ((maxY - v) / ySpan) * plotH;

    // Horizontal grid + right Y-axis labels
    ctx.strokeStyle = gridCol;
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
    const yTicks = 4;
    for (let i = 0; i <= yTicks; i++) {
      const frac = i / yTicks;
      const y = Math.round(padTop + frac * plotH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();

      const val = maxY - frac * ySpan;
      ctx.fillStyle = textMuted;
      ctx.textAlign = 'left';
      ctx.fillText(fmtSigned(val, Math.abs(val) >= 100 ? 1 : 2), width - padRight + 8, y + 3.5);
    }

    // Vertical grid & X-axis timestamps in selected timezone
    const xTicks = Math.min(6, points.length);
    for (let k = 0; k < xTicks; k++) {
      const idx = Math.round((k / Math.max(xTicks - 1, 1)) * (points.length - 1));
      const x = Math.round(xFor(idx)) + 0.5;
      ctx.strokeStyle = gridCol;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();

      const p = getZoneParts(points[idx].t, timezone);
      const lbl =
        timeframe === '1d' || timeframe === '1h'
          ? `${String(p.monthIdx + 1).padStart(2, '0')}/${String(p.day).padStart(2, '0')}`
          : `${String(p.monthIdx + 1).padStart(2, '0')}/${String(p.day).padStart(2, '0')} ${p.hh}:${p.mm}`;
      ctx.fillStyle = textMuted;
      ctx.textAlign = k === 0 ? 'left' : k === xTicks - 1 ? 'right' : 'center';
      ctx.fillText(lbl, x, height - 8);
    }

    // Zero reference line (if inside range)
    if (minY < 0 && maxY > 0) {
      const zy = Math.round(yFor(0)) + 0.5;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.45)' : 'rgba(100, 116, 139, 0.45)';
      ctx.beginPath();
      ctx.moveTo(padLeft, zy);
      ctx.lineTo(width - padRight, zy);
      ctx.stroke();
      ctx.restore();
    }

    // Mean basis dashed reference line
    const meanY = Math.round(yFor(stats.mean)) + 0.5;
    if (meanY >= padTop && meanY <= padTop + plotH) {
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.72)';
      ctx.beginPath();
      ctx.moveTo(padLeft, meanY);
      ctx.lineTo(width - padRight, meanY);
      ctx.stroke();
      ctx.fillStyle = '#f59e0b';
      ctx.textAlign = 'left';
      ctx.fillText(`AVG ${fmtSigned(stats.mean, 1)}`, padLeft + 6, Math.max(padTop + 11, meanY - 4));
      ctx.restore();
    }

    // Gradient area beneath basis line (anchored toward mean/bottom)
    const baseLineY = Math.min(padTop + plotH, Math.max(padTop, yFor(minY)));
    const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.28)');
    grad.addColorStop(1, 'rgba(56, 189, 248, 0.02)');
    ctx.beginPath();
    ctx.moveTo(xFor(0), baseLineY);
    for (let i = 0; i < points.length; i++) {
      ctx.lineTo(xFor(i), yFor(points[i].basis_pts));
    }
    ctx.lineTo(xFor(points.length - 1), baseLineY);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Primary basis spread line
    ctx.beginPath();
    ctx.strokeStyle = lineCol;
    ctx.lineWidth = 2;
    for (let i = 0; i < points.length; i++) {
      const x = xFor(i);
      const y = yFor(points[i].basis_pts);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Latest point glowing dot + axis pill
    const lastIdx = points.length - 1;
    const lx = xFor(lastIdx);
    const ly = yFor(points[lastIdx].basis_pts);
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.arc(lx, ly, 3.5, 0, Math.PI * 2);
    ctx.fill();

    const flagW = 62;
    const flagH = 16;
    const fy = Math.max(padTop + 1, Math.min(padTop + plotH - flagH - 1, ly - flagH * 0.5));
    ctx.fillStyle = '#0284c7';
    ctx.fillRect(width - padRight + 4, fy, flagW, flagH);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(fmtSigned(points[lastIdx].basis_pts, 1), width - padRight + 7, fy + 11.5);

    // Interactive crosshair
    if (hoverIdx !== null && points[hoverIdx]) {
      const hx = xFor(hoverIdx);
      const hy = yFor(points[hoverIdx].basis_pts);
      ctx.save();
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.35)' : 'rgba(15, 23, 42, 0.3)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + plotH);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = '#f8fafc';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }, [points, stats.mean, containerWidth, hoverIdx, loading, err, symbol, timeframe, timezone]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (points.length < 2) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const padLeft = 14;
    const padRight = 70;
    const plotW = Math.max(rect.width - padLeft - padRight, 1);
    const frac = Math.max(0, Math.min(1, (x - padLeft) / plotW));
    const idx = Math.round(frac * (points.length - 1));
    setHoverIdx(idx);
  };

  return (
    <section className="dc-panel p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Cross-Proxy Basis Tracker ({apiData?.proxy_symbol || proxyLabel} ↔ {symbol})
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Aligned futures fair-value premium/discount spread against cash index / ETF proxy ({points.length} bars · {timezone}).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums">
            <span className="text-slate-400">
              Ratio <strong className="text-slate-100">{(apiData?.current_ratio || liveRatio || 0).toFixed(4)}</strong>
            </span>
            <span className="text-slate-400">
              Basis{' '}
              <strong className={stats.current >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {fmtSigned(stats.current, 2)} pts
              </strong>
            </span>
            <span className="text-slate-400">
              Mean <strong className="text-amber-300">{fmtSigned(stats.mean, 2)}</strong>
            </span>
            <span className="text-slate-400">
              Z{' '}
              <strong className={Math.abs(stats.zScore) >= 1.8 ? 'text-amber-400' : 'text-sky-300'}>
                {fmtSigned(stats.zScore, 2)}σ
              </strong>
            </span>
          </div>

          <div className="flex items-center gap-0.5 p-0.5 dc-subpanel border border-[var(--dc-border)] rounded">
            {TF_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTimeframe(opt.id)}
                className={`px-2 py-1 text-[11px] font-mono rounded transition-colors whitespace-nowrap ${
                  timeframe === opt.id
                    ? 'bg-sky-600 text-white font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div ref={containerRef} className="relative border border-[var(--dc-border)] rounded bg-[#0b0e14] overflow-hidden">
        <canvas
          ref={canvasRef}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
          className="block w-full cursor-crosshair"
        />
        {activePoint && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-t border-[var(--dc-border)] bg-[#0e131c] text-[11px] font-mono tabular-nums text-slate-300">
            <span>
              {formatZoneStamp(activePoint.t, timezone)}
              {' · '}
              {symbol} <strong className="text-slate-100">{fmtPrice(activePoint.future_px)}</strong>
              {' · '}
              {apiData?.proxy_symbol || proxyLabel} <strong className="text-slate-200">{fmtPrice(activePoint.proxy_px)}</strong>
              {apiData?.etf_symbol && apiData.etf_symbol !== apiData.proxy_symbol
                ? ` · ${apiData.etf_symbol} ${fmtPrice(activePoint.etf_px)}`
                : ''}
            </span>
            <span>
              Spread{' '}
              <strong className={activePoint.basis_pts >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {fmtSigned(activePoint.basis_pts, 2)} pts ({fmtSigned(activePoint.basis_pct, 3)}%)
              </strong>
              {' · '}
              Range [{fmtSigned(stats.min, 1)} .. {fmtSigned(stats.max, 1)}]
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
