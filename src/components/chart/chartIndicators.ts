import type { OrderflowCandle, OrderflowCandleLevel, OrderflowTimeframe } from '../../lib/quantMath';
import {
  getFuturesSessionDayKey,
  getIndicatorAnchorKey,
  getTimeframeDurationSec,
  getZoneParts,
} from './chartTimeAndSession';
import type {
  AnchoredVpCfg,
  CompositeVpCfg,
  DeltaFlipCfg,
  HvnIndicatorCfg,
  OrbCfg,
  PoorHighLowCfg,
  SessionLevelsCfg,
  SimpleTpoCfg,
  VwapIndicatorCfg,
} from './chartTypes';

export interface DisplayClusterRow {
  price: number;
  bidVol: number;
  askVol: number;
  totalVol: number;
  delta: number;
  isPoc: boolean;
  imbalance: OrderflowCandleLevel['imbalance'];
  absorption: OrderflowCandleLevel['absorption'];
  absorptionVol: number;
}

export interface UnifiedAbsorptionBox {
  lowPrice: number;
  highPrice: number;
  absLots: number;
  normLots: number;
  bidLots: number;
  askLots: number;
  side: 'BID_ABSORPTION' | 'ASK_ABSORPTION';
}

export interface HvnZoneOut {
  price: number;
  lowP: number;
  highP: number;
  vol: number;
  imbPct: number;
  side: 'BULL' | 'BEAR';
  originTs: number;
  mitigatedTs: number | null;
}

export interface AnchoredVpSessionOut {
  key: string;
  startTs: number;
  endTs: number;
  minP: number;
  maxP: number;
  binStep: number;
  rows: number;
  upVol: Float64Array;
  downVol: Float64Array;
  totVol: Float64Array;
  maxRowVol: number;
  pocIdx: number;
  vaLo: number;
  vaHi: number;
  pocPrice: number;
  vahPrice: number;
  valPrice: number;
}

export interface SessionLevelItem {
  id: string;
  tag: string;
  price: number;
  kind: 'PDH' | 'PDL' | 'PDC' | 'ONH' | 'ONL' | 'IBH' | 'IBL' | 'NPOC' | 'DPOC' | 'DVAH' | 'DVAL';
  startTs: number;
  endTs: number | null; // null = extends to right edge (active/unmitigated)
  mitigated: boolean;
  color: string;
  dashed: boolean;
}

export function fmtCellQty(v: number): string {
  if (!Number.isFinite(v) || v < 0.005) return '0';
  if (v < 0.1) return v.toFixed(2);
  if (v < 10) return Number.isInteger(v) ? String(v) : v.toFixed(1);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return Math.round(v).toString();
}

export function fmtSummarySigned(v: number, compact = false): string {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs > 0 && abs < 1) return `${v < 0 ? '-' : ''}${abs.toFixed(1)}`;
  const sign = v < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(compact ? 0 : 1)}M`;
  if (abs >= 10_000) return `${sign}${Math.round(abs / 1000)}k`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(compact ? 0 : 1)}k`;
  return `${sign}${Math.round(abs)}`;
}

export function fmtSummaryUnsigned(v: number, compact = false): string {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v < 1) return v.toFixed(1);
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(compact ? 0 : 1)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(compact ? 0 : 1)}M`;
  if (v >= 10_000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(compact ? 0 : 1)}k`;
  return Math.round(v).toString();
}

