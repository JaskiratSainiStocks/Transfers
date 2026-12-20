import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { computeOptionAccuracyPct, type OptionRow } from '../lib/quantMath';

interface OptionsChainMatrixProps {
  chain: OptionRow[];
  underlying: string;
  symbolLabel: string;
  underlyingSpot: number;
  mappedSpot: number;
  ratio: number;
  basis: number;
}

interface PairedStrikeRow {
  expiration: string;
  strike: number;
  mappedStrike: number;
  call?: OptionRow;
  put?: OptionRow;
}

type ChainViewMode = 'visual' | 'greeks' | 'straddle';
type GreekMetricKey = 'gamma' | 'delta';
type GreekSideMode = 'net' | 'call' | 'put';

const GREEK_META: Record<
  GreekMetricKey,
  {
    label: string;
    short: string;
    digits: number;
    summary: string;
    unitHint: string;
  }
> = {
  gamma: {
    label: 'Gamma (Γ)',
    short: 'Γ',
    digits: 4,
    summary: 'How fast Delta speeds up when price moves $1. Tall peaks = dealer hedging whipsaws or pins.',
    unitHint: 'Δ change per $1 move',
  },
  delta: {
    label: 'Delta (Δ)',
    short: 'Δ',
    digits: 2,
    summary: 'Option price gain/loss per $1 spot move (~probability of finishing In-The-Money).',
    unitHint: '$ move per $1 spot',
  },
};

function fmtOptPx(v: number | undefined): string {
  if (v === undefined || v === null || Number.isNaN(v)) return '—';
  return v.toFixed(2);
}

function fmtGreek(v: number | undefined, digits = 3): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

function fmtMappedStrike(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1000) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (Math.abs(v) >= 50) return v.toFixed(1);
  return v.toFixed(2);
}

