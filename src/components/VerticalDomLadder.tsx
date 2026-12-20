import { useEffect, useMemo, useRef, useState } from 'react';
import type { DomAnomalyAlert } from '../lib/quantMath';

export interface VerticalDomLadderProps {
  symbol: string;
  bestBid: number;
  bestAsk: number;
  liveSpot: number;
  cvd: number;
  bids: { price: number; size: number }[];
  asks: { price: number; size: number }[];
  callWallNq?: number | null;
  putWallNq?: number | null;
  gammaFlipNq?: number | null;
  highlightedPrice?: number | null;
  absorptions?: Array<{ side: string; price: number; exec_vol: number; reloaded_size: number; time?: number }>;
  domAnomalies?: DomAnomalyAlert[];
  pendingOrders?: Array<{ id: string; side: 'BUY' | 'SELL'; qty: number; price: number }>;
  openPositions?: Array<{ id: string; side: 'LONG' | 'SHORT'; qty: number; entryPrice: number }>;
  onPlaceLimitOrder?: (side: 'BUY' | 'SELL', price: number) => void;
  onCancelOrder?: (id: string) => void;
  onHoverPriceChange?: (price: number | null) => void;
  defaultDepthCount?: number;
}

const DOM_PREFS_KEY = 'deepgex_dom_ladder_prefs_v2';

