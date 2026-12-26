import type { GexZoneFrame, OrderflowCandle, OrderflowTimeframe } from './quantMath';
import type { DepthHistoryFrame } from '../components/chart/chartTypes';

const DB_NAME = 'deepgex_superchart_v5';
const STORE_NAME = 'candle_series';
const DEPTH_STORE_NAME = 'depth_frames_compressed';
const GEX_FRAMES_STORE_NAME = 'gex_zone_frames';
const DB_VERSION = 6;
const MAX_IDB_CANDLES = 8000;
const MAX_COMPRESSED_DEPTH_FRAMES = 3600;
const MAX_IDB_GEX_FRAMES = 6000;

const TF_SNAP_MS: Record<OrderflowTimeframe, number> = {
  '1s': 1_000,
  '5s': 5_000,
  '15s': 15_000,
  '30s': 30_000,
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
  '1w': 7 * 86_400_000,
  '1M': 30 * 86_400_000,
};

interface StoredSeriesRecord {
  key: string;
  updatedAt: number;
  candles: OrderflowCandle[];
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (evt) => {
        const db = req.result;
        if ((evt.oldVersion || 0) < 6 && db.objectStoreNames.contains(STORE_NAME)) {
          db.deleteObjectStore(STORE_NAME);
        }
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(DEPTH_STORE_NAME)) {
          db.createObjectStore(DEPTH_STORE_NAME, { keyPath: 'symbol' });
        }
        if (!db.objectStoreNames.contains(GEX_FRAMES_STORE_NAME)) {
          db.createObjectStore(GEX_FRAMES_STORE_NAME, { keyPath: 'symbol' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function makeKey(symbol: string, tf: OrderflowTimeframe): string {
  return `${symbol}__${tf}`;
}

export async function loadOrderflowCandlesFromIdb(
  symbol: string,
  tf: OrderflowTimeframe,
): Promise<OrderflowCandle[]> {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(makeKey(symbol, tf));
      req.onsuccess = () => {
        const rec = req.result as StoredSeriesRecord | undefined;
        resolve(Array.isArray(rec?.candles) ? rec!.candles : []);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export function mergeCandleSeries(
  existing: OrderflowCandle[],
  incoming: OrderflowCandle[],
  maxBars = MAX_IDB_CANDLES,
  timeframe?: OrderflowTimeframe,
  replaceCoveredRange = false,
): OrderflowCandle[] {
  const stepMs = timeframe ? TF_SNAP_MS[timeframe] : 0;
  const snapRange = (t: number): { t: number; T: number } => {
    if (!stepMs) return { t, T: t + 59_999 };
    if (timeframe === '1d') {
      const iso = new Date(t).toISOString().slice(0, 10);
      const st = Date.parse(`${iso}T00:00:00Z`);
      return { t: st, T: st + 86_399_999 };
    }
    if (timeframe === '1w') {
      const d = new Date(t);
      const dayShift = (d.getUTCDay() + 6) % 7;
      const st = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dayShift);
      return { t: st, T: st + 7 * 86_400_000 - 1 };
    }
    if (timeframe === '1M') {
      const d = new Date(t);
      const st = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      const nextM = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      return { t: st, T: nextM - 1 };
    }
    const st = Math.floor(t / stepMs) * stepMs;
    return { t: st, T: st + stepMs - 1 };
  };
  let minIncomingT = Number.POSITIVE_INFINITY;
  let maxIncomingT = Number.NEGATIVE_INFINITY;
  if (replaceCoveredRange && incoming.length > 0) {
    for (const c of incoming) {
      if (c && typeof c.t === 'number') {
        const { t: st } = snapRange(c.t);
        if (st < minIncomingT) minIncomingT = st;
        if (st > maxIncomingT) maxIncomingT = st;
      }
    }
  }
  const map = new Map<number, OrderflowCandle>();
  const exactInRange = new Map<number, OrderflowCandle>();
  for (const c of existing) {
    if (c && typeof c.t === 'number') {
      const { t: st, T: eT } = snapRange(c.t);
      const normC = st === c.t ? c : { ...c, t: st, T: eT };
      if (replaceCoveredRange && st >= minIncomingT && st <= maxIncomingT) {
        if (normC.isExactFootprint && normC.levels.length > 0) {
          exactInRange.set(st, normC);
        }
        continue;
      }
      const prev = map.get(st);
      if (!prev || c.v >= prev.v) {
        map.set(st, normC);
      }
    }
  }
  const latestExistingT = existing.length ? snapRange(existing[existing.length - 1].t).t : 0;
  for (const c of incoming) {
    if (!c || typeof c.t !== 'number') continue;
    const { t: st, T: eT } = snapRange(c.t);
    const norm = st === c.t ? c : { ...c, t: st, T: eT };
    const prev = map.get(st) ?? exactInRange.get(st);
    const isClosedOlderBar = prev && st < latestExistingT;
    const isActiveLiveTail =
      Boolean(prev) &&
      st === latestExistingT &&
      norm.t === prev!.t &&
      norm.T >= Date.now() - 15_000 &&
      Math.abs(norm.c - prev!.c) / Math.max(prev!.c, 1) < 0.015;
    if (
      prev &&
      prev.isExactFootprint &&
      !norm.isExactFootprint &&
      prev.levels.length > 0 &&
      Math.abs(prev.o - norm.o) <= 1e-6 &&
      Math.abs(prev.c - norm.c) <= 1e-6 &&
      Math.abs(prev.h - norm.h) <= 1e-6 &&
      Math.abs(prev.l - norm.l) <= 1e-6
    ) {
      map.set(st, {
        ...norm,
        v: Math.max(norm.v, prev.v),
        delta: prev.delta,
        pocPrice: prev.pocPrice,
        absorptionCount: prev.absorptionCount,
        isExactFootprint: true,
        levels: prev.levels,
      });
    } else if (isActiveLiveTail && prev) {
      const trustIncomingFootprint =
        norm.levels.length > 0 &&
        (norm.levels.length >= prev.levels.length ||
          (norm.isExactFootprint && !prev.isExactFootprint) ||
          norm.v >= prev.v * 0.99);
      const usePrevLevels = !trustIncomingFootprint && prev.levels.length > 0;
      const mergedV =
        trustIncomingFootprint && norm.isExactFootprint && !prev.isExactFootprint
          ? norm.v
          : Math.max(norm.v, prev.v);
      map.set(st, {
        ...norm,
        h: Math.max(norm.h, prev.h),
        l: Math.min(norm.l, prev.l),
        v: mergedV,
        n: Math.max(norm.n || 0, prev.n || 0),
        delta: trustIncomingFootprint ? norm.delta : prev.delta,
        bidVol: trustIncomingFootprint ? norm.bidVol : prev.bidVol,
        askVol: trustIncomingFootprint ? norm.askVol : prev.askVol,
        pocPrice: usePrevLevels ? prev.pocPrice : norm.pocPrice,
        isExactFootprint: norm.isExactFootprint || prev.isExactFootprint,
        levels: usePrevLevels ? prev.levels : norm.levels,
      });
    } else if (
      isClosedOlderBar &&
      prev.o === norm.o &&
      prev.h === norm.h &&
      prev.l === norm.l &&
      prev.c === norm.c &&
      prev.v === norm.v &&
      prev.levels.length === norm.levels.length &&
      (prev.isExactFootprint || !norm.isExactFootprint)
    ) {
      continue;
    } else {
      map.set(st, norm);
    }
  }
  const out = Array.from(map.values())
    .sort((a, b) => a.t - b.t)
    .slice(-maxBars);
  return out;
}

export interface CandleIntegrityReport {
  hasGap: boolean;
  gapCount: number;
  missingFootprintCount: number;
  zeroVolCount: number;
  isTailStale: boolean;
  earliestGapEndTs: number | null;
  needsTailRefresh: boolean;
  needsRangeResync: boolean;
}

function isExpectedFuturesBreak(prevTs: number, curTs: number, isCrypto: boolean): boolean {
  if (isCrypto) return false;
  const gapMs = curTs - prevTs;
  // Normal CME daily maintenance halt (17:00-18:00 ET, ~1h) or weekend close (~49h)
  if (gapMs >= 50 * 60_000 && gapMs <= 90 * 60_000) {
    try {
      const hr = Number(
        new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York',
          hour: 'numeric',
          hour12: false,
        }).format(new Date(prevTs + 10 * 60_000)),
      ) % 24;
      if (hr === 16 || hr === 17) return true;
    } catch {
      return false;
    }
  }
  if (gapMs >= 44 * 3_600_000 && gapMs <= 76 * 3_600_000) return true;
  return false;
}

/**
 * Continuously inspects recent candles for timestamp gaps (skipped candles),
 * zero-volume placeholders, missing footprints, or a stale live tail bar.
 */
export function detectCandleIntegrityIssues(
  candles: OrderflowCandle[],
  timeframe: OrderflowTimeframe,
  symbol: string,
  marketOpen: boolean,
  nowMs = Date.now(),
  lookbackBars = 120,
): CandleIntegrityReport {
  const stepMs = TF_SNAP_MS[timeframe] || 60_000;
  const empty: CandleIntegrityReport = {
    hasGap: false,
    gapCount: 0,
    missingFootprintCount: 0,
    zeroVolCount: 0,
    isTailStale: false,
    earliestGapEndTs: null,
    needsTailRefresh: false,
    needsRangeResync: false,
  };
  if (!candles.length) {
    return { ...empty, isTailStale: marketOpen, needsTailRefresh: marketOpen, needsRangeResync: marketOpen };
  }
  const uSym = String(symbol || '').toUpperCase();
  const isCrypto = uSym === 'BTC' || uSym === 'ETH' || uSym === 'SOL';
  const isLongCal = timeframe === '1d' || timeframe === '1w' || timeframe === '1M';
  const startIdx = Math.max(0, candles.length - lookbackBars);
  let gapCount = 0;
  let missingFootprintCount = 0;
  let zeroVolCount = 0;
  let earliestGapEndTs: number | null = null;
  let hasAnyFootprint = false;
  let hasAnyVolume = false;

  for (let i = startIdx; i < candles.length; i++) {
    const c = candles[i];
    if (c.levels && c.levels.length > 0) hasAnyFootprint = true;
    if ((c.v || 0) > 0) hasAnyVolume = true;
  }

  for (let i = startIdx; i < candles.length; i++) {
    const c = candles[i];
    if (i > startIdx && !isLongCal) {
      const prev = candles[i - 1];
      const dt = c.t - prev.t;
      if (dt > stepMs * 1.45 && !isExpectedFuturesBreak(prev.t, c.t, isCrypto)) {
        gapCount += 1;
        if (earliestGapEndTs === null) earliestGapEndTs = c.t;
      }
    }
    const isTail = i === candles.length - 1;
    if (!isTail && hasAnyVolume && (c.v || 0) <= 0) {
      zeroVolCount += 1;
      if (earliestGapEndTs === null) earliestGapEndTs = c.T || c.t + stepMs;
    }
    if (!isTail && hasAnyFootprint && (!Array.isArray(c.levels) || c.levels.length === 0)) {
      missingFootprintCount += 1;
      if (earliestGapEndTs === null) earliestGapEndTs = c.T || c.t + stepMs;
    }
  }

  const tail = candles[candles.length - 1];
  const tailEnd = tail.T || tail.t + stepMs;
  const staleGraceMs = isLongCal ? 6 * 3_600_000 : Math.max(stepMs * 1.25, 12_000);
  const isTailStale = marketOpen && nowMs - tailEnd > staleGraceMs;

  return {
    hasGap: gapCount > 0,
    gapCount,
    missingFootprintCount,
    zeroVolCount,
    isTailStale,
    earliestGapEndTs,
    needsTailRefresh: isTailStale || gapCount > 0 || zeroVolCount > 0,
    needsRangeResync: gapCount > 0 || missingFootprintCount > 0 || zeroVolCount > 0,
  };
}


export async function saveOrderflowCandlesToIdb(
  symbol: string,
  tf: OrderflowTimeframe,
  incoming: OrderflowCandle[],
  replaceCoveredRange = false,
  maxKeepTs?: number,
): Promise<OrderflowCandle[]> {
  const existing = await loadOrderflowCandlesFromIdb(symbol, tf);
  const prunedExisting =
    typeof maxKeepTs === 'number' && Number.isFinite(maxKeepTs)
      ? existing.filter((c) => c.t <= maxKeepTs)
      : existing;
  const merged = mergeCandleSeries(prunedExisting, incoming, MAX_IDB_CANDLES, tf, replaceCoveredRange);
  const db = await openDb();
  if (!db) return merged;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record: StoredSeriesRecord = {
        key: makeKey(symbol, tf),
        updatedAt: Date.now(),
        candles: merged,
      };
      store.put(record);
      tx.oncomplete = () => resolve(merged);
      tx.onerror = () => resolve(merged);
    } catch {
      resolve(merged);
    }
  });
}