function readGreek(row: OptionRow | undefined, metric: GreekMetricKey): number {
  if (!row) return 0;
  const val = row[metric];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

const GREEK_CONFIDENCE_WEIGHT: Record<GreekMetricKey, number> = {
  delta: 1.0,
  gamma: 0.985,
};

function accTextClass(pct: number): string {
  if (pct >= 85) return 'text-emerald-500 dark:text-emerald-400';
  if (pct >= 70) return 'text-sky-500 dark:text-sky-400';
  return 'text-amber-500 dark:text-amber-400';
}

function pairAccuracyPct(call: OptionRow | undefined, put: OptionRow | undefined, underlyingSpot: number): number {
  const scores: number[] = [];
  if (call) scores.push(computeOptionAccuracyPct(call, underlyingSpot));
  if (put) scores.push(computeOptionAccuracyPct(put, underlyingSpot));
  if (!scores.length) return 0;
  return Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10;
}

function combinedGreek(call: OptionRow | undefined, put: OptionRow | undefined, metric: GreekMetricKey, side: GreekSideMode): number {
  if (side === 'call') return readGreek(call, metric);
  if (side === 'put') return readGreek(put, metric);
  if (metric === 'gamma') {
    return (readGreek(call, metric) + readGreek(put, metric)) * 0.5;
  }
  return readGreek(call, metric) + readGreek(put, metric);
}

export function OptionsChainMatrix({
  chain,
  underlying,
  symbolLabel,
  underlyingSpot,
  mappedSpot,
  ratio,
  basis,
}: OptionsChainMatrixProps) {
  const expirations = useMemo(() => {
    return [...new Set(chain.map((r) => r.expiration))].sort();
  }, [chain]);

  const [selectedExp, setSelectedExp] = useState<string>('NEAREST');
  const [strikeQuery, setStrikeQuery] = useState<string>('');
  const [viewMode, setViewMode] = useState<ChainViewMode>('visual');
  const [metric, setMetric] = useState<GreekMetricKey>('gamma');
  const [sideMode, setSideMode] = useState<GreekSideMode>('net');
  const [hoveredCell, setHoveredCell] = useState<{ exp: string; strike: number } | null>(null);
  const [hoveredCurveStrike, setHoveredCurveStrike] = useState<number | null>(null);

  const activeExp = useMemo(() => {
    if (!expirations.length) return '';
    if (selectedExp === 'NEAREST' || !expirations.includes(selectedExp)) return expirations[0];
    return selectedExp;
  }, [expirations, selectedExp]);

  const activeRows = useMemo(() => {
    return activeExp ? chain.filter((r) => r.expiration === activeExp) : chain;
  }, [chain, activeExp]);

  const summary = useMemo(() => {
    let callOi = 0;
    let putOi = 0;
    let maxGamma = -1;
    let peakGammaStrike: number | null = null;

    const byStrike = new Map<number, { call?: OptionRow; put?: OptionRow }>();
    for (const r of activeRows) {
      const entry = byStrike.get(r.strike) || {};
      const g = r.gamma || 0;
      if (g > maxGamma) {
        maxGamma = g;
        peakGammaStrike = r.strike;
      }

      if (r.right === 'C') {
        entry.call = r;
        callOi += r.open_interest;
      } else {
        entry.put = r;
        putOi += r.open_interest;
      }
      byStrike.set(r.strike, entry);
    }

    const strikes = [...byStrike.keys()].sort((a, b) => a - b);
    let atmStrike = strikes[0] ?? 0;
    if (strikes.length && underlyingSpot > 0) {
      atmStrike = strikes.reduce(
        (best, k) => (Math.abs(k - underlyingSpot) < Math.abs(best - underlyingSpot) ? k : best),
        strikes[0],
      );
    }

    const atmPair = byStrike.get(atmStrike);
    const atmCallMid = atmPair?.call?.mid || 0;
    const atmPutMid = atmPair?.put?.mid || 0;
    const straddlePx = atmCallMid > 0 && atmPutMid > 0 ? atmCallMid + atmPutMid : 0;
    const ivs = [atmPair?.call?.iv || 0, atmPair?.put?.iv || 0].filter((x) => x > 0);
    const atmIvPct = ivs.length ? (ivs.reduce((a, b) => a + b, 0) / ivs.length) * 100 : 0;

    // Deterministic chain-wide & per-Greek confidence scores
    const accSum = activeRows.reduce((acc, r) => acc + computeOptionAccuracyPct(r, underlyingSpot), 0);
    const avgChainAcc = activeRows.length ? Math.round((accSum / activeRows.length) * 10) / 10 : 0;
    const atmAcc = pairAccuracyPct(atmPair?.call, atmPair?.put, underlyingSpot) || avgChainAcc;
    const greekAcc: Record<GreekMetricKey, number> = {
      delta: Math.round(Math.min(99.3, atmAcc * GREEK_CONFIDENCE_WEIGHT.delta) * 10) / 10,
      gamma: Math.round(Math.min(99.0, atmAcc * GREEK_CONFIDENCE_WEIGHT.gamma) * 10) / 10,
    };

    return {
      callOi,
      putOi,
      pcOiRatio: callOi > 0 ? putOi / callOi : 0,
      peakGammaStrike,
      maxGamma: Math.max(maxGamma, 1e-6),
      atmStrike,
      atmCall: atmPair?.call,
      atmPut: atmPair?.put,
      atmIvPct,
      straddlePx,
      straddlePct: underlyingSpot > 0 && straddlePx > 0 ? (straddlePx / underlyingSpot) * 100 : 0,
      avgChainAcc,
      atmAcc,
      greekAcc,
    };
  }, [activeRows, underlyingSpot]);

  const pairedRows = useMemo<PairedStrikeRow[]>(() => {
    const map = new Map<number, PairedStrikeRow>();
    const q = strikeQuery.trim();
    for (const r of activeRows) {
      if (q && !String(r.strike).includes(q) && !String(Math.round(r.strike * ratio + basis)).includes(q)) continue;
      const item = map.get(r.strike) || {
        expiration: r.expiration,
        strike: r.strike,
        mappedStrike: ratio > 0 ? r.strike * ratio + basis : r.strike,
      };
      if (r.right === 'C') item.call = r;
      else item.put = r;
      map.set(r.strike, item);
    }
    return [...map.values()].sort((a, b) => a.strike - b.strike);
  }, [activeRows, strikeQuery, ratio, basis]);

  // Multi-expiration Heatmap grid data around ATM (up to 15 strikes x all expirations)
  const heatmapData = useMemo(() => {
    const lookup = new Map<string, { call?: OptionRow; put?: OptionRow }>();
    const allStrikesSet = new Set<number>();
    const q = strikeQuery.trim();
    for (const r of chain) {
      if (q && !String(r.strike).includes(q) && !String(Math.round(r.strike * ratio + basis)).includes(q)) continue;
      allStrikesSet.add(r.strike);
      const key = `${r.expiration}|${r.strike}`;
      const pair = lookup.get(key) || {};
      if (r.right === 'C') pair.call = r;
      else pair.put = r;
      lookup.set(key, pair);
    }

    const sortedStrikes = [...allStrikesSet].sort((a, b) => a - b);
    let centerIdx = Math.floor(sortedStrikes.length / 2);
    if (sortedStrikes.length && underlyingSpot > 0) {
      centerIdx = sortedStrikes.reduce(
        (bestIdx, s, idx) =>
          Math.abs(s - underlyingSpot) < Math.abs(sortedStrikes[bestIdx] - underlyingSpot) ? idx : bestIdx,
        0,
      );
    }
    const start = Math.max(0, centerIdx - 7);
    const end = Math.min(sortedStrikes.length, centerIdx + 8);
    // Display highest strikes at top down to lowest strikes at bottom (price ladder convention)
    const windowStrikes = sortedStrikes.slice(start, end).reverse();

    let maxAbs = 1e-6;
    for (const s of windowStrikes) {
      for (const exp of expirations) {
        const pair = lookup.get(`${exp}|${s}`);
        const v = Math.abs(combinedGreek(pair?.call, pair?.put, metric, sideMode));
        if (v > maxAbs) maxAbs = v;
      }
    }

    return {
      lookup,
      strikes: windowStrikes,
      maxAbs,
    };
  }, [chain, expirations, underlyingSpot, metric, sideMode, strikeQuery, ratio, basis]);

  // Strike Curve series for the active expiration around ATM (up to 23 strikes)
  const curveSeries = useMemo(() => {
    if (!pairedRows.length) return [];
    const atmIdx = pairedRows.findIndex((r) => r.strike === summary.atmStrike);
    const center = atmIdx >= 0 ? atmIdx : Math.floor(pairedRows.length / 2);
    const start = Math.max(0, center - 11);
    const end = Math.min(pairedRows.length, center + 12);
    return pairedRows.slice(start, end);
  }, [pairedRows, summary.atmStrike]);

  const curveBounds = useMemo(() => {
    let minVal = 0;
    let maxVal = 0;
    for (const r of curveSeries) {
      const cv = readGreek(r.call, metric);
      const pv = readGreek(r.put, metric);
      if (cv < minVal) minVal = cv;
      if (pv < minVal) minVal = pv;
      if (cv > maxVal) maxVal = cv;
      if (pv > maxVal) maxVal = pv;
    }
    if (Math.abs(maxVal - minVal) < 1e-6) {
      maxVal = minVal + 0.01;
    }
    const pad = (maxVal - minVal) * 0.1;
    return {
      min: minVal - pad,
      max: maxVal + pad,
    };
  }, [curveSeries, metric]);

  const nowMs = Date.now();

  if (!chain.length) {
    return (
      <div className="dc-panel p-6 text-xs text-slate-500 dark:text-slate-400">
        No active {underlying} options contracts loaded yet. Waiting for Cboe chain snapshot...
      </div>
    );
  }

  const meta = GREEK_META[metric];
  const hoveredPair = hoveredCell ? heatmapData.lookup.get(`${hoveredCell.exp}|${hoveredCell.strike}`) : undefined;
  const activeCurvePoint =
    curveSeries.find((r) => r.strike === hoveredCurveStrike) ||
    curveSeries.find((r) => r.strike === summary.atmStrike) ||
    curveSeries[0];

  // SVG Curve dimensions
  const SVG_W = 560;
  const SVG_H = 290;
  const PAD_L = 50;
  const PAD_R = 18;
  const PAD_T = 20;
  const PAD_B = 34;
  const PLOT_W = SVG_W - PAD_L - PAD_R;
  const PLOT_H = SVG_H - PAD_T - PAD_B;

  const mapX = (idx: number) =>
    curveSeries.length <= 1 ? PAD_L + PLOT_W / 2 : PAD_L + (idx / (curveSeries.length - 1)) * PLOT_W;
  const mapY = (v: number) =>
    PAD_T + ((curveBounds.max - v) / Math.max(curveBounds.max - curveBounds.min, 1e-6)) * PLOT_H;

  const callPath = curveSeries
    .map((r, i) => `${i === 0 ? 'M' : 'L'} ${mapX(i).toFixed(1)} ${mapY(readGreek(r.call, metric)).toFixed(1)}`)
    .join(' ');
  const putPath = curveSeries
    .map((r, i) => `${i === 0 ? 'M' : 'L'} ${mapX(i).toFixed(1)} ${mapY(readGreek(r.put, metric)).toFixed(1)}`)
    .join(' ');
  const atmIdxInCurve = curveSeries.findIndex((r) => r.strike === summary.atmStrike);
  const zeroLineY = curveBounds.min <= 0 && curveBounds.max >= 0 ? mapY(0) : null;

  return (
    <div className="dc-panel overflow-hidden">
      {/* Header + Expiration Selector + Easy Greeks View Switcher */}
      <div className="px-4 py-3 border-b border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {underlying} Options Greeks &amp; Chain ({symbolLabel} Mapped Strikes)
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 font-mono tabular-nums">
            Spot {underlyingSpot.toFixed(2)} ({symbolLabel} {mappedSpot.toLocaleString(undefined, { maximumFractionDigits: 2 })})
            {' · '}ATM IV {summary.atmIvPct > 0 ? `${summary.atmIvPct.toFixed(1)}%` : '—'}
            {' · '}P/C OI {summary.pcOiRatio.toFixed(2)}
            {summary.straddlePx > 0
              ? ` · ATM Straddle $${summary.straddlePx.toFixed(2)} (±${summary.straddlePct.toFixed(2)}%)`
              : ''}
            {' · '}
            <span className={accTextClass(summary.avgChainAcc)}>
              Chain Acc {summary.avgChainAcc.toFixed(1)}%
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1 p-0.5 dc-subpanel">
            {expirations.map((exp) => {
              const dte = Math.max(0, Math.round((Date.parse(`${exp}T20:00:00Z`) - nowMs) / 86_400_000));
              const isSelected = activeExp === exp;
              return (
                <button
                  key={exp}
                  type="button"
                  onClick={() => setSelectedExp(exp)}
                  className={`px-2 py-1 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                    isSelected
                      ? 'bg-sky-600 text-white font-semibold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {exp.slice(5)} ({dte}d)
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1 p-0.5 dc-subpanel">
            {(
              [
                { id: 'visual', label: 'Heatmap & Graph' },
                { id: 'greeks', label: 'Greeks Table' },
                { id: 'straddle', label: 'Full Straddle' },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setViewMode(m.id)}
                className={`px-2.5 py-1 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                  viewMode === m.id
                    ? 'bg-sky-600 text-white font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={strikeQuery}
              onChange={(e) => setStrikeQuery(e.target.value)}
              placeholder="Filter strike"
              className="pl-7 pr-2.5 py-1 text-xs font-mono rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-500 w-28"
            />
          </div>
        </div>
      </div>

      {/* At-a-Glance ATM Delta & Gamma Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-px bg-[var(--dc-border)] border-b border-[var(--dc-border)]">
        <div className="bg-white dark:bg-[#0f141e] px-4 py-2.5">
          <div className="flex items-center justify-between text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <span>Delta (Δ) — Sensitivity</span>
            <span className={`font-mono tabular-nums font-semibold ${accTextClass(summary.greekAcc.delta)}`}>
              {summary.greekAcc.delta.toFixed(1)}% Acc
            </span>
          </div>
          <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums text-xs">
            <span className="text-emerald-500 font-semibold">
              Call {fmtGreek(summary.atmCall?.delta, 2)}
            </span>
            <span className="text-slate-400">@ {summary.atmStrike} ATM</span>
            <span className="text-rose-500 font-semibold">
              Put {fmtGreek(summary.atmPut?.delta, 2)}
            </span>
          </div>
        </div>

        <div className="bg-white dark:bg-[#0f141e] px-4 py-2.5">
          <div className="flex items-center justify-between text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
            <span>Gamma (Γ) — Acceleration</span>
            <span className={`font-mono tabular-nums font-semibold ${accTextClass(summary.greekAcc.gamma)}`}>
              {summary.greekAcc.gamma.toFixed(1)}% Acc
            </span>
          </div>
          <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums text-xs">
            <span className="text-sky-400 font-semibold">
              ATM {fmtGreek(summary.atmCall?.gamma ?? summary.atmPut?.gamma, 4)}
            </span>
            <span className="text-amber-400 font-semibold">
              Peak @ {summary.peakGammaStrike ?? '—'}
            </span>
          </div>
        </div>
      </div>

      {/* Mode 1: Simple Interactive Visual Greek Heatmap + Strike Curve Graph */}
      {viewMode === 'visual' && (
        <div className="p-4 space-y-4">
          {/* Metric Selector Bar + Plain-English Explainer */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1 p-0.5 dc-subpanel">
              {(Object.keys(GREEK_META) as GreekMetricKey[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setMetric(key)}
                  className={`px-2.5 py-1 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                    metric === key
                      ? 'bg-sky-600 text-white font-semibold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <span>{GREEK_META[key].label}</span>
                  <span className={`text-[10px] ${metric === key ? 'text-sky-100' : accTextClass(summary.greekAcc[key])}`}>
                    {summary.greekAcc[key].toFixed(0)}%
                  </span>
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1 p-0.5 dc-subpanel">
              {(
                [
                  { id: 'net', label: 'Combined' },
                  { id: 'call', label: 'Calls' },
                  { id: 'put', label: 'Puts' },
                ] as const
              ).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSideMode(s.id)}
                  className={`px-2.5 py-1 text-xs font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                    sideMode === s.id
                      ? 'bg-purple-600 text-white font-semibold'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>

          <div className="dc-subpanel px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="text-slate-700 dark:text-slate-200">
              <span className="font-semibold text-sky-400">{meta.label}:</span> {meta.summary}
            </div>
            <span className="font-mono text-[11px] text-slate-400">{meta.unitHint}</span>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
            {/* Left: Strike × Expiration Color Heatmap */}
            <div className="xl:col-span-6 border border-[var(--dc-border)] rounded-lg overflow-hidden bg-slate-50 dark:bg-[#0c1018]">
              <div className="px-3.5 py-2 border-b border-[var(--dc-border)] flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {meta.label} Heatmap (Strike × Expiration)
                </span>
                <span className="font-mono text-[11px] text-slate-400">
                  Click expiry col or hover cell
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                  <thead>
                    <tr className="bg-slate-100 dark:bg-[#141a26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)]">
                      <th className="py-1.5 px-2.5 text-left font-semibold sticky left-0 bg-slate-100 dark:bg-[#141a26]">
                        Strike · Acc
                      </th>
                      {expirations.map((exp) => {
                        const isColActive = exp === activeExp;
                        return (
                          <th
                            key={exp}
                            onClick={() => setSelectedExp(exp)}
                            className={`py-1.5 px-2 text-center cursor-pointer transition-colors whitespace-nowrap ${
                              isColActive
                                ? 'text-sky-400 font-bold bg-sky-500/10'
                                : 'hover:text-slate-200'
                            }`}
                          >
                            {exp.slice(5)}
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {heatmapData.strikes.map((strike) => {
                      const isAtm = strike === summary.atmStrike;
                      const mappedS = ratio > 0 ? strike * ratio + basis : strike;
                      const activePair = heatmapData.lookup.get(`${activeExp}|${strike}`);
                      const lvlAcc = Math.round(
                        pairAccuracyPct(activePair?.call, activePair?.put, underlyingSpot) *
                          GREEK_CONFIDENCE_WEIGHT[metric],
                      );
                      return (
                        <tr
                          key={strike}
                          className={`border-b border-slate-200/40 dark:border-[#1a2232] ${
                            isAtm ? 'ring-1 ring-inset ring-sky-500/50' : ''
                          }`}
                        >
                          <td
                            className={`py-1.5 px-2.5 font-semibold sticky left-0 whitespace-nowrap ${
                              isAtm
                                ? 'bg-sky-600/20 text-sky-400'
                                : 'bg-slate-50 dark:bg-[#0c1018] text-slate-800 dark:text-slate-200'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span>
                                {strike.toFixed(strike % 1 === 0 ? 0 : 2)}
                                {Math.abs(mappedS - strike) > 0.5 && (
                                  <span className="ml-1 text-[10px] text-slate-400 font-normal">
                                    ({fmtMappedStrike(mappedS)})
                                  </span>
                                )}
                              </span>
                              <span className={`text-[10px] font-semibold ${accTextClass(lvlAcc)}`}>
                                {lvlAcc > 0 ? `${lvlAcc}%` : '—'}
                              </span>
                            </div>
                          </td>
                          {expirations.map((exp) => {
                            const pair = heatmapData.lookup.get(`${exp}|${strike}`);
                            const val = combinedGreek(pair?.call, pair?.put, metric, sideMode);
                            const norm = Math.min(Math.abs(val) / heatmapData.maxAbs, 1);
                            const alpha = 0.08 + Math.pow(norm, 0.7) * 0.64;
                            const bgColor =
                              val >= 0
                                ? `rgba(16, 185, 129, ${alpha.toFixed(3)})`
                                : `rgba(244, 63, 94, ${alpha.toFixed(3)})`;
                            const isHovered = hoveredCell?.exp === exp && hoveredCell?.strike === strike;
                            const isSelectedCol = exp === activeExp;

                            return (
                              <td
                                key={exp}
                                onMouseEnter={() => setHoveredCell({ exp, strike })}
                                onMouseLeave={() => setHoveredCell(null)}
                                onClick={() => setSelectedExp(exp)}
                                style={{ backgroundColor: bgColor }}
                                className={`py-1.5 px-2 text-center cursor-pointer transition-all text-slate-900 dark:text-slate-100 ${
                                  isHovered
                                    ? 'outline outline-2 outline-white font-bold'
                                    : isSelectedCol
                                      ? 'border-x border-sky-500/30'
                                      : ''
                                }`}
                              >
                                {pair?.call || pair?.put ? val.toFixed(meta.digits) : '—'}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Plain-English Cell Readout */}
              <div className="px-3.5 py-2 border-t border-[var(--dc-border)] bg-slate-100/70 dark:bg-[#111622] text-xs font-mono tabular-nums flex flex-wrap items-center justify-between gap-2">
                {hoveredCell && hoveredPair ? (
                  <>
                    <span className="text-sky-400 font-semibold">
                      {hoveredCell.exp} · Strike {hoveredCell.strike}
                    </span>
                    <span className="text-emerald-400">
                      Call {meta.short}: {fmtGreek(hoveredPair.call?.[metric], meta.digits)}
                    </span>
                    <span className="text-rose-400">
                      Put {meta.short}: {fmtGreek(hoveredPair.put?.[metric], meta.digits)}
                    </span>
                    <span className={`font-semibold ${accTextClass(pairAccuracyPct(hoveredPair.call, hoveredPair.put, underlyingSpot) * GREEK_CONFIDENCE_WEIGHT[metric])}`}>
                      Acc {(pairAccuracyPct(hoveredPair.call, hoveredPair.put, underlyingSpot) * GREEK_CONFIDENCE_WEIGHT[metric]).toFixed(1)}%
                    </span>
                  </>
                ) : (
                  <span className="text-slate-400 font-sans">
                    Hover any heatmap cell to inspect exact Call vs Put {meta.label} &amp; accuracy %
                  </span>
                )}
              </div>
            </div>

            {/* Right: Interactive Strike Curve Graph for Selected Expiration */}
            <div className="xl:col-span-6 border border-[var(--dc-border)] rounded-lg overflow-hidden bg-slate-50 dark:bg-[#0c1018]">
              <div className="px-3.5 py-2 border-b border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {meta.label} Curve by Strike ({activeExp})
                </span>
                <div className="flex items-center gap-3 font-mono text-[11px]">
                  <span className="text-emerald-400">— Call {meta.short}</span>
                  <span className="text-rose-400">— Put {meta.short}</span>
                  <span className="text-sky-400">┊ ATM Spot</span>
                </div>
              </div>

              <div className="p-3">
                <svg
                  viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                  className="w-full h-[290px] select-none overflow-visible"
                  onMouseLeave={() => setHoveredCurveStrike(null)}
                >
                  {/* Horizontal grid ticks */}
                  {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                    const y = PAD_T + t * PLOT_H;
                    const val = curveBounds.max - t * (curveBounds.max - curveBounds.min);
                    return (
                      <g key={t}>
                        <line
                          x1={PAD_L}
                          x2={SVG_W - PAD_R}
                          y1={y}
                          y2={y}
                          stroke="rgba(148, 163, 184, 0.14)"
                          strokeWidth={1}
                        />
                        <text
                          x={PAD_L - 6}
                          y={y + 3}
                          textAnchor="end"
                          className="fill-slate-400 text-[10px] font-mono"
                        >
                          {val.toFixed(meta.digits > 2 ? 3 : 2)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Zero axis */}
                  {zeroLineY !== null && (
                    <line
                      x1={PAD_L}
                      x2={SVG_W - PAD_R}
                      y1={zeroLineY}
                      y2={zeroLineY}
                      stroke="rgba(148, 163, 184, 0.45)"
                      strokeDasharray="3 3"
                      strokeWidth={1}
                    />
                  )}

                  {/* ATM / Spot vertical marker */}
                  {atmIdxInCurve >= 0 && (
                    <g>
                      <line
                        x1={mapX(atmIdxInCurve)}
                        x2={mapX(atmIdxInCurve)}
                        y1={PAD_T}
                        y2={SVG_H - PAD_B}
                        stroke="#38bdf8"
                        strokeDasharray="4 3"
                        strokeWidth={1.5}
                      />
                      <text
                        x={mapX(atmIdxInCurve)}
                        y={PAD_T - 5}
                        textAnchor="middle"
                        className="fill-sky-400 text-[10px] font-mono font-bold"
                      >
                        ATM {summary.atmStrike}
                      </text>
                    </g>
                  )}

                  {/* Call Curve */}
                  {callPath && (
                    <path d={callPath} fill="none" stroke="#10b981" strokeWidth={2.5} strokeLinejoin="round" />
                  )}

                  {/* Put Curve */}
                  {putPath && (
                    <path d={putPath} fill="none" stroke="#f43f5e" strokeWidth={2.5} strokeLinejoin="round" />
                  )}

                  {/* Points + X-axis strike labels + interactive hover hit targets */}
                  {curveSeries.map((r, i) => {
                    const cx = mapX(i);
                    const cyCall = mapY(readGreek(r.call, metric));
                    const cyPut = mapY(readGreek(r.put, metric));
                    const isFocused = activeCurvePoint?.strike === r.strike;
                    const showLabel = i === 0 || i === curveSeries.length - 1 || i % 3 === 0;
                    const bandW = curveSeries.length > 1 ? PLOT_W / (curveSeries.length - 1) : PLOT_W;

                    return (
                      <g
                        key={r.strike}
                        onMouseEnter={() => setHoveredCurveStrike(r.strike)}
                        className="cursor-crosshair"
                      >
                        {isFocused && (
                          <line
                            x1={cx}
                            x2={cx}
                            y1={PAD_T}
                            y2={SVG_H - PAD_B}
                            stroke="rgba(192, 132, 252, 0.7)"
                            strokeWidth={1.2}
                          />
                        )}
                        {r.call && (
                          <circle
                            cx={cx}
                            cy={cyCall}
                            r={isFocused ? 4.5 : 2.5}
                            fill="#10b981"
                          />
                        )}
                        {r.put && (
                          <circle
                            cx={cx}
                            cy={cyPut}
                            r={isFocused ? 4.5 : 2.5}
                            fill="#f43f5e"
                          />
                        )}
                        {showLabel && (
                          <text
                            x={cx}
                            y={SVG_H - 12}
                            textAnchor="middle"
                            className="fill-slate-400 text-[10px] font-mono"
                          >
                            {r.strike.toFixed(r.strike % 1 === 0 ? 0 : 1)}
                          </text>
                        )}
                        <rect
                          x={cx - bandW / 2}
                          y={PAD_T}
                          width={bandW}
                          height={PLOT_H}
                          fill="transparent"
                        />
                      </g>
                    );
                  })}
                </svg>

                {/* Focused Strike Curve Plain-English Inspector */}
                {activeCurvePoint && (() => {
                  const curveLvlAcc =
                    pairAccuracyPct(activeCurvePoint.call, activeCurvePoint.put, underlyingSpot) *
                    GREEK_CONFIDENCE_WEIGHT[metric];
                  return (
                    <div className="mt-2 px-3 py-2 rounded bg-slate-100 dark:bg-[#111622] border border-[var(--dc-border)] text-xs font-mono tabular-nums flex flex-wrap items-center justify-between gap-2">
                      <span className="text-purple-400 font-semibold">
                        Strike {activeCurvePoint.strike} ({symbolLabel} {fmtMappedStrike(activeCurvePoint.mappedStrike)})
                      </span>
                      <span className="text-emerald-400">
                        Call {meta.short}: {fmtGreek(activeCurvePoint.call?.[metric], meta.digits)}
                      </span>
                      <span className="text-rose-400">
                        Put {meta.short}: {fmtGreek(activeCurvePoint.put?.[metric], meta.digits)}
                      </span>
                      <span className="text-slate-400">
                        IV{' '}
                        {activeCurvePoint.call?.iv
                          ? `${(activeCurvePoint.call.iv * 100).toFixed(1)}%`
                          : activeCurvePoint.put?.iv
                            ? `${(activeCurvePoint.put.iv * 100).toFixed(1)}%`
                            : '—'}
                      </span>
                      <span className={`font-semibold ${accTextClass(curveLvlAcc)}`}>
                        Acc {curveLvlAcc.toFixed(1)}%
                      </span>
                    </div>
                  );
                })()}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Mode 2 & 3: Tabular Greeks Table or Full Straddle */}
      {viewMode !== 'visual' && (
        <div className="overflow-x-auto max-h-[540px] overflow-y-auto">
          <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
            <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)]">
              <tr>
                <th
                  colSpan={viewMode === 'straddle' ? 7 : 3}
                  className="py-1.5 px-2 text-center text-emerald-500 font-semibold border-r border-[var(--dc-border)]"
                >
                  CALLS ({summary.callOi.toLocaleString()} OI)
                </th>
                <th className="py-1.5 px-3 text-center text-slate-900 dark:text-slate-100 font-semibold border-r border-[var(--dc-border)] bg-slate-200/70 dark:bg-[#1a2230]">
                  STRIKE ({underlying} / {symbolLabel})
                </th>
                <th
                  colSpan={viewMode === 'straddle' ? 7 : 3}
                  className="py-1.5 px-2 text-center text-rose-500 font-semibold"
                >
                  PUTS ({summary.putOi.toLocaleString()} OI)
                </th>
              </tr>
              <tr className="border-t border-[var(--dc-border)]">
                {viewMode === 'straddle' && (
                  <>
                    <th className="py-1.5 px-2 text-right font-medium">OI</th>
                    <th className="py-1.5 px-2 text-right font-medium">Vol</th>
                  </>
                )}
                <th className="py-1.5 px-2 text-right font-medium">IV</th>
                <th className="py-1.5 px-2 text-right font-medium">Δ Delta</th>
                <th
                  className={`py-1.5 px-2 text-right font-medium ${
                    viewMode === 'greeks' ? 'border-r border-[var(--dc-border)]' : ''
                  }`}
                >
                  Γ Gamma
                </th>
                {viewMode === 'straddle' && (
                  <>
                    <th className="py-1.5 px-2 text-right font-medium">Bid</th>
                    <th className="py-1.5 px-2 text-right font-medium border-r border-[var(--dc-border)]">Ask</th>
                  </>
                )}

                <th className="py-1.5 px-3 text-center font-semibold text-slate-900 dark:text-slate-100 border-r border-[var(--dc-border)] bg-slate-200/70 dark:bg-[#1a2230]">
                  Strike · Acc
                </th>

                {viewMode === 'straddle' && (
                  <>
                    <th className="py-1.5 px-2 text-right font-medium">Bid</th>
                    <th className="py-1.5 px-2 text-right font-medium">Ask</th>
                  </>
                )}
                <th className="py-1.5 px-2 text-right font-medium">Γ Gamma</th>
                <th className="py-1.5 px-2 text-right font-medium">Δ Delta</th>
                <th className="py-1.5 px-2 text-right font-medium">IV</th>
                {viewMode === 'straddle' && (
                  <>
                    <th className="py-1.5 px-2 text-right font-medium">Vol</th>
                    <th className="py-1.5 px-2 text-right font-medium">OI</th>
                  </>
                )}
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-200/60 dark:divide-[#1e2636]">
              {pairedRows.map((row) => {
                const isAtm = row.strike === summary.atmStrike;
                const callItm = underlyingSpot > 0 && row.strike < underlyingSpot;
                const putItm = underlyingSpot > 0 && row.strike > underlyingSpot;
                const c = row.call;
                const p = row.put;

                const callBg = isAtm
                  ? 'bg-sky-500/12'
                  : callItm
                    ? 'bg-emerald-500/[0.04]'
                    : '';
                const putBg = isAtm
                  ? 'bg-sky-500/12'
                  : putItm
                    ? 'bg-rose-500/[0.04]'
                    : '';

                return (
                  <tr key={row.strike} className="hover:bg-slate-100/60 dark:hover:bg-[#171e2c] transition-colors">
                    {viewMode === 'straddle' && (
                      <>
                        <td className={`py-1.5 px-2 text-right text-slate-600 dark:text-slate-300 ${callBg}`}>
                          {c ? c.open_interest.toLocaleString() : '—'}
                        </td>
                        <td className={`py-1.5 px-2 text-right text-slate-500 dark:text-slate-400 ${callBg}`}>
                          {c ? c.volume.toLocaleString() : '—'}
                        </td>
                      </>
                    )}
                    <td className={`py-1.5 px-2 text-right text-slate-700 dark:text-slate-200 ${callBg}`}>
                      {c && c.iv > 0 ? `${(c.iv * 100).toFixed(1)}%` : '—'}
                    </td>
                    <td className={`py-1.5 px-2 text-right text-emerald-600 dark:text-emerald-400 font-semibold ${callBg}`}>
                      {fmtGreek(c?.delta, 2)}
                    </td>
                    <td
                      className={`py-1.5 px-2 text-right text-slate-700 dark:text-slate-200 ${callBg} ${
                        viewMode === 'greeks' ? 'border-r border-[var(--dc-border)]' : ''
                      }`}
                    >
                      {fmtGreek(c?.gamma, 4)}
                    </td>
                    {viewMode === 'straddle' && (
                      <>
                        <td className={`py-1.5 px-2 text-right text-slate-900 dark:text-slate-100 font-medium ${callBg}`}>
                          {fmtOptPx(c?.bid)}
                        </td>
                        <td className={`py-1.5 px-2 text-right text-slate-900 dark:text-slate-100 font-medium border-r border-[var(--dc-border)] ${callBg}`}>
                          {fmtOptPx(c?.ask)}
                        </td>
                      </>
                    )}

                    {/* Center Strike + Clean Level Accuracy % */}
                    <td
                      className={`py-1.5 px-3 text-center font-semibold border-r border-[var(--dc-border)] whitespace-nowrap ${
                        isAtm
                          ? 'bg-sky-600/20 text-sky-500 dark:text-sky-300'
                          : 'bg-slate-50 dark:bg-[#131822] text-slate-900 dark:text-slate-100'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span>
                          <span>{row.strike.toFixed(row.strike % 1 === 0 ? 0 : 2)}</span>
                          {Math.abs(row.mappedStrike - row.strike) > 0.5 && (
                            <span className="ml-1 text-[10px] text-slate-400 font-normal">
                              ({fmtMappedStrike(row.mappedStrike)})
                            </span>
                          )}
                          {isAtm && <span className="ml-1 text-[10px] text-sky-400 font-bold">ATM</span>}
                        </span>
                        <span
                          className={`text-[10px] font-semibold ${accTextClass(
                            pairAccuracyPct(c, p, underlyingSpot),
                          )}`}
                        >
                          {pairAccuracyPct(c, p, underlyingSpot).toFixed(0)}%
                        </span>
                      </div>
                    </td>

                    {viewMode === 'straddle' && (
                      <>
                        <td className={`py-1.5 px-2 text-right text-slate-900 dark:text-slate-100 font-medium ${putBg}`}>
                          {fmtOptPx(p?.bid)}
                        </td>
                        <td className={`py-1.5 px-2 text-right text-slate-900 dark:text-slate-100 font-medium ${putBg}`}>
                          {fmtOptPx(p?.ask)}
                        </td>
                      </>
                    )}
                    <td className={`py-1.5 px-2 text-right text-slate-700 dark:text-slate-200 ${putBg}`}>
                      {fmtGreek(p?.gamma, 4)}
                    </td>
                    <td className={`py-1.5 px-2 text-right text-rose-600 dark:text-rose-400 font-semibold ${putBg}`}>
                      {fmtGreek(p?.delta, 2)}
                    </td>
                    <td className={`py-1.5 px-2 text-right text-slate-700 dark:text-slate-200 ${putBg}`}>
                      {p && p.iv > 0 ? `${(p.iv * 100).toFixed(1)}%` : '—'}
                    </td>
                    {viewMode === 'straddle' && (
                      <>
                        <td className={`py-1.5 px-2 text-right text-slate-500 dark:text-slate-400 ${putBg}`}>
                          {p ? p.volume.toLocaleString() : '—'}
                        </td>
                        <td className={`py-1.5 px-2 text-right text-slate-600 dark:text-slate-300 ${putBg}`}>
                          {p ? p.open_interest.toLocaleString() : '—'}
                        </td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
