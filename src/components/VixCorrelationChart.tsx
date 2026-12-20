import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VixCorrelationData } from '../lib/quantMath';

interface VixCorrelationChartProps {
  symbol: string;
  liveAssetPrice?: number;
  liveVix?: number;
  liveAssetIvPct?: number;
}

type RangeOpt = '1d' | '5d' | '1mo' | '3mo';

const RANGES: { id: RangeOpt; label: string; sub: string }[] = [
  { id: '1d', label: '1D', sub: '5m' },
  { id: '5d', label: '5D', sub: '15m' },
  { id: '1mo', label: '1M', sub: '1h' },
  { id: '3mo', label: '3M', sub: '1d' },
];

function fmtPx(p: number): string {
  if (!Number.isFinite(p) || p === 0) return '—';
  if (Math.abs(p) >= 1000) return p.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return p.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function describeCorrelation(r: number | null): { text: string; toneClass: string } {
  if (r === null) return { text: 'Insufficient shared bars', toneClass: 'text-slate-400' };
  if (r <= -0.6) return { text: 'Strong Inverse Correlation', toneClass: 'text-rose-400' };
  if (r <= -0.25) return { text: 'Moderate Inverse Correlation', toneClass: 'text-amber-400' };
  if (r >= 0.5) return { text: 'Strong Positive Co-Move', toneClass: 'text-emerald-400' };
  if (r >= 0.25) return { text: 'Moderate Positive Co-Move', toneClass: 'text-sky-400' };
  return { text: 'Weak / Decoupled Regime', toneClass: 'text-slate-300' };
}

export function VixCorrelationChart({
  symbol,
  liveAssetPrice = 0,
  liveVix = 0,
  liveAssetIvPct = 0,
}: VixCorrelationChartProps) {
  const [range, setRange] = useState<RangeOpt>('5d');
  const [data, setData] = useState<VixCorrelationData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [err, setErr] = useState<string>('');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(800);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeReqRef = useRef<string>(`${symbol}|${range}`);
  activeReqRef.current = `${symbol}|${range}`;
  const loadedSymbolRef = useRef<string>('');
  const abortRef = useRef<AbortController | null>(null);

  const fetchCorr = useCallback(async () => {
    const reqKey = `${symbol}|${range}`;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (loadedSymbolRef.current !== symbol) {
      setLoading(true);
    }
    setErr('');
    try {
      const res = await fetch(`/api/vix-correlation?symbol=${encodeURIComponent(symbol)}&range=${range}`, {
        signal: controller.signal,
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      if (activeReqRef.current !== reqKey) return;
      loadedSymbolRef.current = symbol;
      setData(json);
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return;
      if (activeReqRef.current === reqKey) {
        setErr(e instanceof Error ? e.message : 'Unable to load VIX correlation');
      }
    } finally {
      if (activeReqRef.current === reqKey && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [symbol, range]);

  useEffect(() => {
    setHoverIdx(null);
    void fetchCorr();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchCorr();
    }, 30_000);
    return () => {
      clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [fetchCorr]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const initW = Math.max(el.clientWidth, 360);
    setContainerWidth((prev) => (prev === initW ? prev : initW));
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.floor(entry.contentRect.width);
        if (w > 120) setContainerWidth((prev) => (prev === w ? prev : w));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Append live spot/VIX onto the final point for real-time alignment without waiting 15m bars
  const points = useMemo(() => {
    const raw = data?.points || [];
    if (!raw.length) return [];
    const copy = raw.map((p) => ({ ...p }));
    if (liveAssetPrice > 0 && liveVix > 0) {
      const last = copy[copy.length - 1];
      copy[copy.length - 1] = {
        ...last,
        price: symbol === 'VIX' ? last.price : liveAssetPrice,
        vix: liveVix,
      };
    }
    return copy;
  }, [data, liveAssetPrice, liveVix, symbol]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(containerWidth || container.clientWidth, 360);
    const height = 310;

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
    const gridColor = isDark ? 'rgba(30, 38, 54, 0.7)' : 'rgba(203, 213, 225, 0.7)';
    const textMuted = isDark ? '#8b98b1' : '#64748b';
    const priceStroke = '#38bdf8';
    const vixStroke = '#f59e0b';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    const padLeft = 68;
    const padRight = 56;
    const padTop = 18;
    const padBottom = 28;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    if (points.length < 2) {
      ctx.fillStyle = textMuted;
      ctx.font = '12px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText(loading ? `Loading ${symbol} vs VIX series...` : err || 'No overlapping series data', 24, 48);
      return;
    }

    let minP = Number.POSITIVE_INFINITY;
    let maxP = Number.NEGATIVE_INFINITY;
    let minV = Number.POSITIVE_INFINITY;
    let maxV = Number.NEGATIVE_INFINITY;
    for (const pt of points) {
      minP = Math.min(minP, pt.price);
      maxP = Math.max(maxP, pt.price);
      minV = Math.min(minV, pt.vix);
      maxV = Math.max(maxV, pt.vix);
    }
    const pPad = Math.max((maxP - minP) * 0.08, minP * 0.002);
    const vPad = Math.max((maxV - minV) * 0.12, 0.35);
    minP -= pPad;
    maxP += pPad;
    minV -= vPad;
    maxV += vPad;

    const xFor = (i: number) => padLeft + (i / (points.length - 1)) * plotW;
    const yPrice = (p: number) => padTop + ((maxP - p) / (maxP - minP)) * plotH;
    const yVix = (v: number) => padTop + ((maxV - v) / (maxV - minV)) * plotH;

    // Horizontal gridlines & dual axes
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, SFMono-Regular, monospace';
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const frac = i / ticks;
      const y = Math.round(padTop + frac * plotH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();

      const pVal = maxP - frac * (maxP - minP);
      const vVal = maxV - frac * (maxV - minV);
      ctx.fillStyle = priceStroke;
      ctx.textAlign = 'right';
      ctx.fillText(fmtPx(pVal), padLeft - 8, y + 3.5);

      ctx.fillStyle = vixStroke;
      ctx.textAlign = 'left';
      ctx.fillText(vVal.toFixed(2), width - padRight + 8, y + 3.5);
    }

    // Time labels along bottom
    ctx.fillStyle = textMuted;
    ctx.textAlign = 'center';
    const xLabelCount = Math.min(5, points.length);
    for (let k = 0; k < xLabelCount; k++) {
      const idx = Math.round((k / Math.max(xLabelCount - 1, 1)) * (points.length - 1));
      const x = xFor(idx);
      const d = new Date(points[idx].t);
      const lbl = range === '3mo' || range === '1mo' ? d.toISOString().slice(5, 10) : `${d.toISOString().slice(5, 10)} ${d.toISOString().slice(11, 16)}`;
      ctx.fillText(lbl, x, height - 8);
    }

    // Asset Price area fill
    const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
    grad.addColorStop(0, 'rgba(56, 189, 248, 0.22)');
    grad.addColorStop(1, 'rgba(56, 189, 248, 0.0)');
    ctx.beginPath();
    ctx.moveTo(xFor(0), padTop + plotH);
    for (let i = 0; i < points.length; i++) {
      ctx.lineTo(xFor(i), yPrice(points[i].price));
    }
    ctx.lineTo(xFor(points.length - 1), padTop + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Asset Price stroke
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const x = xFor(i);
      const y = yPrice(points[i].price);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = priceStroke;
    ctx.lineWidth = 2;
    ctx.stroke();

    // VIX stroke (amber)
    ctx.beginPath();
    for (let i = 0; i < points.length; i++) {
      const x = xFor(i);
      const y = yVix(points[i].vix);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = vixStroke;
    ctx.lineWidth = 1.75;
    ctx.stroke();

    // Crosshair & active markers
    const activeIdx = hoverIdx !== null && hoverIdx < points.length ? hoverIdx : points.length - 1;
    const ax = xFor(activeIdx);
    const apy = yPrice(points[activeIdx].price);
    const avy = yVix(points[activeIdx].vix);

    if (hoverIdx !== null) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.5)' : 'rgba(71, 85, 105, 0.5)';
      ctx.beginPath();
      ctx.moveTo(ax, padTop);
      ctx.lineTo(ax, padTop + plotH);
      ctx.stroke();
      ctx.restore();
    }

    ctx.fillStyle = priceStroke;
    ctx.beginPath();
    ctx.arc(ax, apy, 3.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = vixStroke;
    ctx.beginPath();
    ctx.arc(ax, avy, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }, [points, hoverIdx, range, loading, err, symbol, containerWidth]);

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || points.length < 2) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const padLeft = 68;
    const padRight = 56;
    const plotW = rect.width - padLeft - padRight;
    if (x < padLeft || x > rect.width - padRight) {
      setHoverIdx(null);
      return;
    }
    const frac = (x - padLeft) / plotW;
    const idx = Math.min(Math.max(Math.round(frac * (points.length - 1)), 0), points.length - 1);
    setHoverIdx(idx);
  };

  const activePt = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1] || null;
  const corrMeta = describeCorrelation(data?.pearson_r ?? null);
  const priceLabel = symbol === 'VIX' ? 'SPY Ref' : `${symbol} (${data?.yahoo_symbol || symbol})`;
  const ivSpread =
    liveAssetIvPct > 0 && (liveVix || data?.current_vix || 0) > 0
      ? liveAssetIvPct - (liveVix || data?.current_vix || 0)
      : null;

  return (
    <div className="dc-panel overflow-hidden">
      <div className="px-4 py-3 border-b border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              VIX vs {priceLabel} Correlation
            </h3>
            <span className={`text-xs font-mono font-semibold tabular-nums ${corrMeta.toneClass}`}>
              r = {data?.pearson_r !== null && data?.pearson_r !== undefined ? data.pearson_r.toFixed(2) : '—'} ·{' '}
              {corrMeta.text}
            </span>
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono tabular-nums flex flex-wrap items-center gap-3">
            <span className="text-sky-400">
              {priceLabel}: {activePt ? fmtPx(activePt.price) : '—'}{' '}
              {data ? `(${data.asset_change_pct >= 0 ? '+' : ''}${data.asset_change_pct.toFixed(2)}%)` : ''}
            </span>
            <span className="text-amber-400">
              VIX: {activePt ? activePt.vix.toFixed(2) : '—'}{' '}
              {data ? `(${data.vix_change_pct >= 0 ? '+' : ''}${data.vix_change_pct.toFixed(2)}%)` : ''}
            </span>
            {liveAssetIvPct > 0 && (
              <span>
                {symbol} 30d IV: {liveAssetIvPct.toFixed(2)}%
                {ivSpread !== null ? ` (IV−VIX ${ivSpread >= 0 ? '+' : ''}${ivSpread.toFixed(2)})` : ''}
              </span>
            )}
            {activePt && (
              <span className="text-slate-400">{new Date(activePt.t).toISOString().slice(0, 16).replace('T', ' ')} UTC</span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 p-0.5 dc-subpanel">
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setRange(r.id)}
              className={`px-2.5 py-1 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                range === r.id
                  ? 'bg-sky-600 text-white font-semibold'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {r.label} ({r.sub})
            </button>
          ))}
        </div>
      </div>

      <div ref={containerRef} className="w-full">
        <canvas
          ref={canvasRef}
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoverIdx(null)}
          className="block w-full cursor-crosshair"
        />
      </div>
    </div>
  );
}