export interface IdbSeriesSummary {
  key: string;
  symbol: string;
  timeframe: string;
  barCount: number;
  updatedAt: number;
  estBytes: number;
}

export async function listIdbSeriesSummary(): Promise<IdbSeriesSummary[]> {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as StoredSeriesRecord[]) : [];
        const summaries: IdbSeriesSummary[] = rows.map((rec) => {
          const [sym, tf] = String(rec.key || '').split('__');
          const barCount = Array.isArray(rec.candles) ? rec.candles.length : 0;
          const levelCount = Array.isArray(rec.candles)
            ? rec.candles.reduce((acc, c) => acc + (Array.isArray(c.levels) ? c.levels.length : 0), 0)
            : 0;
          return {
            key: rec.key,
            symbol: sym || rec.key,
            timeframe: tf || '—',
            barCount,
            updatedAt: rec.updatedAt || 0,
            estBytes: barCount * 220 + levelCount * 96,
          };
        });
        summaries.sort((a, b) => b.estBytes - a.estBytes);
        resolve(summaries);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function deleteOrderflowSeriesFromIdb(key: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearAllOrderflowIdb(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const storeNames = [STORE_NAME];
      if (db.objectStoreNames.contains(DEPTH_STORE_NAME)) {
        storeNames.push(DEPTH_STORE_NAME);
      }
      if (db.objectStoreNames.contains(GEX_FRAMES_STORE_NAME)) {
        storeNames.push(GEX_FRAMES_STORE_NAME);
      }
      const tx = db.transaction(storeNames, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      if (storeNames.includes(DEPTH_STORE_NAME)) {
        tx.objectStore(DEPTH_STORE_NAME).clear();
      }
      if (storeNames.includes(GEX_FRAMES_STORE_NAME)) {
        tx.objectStore(GEX_FRAMES_STORE_NAME).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// #32 Historical Depth Replay Density Compression
// Packs DepthHistoryFrame[] using delta-encoded timestamps and flat scaled-int [price*100, size*100] arrays
type PackedDepthTuple = [number, number, number[], number[]];
interface StoredCompressedDepthRecord {
  symbol: string;
  baseTs: number;
  updatedAt: number;
  frames: PackedDepthTuple[];
}

function packDepthFrames(frames: DepthHistoryFrame[]): { baseTs: number; packed: PackedDepthTuple[] } {
  if (!frames.length) return { baseTs: 0, packed: [] };
  const sorted = [...frames]
    .filter((f) => f && Number.isFinite(f.t))
    .sort((a, b) => a.t - b.t)
    .slice(-MAX_COMPRESSED_DEPTH_FRAMES);
  if (!sorted.length) return { baseTs: 0, packed: [] };
  const baseTs = sorted[0].t;
  let prevTs = baseTs;
  const packed: PackedDepthTuple[] = sorted.map((f) => {
    const dt = Math.max(0, Math.round(f.t - prevTs));
    prevTs = f.t;
    const midInt = Math.round((f.mid || 0) * 100);
    const bidsFlat: number[] = [];
    for (let i = 0; i < (f.bids?.length || 0); i++) {
      bidsFlat.push(Math.round(f.bids[i].price * 100), Math.round(f.bids[i].size * 100));
    }
    const asksFlat: number[] = [];
    for (let i = 0; i < (f.asks?.length || 0); i++) {
      asksFlat.push(Math.round(f.asks[i].price * 100), Math.round(f.asks[i].size * 100));
    }
    return [dt, midInt, bidsFlat, asksFlat];
  });
  return { baseTs, packed };
}

function unpackDepthFrames(rec: StoredCompressedDepthRecord | undefined): DepthHistoryFrame[] {
  if (!rec || !Array.isArray(rec.frames) || !rec.frames.length) return [];
  let curTs = rec.baseTs || 0;
  const out: DepthHistoryFrame[] = new Array(rec.frames.length);
  for (let i = 0; i < rec.frames.length; i++) {
    const [dt, midInt, bidsFlat, asksFlat] = rec.frames[i];
    curTs += dt;
    const bids: { price: number; size: number }[] = [];
    for (let j = 0; j + 1 < bidsFlat.length; j += 2) {
      bids.push({ price: bidsFlat[j] / 100, size: bidsFlat[j + 1] / 100 });
    }
    const asks: { price: number; size: number }[] = [];
    for (let j = 0; j + 1 < asksFlat.length; j += 2) {
      asks.push({ price: asksFlat[j] / 100, size: asksFlat[j + 1] / 100 });
    }
    out[i] = { t: curTs, mid: midInt / 100, bids, asks };
  }
  return out;
}

export async function loadCompressedDepthFrames(symbol: string): Promise<DepthHistoryFrame[]> {
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(DEPTH_STORE_NAME)) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DEPTH_STORE_NAME, 'readonly');
      const store = tx.objectStore(DEPTH_STORE_NAME);
      const req = store.get(symbol);
      req.onsuccess = () => resolve(unpackDepthFrames(req.result as StoredCompressedDepthRecord | undefined));
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function saveCompressedDepthFrames(
  symbol: string,
  incoming: DepthHistoryFrame[],
): Promise<DepthHistoryFrame[]> {
  const existing = await loadCompressedDepthFrames(symbol);
  const byTs = new Map<number, DepthHistoryFrame>();
  for (const f of existing) {
    if (f && Number.isFinite(f.t)) byTs.set(f.t, f);
  }
  for (const f of incoming) {
    if (f && Number.isFinite(f.t)) byTs.set(f.t, f);
  }
  const merged = Array.from(byTs.values())
    .sort((a, b) => a.t - b.t)
    .slice(-MAX_COMPRESSED_DEPTH_FRAMES);
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(DEPTH_STORE_NAME)) return merged;
  const { baseTs, packed } = packDepthFrames(merged);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(DEPTH_STORE_NAME, 'readwrite');
      const store = tx.objectStore(DEPTH_STORE_NAME);
      const record: StoredCompressedDepthRecord = {
        symbol,
        baseTs,
        updatedAt: Date.now(),
        frames: packed,
      };
      store.put(record);
      tx.oncomplete = () => resolve(merged);
      tx.onerror = () => resolve(merged);
    } catch {
      resolve(merged);
    }
  });
}

