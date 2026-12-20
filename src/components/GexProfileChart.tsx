import { useMemo, useState } from 'react';
import { computeStrikeGexAndDexAccuracyPct, type GexStrikeRow, type GexSurfacePoint, type OptionRow } from '../lib/quantMath';

type ProfileHorizon = 'all' | '2' | '7' | '30' | '90';

interface GexProfileChartProps {
  rows: GexStrikeRow[];
  surface?: GexSurfacePoint[];
  nqSpot: number;
  callWallNq: number | null;
  putWallNq: number | null;
  gammaFlipNq: number | null;
  chain?: OptionRow[];
  underlyingSpot?: number;
  symbolLabel?: string;
  feedModeBadge?: string;
  title?: string;
}

function formatStrikePrice(px: number): string {
  if (Math.abs(px) >= 1000) return px.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 1 });
  return px.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatMillions(val: number): string {
  const m = val / 1_000_000;
  if (Math.abs(m) >= 100) return `${m >= 0 ? '+' : ''}${m.toFixed(0)}M`;
  if (Math.abs(m) >= 10) return `${m >= 0 ? '+' : ''}${m.toFixed(1)}M`;
  return `${m >= 0 ? '+' : ''}${m.toFixed(2)}M`;
}

function accuracyColorClass(pct: number): string {
  if (pct >= 85) return 'text-emerald-500 dark:text-emerald-400';
  if (pct >= 70) return 'text-sky-500 dark:text-sky-400';
  return 'text-amber-500 dark:text-amber-400';
}