export function fmtCompactMoney(v: number): string {
  const abs = Math.abs(v);
  const sign = v >= 0 ? '+' : '-';
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(0)}k`;
  return `${sign}${abs.toFixed(0)}`;
}

export function fmtAxisPrice(p: number): string {
  if (Math.abs(p) >= 1000) return p.toFixed(1);
  if (Math.abs(p) >= 10) return p.toFixed(2);
  return p.toFixed(3);
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(Math.abs(ms) / 1000));
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${s}s`;
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return `rgba(148,163,184,${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
}

export function getUnitDivisor(c: OrderflowCandle): number {
  return c.c > 0 ? c.c : 1;
}

export function deriveCandleSummary(c: OrderflowCandle) {
  const div = getUnitDivisor(c);
  const hasRealDelta = Boolean(c.isExactFootprint || c.hasExchangeDelta);
  let ask = (c.askVol ?? 0) / div;
  let bid = (c.bidVol ?? 0) / div;
  if (ask === 0 && bid === 0 && c.levels.length > 0) {
    for (const lv of c.levels) {
      ask += lv.askVol / div;
      bid += lv.bidVol / div;
    }
  }
  const hasVolumeData = Boolean(hasRealDelta || ask > 0 || bid > 0 || c.v > 0);
  if (ask === 0 && bid === 0 && c.v > 0) {
    const upShare = c.c >= c.o ? 0.62 : 0.38;
    ask = (c.v / div) * upShare;
    bid = c.v / div - ask;
  }
  const delta = ask > 0 || bid > 0 ? ask - bid : c.delta / div;
  let maxDelta = c.maxDelta !== undefined ? c.maxDelta / div : undefined;
  let minDelta = c.minDelta !== undefined ? c.minDelta / div : undefined;
  if (maxDelta === undefined || minDelta === undefined) {
    if (c.levels.length > 0) {
      let run = 0;
      let hi = 0;
      let lo = 0;
      for (const lv of c.levels) {
        run += lv.delta / div;
        if (run > hi) hi = run;
        if (run < lo) lo = run;
      }
      maxDelta = Math.max(hi, delta, 0);
      minDelta = Math.min(lo, delta, 0);
    } else {
      maxDelta = Math.max(delta, 0);
      minDelta = Math.min(delta, 0);
    }
  }
  const vol = c.v > 0 ? c.v / div : ask + bid;
  return { ask, bid, delta, maxDelta: maxDelta ?? 0, minDelta: minDelta ?? 0, vol, hasRealDelta, hasVolumeData };
}

export function getCandleSourceValue(
  c: OrderflowCandle,
  source: 'close' | 'open' | 'high' | 'low' | 'hl2' | 'hlc3' | 'ohlc4' = 'close',
): number {
  switch (source) {
    case 'open': return c.o;
    case 'high': return c.h;
    case 'low': return c.l;
    case 'hl2': return (c.h + c.l) * 0.5;
    case 'hlc3': return (c.h + c.l + c.c) / 3;
    case 'ohlc4': return (c.o + c.h + c.l + c.c) * 0.25;
    default: return c.c;
  }
}

export function computeEmaSeries(
  candles: OrderflowCandle[],
  period: number,
  source: 'close' | 'open' | 'high' | 'low' | 'hl2' | 'hlc3' | 'ohlc4' = 'close',
): number[] {
  const n = candles.length;
  if (!n) return [];
  const p = Math.max(1, Math.round(period));
  const k = 2 / (p + 1);
  const out = new Array<number>(n).fill(NaN);
  let ema = getCandleSourceValue(candles[0], source);
  out[0] = ema;
  for (let i = 1; i < n; i++) {
    const val = getCandleSourceValue(candles[i], source);
    ema = val * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export function computeRsiSeries(
  candles: OrderflowCandle[],
  period: number,
  source: 'close' | 'open' | 'high' | 'low' | 'hl2' | 'hlc3' | 'ohlc4' = 'close',
): number[] {
  const n = candles.length;
  if (!n) return [];
  const p = Math.max(2, Math.round(period));
  const out = new Array<number>(n).fill(50);
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < n; i++) {
    const ch = getCandleSourceValue(candles[i], source) - getCandleSourceValue(candles[i - 1], source);
    const gain = ch > 0 ? ch : 0;
    const loss = ch < 0 ? -ch : 0;
    if (i <= p) {
      avgGain += gain / p;
      avgLoss += loss / p;
      if (i === p) {
        const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + rs);
      }
    } else {
      avgGain = (avgGain * (p - 1) + gain) / p;
      avgLoss = (avgLoss * (p - 1) + loss) / p;
      const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + rs);
    }
  }
  return out;
}

export function getSessionSymbolAbsorptionScale(
  symbol: string,
  tsMs: number,
): { mult: number; sessionLabel: string } {
  const clean = symbol.toUpperCase();
  let symFactor = 1.0;
  if (clean.includes('NQ') || clean.includes('QQQ')) symFactor = 1.45;
  else if (clean.includes('ES') || clean.includes('SPY') || clean.includes('SPX')) symFactor = 1.0;
  else if (clean.includes('GC')) symFactor = 0.8;
  else if (clean.includes('BTC')) symFactor = 0.9;

  const etMin = getZoneParts(tsMs, 'ET').minutesFromMidnight;
  let sessionFactor = 1.0;
  let sessionLabel = 'RTH Core';
  if ((etMin >= 9 * 60 + 30 && etMin < 10 * 60 + 30) || (etMin >= 14 * 60 + 30 && etMin < 16 * 60)) {
    sessionFactor = 1.35;
    sessionLabel = etMin < 11 * 60 ? 'NY Open' : 'Power Hour';
  } else if (etMin >= 10 * 60 + 30 && etMin < 14 * 60 + 30) {
    sessionFactor = 1.0;
    sessionLabel = 'RTH Midday';
  } else if (etMin >= 3 * 60 && etMin < 9 * 60 + 30) {
    sessionFactor = 0.55;
    sessionLabel = 'London / Pre-Mkt';
  } else {
    sessionFactor = 0.38;
    sessionLabel = 'Overnight GLOBEX';
  }
  return { mult: Math.max(0.25, symFactor * sessionFactor), sessionLabel };
}

export function computeAbsorptionBubbleRadius(normLots: number, colW: number): number {
  if (!Number.isFinite(normLots) || normLots < 15) return 0;
  const over = normLots - 15;
  const tier = Math.floor(over / 5);
  const withinTier = (over % 5) / 5;
  const zoomScale =
    colW >= 48
      ? 1
      : colW >= 22
        ? 0.78
        : Math.max(0.46, Math.min(0.7, colW / 24));
  const stepGrowth = tier <= 6 ? tier + withinTier * 0.35 : 6 + Math.log2(tier - 4) * 1.9;
  const rawR = (8.5 + stepGrowth * 3.0) * zoomScale;
  const maxR = colW >= 48 ? Math.min(44, Math.max(28, colW * 0.56)) : Math.max(15, colW * 0.85);
  return Math.min(rawR, maxR);
}

export function detectCandleAbsorptionBoxes(
  c: OrderflowCandle,
  displayRows: DisplayClusterRow[],
  div: number,
  rowStep: number,
  timeframe: OrderflowTimeframe,
  symbol: string,
): UnifiedAbsorptionBox[] {
  if (displayRows.length === 0) return [];
  const tfSec = getTimeframeDurationSec(timeframe);
  const { mult: sessionMult } = getSessionSymbolAbsorptionScale(symbol, c.t);
  const absCalScale = Math.max(1, tfSec * sessionMult);

  const lotsDiv = c.c > 0 ? c.c : 1;
  const unitToLots = div / Math.max(lotsDiv, 1e-9);
  const sortedAsc = [...displayRows].sort((a, b) => a.price - b.price);

  let maxLots = 0;
  let sumLots = 0;
  for (const r of sortedAsc) {
    const l = r.totalVol * unitToLots;
    if (l > maxLots) maxLots = l;
    sumLots += l;
  }
  const avgLots = sortedAsc.length > 0 ? sumLots / sortedAsc.length : 0;
  const barRange = Math.max(c.h - c.l, 1e-6);
  const lowerWick = Math.max(0, Math.min(c.o, c.c) - c.l);
  const upperWick = Math.max(0, c.h - Math.max(c.o, c.c));

  type AbsCand = {
    idx: number;
    price: number;
    bidLots: number;
    askLots: number;
    effLots: number;
    side: 'BID_ABSORPTION' | 'ASK_ABSORPTION';
  };
  const candidates: AbsCand[] = [];

  for (let i = 0; i < sortedAsc.length; i++) {
    const r = sortedAsc[i];
    const bidLots = r.bidVol * unitToLots;
    const askLots = r.askVol * unitToLots;
    const totLots = bidLots + askLots;
    const expLots = r.absorptionVol * unitToLots;
    const effLots = Math.max(totLots, expLots);

    if (r.absorption !== null) {
      candidates.push({ idx: i, price: r.price, bidLots, askLots, effLots, side: r.absorption });
      continue;
    }

    if (totLots < Math.max(avgLots * 1.2, maxLots * 0.38, 10 * absCalScale)) continue;
    const oppRatio = Math.min(bidLots, askLots) / Math.max(Math.max(bidLots, askLots), 1e-6);
    if (oppRatio < 0.42) continue;

    const nearHigh = r.price >= c.h - barRange * 0.38;
    const nearLow = r.price <= c.l + barRange * 0.38;
    const wickAskAbs = nearHigh && (upperWick >= barRange * 0.22 || c.c <= r.price);
    const wickBidAbs = nearLow && (lowerWick >= barRange * 0.22 || c.c >= r.price);
    const divAskAbs = askLots > bidLots && c.c < c.o;
    const divBidAbs = bidLots > askLots && c.c > c.o;

    if (!(oppRatio >= 0.56 || wickAskAbs || wickBidAbs || divAskAbs || divBidAbs)) continue;

    let side: 'BID_ABSORPTION' | 'ASK_ABSORPTION';
    if (wickBidAbs && !wickAskAbs) side = 'BID_ABSORPTION';
    else if (wickAskAbs && !wickBidAbs) side = 'ASK_ABSORPTION';
    else if (divBidAbs) side = 'BID_ABSORPTION';
    else if (divAskAbs) side = 'ASK_ABSORPTION';
    else side = c.c >= r.price ? 'BID_ABSORPTION' : 'ASK_ABSORPTION';

    candidates.push({ idx: i, price: r.price, bidLots, askLots, effLots, side });
  }

  if (candidates.length === 0) return [];

  const clusters: AbsCand[][] = [];
  for (const cand of candidates) {
    const prevCluster = clusters[clusters.length - 1];
    if (prevCluster) {
      const last = prevCluster[prevCluster.length - 1];
      const idxGap = cand.idx - last.idx;
      const priceGap = Math.abs(cand.price - last.price);
      const sameSideClose = cand.side === last.side && priceGap <= barRange * 0.45;
      if (idxGap <= 2 || priceGap <= Math.max(rowStep, 1e-6) * 2.5 || sameSideClose) {
        prevCluster.push(cand);
        continue;
      }
    }
    clusters.push([cand]);
  }

  const boxes: UnifiedAbsorptionBox[] = [];
  const halfStep = Math.max(rowStep * 0.5, barRange * 0.04, 1e-6);
  for (const grp of clusters) {
    let lowP = Number.POSITIVE_INFINITY;
    let highP = Number.NEGATIVE_INFINITY;
    let absLots = 0;
    let bidLots = 0;
    let askLots = 0;
    let bidWeight = 0;
    let askWeight = 0;
    for (const item of grp) {
      if (item.price < lowP) lowP = item.price;
      if (item.price > highP) highP = item.price;
      absLots += item.effLots;
      bidLots += item.bidLots;
      askLots += item.askLots;
      if (item.side === 'BID_ABSORPTION') bidWeight += item.effLots;
      else askWeight += item.effLots;
    }
    const normLots = absLots / absCalScale;
    if (normLots < 15) continue;
    boxes.push({
      lowPrice: lowP - halfStep,
      highPrice: highP + halfStep,
      absLots,
      normLots,
      bidLots,
      askLots,
      side: bidWeight >= askWeight ? 'BID_ABSORPTION' : 'ASK_ABSORPTION',
    });
  }
  return boxes;
}

export function computeVwapSeries(
  candles: OrderflowCandle[],
  cfg: VwapIndicatorCfg,
): { points: Array<{ vwap: number; stdev: number; reset: boolean }>; latestVwap: number | null; latestStdev: number; activeStartIdx: number } {
  if (!cfg.enabled || !candles.length) {
    return { points: [], latestVwap: null, latestStdev: 0, activeStartIdx: 0 };
  }
  let prevKey = '';
  let cumV = 0;
  let cumPV = 0;
  let cumP2V = 0;
  let activeStartIdx = 0;
  const points: Array<{ vwap: number; stdev: number; reset: boolean }> = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const key = getIndicatorAnchorKey(c.t, cfg.anchor);
    const reset = i > 0 && key !== prevKey;
    if (reset || i === 0) {
      cumV = 0;
      cumPV = 0;
      cumP2V = 0;
      activeStartIdx = i;
    }
    prevKey = key;
    const src =
      cfg.source === 'close'
        ? c.c
        : cfg.source === 'hl2'
          ? (c.h + c.l) * 0.5
          : cfg.source === 'ohlc4'
            ? (c.o + c.h + c.l + c.c) * 0.25
            : (c.h + c.l + c.c) / 3;
    const vol = Math.max(c.v, 1);
    cumV += vol;
    cumPV += src * vol;
    cumP2V += src * src * vol;
    const vwap = cumPV / cumV;
    const stdev = Math.sqrt(Math.max(cumP2V / cumV - vwap * vwap, 0));
    points.push({ vwap, stdev, reset });
  }
  const tail = points[points.length - 1];
  return { points, latestVwap: tail ? tail.vwap : null, latestStdev: tail ? tail.stdev : 0, activeStartIdx };
}

export function computeHvnZones(candles: OrderflowCandle[], cfg: HvnIndicatorCfg): HvnZoneOut[] {
  if (!cfg.enabled || !candles.length) return [];

  interface RawHvnHit {
    price: number;
    halfH: number;
    vol: number;
    imbPct: number;
    side: 'BULL' | 'BEAR';
    originIdx: number;
    originTs: number;
  }

  const hits: RawHvnHit[] = [];
  const allSteps: number[] = [];
  let startScan = 0;
  if (cfg.showHistoric) {
    const lookback = Math.max(40, Math.min(3000, Math.round(cfg.historicBars || 400)));
    startScan = Math.max(0, candles.length - lookback);
  } else {
    const curSessKey = getFuturesSessionDayKey(candles[candles.length - 1].t);
    let sessIdx = candles.length - 1;
    while (sessIdx > 0 && getFuturesSessionDayKey(candles[sessIdx - 1].t) === curSessKey) {
      sessIdx -= 1;
    }
    startScan = candles.length - sessIdx < 3 ? Math.max(0, sessIdx - 12) : sessIdx;
  }
  for (let ci = startScan; ci < candles.length; ci++) {
    const c = candles[ci];
    if (!c.levels || c.levels.length < 2) continue;
    const div = getUnitDivisor(c);
    let sumVol = 0;
    const stepSamples: number[] = [];
    for (let li = 0; li < c.levels.length; li++) {
      const lv = c.levels[li];
      sumVol += lv.totalVol;
      if (li > 0) {
        const d = Math.abs(lv.price - c.levels[li - 1].price);
        if (d > 1e-5) {
          stepSamples.push(d);
          allSteps.push(d);
        }
      }
    }
    const avgVol = sumVol / c.levels.length;
    if (avgVol <= 0) continue;
    const step = stepSamples.length
      ? stepSamples[Math.floor(stepSamples.length * 0.5)]
      : Math.max((c.h - c.l) / c.levels.length, 0.25);
    const halfH = Math.max(step * 0.44, c.c * 0.0001);
    const barRange = Math.max(c.h - c.l, step);

    for (const lv of c.levels) {
      const scaledVol = lv.totalVol / div;
      if (scaledVol < 1) continue;
      if (lv.totalVol < avgVol * cfg.volRatioThreshold) continue;
      const dom = Math.max(lv.bidVol, lv.askVol);
      const imbPct = lv.totalVol > 0 ? (dom / lv.totalVol) * 100 : 0;
      if (imbPct < cfg.minImbalancePct) continue;
      const relPos = (lv.price - c.l) / barRange;
      let side: 'BULL' | 'BEAR';
      if (relPos >= 0.58 && (c.c <= lv.price || lv.bidVol > lv.askVol)) {
        side = 'BEAR';
      } else if (relPos <= 0.42 && (c.c >= lv.price || lv.askVol > lv.bidVol)) {
        side = 'BULL';
      } else {
        side = lv.askVol >= lv.bidVol ? 'BULL' : 'BEAR';
      }
      hits.push({
        price: lv.price,
        halfH,
        vol: scaledVol,
        imbPct,
        side,
        originIdx: ci,
        originTs: c.t,
      });
    }
  }

  if (hits.length === 0) return [];
  allSteps.sort((a, b) => a - b);
  const medianStep = allSteps.length ? allSteps[Math.floor(allSteps.length * 0.5)] : 0.5;
  const refClose = candles[candles.length - 1]?.c || 100;
  const clusterTol = Math.max(medianStep * 1.15, refClose * 0.00025);

  hits.sort((a, b) => b.vol - a.vol);
  interface ClusterAcc {
    sumVol: number;
    sumPV: number;
    sumImbV: number;
    bullVol: number;
    bearVol: number;
    lowP: number;
    highP: number;
    originTs: number;
    lastOriginIdx: number;
  }
  const clusters: ClusterAcc[] = [];
  for (const h of hits) {
    let target: ClusterAcc | null = null;
    let bestDist = clusterTol;
    for (const cl of clusters) {
      const center = cl.sumPV / cl.sumVol;
      const d = Math.abs(h.price - center);
      if (d <= bestDist) {
        bestDist = d;
        target = cl;
      }
    }
    if (target) {
      target.sumVol += h.vol;
      target.sumPV += h.price * h.vol;
      target.sumImbV += h.imbPct * h.vol;
      if (h.side === 'BULL') target.bullVol += h.vol;
      else target.bearVol += h.vol;
      target.lowP = Math.min(target.lowP, h.price - h.halfH);
      target.highP = Math.max(target.highP, h.price + h.halfH);
      target.originTs = Math.min(target.originTs, h.originTs);
      target.lastOriginIdx = Math.max(target.lastOriginIdx, h.originIdx);
    } else {
      clusters.push({
        sumVol: h.vol,
        sumPV: h.price * h.vol,
        sumImbV: h.imbPct * h.vol,
        bullVol: h.side === 'BULL' ? h.vol : 0,
        bearVol: h.side === 'BEAR' ? h.vol : 0,
        lowP: h.price - h.halfH,
        highP: h.price + h.halfH,
        originTs: h.originTs,
        lastOriginIdx: h.originIdx,
      });
    }
  }

  const rawZones: HvnZoneOut[] = [];
  for (const cl of clusters) {
    const price = cl.sumPV / cl.sumVol;
    const side: 'BULL' | 'BEAR' = cl.bullVol >= cl.bearVol ? 'BULL' : 'BEAR';
    const maxSpanHalf = Math.max(medianStep * 0.7, refClose * 0.00018);
    const lowP = Math.max(price - maxSpanHalf, cl.lowP);
    const highP = Math.min(price + maxSpanHalf, cl.highP);

    let mitigatedTs: number | null = null;
    for (let k = cl.lastOriginIdx + 1; k < candles.length; k++) {
      const fc = candles[k];
      if (side === 'BULL' ? fc.c < lowP : fc.c > highP) {
        mitigatedTs = fc.t;
        break;
      }
    }
    if (cfg.hideMitigated && mitigatedTs !== null) continue;

    rawZones.push({
      price,
      lowP,
      highP,
      vol: cl.sumVol,
      imbPct: Math.round(cl.sumImbV / cl.sumVol),
      side,
      originTs: cl.originTs,
      mitigatedTs,
    });
  }

  rawZones.sort((a, b) => {
    if ((a.mitigatedTs === null) !== (b.mitigatedTs === null)) return a.mitigatedTs === null ? -1 : 1;
    return b.vol * (b.imbPct / 100) - a.vol * (a.imbPct / 100);
  });

  const minSep = Math.max(medianStep * 1.65, refClose * 0.00038);
  const spaced: HvnZoneOut[] = [];
  for (const z of rawZones) {
    if (spaced.some((s) => Math.abs(s.price - z.price) < minSep)) continue;
    spaced.push(z);
    if (spaced.length >= cfg.maxZones) break;
  }
  return spaced;
}

export function computeAnchoredVp(
  candles: OrderflowCandle[],
  visibleSlice: OrderflowCandle[],
  cfg: AnchoredVpCfg,
): { sessions: AnchoredVpSessionOut[]; latestPoc: number | null } {
  if (!cfg.enabled || !candles.length) {
    return { sessions: [], latestPoc: null };
  }

  const visMinT = visibleSlice.length > 0 ? visibleSlice[0].t : candles[0].t;
  const visMaxT =
    visibleSlice.length > 0
      ? visibleSlice[visibleSlice.length - 1].T || visibleSlice[visibleSlice.length - 1].t
      : candles[candles.length - 1].t;

  const groups: Array<{ key: string; candles: OrderflowCandle[] }> = [];
  for (const c of candles) {
    const k = getIndicatorAnchorKey(c.t, cfg.anchor);
    const lastGrp = groups[groups.length - 1];
    if (!lastGrp || lastGrp.key !== k) groups.push({ key: k, candles: [c] });
    else lastGrp.candles.push(c);
  }

  const rowCount = Math.max(2, Math.min(500, Math.round(cfg.bars)));
  const vaTargetRatio = Math.max(0.5, Math.min(0.95, cfg.vaPct / 100));

  const visibleGroups = groups.filter((g) => {
    const sT = g.candles[0].t;
    const eT = g.candles[g.candles.length - 1].T || g.candles[g.candles.length - 1].t;
    return eT >= visMinT && sT <= visMaxT;
  });
  const targetGroups = visibleGroups.length > 0 ? visibleGroups.slice(-12) : groups.slice(-1);

  const sessions = targetGroups.map((g) => buildProfileForGroup(g.key, g.candles, rowCount, vaTargetRatio));
  const latest = sessions[sessions.length - 1];
  return { sessions, latestPoc: latest ? latest.pocPrice : null };
}

function buildProfileForGroup(
  key: string,
  grpCandles: OrderflowCandle[],
  rowCount: number,
  vaTargetRatio: number,
): AnchoredVpSessionOut {
  let minP = Number.POSITIVE_INFINITY;
  let maxP = Number.NEGATIVE_INFINITY;
  for (const c of grpCandles) {
    minP = Math.min(minP, c.l);
    maxP = Math.max(maxP, c.h);
  }
  if (!Number.isFinite(minP) || maxP <= minP) {
    maxP = (Number.isFinite(minP) ? minP : 1) + 1;
    minP = maxP - 1;
  }
  const binStep = Math.max((maxP - minP) / rowCount, 1e-6);
  const upVol = new Float64Array(rowCount);
  const downVol = new Float64Array(rowCount);
  const totVol = new Float64Array(rowCount);

  for (const c of grpCandles) {
    const div = getUnitDivisor(c);
    if (c.levels.length > 0 && (c.isExactFootprint || c.hasSubBarProfile)) {
      for (const lv of c.levels) {
        const bi = Math.min(rowCount - 1, Math.max(0, Math.floor((lv.price - minP) / binStep)));
        const aV = lv.askVol / div;
        const bV = lv.bidVol / div;
        upVol[bi] += aV;
        downVol[bi] += bV;
        totVol[bi] += (lv.totalVol || lv.askVol + lv.bidVol) / div;
      }
    } else if (c.v > 0) {
      const loIdx = Math.max(0, Math.floor((c.l - minP) / binStep));
      const hiIdx = Math.min(rowCount - 1, Math.floor((c.h - minP) / binStep));
      const touched = Math.max(1, hiIdx - loIdx + 1);
      const perRow = c.v / div / touched;
      const isUp = c.c >= c.o;
      for (let bi = loIdx; bi <= hiIdx; bi++) {
        totVol[bi] += perRow;
        if (isUp) upVol[bi] += perRow;
        else downVol[bi] += perRow;
      }
    }
  }

  let maxRowVol = 1e-6;
  let pocIdx = 0;
  let totalSum = 0;
  for (let i = 0; i < rowCount; i++) {
    totalSum += totVol[i];
    if (totVol[i] > maxRowVol) {
      maxRowVol = totVol[i];
      pocIdx = i;
    }
  }

  const targetVa = totalSum * vaTargetRatio;
  let vaLo = pocIdx;
  let vaHi = pocIdx;
  let acc = totVol[pocIdx];
  while (acc < targetVa && (vaLo > 0 || vaHi < rowCount - 1)) {
    const loV = vaLo > 0 ? totVol[vaLo - 1] : -1;
    const hiV = vaHi < rowCount - 1 ? totVol[vaHi + 1] : -1;
    if (hiV >= loV && vaHi < rowCount - 1) {
      vaHi += 1;
      acc += totVol[vaHi];
    } else if (vaLo > 0) {
      vaLo -= 1;
      acc += totVol[vaLo];
    } else break;
  }

  return {
    key,
    startTs: grpCandles[0].t,
    endTs: grpCandles[grpCandles.length - 1].t,
    minP,
    maxP,
    binStep,
    rows: rowCount,
    upVol,
    downVol,
    totVol,
    maxRowVol,
    pocIdx,
    vaLo,
    vaHi,
    pocPrice: minP + (pocIdx + 0.5) * binStep,
    vahPrice: minP + (vaHi + 1) * binStep,
    valPrice: minP + vaLo * binStep,
  };
}

/**
 * #4 Key Futures Institutional Levels:
 * - Prior Day High / Low / Close (PDH, PDL, PDC) using 18:00 ET Globex session day boundary
 * - Overnight / Globex High / Low (ONH, ONL: 18:00 ET – 09:30 ET)
 * - Initial Balance High / Low (IBH, IBL: first 60m RTH 09:30 ET – 10:30 ET)
 * - Developing POC / VAH / VAL (dPOC, dVAH, dVAL) for active session (zero lookahead!)
 * - Naked POCs (nPOC) from completed prior daily sessions not yet touched by subsequent candles
 */
export function computeSessionLevels(
  candles: OrderflowCandle[],
  cfg: SessionLevelsCfg,
): { items: SessionLevelItem[]; nakedCount: number; summaryText: string } {
  if (!cfg.enabled || candles.length === 0) {
    return { items: [], nakedCount: 0, summaryText: 'Off' };
  }

  const dayGroups: Array<{ key: string; candles: OrderflowCandle[]; endIndex: number }> = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const k = getFuturesSessionDayKey(c.t);
    const last = dayGroups[dayGroups.length - 1];
    if (!last || last.key !== k) {
      dayGroups.push({ key: k, candles: [c], endIndex: i });
    } else {
      last.candles.push(c);
      last.endIndex = i;
    }
  }

  const items: SessionLevelItem[] = [];
  const curGroup = dayGroups[dayGroups.length - 1];
  const prevGroup = dayGroups.length >= 2 ? dayGroups[dayGroups.length - 2] : null;

  // 1. Prior Day High / Low / Close
  if (cfg.showPriorDay && prevGroup && prevGroup.candles.length > 0) {
    let pdh = -Infinity;
    let pdl = Infinity;
    for (const c of prevGroup.candles) {
      if (c.h > pdh) pdh = c.h;
      if (c.l < pdl) pdl = c.l;
    }
    const pdc = prevGroup.candles[prevGroup.candles.length - 1].c;
    const anchorT = curGroup.candles[0].t;
    items.push(
      { id: `pdh:${prevGroup.key}`, tag: 'PDH', price: pdh, kind: 'PDH', startTs: anchorT, endTs: null, mitigated: false, color: '#38bdf8', dashed: true },
      { id: `pdl:${prevGroup.key}`, tag: 'PDL', price: pdl, kind: 'PDL', startTs: anchorT, endTs: null, mitigated: false, color: '#f43f5e', dashed: true },
      { id: `pdc:${prevGroup.key}`, tag: 'PDC', price: pdc, kind: 'PDC', startTs: anchorT, endTs: null, mitigated: false, color: '#94a3b8', dashed: true },
    );
  }

  // 2. Overnight Globex High / Low (18:00 ET -> 09:30 ET) on current session
  if (cfg.showOvernight && curGroup) {
    let onh = -Infinity;
    let onl = Infinity;
    let onStartTs = 0;
    for (const c of curGroup.candles) {
      const m = getZoneParts(c.t, 'ET').minutesFromMidnight;
      const isOvernight = m >= 18 * 60 || m < 9 * 60 + 30;
      if (isOvernight) {
        if (!onStartTs) onStartTs = c.t;
        if (c.h > onh) onh = c.h;
        if (c.l < onl) onl = c.l;
      }
    }
    if (onStartTs > 0 && Number.isFinite(onh) && Number.isFinite(onl)) {
      items.push(
        { id: `onh:${curGroup.key}`, tag: 'ONH', price: onh, kind: 'ONH', startTs: onStartTs, endTs: null, mitigated: false, color: '#a78bfa', dashed: true },
        { id: `onl:${curGroup.key}`, tag: 'ONL', price: onl, kind: 'ONL', startTs: onStartTs, endTs: null, mitigated: false, color: '#a78bfa', dashed: true },
      );
    }
  }

  // 3. Initial Balance (09:30 – 10:30 ET) on current session
  if (cfg.showInitialBalance && curGroup) {
    let ibh = -Infinity;
    let ibl = Infinity;
    let ibStartTs = 0;
    for (const c of curGroup.candles) {
      const m = getZoneParts(c.t, 'ET').minutesFromMidnight;
      if (m >= 9 * 60 + 30 && m < 10 * 60 + 30) {
        if (!ibStartTs) ibStartTs = c.t;
        if (c.h > ibh) ibh = c.h;
        if (c.l < ibl) ibl = c.l;
      }
    }
    if (ibStartTs > 0 && Number.isFinite(ibh) && Number.isFinite(ibl)) {
      items.push(
        { id: `ibh:${curGroup.key}`, tag: 'IBH', price: ibh, kind: 'IBH', startTs: ibStartTs, endTs: null, mitigated: false, color: '#22c55e', dashed: false },
        { id: `ibl:${curGroup.key}`, tag: 'IBL', price: ibl, kind: 'IBL', startTs: ibStartTs, endTs: null, mitigated: false, color: '#fb7185', dashed: false },
      );
    }
  }

  // 4. Developing Value Area (current session live evolution — strictly up to current active candle)
  if (cfg.showDevelopingVa && curGroup && curGroup.candles.length >= 2) {
    const devProf = buildProfileForGroup(curGroup.key, curGroup.candles, 64, 0.7);
    const dStart = curGroup.candles[0].t;
    items.push(
      { id: `dpoc:${curGroup.key}`, tag: 'dPOC', price: devProf.pocPrice, kind: 'DPOC', startTs: dStart, endTs: null, mitigated: false, color: '#f59e0b', dashed: false },
      { id: `dvah:${curGroup.key}`, tag: 'dVAH', price: devProf.vahPrice, kind: 'DVAH', startTs: dStart, endTs: null, mitigated: false, color: '#0ea5e9', dashed: true },
      { id: `dval:${curGroup.key}`, tag: 'dVAL', price: devProf.valPrice, kind: 'DVAL', startTs: dStart, endTs: null, mitigated: false, color: '#0ea5e9', dashed: true },
    );
  }

  // 5. Naked POCs from prior completed sessions (plus mitigated history when showHistoric is on)
  let nakedCount = 0;
  if (cfg.showNakedPocs && dayGroups.length >= 2) {
    const priorGroups = dayGroups.slice(0, -1).slice(-14);
    for (const pg of priorGroups) {
      if (pg.candles.length < 3) continue;
      const prof = buildProfileForGroup(pg.key, pg.candles, 64, 0.7);
      const pocP = prof.pocPrice;
      const startScanIdx = pg.endIndex + 1;
      let touched = false;
      let touchTs: number | null = null;
      for (let ci = startScanIdx; ci < candles.length; ci++) {
        const fc = candles[ci];
        if (fc.l <= pocP && fc.h >= pocP) {
          touched = true;
          touchTs = fc.t;
          break;
        }
      }
      if (!touched) {
        nakedCount += 1;
        items.push({
          id: `npoc:${pg.key}`,
          tag: `nPOC ${pg.key.slice(5)}`,
          price: pocP,
          kind: 'NPOC',
          startTs: pg.candles[pg.candles.length - 1].t,
          endTs: null,
          mitigated: false,
          color: '#facc15',
          dashed: true,
        });
      } else if (cfg.showHistoric && touchTs !== null) {
        items.push({
          id: `npoc_mit:${pg.key}`,
          tag: `hPOC ${pg.key.slice(5)}`,
          price: pocP,
          kind: 'NPOC',
          startTs: pg.candles[pg.candles.length - 1].t,
          endTs: touchTs,
          mitigated: true,
          color: '#eab308',
          dashed: true,
        });
      }
    }
  }

  // 6. Historic Session Key Levels (prior completed sessions bounded to each session's window)
  if (cfg.showHistoric && dayGroups.length >= 2) {
    const priorGroups = dayGroups.slice(0, -1).slice(-14);
    for (let gi = 0; gi < priorGroups.length; gi++) {
      const pg = priorGroups[gi];
      if (pg.candles.length < 2) continue;
      const pgStartTs = pg.candles[0].t;
      const pgEndTs = pg.candles[pg.candles.length - 1].t;

      if (cfg.showPriorDay && gi >= 1) {
        const prevPg = priorGroups[gi - 1];
        if (prevPg.candles.length > 0) {
          let pdh = -Infinity;
          let pdl = Infinity;
          for (const c of prevPg.candles) {
            if (c.h > pdh) pdh = c.h;
            if (c.l < pdl) pdl = c.l;
          }
          const pdc = prevPg.candles[prevPg.candles.length - 1].c;
          items.push(
            { id: `hist_pdh:${pg.key}`, tag: 'hPDH', price: pdh, kind: 'PDH', startTs: pgStartTs, endTs: pgEndTs, mitigated: true, color: '#38bdf8', dashed: true },
            { id: `hist_pdl:${pg.key}`, tag: 'hPDL', price: pdl, kind: 'PDL', startTs: pgStartTs, endTs: pgEndTs, mitigated: true, color: '#f43f5e', dashed: true },
            { id: `hist_pdc:${pg.key}`, tag: 'hPDC', price: pdc, kind: 'PDC', startTs: pgStartTs, endTs: pgEndTs, mitigated: true, color: '#94a3b8', dashed: true },
          );
        }
      }

      if (cfg.showOvernight) {
        let onh = -Infinity;
        let onl = Infinity;
        let onStartTs = 0;
        for (const c of pg.candles) {
          const m = getZoneParts(c.t, 'ET').minutesFromMidnight;
          if (m >= 18 * 60 || m < 9 * 60 + 30) {
            if (!onStartTs) onStartTs = c.t;
            if (c.h > onh) onh = c.h;
            if (c.l < onl) onl = c.l;
          }
        }
        if (onStartTs > 0 && Number.isFinite(onh) && Number.isFinite(onl)) {
          items.push(
            { id: `hist_onh:${pg.key}`, tag: 'hONH', price: onh, kind: 'ONH', startTs: onStartTs, endTs: pgEndTs, mitigated: true, color: '#a78bfa', dashed: true },
            { id: `hist_onl:${pg.key}`, tag: 'hONL', price: onl, kind: 'ONL', startTs: onStartTs, endTs: pgEndTs, mitigated: true, color: '#a78bfa', dashed: true },
          );
        }
      }

      if (cfg.showInitialBalance) {
        let ibh = -Infinity;
        let ibl = Infinity;
        let ibStartTs = 0;
        for (const c of pg.candles) {
          const m = getZoneParts(c.t, 'ET').minutesFromMidnight;
          if (m >= 9 * 60 + 30 && m < 10 * 60 + 30) {
            if (!ibStartTs) ibStartTs = c.t;
            if (c.h > ibh) ibh = c.h;
            if (c.l < ibl) ibl = c.l;
          }
        }
        if (ibStartTs > 0 && Number.isFinite(ibh) && Number.isFinite(ibl)) {
          items.push(
            { id: `hist_ibh:${pg.key}`, tag: 'hIBH', price: ibh, kind: 'IBH', startTs: ibStartTs, endTs: pgEndTs, mitigated: true, color: '#22c55e', dashed: false },
            { id: `hist_ibl:${pg.key}`, tag: 'hIBL', price: ibl, kind: 'IBL', startTs: ibStartTs, endTs: pgEndTs, mitigated: true, color: '#fb7185', dashed: false },
          );
        }
      }

      if (cfg.showDevelopingVa && pg.candles.length >= 3) {
        const histProf = buildProfileForGroup(pg.key, pg.candles, 64, 0.7);
        items.push(
          { id: `hist_dpoc:${pg.key}`, tag: `POC ${pg.key.slice(5)}`, price: histProf.pocPrice, kind: 'DPOC', startTs: pgStartTs, endTs: pgEndTs, mitigated: true, color: '#f59e0b', dashed: false },
          { id: `hist_dvah:${pg.key}`, tag: 'hVAH', price: histProf.vahPrice, kind: 'DVAH', startTs: pgStartTs, endTs: pgEndTs, mitigated: true, color: '#0ea5e9', dashed: true },
          { id: `hist_dval:${pg.key}`, tag: 'hVAL', price: histProf.valPrice, kind: 'DVAL', startTs: pgStartTs, endTs: pgEndTs, mitigated: true, color: '#0ea5e9', dashed: true },
        );
      }
    }
  }

  const dpocItem = items.find((i) => i.kind === 'DPOC');
  const summaryParts: string[] = [];
  if (dpocItem) summaryParts.push(`dPOC ${fmtAxisPrice(dpocItem.price)}`);
  if (nakedCount > 0) summaryParts.push(`${nakedCount} nPOC`);
  return {
    items,
    nakedCount,
    summaryText: summaryParts.length > 0 ? summaryParts.join(' · ') : `${items.length} lvls`,
  };
}

// #12 Delta Flip / Zero-Cross Signal Detector
export interface DeltaFlipSignalOut {
  index: number;
  ts: number;
  price: number;
  side: 'BULL_FLIP' | 'BEAR_FLIP';
  deltaChange: number;
}

export function computeDeltaFlipSignals(
  candles: OrderflowCandle[],
  cfg: DeltaFlipCfg,
): DeltaFlipSignalOut[] {
  if (!cfg.enabled || candles.length < 3) return [];
  const signals: DeltaFlipSignalOut[] = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1];
    const cur = candles[i];
    const divP = getUnitDivisor(prev);
    const divC = getUnitDivisor(cur);
    const dPrev = prev.delta / divP;
    const dCur = cur.delta / divC;
    const magChange = Math.abs(dCur - dPrev);
    if (magChange < Math.max(1, cfg.minDeltaMag)) continue;
    if (dPrev < 0 && dCur > 0 && cur.c >= cur.o) {
      signals.push({
        index: i,
        ts: cur.t,
        price: cur.l,
        side: 'BULL_FLIP',
        deltaChange: magChange,
      });
    } else if (dPrev > 0 && dCur < 0 && cur.c <= cur.o) {
      signals.push({
        index: i,
        ts: cur.t,
        price: cur.h,
        side: 'BEAR_FLIP',
        deltaChange: magChange,
      });
    }
  }
  return signals;
}

// #52 Auto Swing High / Swing Low Anchored VWAPs
export interface AutoSwingAvwapLine {
  kind: 'HIGH' | 'LOW';
  anchorTs: number;
  anchorPrice: number;
  color: string;
  points: { ts: number; vwap: number }[];
}

export function computeAutoSwingAvwaps(
  candles: OrderflowCandle[],
  cfg: VwapIndicatorCfg,
): AutoSwingAvwapLine[] {
  if (!cfg.enabled || (!cfg.autoSwingHigh && !cfg.autoSwingLow) || candles.length < 12) return [];
  const lookback = Math.max(4, Math.min(40, Math.round(cfg.swingLookback || 12)));
  const out: AutoSwingAvwapLine[] = [];

  const traceAvwap = (startIdx: number, kind: 'HIGH' | 'LOW', color: string) => {
    let cumV = 0;
    let cumPV = 0;
    const pts: { ts: number; vwap: number }[] = [];
    for (let i = startIdx; i < candles.length; i++) {
      const c = candles[i];
      const src =
        cfg.source === 'close'
          ? c.c
          : cfg.source === 'hl2'
            ? (c.h + c.l) * 0.5
            : cfg.source === 'ohlc4'
              ? (c.o + c.h + c.l + c.c) * 0.25
              : (c.h + c.l + c.c) / 3;
      const vol = Math.max(c.v, 1);
      cumV += vol;
      cumPV += src * vol;
      pts.push({ ts: c.t, vwap: cumPV / cumV });
    }
    if (pts.length >= 2) {
      out.push({
        kind,
        anchorTs: candles[startIdx].t,
        anchorPrice: kind === 'HIGH' ? candles[startIdx].h : candles[startIdx].l,
        color,
        points: pts,
      });
    }
  };

  if (cfg.autoSwingHigh) {
    let bestHighIdx = Math.max(0, candles.length - 120);
    for (let i = Math.max(lookback, candles.length - 240); i < candles.length - 2; i++) {
      const h = candles[i].h;
      let isPivot = true;
      for (let k = Math.max(0, i - lookback); k <= Math.min(candles.length - 1, i + Math.min(lookback, 4)); k++) {
        if (candles[k].h > h) {
          isPivot = false;
          break;
        }
      }
      if (isPivot) bestHighIdx = i;
    }
    traceAvwap(bestHighIdx, 'HIGH', '#f43f5e');
  }

  if (cfg.autoSwingLow) {
    let bestLowIdx = Math.max(0, candles.length - 120);
    for (let i = Math.max(lookback, candles.length - 240); i < candles.length - 2; i++) {
      const l = candles[i].l;
      let isPivot = true;
      for (let k = Math.max(0, i - lookback); k <= Math.min(candles.length - 1, i + Math.min(lookback, 4)); k++) {
        if (candles[k].l < l) {
          isPivot = false;
          break;
        }
      }
      if (isPivot) bestLowIdx = i;
    }
    traceAvwap(bestLowIdx, 'LOW', '#10b981');
  }

  return out;
}

// #47 Developing Value Area Curve (live intraday POC/VAH/VAL path inside VP)
export interface DevelopingVaPoint {
  ts: number;
  dpoc: number;
  dvah: number;
  dval: number;
}

export function computeDevelopingVaCurves(
  candles: OrderflowCandle[],
  vaPct = 70,
): DevelopingVaPoint[] {
  if (candles.length < 4) return [];
  const curKey = getFuturesSessionDayKey(candles[candles.length - 1].t);
  let startIdx = candles.length - 1;
  while (startIdx > 0 && getFuturesSessionDayKey(candles[startIdx - 1].t) === curKey) {
    startIdx--;
  }
  const sessCandles = candles.slice(startIdx);
  if (sessCandles.length < 2) return [];

  let minP = Infinity;
  let maxP = -Infinity;
  for (const c of sessCandles) {
    if (c.l < minP) minP = c.l;
    if (c.h > maxP) maxP = c.h;
  }
  const rows = 48;
  const binStep = Math.max((maxP - minP) / rows, 1e-6);
  const totVol = new Float64Array(rows);
  let sumVol = 0;
  const targetRatio = Math.max(0.5, Math.min(0.95, vaPct / 100));
  const out: DevelopingVaPoint[] = [];

  for (let i = 0; i < sessCandles.length; i++) {
    const c = sessCandles[i];
    const div = getUnitDivisor(c);
    const lo = Math.max(0, Math.floor((c.l - minP) / binStep));
    const hi = Math.min(rows - 1, Math.floor((c.h - minP) / binStep));
    const perRow = Math.max(c.v / div, 1) / Math.max(1, hi - lo + 1);
    for (let bi = lo; bi <= hi; bi++) {
      totVol[bi] += perRow;
      sumVol += perRow;
    }
    let pocIdx = 0;
    for (let ri = 1; ri < rows; ri++) {
      if (totVol[ri] > totVol[pocIdx]) pocIdx = ri;
    }
    const targetVa = sumVol * targetRatio;
    let vaLo = pocIdx;
    let vaHi = pocIdx;
    let acc = totVol[pocIdx];
    while (acc < targetVa && (vaLo > 0 || vaHi < rows - 1)) {
      const loV = vaLo > 0 ? totVol[vaLo - 1] : -1;
      const hiV = vaHi < rows - 1 ? totVol[vaHi + 1] : -1;
      if (hiV >= loV && vaHi < rows - 1) {
        vaHi++;
        acc += totVol[vaHi];
      } else if (vaLo > 0) {
        vaLo--;
        acc += totVol[vaLo];
      } else break;
    }
    out.push({
      ts: c.t,
      dpoc: minP + (pocIdx + 0.5) * binStep,
      dvah: minP + (vaHi + 1) * binStep,
      dval: minP + vaLo * binStep,
    });
  }
  return out;
}

// #46 Composite Multi-Day Volume Profile
export function computeCompositeMultiDayVp(
  candles: OrderflowCandle[],
  cfg: CompositeVpCfg,
): AnchoredVpSessionOut | null {
  if (!cfg.enabled || candles.length === 0) return null;
  const lookbackDays = Math.max(2, Math.min(30, Math.round(cfg.lookbackDays || 5)));
  const dayKeys: string[] = [];
  const seenDays = new Set<string>();
  for (let i = candles.length - 1; i >= 0; i--) {
    const k = getFuturesSessionDayKey(candles[i].t);
    if (!seenDays.has(k)) {
      seenDays.add(k);
      dayKeys.push(k);
      if (dayKeys.length >= lookbackDays) break;
    }
  }
  const keepSet = new Set(dayKeys);
  const subset = candles.filter((c) => keepSet.has(getFuturesSessionDayKey(c.t)));
  if (!subset.length) return null;
  return buildProfileForGroup(
    `COMP_${dayKeys.length}D`,
    subset,
    72,
    Math.max(0.5, Math.min(0.95, (cfg.vaPct || 70) / 100)),
  );
}

// #48 Poor High / Poor Low Detector (flat extremes / unauctioned double tops & bottoms)
export interface PoorExtremeZoneOut {
  kind: 'POOR_HIGH' | 'POOR_LOW';
  price: number;
  startTs: number;
  endTs: number | null;
  mitigated: boolean;
  touches: number;
}

export function computePoorHighLowZones(
  candles: OrderflowCandle[],
  cfg: PoorHighLowCfg,
  tickStep: number,
): PoorExtremeZoneOut[] {
  if (!cfg.enabled || candles.length < 8) return [];
  const tol = Math.max(tickStep * Math.max(1, cfg.toleranceTicks), (candles[candles.length - 1]?.c || 100) * 0.00012);
  const lookStart = Math.max(0, candles.length - 260);
  const out: PoorExtremeZoneOut[] = [];

  for (let i = lookStart + 1; i < candles.length - 1; i++) {
    const a = candles[i - 1];
    const b = candles[i];
    // Flat matching highs with minimal upper wick
    if (Math.abs(a.h - b.h) <= tol) {
      const highP = Math.max(a.h, b.h);
      const upperWickB = highP - Math.max(b.o, b.c);
      if (upperWickB <= tol * 1.6) {
        let mitTs: number | null = null;
        for (let k = i + 1; k < candles.length; k++) {
          if (candles[k].h > highP + tol * 0.5) {
            mitTs = candles[k].t;
            break;
          }
        }
        if (!(cfg.hideMitigated && mitTs !== null)) {
          if (!out.some((x) => x.kind === 'POOR_HIGH' && Math.abs(x.price - highP) <= tol * 2)) {
            out.push({ kind: 'POOR_HIGH', price: highP, startTs: a.t, endTs: mitTs, mitigated: mitTs !== null, touches: 2 });
          }
        }
      }
    }
    // Flat matching lows with minimal lower wick
    if (Math.abs(a.l - b.l) <= tol) {
      const lowP = Math.min(a.l, b.l);
      const lowerWickB = Math.min(b.o, b.c) - lowP;
      if (lowerWickB <= tol * 1.6) {
        let mitTs: number | null = null;
        for (let k = i + 1; k < candles.length; k++) {
          if (candles[k].l < lowP - tol * 0.5) {
            mitTs = candles[k].t;
            break;
          }
        }
        if (!(cfg.hideMitigated && mitTs !== null)) {
          if (!out.some((x) => x.kind === 'POOR_LOW' && Math.abs(x.price - lowP) <= tol * 2)) {
            out.push({ kind: 'POOR_LOW', price: lowP, startTs: a.t, endTs: mitTs, mitigated: mitTs !== null, touches: 2 });
          }
        }
      }
    }
  }
  return out.slice(-16);
}

// #51 Opening Range Breakout (ORB) Boxes (09:30 ET + durationMins)
export interface OrbBoxOut {
  dayKey: string;
  startTs: number;
  orbEndTs: number;
  sessionEndTs: number;
  high: number;
  low: number;
  mid: number;
  range: number;
}

export function computeOrbBoxes(candles: OrderflowCandle[], cfg: OrbCfg): OrbBoxOut[] {
  if (!cfg.enabled || candles.length < 2) return [];
  const dur = Math.max(5, Math.min(60, cfg.durationMins || 15));
  const byDay = new Map<string, OrderflowCandle[]>();
  for (const c of candles) {
    const k = getFuturesSessionDayKey(c.t);
    const list = byDay.get(k);
    if (list) list.push(c);
    else byDay.set(k, [c]);
  }
  const dayList = Array.from(byDay.entries());
  const targetDays = cfg.showHistoric ? dayList.slice(-8) : dayList.slice(-1);
  const boxes: OrbBoxOut[] = [];
  for (const [dayKey, list] of targetDays) {
    const orbBars: OrderflowCandle[] = [];
    for (const c of list) {
      const m = getZoneParts(c.t, 'ET').minutesFromMidnight;
      if (m >= 9 * 60 + 30 && m < 9 * 60 + 30 + dur) {
        orbBars.push(c);
      }
    }
    if (!orbBars.length) continue;
    let hi = -Infinity;
    let lo = Infinity;
    for (const b of orbBars) {
      if (b.h > hi) hi = b.h;
      if (b.l < lo) lo = b.l;
    }
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) continue;
    boxes.push({
      dayKey,
      startTs: orbBars[0].t,
      orbEndTs: orbBars[orbBars.length - 1].T || orbBars[orbBars.length - 1].t,
      sessionEndTs: list[list.length - 1].T || list[list.length - 1].t,
      high: hi,
      low: lo,
      mid: 0.5 * (hi + lo),
      range: Math.max(hi - lo, 0),
    });
  }
  return boxes;
}

// #49 Simple Market Profile (TPO Letters / Blocks per session, clean and minimal)
export interface SimpleTpoSessionOut {
  key: string;
  startTs: number;
  endTs: number;
  minP: number;
  binStep: number;
  rows: number;
  bins: string[][];
  maxCount: number;
  pocIdx: number;
  vaLo: number;
  vaHi: number;
  pocPrice: number;
  vahPrice: number;
  valPrice: number;
}

export function computeSimpleTpoProfile(
  candles: OrderflowCandle[],
  cfg: SimpleTpoCfg,
): SimpleTpoSessionOut[] {
  if (!cfg.enabled || candles.length === 0) return [];
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const groups: Array<{ key: string; candles: OrderflowCandle[] }> = [];
  for (const c of candles) {
    const k = cfg.anchor === 'daily' ? getFuturesSessionDayKey(c.t) : getIndicatorAnchorKey(c.t, 'session');
    const last = groups[groups.length - 1];
    if (!last || last.key !== k) groups.push({ key: k, candles: [c] });
    else last.candles.push(c);
  }
  const recentGroups = groups.slice(-4);
  const blockMs = Math.max(5, cfg.blockMinutes || 30) * 60_000;
  const sessions: SimpleTpoSessionOut[] = [];

  for (const g of recentGroups) {
    if (g.candles.length < 2) continue;
    let minP = Infinity;
    let maxP = -Infinity;
    for (const c of g.candles) {
      if (c.l < minP) minP = c.l;
      if (c.h > maxP) maxP = c.h;
    }
    const rows = 34;
    const binStep = Math.max((maxP - minP) / rows, 1e-6);
    const bins: string[][] = Array.from({ length: rows }, () => []);
    const t0 = g.candles[0].t;

    const bucketExtremes = new Map<number, { lo: number; hi: number }>();
    for (const c of g.candles) {
      const bIdx = Math.floor((c.t - t0) / blockMs);
      const prev = bucketExtremes.get(bIdx);
      if (!prev) bucketExtremes.set(bIdx, { lo: c.l, hi: c.h });
      else {
        if (c.l < prev.lo) prev.lo = c.l;
        if (c.h > prev.hi) prev.hi = c.h;
      }
    }
    const sortedBuckets = Array.from(bucketExtremes.entries()).sort((a, b) => a[0] - b[0]);
    sortedBuckets.forEach(([, ext], idx) => {
      const ch = LETTERS[idx % LETTERS.length];
      const loI = Math.max(0, Math.floor((ext.lo - minP) / binStep));
      const hiI = Math.min(rows - 1, Math.floor((ext.hi - minP) / binStep));
      for (let ri = loI; ri <= hiI; ri++) {
        if (bins[ri].length < 18) bins[ri].push(ch);
      }
    });

    let pocIdx = 0;
    let maxCount = 0;
    let totalCount = 0;
    for (let ri = 0; ri < rows; ri++) {
      const len = bins[ri].length;
      totalCount += len;
      if (len > maxCount) {
        maxCount = len;
        pocIdx = ri;
      }
    }
    const targetVa = totalCount * 0.7;
    let vaLo = pocIdx;
    let vaHi = pocIdx;
    let acc = bins[pocIdx].length;
    while (acc < targetVa && (vaLo > 0 || vaHi < rows - 1)) {
      const loC = vaLo > 0 ? bins[vaLo - 1].length : -1;
      const hiC = vaHi < rows - 1 ? bins[vaHi + 1].length : -1;
      if (hiC >= loC && vaHi < rows - 1) {
        vaHi++;
        acc += bins[vaHi].length;
      } else if (vaLo > 0) {
        vaLo--;
        acc += bins[vaLo].length;
      } else break;
    }

    sessions.push({
      key: g.key,
      startTs: g.candles[0].t,
      endTs: g.candles[g.candles.length - 1].T || g.candles[g.candles.length - 1].t,
      minP,
      binStep,
      rows,
      bins,
      maxCount: Math.max(1, maxCount),
      pocIdx,
      vaLo,
      vaHi,
      pocPrice: minP + (pocIdx + 0.5) * binStep,
      vahPrice: minP + (vaHi + 1) * binStep,
      valPrice: minP + vaLo * binStep,
    });
  }
  return sessions;
}