export interface LocalStorageCacheItem {
  key: string;
  label: string;
  category: 'Papertrade' | 'Backtesting' | 'Drawings' | 'Workspaces' | 'Alerts';
  estBytes: number;
}

export function listLocalStorageCacheSummary(): LocalStorageCacheItem[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  const items: LocalStorageCacheItem[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith('deepgex_')) continue;
      const val = window.localStorage.getItem(key) || '';
      const estBytes = (key.length + val.length) * 2;
      let label = key;
      let category: LocalStorageCacheItem['category'] = 'Workspaces';
      if (key.includes('papertrade')) {
        category = 'Papertrade';
        label = key === 'deepgex_papertrade_sessions_v2' ? 'Papertrade Saved Sessions' : 'Legacy Papertrade State';
      } else if (key.includes('backtest')) {
        category = 'Backtesting';
        label = 'Saved Backtest Runs & Session Journals';
      } else if (key.includes('drawings')) {
        category = 'Drawings';
        label = `Chart Drawings (${key.replace('deepgex_superchart_drawings_v1_', '').replace('deepgex_superchart_drawings_v1', 'Global')})`;
      } else if (key.includes('alerts')) {
        category = 'Alerts';
        label = 'Price & Level Alerts';
      } else if (key.includes('templates')) {
        category = 'Workspaces';
        label = 'Multi-Screen Workspace Templates';
      } else if (key.includes('workspace')) {
        category = 'Workspaces';
        label = 'Active Multi-Screen Layout';
      }
      items.push({ key, label, category, estBytes });
    }
  } catch {
    // ignore
  }
  return items.sort((a, b) => b.estBytes - a.estBytes);
}