function fmtLadderPrice(px: number): string {
  if (!Number.isFinite(px) || px <= 0) return '—';
  const digits = Math.abs(px) >= 1000 ? 2 : Math.abs(px) >= 10 ? 2 : 4;
  return px.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtSize(sz: number): string {
  if (!Number.isFinite(sz) || sz <= 0) return '0';
  if (sz >= 1000) return `${(sz / 1000).toFixed(2)}k`;
  if (sz >= 10) return sz.toFixed(1);
  return sz.toFixed(2);
}

function fmtDeltaBadge(delta: number): string {
  const abs = Math.abs(delta);
  const txt = abs >= 1000 ? `${(abs / 1000).toFixed(1)}k` : Math.round(abs).toString();
  return delta >= 0 ? `+${txt}` : `-${txt}`;
}

interface PulledWallEvent {
  id: string;
  side: 'BID' | 'ASK';
  price: number;
  pulledSize: number;
  ts: number;
}

export function VerticalDomLadder({
  symbol,
  bestBid,
  bestAsk,
  liveSpot,
  cvd,
  bids,
  asks,
  callWallNq = null,
  putWallNq = null,
  gammaFlipNq = null,
  highlightedPrice = null,
  absorptions = [],
  domAnomalies = [],
  pendingOrders = [],
  openPositions = [],
  onPlaceLimitOrder,
  onCancelOrder,
  onHoverPriceChange,
  defaultDepthCount = 100,
}: VerticalDomLadderProps) {
  const [depthCount, setDepthCount] = useState<number>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(DOM_PREFS_KEY) || '{}');
      return typeof saved.depthCount === 'number' ? Math.max(10, Math.min(250, saved.depthCount)) : defaultDepthCount;
    } catch {
      return defaultDepthCount;
    }
  });
  const [minSize, setMinSize] = useState<number>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(DOM_PREFS_KEY) || '{}');
      return typeof saved.minSize === 'number' ? Math.max(0, saved.minSize) : 0;
    } catch {
      return 0;
    }
  });
  const [compactRows, setCompactRows] = useState<boolean>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(DOM_PREFS_KEY) || '{}');
      return typeof saved.compactRows === 'boolean' ? saved.compactRows : true;
    } catch {
      return true;
    }
  });
  const [oneClickTrade, setOneClickTrade] = useState<boolean>(Boolean(onPlaceLimitOrder));

  useEffect(() => {
    try {
      localStorage.setItem(DOM_PREFS_KEY, JSON.stringify({ depthCount, minSize, compactRows }));
    } catch {
      // ignore storage errors
    }
  }, [depthCount, minSize, compactRows]);

  // #21 Pull / Stack Size Delta Tracking & #24 Pulled-Wall Spoof Flag
  const prevBidMapRef = useRef<Map<number, number>>(new Map());
  const prevAskMapRef = useRef<Map<number, number>>(new Map());
  const lastSymbolRef = useRef<string>(symbol);
  const [bidDeltas, setBidDeltas] = useState<Record<string, { delta: number; ts: number }>>({});
  const [askDeltas, setAskDeltas] = useState<Record<string, { delta: number; ts: number }>>({});
  const [pulledWalls, setPulledWalls] = useState<PulledWallEvent[]>([]);

  useEffect(() => {
    const now = Date.now();
    if (lastSymbolRef.current !== symbol) {
      lastSymbolRef.current = symbol;
      prevBidMapRef.current = new Map();
      prevAskMapRef.current = new Map();
      setBidDeltas({});
      setAskDeltas({});
      setPulledWalls([]);
    }

    const nextBidMap = new Map<number, number>();
    const nextAskMap = new Map<number, number>();
    const newPulled: PulledWallEvent[] = [];

    const bidD: Record<string, { delta: number; ts: number }> = {};
    for (const b of bids) {
      const pk = Number(b.price.toFixed(4));
      nextBidMap.set(pk, b.size);
      const prevSz = prevBidMapRef.current.get(pk);
      if (prevSz !== undefined) {
        const diff = b.size - prevSz;
        if (Math.abs(diff) >= 5) {
          bidD[String(pk)] = { delta: diff, ts: now };
          if (diff <= -200) {
            newPulled.push({ id: `pb-${pk}-${now}`, side: 'BID', price: pk, pulledSize: Math.abs(diff), ts: now });
          }
        }
      }
    }
    // Check disappeared resting bid walls
    for (const [pk, prevSz] of prevBidMapRef.current.entries()) {
      if (!nextBidMap.has(pk) && prevSz >= 200) {
        bidD[String(pk)] = { delta: -prevSz, ts: now };
        newPulled.push({ id: `pbd-${pk}-${now}`, side: 'BID', price: pk, pulledSize: prevSz, ts: now });
      }
    }

    const askD: Record<string, { delta: number; ts: number }> = {};
    for (const a of asks) {
      const pk = Number(a.price.toFixed(4));
      nextAskMap.set(pk, a.size);
      const prevSz = prevAskMapRef.current.get(pk);
      if (prevSz !== undefined) {
        const diff = a.size - prevSz;
        if (Math.abs(diff) >= 5) {
          askD[String(pk)] = { delta: diff, ts: now };
          if (diff <= -200) {
            newPulled.push({ id: `pa-${pk}-${now}`, side: 'ASK', price: pk, pulledSize: Math.abs(diff), ts: now });
          }
        }
      }
    }
    for (const [pk, prevSz] of prevAskMapRef.current.entries()) {
      if (!nextAskMap.has(pk) && prevSz >= 200) {
        askD[String(pk)] = { delta: -prevSz, ts: now };
        newPulled.push({ id: `pad-${pk}-${now}`, side: 'ASK', price: pk, pulledSize: prevSz, ts: now });
      }
    }

    prevBidMapRef.current = nextBidMap;
    prevAskMapRef.current = nextAskMap;

    const cutoff = now - 6000;
    setBidDeltas((prev) => {
      const merged: Record<string, { delta: number; ts: number }> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.ts >= cutoff) merged[k] = v;
      }
      return { ...merged, ...bidD };
    });
    setAskDeltas((prev) => {
      const merged: Record<string, { delta: number; ts: number }> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.ts >= cutoff) merged[k] = v;
      }
      return { ...merged, ...askD };
    });
    if (newPulled.length > 0) {
      setPulledWalls((prev) => [...newPulled, ...prev.filter((w) => w.ts >= now - 15_000)].slice(0, 4));
    }
  }, [bids, asks, symbol]);

  const askLadder = useMemo(() => {
    const sortedAsc = [...asks]
      .filter((a) => a.price > 0 && a.size >= minSize)
      .sort((a, b) => a.price - b.price)
      .slice(0, depthCount);
    let cum = 0;
    const withCum = sortedAsc.map((a) => {
      cum += a.size;
      return { ...a, cumSize: cum };
    });
    return withCum.reverse();
  }, [asks, depthCount, minSize]);

  const bidLadder = useMemo(() => {
    const sortedDesc = [...bids]
      .filter((b) => b.price > 0 && b.size >= minSize)
      .sort((a, b) => b.price - a.price)
      .slice(0, depthCount);
    let cum = 0;
    return sortedDesc.map((b) => {
      cum += b.size;
      return { ...b, cumSize: cum };
    });
  }, [bids, depthCount, minSize]);

  const { maxRowSize, totalBidDepth, totalAskDepth, bidRatioPct } = useMemo(() => {
    let maxSz = 1e-6;
    let bidSum = 0;
    let askSum = 0;
    for (const a of askLadder) {
      if (a.size > maxSz) maxSz = a.size;
      askSum += a.size;
    }
    for (const b of bidLadder) {
      if (b.size > maxSz) maxSz = b.size;
      bidSum += b.size;
    }
    const tot = bidSum + askSum;
    return {
      maxRowSize: maxSz,
      totalBidDepth: bidSum,
      totalAskDepth: askSum,
      bidRatioPct: tot > 0 ? (bidSum / tot) * 100 : 50,
    };
  }, [askLadder, bidLadder]);

  const spread = bestAsk > 0 && bestBid > 0 ? Math.max(0, bestAsk - bestBid) : 0;
  const midPrice = bestAsk > 0 && bestBid > 0 ? 0.5 * (bestAsk + bestBid) : liveSpot;
  const spreadBps = midPrice > 0 && spread > 0 ? (spread / midPrice) * 10_000 : 0;

  const nearestRowTol = useMemo(() => {
    const prices = [...askLadder.map((a) => a.price), ...bidLadder.map((b) => b.price)].sort((a, b) => a - b);
    if (prices.length >= 2) {
      let minDiff = Number.POSITIVE_INFINITY;
      for (let i = 1; i < prices.length; i++) {
        const d = prices[i] - prices[i - 1];
        if (d > 1e-6 && d < minDiff) minDiff = d;
      }
      if (Number.isFinite(minDiff)) return minDiff * 0.55;
    }
    return Math.max((midPrice || 100) * 0.0005, 0.05);
  }, [askLadder, bidLadder, midPrice]);

  const isPriceHighlighted = (px: number) =>
    highlightedPrice !== null && highlightedPrice !== undefined && Math.abs(px - highlightedPrice) <= nearestRowTol;

  const isWallMatch = (px: number, wall: number | null) =>
    wall !== null && wall > 0 && Math.abs(px - wall) <= Math.max(nearestRowTol * 2, midPrice * 0.0008);

  const hasAbsorptionAt = (px: number, side: 'BID' | 'ASK') =>
    absorptions.some(
      (ab) =>
        (side === 'BID' ? ab.side.includes('BID') : ab.side.includes('ASK')) &&
        Math.abs(ab.price - px) <= nearestRowTol * 1.5,
    );

  const recentCutoff = Date.now() - 45_000;
  const getAnomalyAt = (px: number, side: 'BID' | 'ASK'): DomAnomalyAlert | undefined =>
    domAnomalies.find(
      (an) => an.time >= recentCutoff && an.side === side && Math.abs(an.price - px) <= nearestRowTol * 1.6,
    );

  const getOrderAt = (px: number) =>
    pendingOrders.find((o) => Math.abs(o.price - px) <= nearestRowTol * 1.25);

  const getPositionAt = (px: number) =>
    openPositions.find((p) => Math.abs(p.entryPrice - px) <= nearestRowTol * 1.25);

  const recentAnomalies = domAnomalies.filter((a) => a.time >= recentCutoff).slice(0, 3);
  const activePulledWalls = pulledWalls.filter((w) => Date.now() - w.ts < 15_000).slice(0, 2);

  return (
    <div className="dc-panel flex flex-col overflow-hidden h-full">
      {/* Customizable Deep DOM Header */}
      <div className="px-3 py-2 border-b border-[var(--dc-border)] flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 whitespace-nowrap">
            Live DOM Ladder
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums truncate">
            {symbol} · {askLadder.length}A / {bidLadder.length}B · Min {minSize === 0 ? 'All' : `≥${minSize}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 shrink-0">
          {onPlaceLimitOrder && (
            <button
              type="button"
              onClick={() => setOneClickTrade((v) => !v)}
              title="Toggle 1-click limit orders on DOM rows"
              className={`px-1.5 py-0.5 text-[10px] font-mono rounded border transition-colors whitespace-nowrap ${
                oneClickTrade
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-400 font-semibold'
                  : 'border-[var(--dc-border)] text-slate-500 hover:text-slate-200'
              }`}
            >
              1-Clk
            </button>
          )}
          <button
            type="button"
            onClick={() => setCompactRows((v) => !v)}
            title="Toggle compact or standard row height"
            className="px-1.5 py-0.5 text-[10px] font-mono rounded border border-[var(--dc-border)] text-slate-400 hover:text-slate-100 whitespace-nowrap"
          >
            {compactRows ? 'Dense' : 'Std'}
          </button>
          <select
            value={minSize}
            onChange={(e) => setMinSize(Number(e.target.value) || 0)}
            title="Minimum resting size filter"
            className="px-1.5 py-0.5 text-[10px] font-mono rounded border border-[var(--dc-border)] bg-white dark:bg-[#0b0e14] text-slate-300"
          >
            <option value={0}>Min: All</option>
            <option value={1}>≥1</option>
            <option value={5}>≥5</option>
            <option value={10}>≥10</option>
            <option value={25}>≥25</option>
            <option value={50}>≥50</option>
            <option value={100}>≥100</option>
          </select>
          <div className="flex items-center gap-0.5 p-0.5 dc-subpanel">
            {([25, 50, 100, 200] as const).map((cnt) => (
              <button
                key={cnt}
                type="button"
                onClick={() => setDepthCount(cnt)}
                className={`px-1.5 py-0.5 text-[10px] font-mono rounded transition-colors whitespace-nowrap shrink-0 ${
                  depthCount === cnt
                    ? 'bg-sky-600 text-white font-semibold'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {cnt}L
              </button>
            ))}
            <input
              type="number"
              min={10}
              max={250}
              value={depthCount}
              onChange={(e) => setDepthCount(Math.max(10, Math.min(250, Number(e.target.value) || 100)))}
              title="Custom levels per side (10–250)"
              className="w-11 px-1 py-0.5 text-[10px] font-mono rounded bg-white dark:bg-[#0b0e14] border border-[var(--dc-border)] text-slate-200 text-right"
            />
          </div>
        </div>
      </div>

      {/* Live Iceberg / Spoofing / Pulled-Wall Alert Strip (#1, #24) */}
      {(recentAnomalies.length > 0 || activePulledWalls.length > 0) && (
        <div className="px-3.5 py-1.5 border-b border-[var(--dc-border)] bg-amber-500/8 text-[11px] font-mono tabular-nums space-y-0.5">
          {recentAnomalies.map((an) => (
            <div key={an.id} className="flex items-center justify-between gap-1.5 truncate">
              <span
                className={
                  an.kind === 'ICEBERG' ? 'text-cyan-400 font-semibold' : 'text-amber-400 font-semibold'
                }
              >
                {an.kind === 'ICEBERG' ? `ICE ${an.count}x` : 'SPOOF'} {an.side}
              </span>
              <span className="text-slate-300">@ {fmtLadderPrice(an.price)}</span>
              <span className="text-slate-400 font-semibold">{fmtSize(an.size)}</span>
            </div>
          ))}
          {activePulledWalls.map((pw) => (
            <div key={pw.id} className="flex items-center justify-between gap-1.5 truncate">
              <span className="text-fuchsia-400 font-semibold">PULLED WALL {pw.side}</span>
              <span className="text-slate-300">@ {fmtLadderPrice(pw.price)}</span>
              <span className="text-amber-300 font-semibold">-{fmtSize(pw.pulledSize)}</span>
            </div>
          ))}
        </div>
      )}

      {/* Book Imbalance Bar */}
      <div className="px-3.5 py-2 border-b border-[var(--dc-border)] bg-slate-50/70 dark:bg-[#0c1018]">
        <div className="flex items-center justify-between text-xs font-mono tabular-nums mb-1">
          <span className="text-emerald-500 font-semibold">Bid {bidRatioPct.toFixed(0)}%</span>
          <span className="text-slate-500 dark:text-slate-400 text-[11px]">
            {oneClickTrade && onPlaceLimitOrder ? 'Click row = LMT' : `Min ${minSize === 0 ? 'All' : `≥${minSize}`}`}
          </span>
          <span className="text-rose-500 font-semibold">Ask {(100 - bidRatioPct).toFixed(0)}%</span>
        </div>
        <div className="w-full h-2.5 rounded-sm bg-rose-500/35 overflow-hidden flex">
          <div
            className="h-full bg-emerald-500 transition-all duration-150"
            style={{ width: `${Math.max(4, Math.min(96, bidRatioPct))}%` }}
          />
        </div>
      </div>

      {/* Column Headers */}
      <div className="grid grid-cols-[1fr_104px_1fr] px-3 py-1.5 border-b border-[var(--dc-border)] bg-slate-100/70 dark:bg-[#131823] text-xs font-semibold text-slate-500 dark:text-slate-300">
        <span>Bid {minSize === 0 ? 'Sz' : `≥${minSize}`}</span>
        <span className="text-center">Price</span>
        <span className="text-right">Ask {minSize === 0 ? 'Sz' : `≥${minSize}`}</span>
      </div>

      {/* Enlarged Vertical Price Ladder */}
      <div className={`flex-1 overflow-y-auto flex flex-col justify-between font-mono tabular-nums ${compactRows ? 'text-[11px] leading-tight' : 'text-xs leading-snug'}`}>
        {/* Top Stack: Resting Asks */}
        <div className="divide-y divide-slate-200/30 dark:divide-[#1a2232]/60">
          {askLadder.length === 0 ? (
            <div className="py-6 px-3 text-center font-sans text-xs text-slate-400">
              No resting asks {minSize > 0 ? `≥ ${minSize}` : ''} in L2 depth
            </div>
          ) : (
            askLadder.map((a, idx) => {
              const barPct = Math.min((a.size / maxRowSize) * 100, 100);
              const isBestAsk = idx === askLadder.length - 1;
              const isHoverMatch = isPriceHighlighted(a.price);
              const isCw = isWallMatch(a.price, callWallNq);
              const isSpotAtCw = isCw && liveSpot > 0 && callWallNq !== null && Math.abs(liveSpot - callWallNq) <= Math.max(midPrice * 0.0012, 1.5);
              const isAbs = hasAbsorptionAt(a.price, 'ASK');
              const anom = getAnomalyAt(a.price, 'ASK');
              const ord = getOrderAt(a.price);
              const pos = getPositionAt(a.price);

              const askDeltaEntry = askDeltas[String(Number(a.price.toFixed(4)))];
              const isPulledSpoof = askDeltaEntry && askDeltaEntry.delta <= -200;

              return (
                <div
                  key={`ask-${a.price}-${idx}`}
                  onMouseEnter={() => onHoverPriceChange?.(a.price)}
                  onMouseLeave={() => onHoverPriceChange?.(null)}
                  onClick={() => {
                    if (ord && onCancelOrder) {
                      onCancelOrder(ord.id);
                    } else if (oneClickTrade && onPlaceLimitOrder) {
                      onPlaceLimitOrder('SELL', a.price);
                    }
                  }}
                  title={
                    ord
                      ? `Click to cancel ${ord.side} LMT @ ${ord.price}`
                      : oneClickTrade && onPlaceLimitOrder
                        ? `Click to place SELL LMT @ ${fmtLadderPrice(a.price)}`
                        : anom?.detail || undefined
                  }
                  className={`relative grid grid-cols-[1fr_104px_1fr] items-center px-3 ${compactRows ? 'py-0.5' : 'py-1.5'} transition-colors cursor-pointer ${
                    isHoverMatch
                      ? 'bg-sky-500/20 ring-1 ring-inset ring-sky-400/70'
                      : isPulledSpoof || anom?.kind === 'SPOOF'
                        ? 'bg-amber-500/16 ring-1 ring-inset ring-amber-400/60'
                        : isSpotAtCw
                          ? 'bg-emerald-500/18 ring-1 ring-inset ring-emerald-400/70'
                          : isBestAsk
                            ? 'bg-rose-500/12'
                            : 'hover:bg-slate-100/60 dark:hover:bg-[#151c29]'
                  }`}
                >
                  <div className="text-[11px] text-slate-400 dark:text-slate-500 truncate flex items-center gap-1">
                    {ord ? (
                      <span className="text-amber-400 font-semibold">
                        LMT {ord.side[0]} {ord.qty}×
                      </span>
                    ) : pos ? (
                      <span className="text-sky-400 font-semibold">POS {pos.side[0]}</span>
                    ) : isPulledSpoof ? (
                      <span className="text-fuchsia-400 font-semibold">PULL {fmtDeltaBadge(askDeltaEntry.delta)}</span>
                    ) : anom ? (
                      <span className={anom.kind === 'ICEBERG' ? 'text-cyan-400 font-semibold' : 'text-amber-400 font-semibold'}>
                        {anom.kind === 'ICEBERG' ? `ICE ${anom.count}x` : 'SPOOF'}
                      </span>
                    ) : isCw ? (
                      <span className="text-emerald-400 font-semibold">{isSpotAtCw ? 'IN CW' : 'CW'}</span>
                    ) : isAbs ? (
                      <span className="text-emerald-400 font-semibold">SELL</span>
                    ) : (
                      ''
                    )}
                  </div>

                  <div
                    className={`text-center font-bold ${
                      isBestAsk ? 'text-rose-500 dark:text-rose-400' : 'text-slate-800 dark:text-slate-100'
                    }`}
                  >
                    {fmtLadderPrice(a.price)}
                  </div>

                  <div className="relative text-right py-0.5 pr-1.5 flex items-center justify-end gap-1.5">
                    <div
                      className="absolute inset-y-0 right-0 bg-rose-500/26 dark:bg-rose-500/30 rounded-l-sm pointer-events-none"
                      style={{ width: `${barPct}%` }}
                    />
                    {askDeltaEntry && (
                      <span
                        className={`relative text-[10px] font-semibold ${
                          askDeltaEntry.delta > 0 ? 'text-rose-400' : 'text-amber-300'
                        }`}
                      >
                        {fmtDeltaBadge(askDeltaEntry.delta)}
                      </span>
                    )}
                    <span className="relative text-rose-600 dark:text-rose-200 font-semibold">{fmtSize(a.size)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Center Spread & Live Spot Strip */}
        <div className="px-3 py-2 border-y border-sky-500/40 bg-sky-500/12 dark:bg-sky-500/15 flex items-center justify-between gap-2 text-xs">
          <span className="font-bold text-sky-600 dark:text-sky-300 truncate">
            Spot {fmtLadderPrice(liveSpot || midPrice)}
          </span>
          <span className="text-slate-700 dark:text-slate-200 font-semibold shrink-0">
            Spr {spread > 0 ? spread.toFixed(Math.abs(midPrice) >= 10 ? 2 : 4) : '—'}
            {spreadBps > 0 ? ` (${spreadBps.toFixed(1)}bps)` : ''}
          </span>
        </div>

        {/* Bottom Stack: Resting Bids (≥ 50) */}
        <div className="divide-y divide-slate-200/30 dark:divide-[#1a2232]/60">
          {bidLadder.length === 0 ? (
            <div className="py-6 px-3 text-center font-sans text-xs text-slate-400">
              No resting bids {minSize > 0 ? `≥ ${minSize}` : ''} in L2 depth
            </div>
          ) : (
            bidLadder.map((b, idx) => {
              const barPct = Math.min((b.size / maxRowSize) * 100, 100);
              const isBestBid = idx === 0;
              const isHoverMatch = isPriceHighlighted(b.price);
              const isPw = isWallMatch(b.price, putWallNq);
              const isFlip = isWallMatch(b.price, gammaFlipNq);
              const spotZoneTol = Math.max(midPrice * 0.0012, 1.5);
              const isSpotAtPw = isPw && liveSpot > 0 && putWallNq !== null && Math.abs(liveSpot - putWallNq) <= spotZoneTol;
              const isSpotAtFlip = isFlip && liveSpot > 0 && gammaFlipNq !== null && Math.abs(liveSpot - gammaFlipNq) <= spotZoneTol;
              const isAbs = hasAbsorptionAt(b.price, 'BID');
              const anom = getAnomalyAt(b.price, 'BID');
              const ord = getOrderAt(b.price);
              const pos = getPositionAt(b.price);

              const bidDeltaEntry = bidDeltas[String(Number(b.price.toFixed(4)))];
              const isPulledSpoof = bidDeltaEntry && bidDeltaEntry.delta <= -200;

              return (
                <div
                  key={`bid-${b.price}-${idx}`}
                  onMouseEnter={() => onHoverPriceChange?.(b.price)}
                  onMouseLeave={() => onHoverPriceChange?.(null)}
                  onClick={() => {
                    if (ord && onCancelOrder) {
                      onCancelOrder(ord.id);
                    } else if (oneClickTrade && onPlaceLimitOrder) {
                      onPlaceLimitOrder('BUY', b.price);
                    }
                  }}
                  title={
                    ord
                      ? `Click to cancel ${ord.side} LMT @ ${ord.price}`
                      : oneClickTrade && onPlaceLimitOrder
                        ? `Click to place BUY LMT @ ${fmtLadderPrice(b.price)}`
                        : anom?.detail || undefined
                  }
                  className={`relative grid grid-cols-[1fr_104px_1fr] items-center px-3 ${compactRows ? 'py-0.5' : 'py-1.5'} transition-colors cursor-pointer ${
                    isHoverMatch
                      ? 'bg-sky-500/20 ring-1 ring-inset ring-sky-400/70'
                      : isPulledSpoof || anom?.kind === 'SPOOF'
                        ? 'bg-amber-500/16 ring-1 ring-inset ring-amber-400/60'
                        : isSpotAtPw
                          ? 'bg-rose-500/18 ring-1 ring-inset ring-rose-400/70'
                          : isSpotAtFlip
                            ? 'bg-amber-500/18 ring-1 ring-inset ring-amber-400/70'
                            : isBestBid
                              ? 'bg-emerald-500/12'
                              : 'hover:bg-slate-100/60 dark:hover:bg-[#151c29]'
                  }`}
                >
                  <div className="relative text-left py-0.5 pl-1.5 flex items-center gap-1.5">
                    <div
                      className="absolute inset-y-0 left-0 bg-emerald-500/26 dark:bg-emerald-500/30 rounded-r-sm pointer-events-none"
                      style={{ width: `${barPct}%` }}
                    />
                    <span className="relative text-emerald-700 dark:text-emerald-200 font-semibold">{fmtSize(b.size)}</span>
                    {bidDeltaEntry && (
                      <span
                        className={`relative text-[10px] font-semibold ${
                          bidDeltaEntry.delta > 0 ? 'text-emerald-400' : 'text-amber-300'
                        }`}
                      >
                        {fmtDeltaBadge(bidDeltaEntry.delta)}
                      </span>
                    )}
                  </div>

                  <div
                    className={`text-center font-bold ${
                      isBestBid ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-800 dark:text-slate-100'
                    }`}
                  >
                    {fmtLadderPrice(b.price)}
                  </div>

                  <div className="text-right text-[11px] text-slate-400 dark:text-slate-500 truncate">
                    {ord ? (
                      <span className="text-amber-400 font-semibold">
                        LMT {ord.side[0]} {ord.qty}×
                      </span>
                    ) : pos ? (
                      <span className="text-sky-400 font-semibold">POS {pos.side[0]}</span>
                    ) : isPulledSpoof ? (
                      <span className="text-fuchsia-400 font-semibold">PULL {fmtDeltaBadge(bidDeltaEntry.delta)}</span>
                    ) : anom ? (
                      <span className={anom.kind === 'ICEBERG' ? 'text-cyan-400 font-semibold' : 'text-amber-400 font-semibold'}>
                        {anom.kind === 'ICEBERG' ? `ICE ${anom.count}x` : 'SPOOF'}
                      </span>
                    ) : isPw ? (
                      <span className="text-rose-400 font-semibold">{isSpotAtPw ? 'IN PW' : 'PW'}</span>
                    ) : isFlip ? (
                      <span className="text-amber-400 font-semibold">{isSpotAtFlip ? 'IN FLIP' : 'FLIP'}</span>
                    ) : isAbs ? (
                      <span className="text-rose-400 font-semibold">BUY</span>
                    ) : (
                      ''
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Footer Totals */}
      <div className="px-3.5 py-2 border-t border-[var(--dc-border)] bg-slate-50/70 dark:bg-[#0c1018] flex items-center justify-between gap-2 text-xs font-mono tabular-nums font-semibold">
        <span className="text-emerald-500">B {fmtSize(totalBidDepth)}</span>
        <span className={cvd >= 0 ? 'text-emerald-500' : 'text-rose-500'}>
          CVD {cvd >= 0 ? '+' : '-'}{fmtSize(Math.abs(cvd))}
        </span>
        <span className="text-rose-500">A {fmtSize(totalAskDepth)}</span>
      </div>
    </div>
  );
}