export function GexProfileChart({
  rows,
  surface = [],
  nqSpot,
  callWallNq,
  putWallNq,
  gammaFlipNq,
  chain = [],
  underlyingSpot = 0,
  symbolLabel = 'NQ',
  feedModeBadge,
  title = 'Gamma & Delta Exposure Map (GEX · DEX)',
}: GexProfileChartProps) {
  const [maxRows, setMaxRows] = useState<24 | 36 | 48>(36);
  const [dteHorizon, setDteHorizon] = useState<ProfileHorizon>('all');
  const wallTol = Math.max(nqSpot * 0.0005, 0.05);

  const horizonView = useMemo(() => {
    if (dteHorizon === 'all' || !surface.length) {
      return {
        rows,
        callWallNq,
        putWallNq,
        gammaFlipNq,
      };
    }
    const maxDte = Number(dteHorizon);
    const filteredPts = surface.filter((p) => Number.isFinite(p.dte_days) && p.dte_days <= maxDte);
    if (filteredPts.length < 4) {
      return { rows, callWallNq, putWallNq, gammaFlipNq };
    }
    const baseByStrike = new Map<number, GexStrikeRow>();
    for (const r of rows) {
      baseByStrike.set(Math.round(r.strike * 100), r);
    }
    const byStrike = new Map<number, GexStrikeRow>();
    for (const p of filteredPts) {
      const k = Math.round(p.strike * 100);
      const base = baseByStrike.get(k);
      const cur = byStrike.get(k);
      const dexRatio = base && Math.abs(base.gex) > 1 ? base.dex / base.gex : 0;
      const approxDex = Math.abs(dexRatio) > 0 ? p.net_gex * Math.max(-8, Math.min(8, dexRatio)) : (p.call_oi - p.put_oi) * (nqSpot || 1) * 0.5;
      if (!cur) {
        byStrike.set(k, {
          strike: p.strike,
          nq_strike: p.nq_strike,
          call_oi: p.call_oi,
          put_oi: p.put_oi,
          gex: p.net_gex,
          dex: approxDex,
          status: base?.status,
        });
      } else {
        cur.call_oi += p.call_oi;
        cur.put_oi += p.put_oi;
        cur.gex += p.net_gex;
        cur.dex += approxDex;
      }
    }
    const agg = [...byStrike.values()].sort((a, b) => a.nq_strike - b.nq_strike);
    let cw: number | null = null;
    let maxPos = 0;
    let pw: number | null = null;
    let maxNeg = 0;
    let flip: number | null = null;
    for (let i = 0; i < agg.length; i++) {
      const r = agg[i];
      if (r.gex > maxPos) {
        maxPos = r.gex;
        cw = r.nq_strike;
      }
      if (r.gex < maxNeg) {
        maxNeg = r.gex;
        pw = r.nq_strike;
      }
      if (i > 0) {
        const prev = agg[i - 1];
        if ((prev.gex < 0 && r.gex >= 0) || (prev.gex > 0 && r.gex <= 0)) {
          const denom = r.gex - prev.gex;
          const t = Math.abs(denom) > 1e-6 ? -prev.gex / denom : 0.5;
          const cand = prev.nq_strike + (r.nq_strike - prev.nq_strike) * t;
          if (flip === null || (nqSpot > 0 && Math.abs(cand - nqSpot) < Math.abs(flip - nqSpot))) {
            flip = Number(cand.toFixed(2));
          }
        }
      }
    }
    return { rows: agg, callWallNq: cw, putWallNq: pw, gammaFlipNq: flip };
  }, [dteHorizon, surface, rows, callWallNq, putWallNq, gammaFlipNq, nqSpot]);

  const activeRows = horizonView.rows;
  const effCallWall = horizonView.callWallNq;
  const effPutWall = horizonView.putWallNq;
  const effFlip = horizonView.gammaFlipNq;

  const ordered = useMemo(() => {
    if (!activeRows.length) return [];
    const byDistance =
      nqSpot > 0
        ? [...activeRows].sort((a, b) => {
            const isKeyA =
              (effCallWall !== null && Math.abs(a.nq_strike - effCallWall) <= wallTol) ||
              (effPutWall !== null && Math.abs(a.nq_strike - effPutWall) <= wallTol);
            const isKeyB =
              (effCallWall !== null && Math.abs(b.nq_strike - effCallWall) <= wallTol) ||
              (effPutWall !== null && Math.abs(b.nq_strike - effPutWall) <= wallTol);
            if (isKeyA !== isKeyB) return isKeyA ? -1 : 1;
            return Math.abs(a.nq_strike - nqSpot) - Math.abs(b.nq_strike - nqSpot);
          })
        : [...activeRows];

    return byDistance.slice(0, maxRows).sort((a, b) => b.nq_strike - a.nq_strike);
  }, [activeRows, nqSpot, effCallWall, effPutWall, maxRows, wallTol]);

  // Group chain contracts by rounded strike for fast per-level GEX & DEX accuracy scoring
  const contractsByStrike = useMemo(() => {
    const map = new Map<number, OptionRow[]>();
    for (const c of chain) {
      const key = Math.round(c.strike * 100);
      const arr = map.get(key);
      if (arr) arr.push(c);
      else map.set(key, [c]);
    }
    return map;
  }, [chain]);

  const rowAccuracies = useMemo(() => {
    return ordered.map((row) => {
      const matching = contractsByStrike.get(Math.round(row.strike * 100)) || [];
      const local = computeStrikeGexAndDexAccuracyPct(row, nqSpot, matching, underlyingSpot);
      return {
        gexPct: row.gex_confidence_pct ?? local.gexPct,
        dexPct: row.dex_confidence_pct ?? local.dexPct,
        gexReason: row.confidence_reason || local.gexReason,
        dexReason: local.dexReason,
      };
    });
  }, [ordered, contractsByStrike, nqSpot, underlyingSpot]);

  const { avgGexAcc, avgDexAcc } = useMemo(() => {
    if (!rowAccuracies.length) return { avgGexAcc: 0, avgDexAcc: 0 };
    const gSum = rowAccuracies.reduce((acc, item) => acc + item.gexPct, 0);
    const dSum = rowAccuracies.reduce((acc, item) => acc + item.dexPct, 0);
    return {
      avgGexAcc: Math.round((gSum / rowAccuracies.length) * 10) / 10,
      avgDexAcc: Math.round((dSum / rowAccuracies.length) * 10) / 10,
    };
  }, [rowAccuracies]);

  // Identify single closest row to current NQ spot for the horizontal spot line
  const spotRowKey = useMemo(() => {
    if (!ordered.length || nqSpot <= 0) return '';
    let best = ordered[0];
    let bestDist = Math.abs(best.nq_strike - nqSpot);
    for (const r of ordered) {
      const d = Math.abs(r.nq_strike - nqSpot);
      if (d < bestDist) {
        bestDist = d;
        best = r;
      }
    }
    return `${best.strike}-${best.nq_strike}`;
  }, [ordered, nqSpot]);

  const gammaFlipRowKey = useMemo(() => {
    if (!ordered.length || effFlip === null) return '';
    let best = ordered[0];
    let bestDist = Math.abs(best.nq_strike - effFlip);
    for (const r of ordered) {
      const d = Math.abs(r.nq_strike - effFlip);
      if (d < bestDist) {
        bestDist = d;
        best = r;
      }
    }
    const maxTol = nqSpot > 0 ? nqSpot * 0.03 : 25;
    return bestDist <= maxTol ? `${best.strike}-${best.nq_strike}` : '';
  }, [ordered, effFlip, nqSpot]);

  if (!rows.length) {
    return (
      <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-6 text-sm text-slate-500 dark:text-slate-400 bg-white dark:bg-slate-900/60">
        No GEX / DEX strike profile available yet. Waiting for options chain calculation.
      </div>
    );
  }

  const maxAbsGex = Math.max(...ordered.map((r) => Math.abs(r.gex)), 1);
  const maxAbsDex = Math.max(...ordered.map((r) => Math.abs(r.dex)), 1);
  const totalNetGex = ordered.reduce((acc, r) => acc + r.gex, 0);
  const totalNetDex = ordered.reduce((acc, r) => acc + r.dex, 0);

  return (
    <div className="dc-panel overflow-hidden">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 border-b border-[var(--dc-border)] bg-slate-50/70 dark:bg-[#10141c]">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              {title} ({ordered.length} Strikes)
            </h3>
            {feedModeBadge && (
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold border whitespace-nowrap ${
                  feedModeBadge.includes('STATIC')
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                }`}
              >
                {feedModeBadge}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-mono tabular-nums">
            Spot {nqSpot > 0 ? formatStrikePrice(nqSpot) : '—'}
            {' · '}
            CW {effCallWall !== null ? formatStrikePrice(effCallWall) : '—'}
            {' · '}
            Flip {effFlip !== null ? formatStrikePrice(effFlip) : '—'}
            {' · '}
            PW {effPutWall !== null ? formatStrikePrice(effPutWall) : '—'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <div className="flex flex-wrap items-center gap-4 font-mono tabular-nums">
            <span>
              <span className="text-slate-500 dark:text-slate-400 mr-1">Net GEX:</span>
              <span className={totalNetGex >= 0 ? 'text-emerald-500 font-semibold' : 'text-rose-500 font-semibold'}>
                {formatMillions(totalNetGex)}
              </span>
            </span>
            <span title="Gamma Exposure confidence">
              <span className="text-slate-500 dark:text-slate-400 mr-1">GEX Acc:</span>
              <span className={`font-semibold ${accuracyColorClass(avgGexAcc)}`}>
                {avgGexAcc.toFixed(1)}%
              </span>
            </span>
            <span>
              <span className="text-slate-500 dark:text-slate-400 mr-1">Net DEX:</span>
              <span className={totalNetDex >= 0 ? 'text-sky-500 font-semibold' : 'text-amber-500 font-semibold'}>
                {formatMillions(totalNetDex)}
              </span>
            </span>
            <span title="Delta Exposure confidence">
              <span className="text-slate-500 dark:text-slate-400 mr-1">DEX Acc:</span>
              <span className={`font-semibold ${accuracyColorClass(avgDexAcc)}`}>
                {avgDexAcc.toFixed(1)}%
              </span>
            </span>
          </div>

          {surface.length > 0 && (
            <div className="flex items-center gap-0.5 p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-md">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: '2', label: '≤2D' },
                  { id: '7', label: '≤7D' },
                  { id: '30', label: '≤30D' },
                  { id: '90', label: '≤90D' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setDteHorizon(opt.id)}
                  className={`px-2 py-1 rounded font-mono transition-colors ${
                    dteHorizon === opt.id
                      ? 'bg-sky-600 text-white font-semibold'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-md">
            {([24, 36, 48] as const).map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => setMaxRows(n)}
                className={`px-2.5 py-1 rounded font-mono transition-colors ${
                  maxRows === n
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 font-semibold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {n}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Column Headers */}
      <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 grid grid-cols-[1fr_152px_1fr] items-center gap-3 text-[11px] font-semibold tracking-wide uppercase text-slate-500 dark:text-slate-400 bg-slate-100/60 dark:bg-slate-900/40">
        <div className="grid grid-cols-[64px_40px_1fr] items-center gap-2">
          <span className="text-right text-[10px] text-slate-500 dark:text-slate-400">GEX $M</span>
          <span className="text-right text-[10px] text-emerald-500">Acc</span>
          <div className="flex items-center justify-between px-1">
            <span className="text-rose-500">- Neg</span>
            <span className="text-slate-700 dark:text-slate-200">Gamma Exposure</span>
            <span className="text-emerald-500">+ Pos</span>
          </div>
        </div>
        <div className="text-center text-slate-700 dark:text-slate-200 truncate">
          {symbolLabel} Strike
        </div>
        <div className="grid grid-cols-[1fr_40px_64px] items-center gap-2">
          <div className="flex items-center justify-between px-1">
            <span className="text-amber-500">- Neg</span>
            <span className="text-slate-700 dark:text-slate-200">Delta Exposure</span>
            <span className="text-sky-500">+ Pos</span>
          </div>
          <span className="text-left text-[10px] text-sky-500">Acc</span>
          <span className="text-left text-[10px] text-slate-500 dark:text-slate-400">DEX $M</span>
        </div>
      </div>

      {/* Deepchart Split Bar Rows */}
      <div className="divide-y divide-slate-100 dark:divide-slate-900/80 max-h-[700px] overflow-y-auto px-4 py-1.5">
        {ordered.map((row, idx) => {
          const rowKey = `${row.strike}-${row.nq_strike}`;
          const leftVal = row.gex;
          const rightVal = row.dex;
          const gexPctBar = Math.min((Math.abs(leftVal) / maxAbsGex) * 100, 100);
          const dexPctBar = Math.min((Math.abs(rightVal) / maxAbsDex) * 100, 100);
          const gexPos = leftVal >= 0;
          const dexPos = rightVal >= 0;
          const acc = rowAccuracies[idx];

          const isSpotRow = rowKey === spotRowKey;
          const isCallWall = callWallNq !== null && Math.abs(row.nq_strike - callWallNq) <= wallTol;
          const isPutWall = putWallNq !== null && Math.abs(row.nq_strike - putWallNq) <= wallTol;
          const isGammaFlip = rowKey === gammaFlipRowKey;
          const spotInZoneTol = Math.max(nqSpot * 0.0012, 1.5);
          const isSpotInWall =
            nqSpot > 0 &&
            ((isCallWall && Math.abs(nqSpot - row.nq_strike) <= spotInZoneTol) ||
              (isPutWall && Math.abs(nqSpot - row.nq_strike) <= spotInZoneTol) ||
              (isGammaFlip && Math.abs(nqSpot - row.nq_strike) <= spotInZoneTol));

          return (
            <div
              key={rowKey}
              className={`relative grid grid-cols-[1fr_174px_1fr] items-center gap-3 py-1 px-1 rounded transition-colors ${
                isSpotInWall
                  ? isPutWall
                    ? 'bg-rose-500/18 ring-2 ring-rose-400/75'
                    : isGammaFlip
                      ? 'bg-amber-500/18 ring-2 ring-amber-400/75'
                      : 'bg-emerald-500/18 ring-2 ring-emerald-400/75'
                  : isSpotRow
                    ? 'bg-sky-500/12 dark:bg-sky-500/15 ring-1 ring-sky-500/50'
                    : 'hover:bg-slate-100/70 dark:hover:bg-slate-900/70'
              }`}
            >
              {/* LEFT SIDE: GEX + ACC % */}
              <div className="grid grid-cols-[64px_40px_1fr] items-center gap-2">
                <div
                  className={`font-mono tabular-nums text-[11px] text-right ${
                    gexPos ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {formatMillions(leftVal)}
                </div>

                <span
                  title={acc.gexReason}
                  className={`font-mono tabular-nums text-[10.5px] font-semibold text-right cursor-help ${accuracyColorClass(acc.gexPct)}`}
                >
                  {acc.gexPct.toFixed(0)}%
                </span>

                <div className="grid grid-cols-2 items-center h-5 bg-slate-100 dark:bg-slate-900 rounded-sm overflow-hidden">
                  <div className="flex justify-end h-full border-r border-slate-300 dark:border-slate-700">
                    {!gexPos && (
                      <div
                        className="h-full transition-all duration-150 bg-rose-500/85 dark:bg-rose-500/80"
                        style={{ width: `${gexPctBar}%` }}
                      />
                    )}
                  </div>
                  <div className="flex justify-start h-full">
                    {gexPos && (
                      <div
                        className="h-full transition-all duration-150 bg-emerald-500/85 dark:bg-emerald-500/80"
                        style={{ width: `${gexPctBar}%` }}
                      />
                    )}
                  </div>
                </div>
              </div>

              {/* CENTER: SHARED NQ STRIKE LADDER + LEVEL MARKERS */}
              <div className="flex items-center justify-center gap-1 px-1 font-mono tabular-nums text-xs">
                {isSpotInWall && (
                  <span className="text-[9px] px-1 rounded bg-emerald-500/25 text-emerald-300 font-bold tracking-tight shrink-0">
                    IN
                  </span>
                )}
                {isSpotRow && !isSpotInWall && (
                  <span className="text-[10px] font-bold text-sky-500 tracking-tight shrink-0">SPOT</span>
                )}
                {!isSpotRow && isCallWall && (
                  <span className="text-[10px] font-bold text-emerald-500 tracking-tight shrink-0">CW</span>
                )}
                {!isSpotRow && isPutWall && (
                  <span className="text-[10px] font-bold text-rose-500 tracking-tight shrink-0">PW</span>
                )}
                {!isSpotRow && !isCallWall && !isPutWall && isGammaFlip && (
                  <span className="text-[10px] font-bold text-amber-500 tracking-tight shrink-0">FLIP</span>
                )}
                <span
                  className={
                    isSpotRow || isSpotInWall
                      ? 'font-bold text-sky-600 dark:text-sky-300'
                      : 'font-medium text-slate-800 dark:text-slate-200'
                  }
                >
                  {formatStrikePrice(row.nq_strike)}
                </span>
                <span className="text-[10px] text-slate-400 dark:text-slate-500 truncate">({row.strike})</span>
              </div>

              {/* RIGHT SIDE: DEX + ACC % */}
              <div className="grid grid-cols-[1fr_40px_64px] items-center gap-2">
                <div className="grid grid-cols-2 items-center h-5 bg-slate-100 dark:bg-slate-900 rounded-sm overflow-hidden">
                  <div className="flex justify-end h-full border-r border-slate-300 dark:border-slate-700">
                    {!dexPos && (
                      <div
                        className="h-full bg-amber-500/85 dark:bg-amber-500/80 transition-all duration-150"
                        style={{ width: `${dexPctBar}%` }}
                      />
                    )}
                  </div>
                  <div className="flex justify-start h-full">
                    {dexPos && (
                      <div
                        className="h-full transition-all duration-150 bg-sky-500/85 dark:bg-cyan-500/80"
                        style={{ width: `${dexPctBar}%` }}
                      />
                    )}
                  </div>
                </div>

                <span
                  title={acc.dexReason}
                  className={`font-mono tabular-nums text-[10.5px] font-semibold text-left cursor-help ${accuracyColorClass(acc.dexPct)}`}
                >
                  {acc.dexPct.toFixed(0)}%
                </span>

                <div
                  className={`font-mono tabular-nums text-[11px] text-left ${
                    dexPos ? 'text-sky-600 dark:text-cyan-400' : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {formatMillions(rightVal)}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