export function deleteLocalStorageCacheKey(key: string): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function clearAllDeepGexLocalStorage(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith('deepgex_')) toRemove.push(k);
    }
    for (const k of toRemove) window.localStorage.removeItem(k);
  } catch {
    // ignore
  }
}

interface StoredGexZoneFramesRecord {
  symbol: string;
  updatedAt: number;
  frames: GexZoneFrame[];
}

export async function loadGexZoneFramesFromIdb(symbol: string): Promise<GexZoneFrame[]> {
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(GEX_FRAMES_STORE_NAME)) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(GEX_FRAMES_STORE_NAME, 'readonly');
      const req = tx.objectStore(GEX_FRAMES_STORE_NAME).get(symbol);
      req.onsuccess = () => {
        const rec = req.result as StoredGexZoneFramesRecord | undefined;
        resolve(Array.isArray(rec?.frames) ? rec!.frames : []);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function saveGexZoneFramesToIdb(symbol: string, incoming: GexZoneFrame[]): Promise<GexZoneFrame[]> {
  const existing = await loadGexZoneFramesFromIdb(symbol);
  const score = (src: GexZoneFrame['source']) =>
    src === 'chain_refresh' ? 5 : src === 'candle_close' ? 4 : src === 'candle_mid' ? 3 : src === 'vault' || src === 'deribit' ? 2 : 1;
  const byKey = new Map<string, GexZoneFrame>();
  for (const f of existing) {
    if (!f || !Number.isFinite(f.t)) continue;
    byKey.set(`${f.feed}:${Math.floor(f.t / 1000)}`, f);
  }
  for (const f of incoming) {
    if (!f || !Number.isFinite(f.t)) continue;
    const k = `${f.feed}:${Math.floor(f.t / 1000)}`;
    const prev = byKey.get(k);
    if (!prev || score(f.source) > score(prev.source)) {
      byKey.set(k, f);
    }
  }
  const merged = Array.from(byKey.values())
    .sort((a, b) => a.t - b.t)
    .slice(-MAX_IDB_GEX_FRAMES);
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(GEX_FRAMES_STORE_NAME)) return merged;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(GEX_FRAMES_STORE_NAME, 'readwrite');
      const rec: StoredGexZoneFramesRecord = {
        symbol,
        updatedAt: Date.now(),
        frames: merged,
      };
      tx.objectStore(GEX_FRAMES_STORE_NAME).put(rec);
      tx.oncomplete = () => resolve(merged);
      tx.onerror = () => resolve(merged);
    } catch {
      resolve(merged);
    }
  });
}


