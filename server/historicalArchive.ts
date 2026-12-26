import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import {
  computeBsmGreeks,
  type BacktestAvailabilityResponse,
  type BacktestTimeframeWindow,
  type GexStrikeRow,
  type GexSurfacePoint,
  type GexTimelinePoint,
  type GexTimelineResponse,
  type GexVaultHistoryResponse,
  type GexVaultSessionDay,
  type GexZoneFrame,
  type GexZonesHistoryResponse,
  type HistoricalGexLookup,
  type HistoricalGreekProfile,
} from '../src/lib/quantMath.ts';
import type { MarketSpec } from '../src/lib/marketCatalog.ts';
import {
  ensureHistoricalGexBackfill,
  getVolatilityIndexSummary,
  loadArchivedGexDays,
  loadArchivedGexFrames,
  lookupArchivedGexDay,
  type ArchivedGexDay,
} from './freeGexBackfill.ts';
import { loadCachedAlpacaFrames, isAlpacaConfigured } from './alpacaOptions.ts';
import { getDukascopySpec, listCachedDukascopyDays } from './dukascopyTicks.ts';
import { listCachedAlpacaOrderflowDays } from './alpacaOrderflow.ts';
import {
  SPOT_DAILY_DIR,
  ensureDataDirs,
  findLatestFileByPrefix,
  getBacktestDir,
  getCandleAggTradesDir,
  getCandleBinanceDir,
  getGexMarketDir,
  replaceDatedFile,
  resolveTickerFromBinancePair,
  resolveTickerFromYahooSym,
  tsToIsoDate,
} from './dataPaths.ts';

export interface ArchivedBar {
  t: number;
  T: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n: number;
  quoteVol?: number;
  takerBuyQuoteVol?: number;
}

export interface ArchivedTick {
  px: number;
  sz: number;
  aggressor: 'ASK_BUY' | 'BID_SELL';
  time: number;
}

export interface GexVaultEntry {
  ts: number;
  symbol: string;
  underlying: string;
  spot: number;
  underlying_spot: number;
  ratio: number;
  basis: number;
  vix: number;
  vxn_proxy: number;
  em_1sd: number;
  net_gex: number;
  net_dex: number;
  net_vanna?: number;
  net_charm?: number;
  net_vega?: number;
  net_theta?: number;
  atm_delta?: number;
  atm_gamma?: number;
  atm_vega?: number;
  atm_theta?: number;
  atm_vanna?: number;
  atm_charm?: number;
  call_wall_nq: number | null;
  put_wall_nq: number | null;
  gamma_flip_nq: number | null;
  call_wall_underlying: number | null;
  put_wall_underlying: number | null;
  gamma_flip_underlying: number | null;
  regime: string;
  gex_levels_top: GexStrikeRow[];
  gex_surface: GexSurfacePoint[];
}

function ensureDirs() {
  ensureDataDirs();
}

function normMs(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // Binance 2025+ Vision ZIPs write 16-digit microseconds instead of 13-digit milliseconds
  return raw > 1e14 ? Math.floor(raw / 1000) : Math.floor(raw);
}

/**
 * Zero-dependency ZIP Central Directory single-entry extractor using built-in Node zlib.
 * Handles Data Descriptor flags safely by reading compressed/uncompressed sizes from the Central Directory.
 */
export function extractSingleCsvFromZipBuffer(buf: Buffer): string {
  if (buf.length < 22) return '';
  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards from tail
  let eocdOffset = -1;
  const minScan = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minScan; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return '';

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) return '';

  const compressionMethod = buf.readUInt16LE(cdOffset + 10);
  const compressedSize = buf.readUInt32LE(cdOffset + 20);
  const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);

  if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) return '';

  const fileNameLen = buf.readUInt16LE(localHeaderOffset + 26);
  const extraLen = buf.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + fileNameLen + extraLen;
  const dataEnd = Math.min(buf.length, dataStart + compressedSize);
  const slice = buf.subarray(dataStart, dataEnd);

  if (compressionMethod === 0) {
    return slice.toString('utf-8');
  }
  if (compressionMethod === 8) {
    return zlib.inflateRawSync(slice).toString('utf-8');
  }
  throw new Error(`Unsupported ZIP compression method ${compressionMethod}`);
}

const binanceMonthInFlight = new Map<string, Promise<ArchivedBar[]>>();

/**
 * Fetches & caches 1 full month (~44,640 bars) of Binance Vision 1m OHLCV + takerBuyQuoteVol
 * back to August 2017 (zero API key, zero cookies, unlimited S3 CDN).
 */
export async function fetchBinanceMonthly1mZip(binancePair: string, yearMonth: string): Promise<ArchivedBar[]> {
  ensureDirs();
  const safePair = binancePair.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const key = `${safePair}_${yearMonth}`;
  const existing = binanceMonthInFlight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<ArchivedBar[]> => {
    const binanceDir = getCandleBinanceDir(resolveTickerFromBinancePair(safePair));
    fs.mkdirSync(binanceDir, { recursive: true });
    const cacheFile = path.join(binanceDir, `${safePair}_1m_${yearMonth}.json.gz`);
    const nowYm = new Date().toISOString().slice(0, 7);
    const isCompletedMonth = yearMonth < nowYm;

    try {
      if (fs.existsSync(cacheFile)) {
        const stat = fs.statSync(cacheFile);
        const ageMs = Date.now() - stat.mtimeMs;
        // Historical closed months are immutable; current partial month refreshes every 30 min
        if (isCompletedMonth || ageMs < 1_800_000) {
          const raw = zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf-8');
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      }
    } catch {
      // ignore corrupt cache and re-fetch
    }

    const url = `https://data.binance.vision/data/spot/monthly/klines/${safePair}/1m/${safePair}-1m-${yearMonth}.zip`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18_000);
    try {
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return [];
      const arrBuf = await res.arrayBuffer();
      const csv = extractSingleCsvFromZipBuffer(Buffer.from(arrBuf));
      if (!csv) return [];

      const lines = csv.split('\n');
      const bars: ArchivedBar[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        const p = line.split(',');
        if (p.length < 11) continue;
        const openRaw = Number(p[0]);
        if (!Number.isFinite(openRaw) || openRaw <= 0) continue; // skips header if any
        const t = normMs(openRaw);
        const closeRaw = Number(p[6]);
        const T = closeRaw > 0 ? normMs(closeRaw) : t + 59_999;
        const o = Number(p[1]);
        const h = Number(p[2]);
        const l = Number(p[3]);
        const c = Number(p[4]);
        const v = Number(p[5]);
        const quoteVol = Number(p[7]);
        const n = Number(p[8] || 0);
        const takerBuyQuoteVol = Number(p[10]);
        if (!Number.isFinite(o) || !Number.isFinite(c) || c <= 0) continue;
        bars.push({
          t,
          T,
          o,
          h,
          l,
          c,
          v: Number.isFinite(v) ? v : 0,
          n: Number.isFinite(n) ? n : 0,
          quoteVol: Number.isFinite(quoteVol) ? quoteVol : 0,
          takerBuyQuoteVol: Number.isFinite(takerBuyQuoteVol) ? takerBuyQuoteVol : 0,
        });
      }

      if (bars.length > 0 && isCompletedMonth) {
        try {
          const gz = zlib.gzipSync(JSON.stringify(bars));
          const tmp = `${cacheFile}.tmp`;
          fs.writeFileSync(tmp, gz);
          fs.renameSync(tmp, cacheFile);
        } catch {
          // ignore disk write issues
        }
      }
      return bars;
    } catch {
      clearTimeout(timer);
      return [];
    } finally {
      binanceMonthInFlight.delete(key);
    }
  })();

  binanceMonthInFlight.set(key, task);
  return task;
}

/**
 * Zero-key paginated Binance Vision REST klines (works for BTCUSDT, ETHUSDT, PAXGUSDT with real takerBuyQuoteVol).
 */
export async function fetchBinanceRestKlines(
  binancePair: string,
  interval: string,
  endMs: number,
  desiredBars = 1000,
): Promise<ArchivedBar[]> {
  const safePair = binancePair.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const collected: ArchivedBar[] = [];
  let cursorEnd = Math.floor(endMs);
  for (let page = 0; page < 4 && collected.length < desiredBars; page++) {
    const reqCount = Math.min(1000, desiredBars - collected.length);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(
        `https://data-api.binance.vision/api/v3/klines?symbol=${safePair}&interval=${encodeURIComponent(interval)}&endTime=${cursorEnd}&limit=${reqCount}`,
        { signal: controller.signal },
      );
      clearTimeout(timer);
      if (!res.ok) break;
      const raw = await res.json();
      if (!Array.isArray(raw) || raw.length === 0) break;
      const batch: ArchivedBar[] = raw
        .map((k: any[]) => ({
          t: Number(k[0]),
          T: Number(k[6]),
          o: Number(k[1]),
          h: Number(k[2]),
          l: Number(k[3]),
          c: Number(k[4]),
          v: Number(k[5]),
          n: Number(k[8] || 0),
          quoteVol: Number(k[7] || 0),
          takerBuyQuoteVol: Number(k[10] || 0),
        }))
        .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c) && b.c > 0);
      if (!batch.length) break;
      collected.unshift(...batch);
      cursorEnd = batch[0].t - 1;
      if (raw.length < reqCount) break;
    } catch {
      clearTimeout(timer);
      break;
    }
  }
  const dedup = new Map<number, ArchivedBar>();
  for (const b of collected) dedup.set(b.t, b);
  return [...dedup.values()].sort((a, b) => a.t - b.t);
}

const OKX_BAR_MAP: Record<string, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '1H',
  '4h': '4H',
  '1d': '1Dutc',
  '1w': '1Wutc',
  '1M': '1Mutc',
};

const OKX_STEP_MS: Record<string, number> = {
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

/**
 * Zero-key OKX public historical candles (XAUT-USDT Gold, BTC-USDT, ETH-USDT).
 */
export async function fetchOkxCandles(
  instId: string,
  tf: string,
  endMs: number,
  desiredBars = 400,
): Promise<ArchivedBar[]> {
  const okxBar = OKX_BAR_MAP[tf];
  const stepMs = OKX_STEP_MS[tf];
  if (!okxBar || !stepMs) return [];

  const collected: ArchivedBar[] = [];
  let cursorAfter = Math.floor(endMs + stepMs);
  for (let page = 0; page < 4 && collected.length < desiredBars; page++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const url = `https://www.okx.com/api/v5/market/history-candles?instId=${encodeURIComponent(instId)}&bar=${okxBar}&after=${cursorAfter}&limit=100`;
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) break;
      const json = await res.json();
      const rows: any[] = Array.isArray(json?.data) ? json.data : [];
      if (!rows.length) break;
      const batch: ArchivedBar[] = rows
        .map((r: any[]) => {
          const t = Number(r[0]);
          const o = Number(r[1]);
          const h = Number(r[2]);
          const l = Number(r[3]);
          const c = Number(r[4]);
          const v = Number(r[5] || 0);
          const quoteVol = Number(r[7] || r[6] || 0);
          return { t, T: t + stepMs - 1, o, h, l, c, v, n: 0, quoteVol };
        })
        .filter((b) => Number.isFinite(b.t) && b.c > 0);
      if (!batch.length) break;
      collected.push(...batch);
      const minTs = batch.reduce((m, b) => Math.min(m, b.t), cursorAfter);
      cursorAfter = minTs;
      if (rows.length < 100) break;
    } catch {
      clearTimeout(timer);
      break;
    }
  }
  const dedup = new Map<number, ArchivedBar>();
  for (const b of collected) dedup.set(b.t, b);
  return [...dedup.values()].sort((a, b) => a.t - b.t);
}

const aggDayInFlight = new Map<string, Promise<ArchivedTick[]>>();
const aggDayMemCache = new Map<string, ArchivedTick[]>();

/**
 * Fetches & caches a 1-day Binance Vision aggTrades ZIP, compressing exact price-level volume per minute
 * (combining identical minute+price+aggressor trades so 1M+ raw ticks shrink ~25x losslessly for 1m+ footprints).
 */
export async function fetchBinanceDailyAggTradesZip(
  binancePair: string,
  dateStr: string,
  startMs: number,
  endMs: number,
): Promise<ArchivedTick[]> {
  ensureDirs();
  const safePair = binancePair.replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const key = `${safePair}_${dateStr}`;

  const filterWindow = (all: ArchivedTick[]) => {
    const out: ArchivedTick[] = [];
    for (let i = 0; i < all.length; i++) {
      const tk = all[i];
      if (tk.time >= startMs && tk.time <= endMs) out.push(tk);
    }
    return out;
  };

  const mem = aggDayMemCache.get(key);
  if (mem) return filterWindow(mem);

  const aggDir = getCandleAggTradesDir(resolveTickerFromBinancePair(safePair));
  fs.mkdirSync(aggDir, { recursive: true });
  const cacheFile = path.join(aggDir, `${safePair}_aggTrades_${dateStr}.json.gz`);
  try {
    if (fs.existsSync(cacheFile)) {
      const parsed: ArchivedTick[] = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf-8'));
      if (Array.isArray(parsed)) {
        if (aggDayMemCache.size >= 3) {
          const firstKey = aggDayMemCache.keys().next().value;
          if (firstKey) aggDayMemCache.delete(firstKey);
        }
        aggDayMemCache.set(key, parsed);
        return filterWindow(parsed);
      }
    }
  } catch {
    // re-fetch if corrupt
  }

  let promise = aggDayInFlight.get(key);
  if (!promise) {
    promise = (async (): Promise<ArchivedTick[]> => {
      const url = `https://data.binance.vision/data/spot/daily/aggTrades/${safePair}/${safePair}-aggTrades-${dateStr}.zip`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) return [];
        const arrBuf = await res.arrayBuffer();
        const csv = extractSingleCsvFromZipBuffer(Buffer.from(arrBuf));
        if (!csv) return [];

        // Exact lossless minute+price+aggressor aggregation for crisp footprints with tiny footprint
        const aggMap = new Map<string, ArchivedTick>();
        let pos = 0;
        const len = csv.length;
        while (pos < len) {
          let nextNl = csv.indexOf('\n', pos);
          if (nextNl === -1) nextNl = len;
          const line = csv.slice(pos, nextNl).trim();
          pos = nextNl + 1;
          if (!line) continue;
          const p = line.split(',');
          if (p.length < 7) continue;
          const px = Number(p[1]);
          const sz = Number(p[2]);
          const tRaw = Number(p[5]);
          if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(sz) || sz <= 0 || !Number.isFinite(tRaw)) continue;
          const time = normMs(tRaw);
          const mStr = p[6].trim().toLowerCase();
          const aggressor: 'ASK_BUY' | 'BID_SELL' = mStr === 'true' || mStr === '1' ? 'BID_SELL' : 'ASK_BUY';
          const minuteBucket = Math.floor(time / 60_000) * 60_000;
          const mKey = `${minuteBucket}|${px}|${aggressor === 'ASK_BUY' ? 1 : 0}`;
          const prev = aggMap.get(mKey);
          if (prev) {
            prev.sz += sz;
          } else {
            aggMap.set(mKey, { px, sz, aggressor, time });
          }
        }

        const out = [...aggMap.values()].sort((a, b) => a.time - b.time);
        if (out.length > 0) {
          if (aggDayMemCache.size >= 3) {
            const firstKey = aggDayMemCache.keys().next().value;
            if (firstKey) aggDayMemCache.delete(firstKey);
          }
          aggDayMemCache.set(key, out);
          try {
            const gz = zlib.gzipSync(JSON.stringify(out));
            const tmp = `${cacheFile}.tmp`;
            fs.writeFileSync(tmp, gz);
            fs.renameSync(tmp, cacheFile);
            // Keep up to 120 synced days of aggTrades locally so multi-month footprint backtests stay instant
            const aggFiles = fs
              .readdirSync(aggDir)
              .filter((f) => f.includes('_aggTrades_') && f.endsWith('.json.gz'))
              .map((f) => ({ f, m: fs.statSync(path.join(aggDir, f)).mtimeMs }))
              .sort((a, b) => b.m - a.m);
            for (const old of aggFiles.slice(120)) {
              fs.unlinkSync(path.join(aggDir, old.f));
            }
          } catch {
            // ignore disk errors
          }
        }
        return out;
      } catch {
        clearTimeout(timer);
        return [];
      } finally {
        aggDayInFlight.delete(key);
      }
    })();
    aggDayInFlight.set(key, promise);
  }

  const allDay = await promise;
  return filterWindow(allDay);
}

export function listCachedBinanceAggDays(symbol: string): string[] {
  ensureDirs();
  const safeSym = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const pair = safeSym === 'BTC' ? 'BTCUSDT' : safeSym === 'ETH' ? 'ETHUSDT' : safeSym === 'GC' ? 'PAXGUSDT' : '';
  if (!pair) return [];
  const dir = getCandleAggTradesDir(resolveTickerFromBinancePair(pair));
  if (!fs.existsSync(dir)) return [];
  const re = new RegExp(`^${pair}_aggTrades_(\\d{4}-\\d{2}-\\d{2})\\.json\\.gz$`);
  const dates: string[] = [];
  for (const f of fs.readdirSync(dir)) {
    const m = re.exec(f);
    if (m) dates.push(m[1]);
  }
  return dates.sort();
}

/**
 * Pure local-disk reader for cached Binance Vision aggTrades across an arbitrary [startMs, endMs] range.
 * For GC (PAXGUSDT), pass futCloseByDate to basis-scale gold proxy ticks cleanly to futures coordinates.
 */
export function loadCachedBinanceAggTicksInRange(
  symbol: string,
  startMs: number,
  endMs: number,
  futCloseByDate?: Map<string, number>,
  maxTicks = 450_000,
): ArchivedTick[] {
  ensureDirs();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];
  const safeSym = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const pair = safeSym === 'BTC' ? 'BTCUSDT' : safeSym === 'ETH' ? 'ETHUSDT' : safeSym === 'GC' ? 'PAXGUSDT' : '';
  if (!pair) return [];
  const dir = getCandleAggTradesDir(resolveTickerFromBinancePair(pair));
  if (!fs.existsSync(dir)) return [];
  const startIso = new Date(startMs).toISOString().slice(0, 10);
  const endIso = new Date(endMs).toISOString().slice(0, 10);
  const cachedDays = listCachedBinanceAggDays(safeSym).filter((d) => d >= startIso && d <= endIso);
  if (!cachedDays.length) return [];

  const out: ArchivedTick[] = [];
  const needsBasisScale = Boolean(futCloseByDate && futCloseByDate.size > 0 && pair === 'PAXGUSDT');

  for (const d of cachedDays) {
    if (out.length >= maxTicks) break;
    const key = `${pair}_${d}`;
    let parsed: ArchivedTick[] | undefined = aggDayMemCache.get(key);
    if (!parsed) {
      const safeName = `${pair}_aggTrades_${d}.json.gz`;
      const cacheFile = path.join(dir, safeName);
      if (!fs.existsSync(cacheFile)) continue;
      try {
        const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf-8'));
        if (!Array.isArray(raw)) continue;
        parsed = raw;
        if (aggDayMemCache.size >= 3) {
          const firstKey = aggDayMemCache.keys().next().value;
          if (firstKey) aggDayMemCache.delete(firstKey);
        }
        aggDayMemCache.set(key, parsed);
      } catch {
        continue;
      }
    }
    if (!parsed.length) continue;

    let scale = 1;
    if (needsBasisScale && futCloseByDate) {
      const futClose = futCloseByDate.get(d);
      const midPx = parsed[Math.floor(parsed.length / 2)]?.px || 0;
      if (futClose && futClose > 0 && midPx > 0) {
        const r = futClose / midPx;
        if (r > 0.7 && r < 1.3) scale = r;
      }
    }

    for (let i = 0; i < parsed.length; i++) {
      const tk = parsed[i];
      if (tk.time < startMs || tk.time > endMs) continue;
      out.push(
        scale === 1
          ? tk
          : { px: Number((tk.px * scale).toFixed(2)), sz: tk.sz, aggressor: tk.aggressor, time: tk.time },
      );
      if (out.length >= maxTicks) break;
    }
  }
  return out;
}

export async function syncBinanceAggTradesRange(
  symbol: string,
  startDate: string,
  endDate: string,
  source: 'spot' | 'futures_um' = 'spot',
): Promise<{
  symbol: string;
  pair: string;
  source: string;
  startDate: string;
  endDate: string;
  daysRequested: number;
  daysSynced: number;
  daysAlreadyCached: number;
  daysEmpty: number;
  aggregatedTicksSaved: number;
  totalCachedDays: number;
}> {
  ensureDirs();
  const safeSym = String(symbol || '').toUpperCase().trim();
  const pair = safeSym === 'BTC' ? 'BTCUSDT' : safeSym === 'ETH' ? 'ETHUSDT' : safeSym === 'GC' ? 'PAXGUSDT' : '';
  if (!pair) {
    throw new Error(`Binance Vision aggTrades supports BTC, ETH, and GC/PAXGUSDT (got "${symbol}").`);
  }
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRe.test(startDate) || !dateRe.test(endDate)) {
    throw new Error('Dates must use YYYY-MM-DD format.');
  }
  const minDate = pair === 'PAXGUSDT' ? '2020-09-01' : source === 'futures_um' ? '2020-01-01' : '2017-08-17';
  const yesterdayIso = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const clampedStart = startDate < minDate ? minDate : startDate;
  const clampedEnd = endDate > yesterdayIso ? yesterdayIso : endDate;
  const startMs = Date.parse(`${clampedStart}T00:00:00Z`);
  const endMs = Date.parse(`${clampedEnd}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new Error(`Invalid date range for ${pair} (available ${minDate} to ${yesterdayIso}).`);
  }

  const dates: string[] = [];
  for (let t = startMs; t <= endMs && dates.length < 31; t += 86_400_000) {
    dates.push(new Date(t).toISOString().slice(0, 10));
  }

  const aggDir = getCandleAggTradesDir(resolveTickerFromBinancePair(pair));
  fs.mkdirSync(aggDir, { recursive: true });
  let daysSynced = 0;
  let daysAlreadyCached = 0;
  let daysEmpty = 0;
  let aggregatedTicksSaved = 0;

  for (const ds of dates) {
    const cacheFile = path.join(aggDir, `${pair}_aggTrades_${ds}.json.gz`);
    if (fs.existsSync(cacheFile)) {
      daysAlreadyCached++;
      continue;
    }
    const dayStartMs = Date.parse(`${ds}T00:00:00Z`);
    const dayEndMs = dayStartMs + 86_400_000 - 1;
    let ticks = await fetchBinanceDailyAggTradesZip(pair, ds, dayStartMs, dayEndMs);

    // Optional fallback: Binance USDS-M Futures aggTrades if explicitly requested or spot missing
    if (ticks.length === 0 && source === 'futures_um' && pair !== 'PAXGUSDT') {
      const umUrl = `https://data.binance.vision/data/futures/um/daily/aggTrades/${pair}/${pair}-aggTrades-${ds}.zip`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      try {
        const res = await fetch(umUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) {
          const csv = extractSingleCsvFromZipBuffer(Buffer.from(await res.arrayBuffer()));
          const aggMap = new Map<string, ArchivedTick>();
          const lines = csv.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            const p = line.split(',');
            if (p.length < 7) continue;
            const px = Number(p[1]);
            const sz = Number(p[2]);
            const tRaw = Number(p[5]);
            if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(sz) || sz <= 0 || !Number.isFinite(tRaw)) continue;
            const time = normMs(tRaw);
            const mStr = p[6].trim().toLowerCase();
            const aggressor: 'ASK_BUY' | 'BID_SELL' = mStr === 'true' || mStr === '1' ? 'BID_SELL' : 'ASK_BUY';
            const minBucket = Math.floor(time / 60_000) * 60_000;
            const mKey = `${minBucket}|${px}|${aggressor === 'ASK_BUY' ? 1 : 0}`;
            const prev = aggMap.get(mKey);
            if (prev) prev.sz += sz;
            else aggMap.set(mKey, { px, sz, aggressor, time });
          }
          const out = [...aggMap.values()].sort((a, b) => a.time - b.time);
          if (out.length > 0) {
            const tmp = `${cacheFile}.tmp`;
            fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(out)));
            fs.renameSync(tmp, cacheFile);
            ticks = out;
          }
        }
      } catch {
        clearTimeout(timer);
      }
    }

    if (ticks.length > 0) {
      daysSynced++;
      aggregatedTicksSaved += ticks.length;
    } else {
      daysEmpty++;
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  return {
    symbol: safeSym,
    pair,
    source: source === 'futures_um' ? 'binance_futures_um' : 'binance_spot',
    startDate: clampedStart,
    endDate: dates[dates.length - 1] || clampedEnd,
    daysRequested: dates.length,
    daysSynced,
    daysAlreadyCached,
    daysEmpty,
    aggregatedTicksSaved,
    totalCachedDays: listCachedBinanceAggDays(safeSym).length,
  };
}

// ---------- CBOE MULTI-DECADE IMPLIED VOLATILITY HISTORIES (1990–PRESENT) ----------

export interface CboeDailyVolMap {
  updatedAt: number;
  vixByDate: Record<string, number>;
  vxnByDate: Record<string, number>;
  vvixByDate: Record<string, number>;
}

let cboeVolMem: CboeDailyVolMap | null = null;
let cboeVolInFlight: Promise<CboeDailyVolMap> | null = null;

function parseCboeDateToIso(rawDate: string): string | null {
  const s = rawDate.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[1]}-${m[2]}`;
  return null;
}

function parseCboeCsvSeries(csv: string, preferCloseCol = true): Record<string, number> {
  const out: Record<string, number> = {};
  const lines = csv.split(/\r?\n/);
  if (lines.length < 2) return out;
  const header = lines[0].split(',').map((h) => h.trim().toUpperCase());
  const dateIdx = header.findIndex((h) => h === 'DATE');
  const valIdx = preferCloseCol
    ? header.findIndex((h) => h === 'CLOSE' || h === 'VXN' || h === 'VVIX' || h === 'VIX')
    : header.length - 1;
  const effDateIdx = dateIdx >= 0 ? dateIdx : 0;
  const effValIdx = valIdx >= 0 ? valIdx : header.length - 1;

  for (let i = 1; i < lines.length; i++) {
    const row = lines[i].trim();
    if (!row) continue;
    const cols = row.split(',');
    const iso = parseCboeDateToIso(cols[effDateIdx] || '');
    const v = Number(cols[effValIdx]);
    if (iso && Number.isFinite(v) && v > 0) {
      out[iso] = Number(v.toFixed(2));
    }
  }
  return out;
}

export async function getCboeHistoricalVolSeries(): Promise<CboeDailyVolMap> {
  ensureDirs();
  const now = Date.now();
  if (cboeVolMem && now - cboeVolMem.updatedAt < 6 * 3_600_000) {
    return cboeVolMem;
  }

  const diskFile = findLatestFileByPrefix(SPOT_DAILY_DIR, 'CBOE_VIX_VXN_VVIX_daily_', '.json.gz');
  if (!cboeVolMem && diskFile && fs.existsSync(diskFile)) {
    try {
      const parsed: CboeDailyVolMap = JSON.parse(zlib.gunzipSync(fs.readFileSync(diskFile)).toString('utf-8'));
      if (parsed && parsed.vixByDate && now - parsed.updatedAt < 12 * 3_600_000) {
        cboeVolMem = parsed;
        return parsed;
      }
    } catch {
      // ignore corrupt disk cache
    }
  }

  if (cboeVolInFlight) return cboeVolInFlight;

  cboeVolInFlight = (async (): Promise<CboeDailyVolMap> => {
    const fetchCsv = async (url: string) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14_000);
      try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
        if (!res.ok) return '';
        return await res.text();
      } catch {
        return '';
      } finally {
        clearTimeout(timer);
      }
    };

    const [vixCsv, vxnCsv, vvixCsv] = await Promise.all([
      fetchCsv('https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv'),
      fetchCsv('https://cdn.cboe.com/api/global/us_indices/daily_prices/VXN_History.csv'),
      fetchCsv('https://cdn.cboe.com/api/global/us_indices/daily_prices/VVIX_History.csv'),
    ]);

    const result: CboeDailyVolMap = {
      updatedAt: Date.now(),
      vixByDate: parseCboeCsvSeries(vixCsv),
      vxnByDate: parseCboeCsvSeries(vxnCsv),
      vvixByDate: parseCboeCsvSeries(vvixCsv),
    };

    if (Object.keys(result.vixByDate).length > 100) {
      cboeVolMem = result;
      try {
        const dates = Object.keys(result.vixByDate).sort();
        const d1 = dates[0] || '1990-01-02';
        const d2 = dates[dates.length - 1] || tsToIsoDate(Date.now());
        replaceDatedFile(
          SPOT_DAILY_DIR,
          'CBOE_VIX_VXN_VVIX_daily',
          d1,
          d2,
          '.json.gz',
          zlib.gzipSync(JSON.stringify(result)),
        );
      } catch {
        // ignore disk error
      }
    } else if (cboeVolMem) {
      return cboeVolMem;
    }
    return result;
  })();

  try {
    return await cboeVolInFlight;
  } finally {
    cboeVolInFlight = null;
  }
}

// ---------- MULTI-DECADE YAHOO / NASDAQ DAILY SPOT ARCHIVE CACHE ----------

export interface DailySpotBar {
  date: string; // YYYY-MM-DD UTC
  t: number; // UTC ms
  c: number;
  h: number;
  l: number;
  v: number;
}

const spotDailyMem = new Map<string, { updatedAt: number; bars: DailySpotBar[] }>();

const STOOQ_SYMBOL_MAP: Record<string, string> = {
  'NQ=F': 'qqq.us',
  'ES=F': 'spy.us',
  'GC=F': 'gld.us',
  '^NDX': '^ndx',
  '^GSPC': '^spx',
  QQQ: 'qqq.us',
  SPY: 'spy.us',
  GLD: 'gld.us',
  SLV: 'slv.us',
  'SI=F': 'slv.us',
};

async function fetchStooqDailyFallback(yahooSym: string): Promise<DailySpotBar[]> {
  const key = yahooSym.toUpperCase().trim();
  const stooqSym = STOOQ_SYMBOL_MAP[key];
  if (!stooqSym) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSym)}&i=d`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const csv = await res.text();
    if (!csv || csv.includes('No data') || csv.includes('Exceeded')) return [];

    const lines = csv.split(/\r?\n/);
    const byDate = new Map<string, DailySpotBar>();
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(',');
      if (cols.length < 5) continue;
      const date = cols[0].trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const h = Number(cols[2]);
      const l = Number(cols[3]);
      const c = Number(cols[4]);
      const v = cols.length >= 6 ? Number(cols[5]) : 0;
      if (!Number.isFinite(c) || c <= 0) continue;
      byDate.set(date, {
        date,
        t: Date.parse(`${date}T21:00:00Z`),
        c: Number(c.toFixed(4)),
        h: Number.isFinite(h) && h > 0 ? Number(h.toFixed(4)) : Number(c.toFixed(4)),
        l: Number.isFinite(l) && l > 0 ? Number(l.toFixed(4)) : Number(c.toFixed(4)),
        v: Number.isFinite(v) && v > 0 ? v : 0,
      });
    }
    const bars = [...byDate.values()].sort((a, b) => a.t - b.t);
    if (bars.length > 0) {
      const safe = yahooSym.replace(/[^A-Za-z0-9._=-]/g, '_');
      const payload = { v: 2, updatedAt: Date.now(), bars };
      spotDailyMem.set(safe, payload);
      try {
        const spotTicker = resolveTickerFromYahooSym(yahooSym);
        const d1 = bars[0].date;
        const d2 = bars[bars.length - 1].date;
        replaceDatedFile(
          SPOT_DAILY_DIR,
          `${spotTicker}_spot_daily`,
          d1,
          d2,
          '.json.gz',
          zlib.gzipSync(JSON.stringify(payload)),
        );
      } catch {
        // ignore disk errors
      }
    }
    return bars;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function getYahooMaxDailySeries(yahooSym: string): Promise<DailySpotBar[]> {
  ensureDirs();
  const safe = yahooSym.replace(/[^A-Za-z0-9._=-]/g, '_');
  const now = Date.now();
  const mem = spotDailyMem.get(safe);
  if (mem && now - mem.updatedAt < 2 * 3_600_000) {
    return mem.bars;
  }

  const spotTicker = resolveTickerFromYahooSym(yahooSym);
  const cacheFile = findLatestFileByPrefix(SPOT_DAILY_DIR, `${spotTicker}_spot_daily_`, '.json.gz');
  if (!mem && cacheFile && fs.existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf-8'));
      if (parsed && parsed.v === 2 && Array.isArray(parsed.bars) && now - parsed.updatedAt < 4 * 3_600_000) {
        spotDailyMem.set(safe, parsed);
        return parsed.bars;
      }
    } catch {
      // ignore
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);
  try {
    const p1 = 631_152_000; // 1990-01-01 UTC
    const p2 = Math.floor(Date.now() / 1000) + 86_400;
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?period1=${p1}&period2=${p2}&interval=1d`;
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) {
      const stooqFallback = await fetchStooqDailyFallback(yahooSym);
      if (stooqFallback.length > 0) return stooqFallback;
      return mem?.bars || [];
    }
    const data = await res.json();
    const r0 = data?.chart?.result?.[0];
    const tsArr: number[] = Array.isArray(r0?.timestamp) ? r0.timestamp : [];
    const q = r0?.indicators?.quote?.[0];
    if (!tsArr.length || !q) return mem?.bars || [];

    const byDate = new Map<string, DailySpotBar>();
    for (let i = 0; i < tsArr.length; i++) {
      const t = tsArr[i] * 1000;
      const c = Number(q.close?.[i]);
      const h = Number(q.high?.[i]);
      const l = Number(q.low?.[i]);
      const v = Number(q.volume?.[i] ?? 0);
      if (!Number.isFinite(c) || c <= 0) continue;
      const date = new Date(t).toISOString().slice(0, 10);
      byDate.set(date, {
        date,
        t: Date.parse(`${date}T21:00:00Z`),
        c: Number(c.toFixed(4)),
        h: Number.isFinite(h) && h > 0 ? Number(h.toFixed(4)) : Number(c.toFixed(4)),
        l: Number.isFinite(l) && l > 0 ? Number(l.toFixed(4)) : Number(c.toFixed(4)),
        v: Number.isFinite(v) && v > 0 ? v : 0,
      });
    }
    const bars = [...byDate.values()].sort((a, b) => a.t - b.t);
    if (bars.length === 0) {
      const stooqFallback = await fetchStooqDailyFallback(yahooSym);
      if (stooqFallback.length > 0) return stooqFallback;
    }
    const payload = { v: 2, updatedAt: Date.now(), bars };
    spotDailyMem.set(safe, payload);
    try {
      const d1 = bars[0]?.date || tsToIsoDate(Date.now());
      const d2 = bars[bars.length - 1]?.date || d1;
      replaceDatedFile(
        SPOT_DAILY_DIR,
        `${spotTicker}_spot_daily`,
        d1,
        d2,
        '.json.gz',
        zlib.gzipSync(JSON.stringify(payload)),
      );
    } catch {
      // ignore disk errors
    }
    return bars;
  } catch {
    clearTimeout(timer);
    return mem?.bars || [];
  }
}

// ---------- PERSISTENT GEX VAULT (EXACT RECORDED SNAPSHOTS OVER TIME) ----------

const vaultMem = new Map<string, GexVaultEntry[]>();
const lastVaultWriteMs = new Map<string, number>();

function getVaultFilePath(sym: string): string | null {
  const safe = sym.toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  return findLatestFileByPrefix(getGexMarketDir(safe), `${safe}_vault_`, '.json.gz');
}

export function loadGexVault(sym: string): GexVaultEntry[] {
  ensureDirs();
  const key = sym.toUpperCase();
  const existing = vaultMem.get(key);
  if (existing) return existing;

  const file = getVaultFilePath(key);
  try {
    if (file && fs.existsSync(file)) {
      const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf-8'));
      if (Array.isArray(parsed)) {
        vaultMem.set(key, parsed);
        return parsed;
      }
    }
  } catch {
    // ignore corrupt vault
  }
  const empty: GexVaultEntry[] = [];
  vaultMem.set(key, empty);
  return empty;
}

export function recordGexVaultSnapshot(entry: GexVaultEntry) {
  if (!entry.symbol || entry.gex_levels_top.length === 0 || entry.spot <= 0) return;
  const key = entry.symbol.toUpperCase();
  const now = entry.ts || Date.now();
  const prevWrite = lastVaultWriteMs.get(key) || 0;
  // Save up to every 5 minutes per symbol so vault grows cleanly across sessions without bloating
  if (now - prevWrite < 300_000) return;

  const list = loadGexVault(key);
  const last = list[list.length - 1];
  if (last && Math.abs(now - last.ts) < 240_000) {
    lastVaultWriteMs.set(key, now);
    return;
  }

  const compact: GexVaultEntry = {
    ...entry,
    ts: now,
    gex_levels_top: [...entry.gex_levels_top]
      .sort((a, b) => Math.abs(a.nq_strike - entry.spot) - Math.abs(b.nq_strike - entry.spot))
      .slice(0, 160)
      .sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)),
    gex_surface: entry.gex_surface.slice(0, 140),
  };
  list.push(compact);
  const twentyYearsAgoMs = now - 7300 * 86_400_000;
  // Prune entries older than 20 years, and coalesce entries older than 30 days to 1 per hour so 20Y stays compact
  if (list.length > 15_000) {
    const thirtyDaysAgoMs = now - 30 * 86_400_000;
    const kept: GexVaultEntry[] = [];
    const oldBuckets = new Map<number, GexVaultEntry>();
    for (const item of list) {
      if (!item || item.ts < twentyYearsAgoMs) continue;
      if (item.ts >= thirtyDaysAgoMs) {
        kept.push(item);
      } else {
        const hrBucket = Math.floor(item.ts / 3_600_000);
        oldBuckets.set(hrBucket, item);
      }
    }
    const merged = [...oldBuckets.values(), ...kept].sort((a, b) => a.ts - b.ts);
    list.length = 0;
    list.push(...merged.slice(-36_000));
  }
  lastVaultWriteMs.set(key, now);

  try {
    const safe = key.toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
    const d1 = list[0]?.ts ? tsToIsoDate(list[0].ts) : tsToIsoDate(now);
    const d2 = list[list.length - 1]?.ts ? tsToIsoDate(list[list.length - 1].ts) : d1;
    replaceDatedFile(
      getGexMarketDir(safe),
      `${safe}_vault`,
      d1,
      d2,
      '.json.gz',
      zlib.gzipSync(JSON.stringify(list)),
    );
  } catch {
    // ignore disk errors
  }
}

// ---------- TIME-SLICED REALTIME GEX ZONE FRAMES (1s + CHAIN REFRESH + CANDLE KEYFRAMES) ----------

const gexZoneFramesMem = new Map<string, GexZoneFrame[]>();
const lastZoneFramesFlushMs = new Map<string, number>();
const zoneFramesDirty = new Set<string>();

function getGexFramesFilePath(sym: string): string | null {
  const safe = sym.toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
  return findLatestFileByPrefix(getGexMarketDir(safe), `${safe}_live_frames_`, '.json.gz');
}

export function loadGexZoneFrames(sym: string): GexZoneFrame[] {
  ensureDirs();
  const key = sym.toUpperCase();
  const existing = gexZoneFramesMem.get(key);
  if (existing) return existing;

  const file = getGexFramesFilePath(key);
  try {
    if (file && fs.existsSync(file)) {
      const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf-8'));
      if (Array.isArray(parsed)) {
        gexZoneFramesMem.set(key, parsed);
        return parsed;
      }
    }
  } catch {
    // ignore corrupt frame file
  }
  const empty: GexZoneFrame[] = [];
  gexZoneFramesMem.set(key, empty);
  return empty;
}

function compactGexZoneFramesList(list: GexZoneFrame[], nowMs: number) {
  const twoHoursAgo = nowMs - 2 * 3_600_000;
  const oneDayAgo = nowMs - 86_400_000;
  const thirtyDaysAgo = nowMs - 30 * 86_400_000;
  const twentyYearsAgo = nowMs - 7300 * 86_400_000;

  const scoreSource = (s: GexZoneFrame['source']) =>
    s === 'chain_refresh' ? 5 : s === 'alpaca_5m' ? 4.5 : s === 'candle_close' ? 3 : s === 'candle_mid' ? 2 : 1;

  const bucketed = new Map<string, GexZoneFrame>();
  const recent: GexZoneFrame[] = [];

  for (const f of list) {
    if (!f || !Number.isFinite(f.t) || f.t < twentyYearsAgo) continue;
    if (f.t >= twoHoursAgo) {
      recent.push(f);
      continue;
    }
    const stepMs = f.t >= oneDayAgo ? 10_000 : f.t >= thirtyDaysAgo ? 60_000 : 300_000;
    const bKey = `${f.feed}:${Math.floor(f.t / stepMs)}`;
    const prev = bucketed.get(bKey);
    if (!prev || scoreSource(f.source) > scoreSource(prev.source) || (scoreSource(f.source) === scoreSource(prev.source) && f.t > prev.t)) {
      bucketed.set(bKey, f);
    }
  }

  const combined = [...bucketed.values(), ...recent].sort((a, b) => a.t - b.t);
  list.length = 0;
  list.push(...(combined.length > 28_000 ? combined.slice(-28_000) : combined));
}

function flushGexZoneFramesIfDue(key: string, nowMs: number) {
  if (!zoneFramesDirty.has(key)) return;
  const prevFlush = lastZoneFramesFlushMs.get(key) || 0;
  if (nowMs - prevFlush < 15_000) return;
  lastZoneFramesFlushMs.set(key, nowMs);
  zoneFramesDirty.delete(key);

  const list = loadGexZoneFrames(key);
  try {
    if (list.length > 0) {
      const safe = key.toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
      const d1 = tsToIsoDate(list[0].t);
      const d2 = tsToIsoDate(list[list.length - 1].t);
      replaceDatedFile(
        getGexMarketDir(safe),
        `${safe}_live_frames`,
        d1,
        d2,
        '.json.gz',
        zlib.gzipSync(JSON.stringify(list)),
      );
    }
  } catch {
    // ignore
  }
}

export function recordGexZoneFrame(symbol: string, frame: GexZoneFrame) {
  if (!symbol || !Number.isFinite(frame.t) || frame.t <= 0 || !frame.strikes.length || frame.spot <= 0) return;
  const key = symbol.toUpperCase();
  const list = loadGexZoneFrames(key);
  const nowMs = frame.t;

  const trimmedStrikes = [...frame.strikes]
    .filter((s) => Number.isFinite(s.s) && ((Number.isFinite(s.g) && Math.abs(s.g) > 1e-6) || (Number.isFinite(s.d) && Math.abs(s.d!) > 1e-6)))
    .sort((a, b) => Math.abs(a.s - frame.spot) - Math.abs(b.s - frame.spot))
    .slice(0, 120)
    .map((s) => ({
      s: Number(s.s.toFixed(2)),
      g: Number((s.g || 0).toFixed(2)),
      ...(Number.isFinite(s.d) && Math.abs(s.d!) > 1e-6 ? { d: Number(s.d!.toFixed(2)) } : {}),
    }));
  if (!trimmedStrikes.length) return;

  const cleanFrame: GexZoneFrame = {
    t: Math.floor(frame.t),
    feed: frame.feed === 'DAILY' ? 'DAILY' : '15M',
    source: frame.source,
    spot: Number(frame.spot.toFixed(2)),
    net_gex: Number((frame.net_gex || 0).toFixed(2)),
    ...(frame.net_dex !== undefined && Number.isFinite(frame.net_dex) ? { net_dex: Number(frame.net_dex.toFixed(2)) } : {}),
    call_wall_nq: frame.call_wall_nq !== null && Number.isFinite(frame.call_wall_nq) ? Number(frame.call_wall_nq.toFixed(2)) : null,
    put_wall_nq: frame.put_wall_nq !== null && Number.isFinite(frame.put_wall_nq) ? Number(frame.put_wall_nq.toFixed(2)) : null,
    gamma_flip_nq: frame.gamma_flip_nq !== null && Number.isFinite(frame.gamma_flip_nq) ? Number(frame.gamma_flip_nq.toFixed(2)) : null,
    strikes: trimmedStrikes,
  };

  // Never overwrite finalized historical seconds; only update the active 1-second slot if a chain_refresh verifies it or spot/exposures changed within this second
  const curSec = Math.floor(cleanFrame.t / 1000);
  let foundCurrentSameSec = false;
  for (let i = list.length - 1; i >= Math.max(0, list.length - 6); i--) {
    const prev = list[i];
    if (prev.feed === cleanFrame.feed && Math.floor(prev.t / 1000) === curSec) {
      foundCurrentSameSec = true;
      const upgraded = cleanFrame.source === 'chain_refresh' && prev.source !== 'chain_refresh';
      const activeChanged =
        cleanFrame.source === prev.source &&
        (cleanFrame.spot !== prev.spot || cleanFrame.net_gex !== prev.net_gex || cleanFrame.net_dex !== prev.net_dex);
      if (upgraded || activeChanged) {
        list[i] = cleanFrame;
        zoneFramesDirty.add(key);
      }
      break;
    }
    if (prev.t < cleanFrame.t - 2000) break;
  }

  if (!foundCurrentSameSec) {
    list.push(cleanFrame);
    zoneFramesDirty.add(key);
    if (list.length > 16_000) {
      compactGexZoneFramesList(list, nowMs);
    }
  }
  flushGexZoneFramesIfDue(key, nowMs);
}

export function findVaultSnapshotAt(symbol: string, targetTsMs: number, toleranceMs = 4 * 3_600_000): GexVaultEntry | null {
  const list = loadGexVault(symbol);
  if (!list.length) return null;
  let best: GexVaultEntry | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < list.length; i++) {
    const diff = Math.abs(list[i].ts - targetTsMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = list[i];
    }
  }
  return best && bestDiff <= toleranceMs ? best : null;
}

export function getGexVaultStats(symbol: string): { count: number; earliestIso: string | null; latestIso: string | null } {
  const list = loadGexVault(symbol);
  if (!list.length) return { count: 0, earliestIso: null, latestIso: null };
  return {
    count: list.length,
    earliestIso: new Date(list[0].ts).toISOString(),
    latestIso: new Date(list[list.length - 1].ts).toISOString(),
  };
}

// ---------- DERIBIT PUBLIC HISTORICAL OPTION TRADES -> GEX & 3D SURFACE ----------

const MONTHS_3: Record<string, string> = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
};

function parseDeribitInstrument(name: string): { expiration: string; strike: number; right: 'C' | 'P' } | null {
  // e.g. BTC-8NOV24-67000-P or BTC-29DEC23-45000-C
  const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/i.exec(name.trim().toUpperCase());
  if (!m) return null;
  const day = m[1].padStart(2, '0');
  const mon = MONTHS_3[m[2]];
  if (!mon) return null;
  const yr = `20${m[3]}`;
  const strike = Number(m[4]);
  if (!Number.isFinite(strike) || strike <= 0) return null;
  return {
    expiration: `${yr}-${mon}-${day}`,
    strike,
    right: m[5] as 'C' | 'P',
  };
}

export async function fetchDeribitHistoricalOptionGex(
  currency: 'BTC' | 'ETH',
  targetTsMs: number,
  rf1m = 0.043,
): Promise<{
  spot: number;
  ivPct: number;
  netGex: number;
  netDex: number;
  netVanna: number;
  netCharm: number;
  netVega: number;
  netTheta: number;
  atmDelta: number;
  atmGamma: number;
  atmVega: number;
  atmTheta: number;
  atmVanna: number;
  atmCharm: number;
  callWall: number | null;
  putWall: number | null;
  gammaFlip: number | null;
  gexRows: GexStrikeRow[];
  gexSurface: GexSurfacePoint[];
  tradesCount: number;
} | null> {
  const endTs = Math.floor(targetTsMs);
  const startTs = Math.max(0, endTs - 24 * 3_600_000);
  const trades: any[] = [];

  try {
    let cursorEnd = endTs;
    for (let page = 0; page < 3; page++) {
      const url = `https://history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time?currency=${currency}&kind=option&start_timestamp=${startTs}&end_timestamp=${cursorEnd}&count=1000`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) break;
      const json = await res.json();
      const batch: any[] = json?.result?.trades || [];
      if (!batch.length) break;
      trades.push(...batch);
      const minTs = batch.reduce((m, t) => Math.min(m, Number(t.timestamp || cursorEnd)), cursorEnd);
      if (!json?.result?.has_more || minTs <= startTs) break;
      cursorEnd = minTs - 1;
    }
  } catch {
    return null;
  }

  if (trades.length < 5) return null;

  // Compute reference index spot at target timestamp (closest to endTs)
  const sortedByProximity = [...trades]
    .filter((t) => Number(t.index_price) > 0)
    .sort((a, b) => Math.abs(Number(b.timestamp) - endTs) - Math.abs(Number(a.timestamp) - endTs));
  const spot = sortedByProximity.length ? Number(sortedByProximity[sortedByProximity.length - 1].index_price) : 0;
  if (spot <= 0) return null;

  // Aggregate unique contract flow & latest IV at target timestamp
  const contractAgg = new Map<
    string,
    { expiration: string; strike: number; right: 'C' | 'P'; flowAmt: number; ivSum: number; ivCnt: number }
  >();
  let atmIvSum = 0;
  let atmIvWeight = 0;

  for (const tr of trades) {
    const inst = String(tr.instrument_name || '');
    const parsed = parseDeribitInstrument(inst);
    if (!parsed) continue;
    const amt = Math.max(Number(tr.amount || 0), 0);
    const ivRaw = Number(tr.iv || 0);
    const iv = ivRaw > 5 && ivRaw < 500 ? ivRaw / 100 : ivRaw > 0.04 && ivRaw < 5 ? ivRaw : 0;
    if (amt <= 0) continue;

    const cur = contractAgg.get(inst) ?? {
      expiration: parsed.expiration,
      strike: parsed.strike,
      right: parsed.right,
      flowAmt: 0,
      ivSum: 0,
      ivCnt: 0,
    };
    cur.flowAmt += amt;
    if (iv > 0) {
      cur.ivSum += iv;
      cur.ivCnt += 1;
      if (Math.abs(parsed.strike - spot) / spot <= 0.12) {
        atmIvSum += iv * amt;
        atmIvWeight += amt;
      }
    }
    contractAgg.set(inst, cur);
  }

  if (contractAgg.size === 0) return null;

  const strikeBuckets = new Map<
    number,
    {
      callVol: number;
      putVol: number;
      gex: number;
      dex: number;
      vanna: number;
      charm: number;
      vega: number;
      theta: number;
      deltaSum: number;
      gammaSum: number;
      wSum: number;
    }
  >();
  const surfaceMap = new Map<
    string,
    { expiration: string; dte_days: number; strike: number; callVol: number; putVol: number; netGex: number; ivSum: number; ivCnt: number }
  >();
  const activeForFlip: Array<{ strike: number; expiration: string; right: 'C' | 'P'; iv: number; weight: number }> = [];

  for (const c of contractAgg.values()) {
    const expMs = Date.parse(`${c.expiration}T08:00:00Z`);
    const tau = Math.max((expMs - endTs) / (365 * 86_400_000), 1 / 365);
    const dteDays = Math.max(0, Math.round((expMs - endTs) / 86_400_000));
    const iv = c.ivCnt > 0 ? c.ivSum / c.ivCnt : atmIvWeight > 0 ? atmIvSum / atmIvWeight : 0.65;
    const greeks = computeBsmGreeks(spot, c.strike, tau, iv, c.right === 'C', rf1m, 0);

    // Deribit options are 1 coin per contract (no x100 equity multiplier). Scale flow into dollar GEX/DEX & 2nd-order Greeks.
    const sign = c.right === 'C' ? 1 : -1;
    const gexVal = sign * c.flowAmt * greeks.gamma * spot * spot * 0.01;
    const dexVal = c.flowAmt * greeks.delta * spot;
    const vannaVal = sign * c.flowAmt * greeks.vanna * spot * 0.01;
    const charmVal = sign * c.flowAmt * greeks.charm * spot;
    const vegaVal = c.flowAmt * greeks.vega;
    const thetaVal = c.flowAmt * greeks.theta;

    const sb = strikeBuckets.get(c.strike) ?? {
      callVol: 0,
      putVol: 0,
      gex: 0,
      dex: 0,
      vanna: 0,
      charm: 0,
      vega: 0,
      theta: 0,
      deltaSum: 0,
      gammaSum: 0,
      wSum: 0,
    };
    if (c.right === 'C') sb.callVol += c.flowAmt;
    else sb.putVol += c.flowAmt;
    sb.gex += gexVal;
    sb.dex += dexVal;
    sb.vanna += vannaVal;
    sb.charm += charmVal;
    sb.vega += vegaVal;
    sb.theta += thetaVal;
    sb.deltaSum += greeks.delta * c.flowAmt;
    sb.gammaSum += greeks.gamma * c.flowAmt;
    sb.wSum += c.flowAmt;
    strikeBuckets.set(c.strike, sb);

    if (Math.abs(c.strike - spot) / spot <= 0.35 && dteDays <= 180) {
      const sKey = `${c.expiration}|${c.strike}`;
      const cell = surfaceMap.get(sKey) ?? {
        expiration: c.expiration,
        dte_days: dteDays,
        strike: c.strike,
        callVol: 0,
        putVol: 0,
        netGex: 0,
        ivSum: 0,
        ivCnt: 0,
      };
      if (c.right === 'C') cell.callVol += c.flowAmt;
      else cell.putVol += c.flowAmt;
      cell.netGex += gexVal;
      cell.ivSum += iv;
      cell.ivCnt += 1;
      surfaceMap.set(sKey, cell);
    }

    if (Math.abs(c.strike - spot) / spot <= 0.25) {
      activeForFlip.push({ strike: c.strike, expiration: c.expiration, right: c.right, iv, weight: c.flowAmt });
    }
  }

  let callWall: number | null = null;
  let putWall: number | null = null;
  let maxG = Number.NEGATIVE_INFINITY;
  let minG = Number.POSITIVE_INFINITY;
  let netGex = 0;
  let netDex = 0;
  let netVanna = 0;
  let netCharm = 0;
  let netVega = 0;
  let netTheta = 0;
  const gexRows: GexStrikeRow[] = [];

  for (const [strike, b] of strikeBuckets.entries()) {
    netGex += b.gex;
    netDex += b.dex;
    netVanna += b.vanna;
    netCharm += b.charm;
    netVega += b.vega;
    netTheta += b.theta;
    if (b.gex > maxG) {
      maxG = b.gex;
      callWall = strike;
    }
    if (b.gex < minG) {
      minG = b.gex;
      putWall = strike;
    }
    gexRows.push({
      strike,
      nq_strike: strike,
      call_oi: Math.round(b.callVol),
      put_oi: Math.round(b.putVol),
      gex: Number(b.gex.toFixed(2)),
      dex: Number(b.dex.toFixed(2)),
      vanna: Number(b.vanna.toFixed(2)),
      charm: Number(b.charm.toFixed(2)),
      vega: Number(b.vega.toFixed(2)),
      theta: Number(b.theta.toFixed(2)),
      delta: b.wSum > 0 ? Number((b.deltaSum / b.wSum).toFixed(4)) : 0,
      gamma: b.wSum > 0 ? Number((b.gammaSum / b.wSum).toFixed(6)) : 0,
    });
  }

  gexRows.sort((a, b) => Math.abs(b.gex) + Math.abs(b.dex) - (Math.abs(a.gex) + Math.abs(a.dex)));

  let gammaFlip: number | null = null;
  if (activeForFlip.length > 0) {
    const pts: { s: number; gex: number }[] = [];
    for (let i = 0; i < 25; i++) {
      const sTest = spot * (0.88 + (0.24 * i) / 24);
      let tot = 0;
      for (const ac of activeForFlip) {
        const expMs = Date.parse(`${ac.expiration}T08:00:00Z`);
        const tau = Math.max((expMs - endTs) / (365 * 86_400_000), 1 / 365);
        const { gamma } = computeBsmGreeks(sTest, ac.strike, tau, ac.iv, ac.right === 'C', rf1m, 0);
        tot += (ac.right === 'C' ? 1 : -1) * ac.weight * gamma * sTest * sTest * 0.01;
      }
      pts.push({ s: sTest, gex: tot });
    }
    for (let i = 0; i < pts.length - 1; i++) {
      if ((pts[i].gex < 0 && pts[i + 1].gex > 0) || (pts[i].gex > 0 && pts[i + 1].gex < 0)) {
        const frac = -pts[i].gex / (pts[i + 1].gex - pts[i].gex);
        gammaFlip = Number((pts[i].s + frac * (pts[i + 1].s - pts[i].s)).toFixed(2));
        break;
      }
    }
  }

  const gexSurface: GexSurfacePoint[] = [...surfaceMap.values()]
    .sort((a, b) => a.expiration.localeCompare(b.expiration) || a.strike - b.strike)
    .map((c) => ({
      expiration: c.expiration,
      dte_days: c.dte_days,
      strike: c.strike,
      nq_strike: c.strike,
      call_oi: Math.round(c.callVol),
      put_oi: Math.round(c.putVol),
      net_gex: Number(c.netGex.toFixed(2)),
      iv: c.ivCnt > 0 ? Number((c.ivSum / c.ivCnt).toFixed(4)) : 0,
    }));

  const ivPct = atmIvWeight > 0 ? Number(((atmIvSum / atmIvWeight) * 100).toFixed(2)) : 0;
  const effIv = ivPct > 0 ? ivPct / 100 : 0.6;
  const atm = computeBsmGreeks(spot, spot, 14 / 365, effIv, true, rf1m, 0);

  return {
    spot: Number(spot.toFixed(2)),
    ivPct,
    netGex: Number(netGex.toFixed(2)),
    netDex: Number(netDex.toFixed(2)),
    netVanna: Number(netVanna.toFixed(2)),
    netCharm: Number(netCharm.toFixed(2)),
    netVega: Number(netVega.toFixed(2)),
    netTheta: Number(netTheta.toFixed(2)),
    atmDelta: Number(atm.delta.toFixed(4)),
    atmGamma: Number(atm.gamma.toFixed(6)),
    atmVega: Number(atm.vega.toFixed(2)),
    atmTheta: Number(atm.theta.toFixed(2)),
    atmVanna: Number(atm.vanna.toFixed(4)),
    atmCharm: Number(atm.charm.toFixed(4)),
    callWall,
    putWall,
    gammaFlip,
    gexRows: gexRows.slice(0, 100),
    gexSurface: gexSurface.slice(0, 180),
    tradesCount: trades.length,
  };
}

// ---------- UNIFIED HISTORICAL GEX TIMELINE & TIME-TRAVEL LOOKUP ----------

function classifyVolRegime(refVol: number, vvix: number | null): string {
  if (refVol >= 32) return 'Crisis Volatility (Wide Negative Gamma Expansion)';
  if (refVol >= 24) return 'Elevated Volatility (Expanded 1-SD Range)';
  if (refVol >= 16) return vvix && vvix > 105 ? 'Transitional Vol (Convexity Hedging Active)' : 'Balanced Volatility Regime';
  return 'Compressed Vol (Positive Gamma Pinning Bias)';
}

function pickReferenceVol(spec: MarketSpec, vix: number, vxn: number, realizedVol20: number): { ivPct: number; label: string } {
  if (spec.id === 'NQ' && vxn > 0) return { ivPct: vxn, label: 'Cboe VXN' };
  if (spec.id === 'BTC') {
    if (realizedVol20 > 0) return { ivPct: realizedVol20, label: '20d Realized Vol' };
    if (vxn > 0) return { ivPct: vxn, label: 'Cboe VXN' };
  }
  if (vix > 0) return { ivPct: vix, label: 'Cboe VIX' };
  if (vxn > 0) return { ivPct: vxn, label: 'Cboe VXN' };
  return { ivPct: realizedVol20, label: '20d Realized Vol' };
}

function computeRollingRv20(bars: DailySpotBar[]): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 20; i < bars.length; i++) {
    let sum = 0;
    let sumSq = 0;
    let cnt = 0;
    for (let j = i - 19; j <= i; j++) {
      const r = Math.log(bars[j].c / bars[j - 1].c);
      if (Number.isFinite(r)) {
        sum += r;
        sumSq += r * r;
        cnt += 1;
      }
    }
    if (cnt >= 10) {
      const mean = sum / cnt;
      const variance = Math.max(0, sumSq / cnt - mean * mean);
      out.set(bars[i].date, Number((Math.sqrt(variance * 252) * 100).toFixed(2)));
    }
  }
  return out;
}

function toEtTradingDateStr(tsMs: number): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(new Date(tsMs));
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    const y = Number(map.year || 2026);
    const m = Number(map.month || 1);
    const d = Number(map.day || 1);
    const wd = map.weekday || '';
    const hr = Number(map.hour === '24' ? '0' : map.hour || 0);
    // Sunday >= 18:00 ET opens Monday's session
    let shift = 0;
    if (wd === 'Sun' && hr >= 18) shift = 1;
    else if (wd === 'Sat') shift = -1;
    const dt = new Date(Date.UTC(y, m - 1, d + shift));
    return dt.toISOString().slice(0, 10);
  } catch {
    return new Date(tsMs).toISOString().slice(0, 10);
  }
}

function archivedDayToStrikeRows(d: ArchivedGexDay): GexStrikeRow[] {
  return d.strikes.map((st) => ({
    strike: Number((st.s / (d.ratio || 1)).toFixed(2)),
    nq_strike: st.s,
    call_oi: Math.round(st.callOi ?? 0),
    put_oi: Math.round(st.putOi ?? 0),
    gex: st.g,
    dex: st.d,
  }));
}

export function getRecordedGexVaultHistory(spec: MarketSpec, days = 15): GexVaultHistoryResponse {
  const vaultEntries = loadGexVault(spec.id);
  const archivedDays = loadArchivedGexDays(spec.id);
  const vaultStats = getGexVaultStats(spec.id);
  const byEtDate = new Map<string, GexVaultEntry | ArchivedGexDay>();
  for (const a of archivedDays) {
    byEtDate.set(a.date, a);
  }
  for (const v of vaultEntries) {
    if (!v || !Number.isFinite(v.ts) || v.ts <= 0) continue;
    const etDate = toEtTradingDateStr(v.ts);
    const prev = byEtDate.get(etDate);
    if (!prev || ('ts' in prev && v.ts >= prev.ts)) {
      byEtDate.set(etDate, v);
    }
  }

  const todayEt = toEtTradingDateStr(Date.now());
  const clampedDays = Math.max(0, Math.min(7300, Math.round(days)));
  const cutoffMs = clampedDays > 0 ? Date.now() - clampedDays * 86_400_000 : Date.parse(`${todayEt}T00:00:00Z`);

  const recordedDays: GexVaultSessionDay[] = [...byEtDate.entries()]
    .filter(([etDate, item]) => (clampedDays <= 0 ? etDate === todayEt : item.ts >= cutoffMs))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([etDate, item]) => {
      if ('gex_levels_top' in item) {
        return {
          date: etDate,
          ts: item.ts,
          spot: item.spot,
          net_gex: Number((item.net_gex || 0).toFixed(2)),
          net_dex: Number((item.net_dex || 0).toFixed(2)),
          call_wall_nq: item.call_wall_nq ?? null,
          put_wall_nq: item.put_wall_nq ?? null,
          gamma_flip_nq: item.gamma_flip_nq ?? null,
          gex_levels_top: Array.isArray(item.gex_levels_top) ? item.gex_levels_top : [],
        };
      }
      return {
        date: etDate,
        ts: item.ts,
        spot: item.spot,
        net_gex: Number((item.netGex || 0).toFixed(2)),
        net_dex: Number((item.netDex || 0).toFixed(2)),
        call_wall_nq: item.callWall ?? null,
        put_wall_nq: item.putWall ?? null,
        gamma_flip_nq: item.gammaFlip ?? null,
        gex_levels_top: archivedDayToStrikeRows(item),
      };
    });

  const earliestVault = vaultStats.earliestIso;
  const earliestArch = archivedDays.length > 0 ? `${archivedDays[0].date}T21:00:00.000Z` : null;
  const earliestCombined =
    earliestVault && earliestArch
      ? earliestVault < earliestArch
        ? earliestVault
        : earliestArch
      : earliestVault || earliestArch;

  return {
    symbol: spec.id,
    days: clampedDays,
    vault_total_snapshots: vaultStats.count + archivedDays.length,
    vault_earliest_iso: earliestCombined,
    recorded_days: recordedDays,
  };
}

let lastBtcOnDemandAt = 0;

export async function getRecordedGexZoneFrames(
  spec: MarketSpec,
  opts: {
    days?: number;
    fromMs?: number;
    toMs?: number;
    tfMs?: number;
    feed?: '15M' | 'DAILY' | 'ALL';
    maxFrames?: number;
  } = {},
): Promise<GexZonesHistoryResponse> {
  const clampedDays = Math.max(0, Math.min(7300, Math.round(opts.days ?? 15)));
  const tfMs = Math.max(1000, Math.round(opts.tfMs ?? 60_000));
  const maxFrames = Math.max(120, Math.min(8000, Math.round(opts.maxFrames ?? (clampedDays > 1095 ? 5200 : 1200))));
  const feedFilter = opts.feed || 'ALL';
  const nowMs = Date.now();
  const todayEt = toEtTradingDateStr(nowMs);
  const defaultStartMs =
    clampedDays <= 0 ? Date.parse(`${todayEt}T00:00:00Z`) - 6 * 3_600_000 : nowMs - clampedDays * 86_400_000;
  const hasExplicitFrom = Number.isFinite(opts.fromMs) && (opts.fromMs as number) > 0;
  const fromMs = hasExplicitFrom ? (opts.fromMs as number) : defaultStartMs;
  const hasExplicitTo = Number.isFinite(opts.toMs) && (opts.toMs as number) > 0;
  const toMs = hasExplicitTo ? Math.max(fromMs, opts.toMs as number) : nowMs + 60_000;

  // Kick off zero-cost automatic multi-year real archive backfill in background
  const backfillPromise = ensureHistoricalGexBackfill(spec.id, fetchDeribitHistoricalOptionGex);
  // If archive for this market has zero days yet, wait up to 2.5s so quick EOD sources populate before returning
  if (loadArchivedGexDays(spec.id).length === 0) {
    await Promise.race([backfillPromise, new Promise((r) => setTimeout(r, 2_500))]);
  }

  const rawFrames = loadGexZoneFrames(spec.id);
  const vaultEntries = loadGexVault(spec.id);
  const archivedFrames = feedFilter === '15M' ? [] : loadArchivedGexFrames(spec.id, fromMs, toMs);
  const alpacaFrames = feedFilter === 'DAILY' ? [] : loadCachedAlpacaFrames(spec.id, fromMs, toMs);

  // Merge recorded 1s/chain frames + Alpaca 5m intraday frames + historical Vault snapshots + real EOD options archives
  const merged: GexZoneFrame[] = [];
  const frameTimeIndex = new Set<number>();

  for (const f of rawFrames) {
    if (!f || f.t < fromMs || f.t > toMs) continue;
    if (feedFilter !== 'ALL' && f.feed !== feedFilter) continue;
    merged.push(f);
    frameTimeIndex.add(Math.floor(f.t / 30_000));
  }

  for (const af5 of alpacaFrames) {
    if (!af5 || af5.t < fromMs || af5.t > toMs) continue;
    const bKey = Math.floor(af5.t / 30_000);
    if (frameTimeIndex.has(bKey)) continue;
    merged.push(af5);
    frameTimeIndex.add(bKey);
  }

  for (const v of vaultEntries) {
    if (!v || v.ts < fromMs || v.ts > toMs || !Array.isArray(v.gex_levels_top) || !v.gex_levels_top.length) continue;
    if (frameTimeIndex.has(Math.floor(v.ts / 30_000))) continue;
    if (feedFilter === 'DAILY') continue;
    let dexCw: number | null = null;
    let dexPut: number | null = null;
    let maxD = Number.NEGATIVE_INFINITY;
    let minD = Number.POSITIVE_INFINITY;
    for (const r of v.gex_levels_top) {
      if ((r.dex || 0) > maxD) {
        maxD = r.dex || 0;
        dexCw = r.nq_strike;
      }
      if ((r.dex || 0) < minD) {
        minD = r.dex || 0;
        dexPut = r.nq_strike;
      }
    }
    merged.push({
      t: v.ts,
      feed: '15M',
      source: 'vault',
      spot: v.spot,
      net_gex: Number((v.net_gex || 0).toFixed(2)),
      net_dex: Number((v.net_dex || 0).toFixed(2)),
      call_wall_nq: v.call_wall_nq ?? null,
      put_wall_nq: v.put_wall_nq ?? null,
      gamma_flip_nq: v.gamma_flip_nq ?? null,
      dex_call_wall_nq: dexCw,
      dex_put_wall_nq: dexPut,
      strikes: [...v.gex_levels_top]
        .sort((a, b) => Math.abs(a.nq_strike - v.spot) - Math.abs(b.nq_strike - v.spot))
        .slice(0, 160)
        .map((r) => ({
          s: Number(r.nq_strike.toFixed(2)),
          g: Number(r.gex.toFixed(2)),
          d: Number((r.dex || 0).toFixed(2)),
        })),
    });
  }

  const existingDailyDates = new Set<string>(
    merged.filter((m) => m.feed === 'DAILY').map((m) => toEtTradingDateStr(m.t)),
  );
  for (const af of archivedFrames) {
    const iso = new Date(af.t).toISOString().slice(0, 10);
    if (!existingDailyDates.has(iso)) {
      merged.push(af);
      existingDailyDates.add(iso);
    }
  }

  // For BTC only, fetch any uncached dates within active window on-demand via Deribit historical option trades (cooldown-gated)
  if (spec.id === 'BTC' && clampedDays >= 2 && nowMs - lastBtcOnDemandAt > 5 * 60_000) {
    lastBtcOnDemandAt = nowMs;
    const existingDates = new Set<string>(merged.map((m) => toEtTradingDateStr(m.t)));
    const lookbackDays = Math.min(clampedDays, 180);
    const missingDates: string[] = [];
    for (let d = 1; d <= lookbackDays; d++) {
      const targetTs = nowMs - d * 86_400_000;
      if (targetTs < fromMs || targetTs > toMs) continue;
      const iso = toEtTradingDateStr(targetTs);
      if (!existingDates.has(iso)) missingDates.push(iso);
    }
    const stride = Math.max(1, Math.ceil(missingDates.length / 8));
    const sampleIsos = missingDates.filter((_, idx) => idx % stride === 0).slice(0, 8);
    if (sampleIsos.length > 0) {
      const deribitResults = await Promise.allSettled(
        sampleIsos.map(async (iso) => {
          const tsTarget = Date.parse(`${iso}T20:00:00Z`);
          const res = await fetchDeribitHistoricalOptionGex('BTC', tsTarget);
          return { tsTarget, res };
        }),
      );
      for (const item of deribitResults) {
        if (item.status === 'fulfilled' && item.value.res && item.value.res.gexRows.length > 0) {
          const { tsTarget, res } = item.value;
          merged.push({
            t: tsTarget,
            feed: 'DAILY',
            source: 'deribit',
            spot: res.spot,
            net_gex: Number(res.netGex.toFixed(2)),
            net_dex: Number(res.netDex.toFixed(2)),
            call_wall_nq: res.callWall,
            put_wall_nq: res.putWall,
            gamma_flip_nq: res.gammaFlip,
            strikes: res.gexRows.slice(0, 42).map((r) => ({
              s: Number(r.nq_strike.toFixed(2)),
              g: Number(r.gex.toFixed(2)),
              d: Number((r.dex || 0).toFixed(2)),
            })),
          });
        }
      }
    }
  }

  merged.sort((a, b) => a.t - b.t);

  // Separate DAILY archive frames from intraday 15M frames so multi-year daily EOD history is NEVER evicted by 1s live frames
  const dailyOut = merged.filter((m) => m.feed === 'DAILY');
  let intradayOut = merged.filter((m) => m.feed !== 'DAILY');
  const intradayBudget = Math.max(120, maxFrames - dailyOut.length);
  if (intradayOut.length > intradayBudget) {
    const spanMs = Math.max(tfMs, (intradayOut[intradayOut.length - 1].t - intradayOut[0].t) || tfMs);
    const stepMs = Math.max(1000, Math.floor(spanMs / intradayBudget));
    const priority = (src: GexZoneFrame['source']) =>
      src === 'chain_refresh' ? 5 : src === 'alpaca_5m' ? 4.5 : src === 'candle_close' ? 4 : src === 'candle_mid' ? 3 : src === 'vault' || src === 'deribit' ? 2 : 1;
    const buckets = new Map<number, GexZoneFrame>();
    for (const f of intradayOut) {
      const k = Math.floor(f.t / stepMs);
      const prev = buckets.get(k);
      if (!prev || priority(f.source) > priority(prev.source) || (priority(f.source) === priority(prev.source) && f.t > prev.t)) {
        buckets.set(k, f);
      }
    }
    intradayOut = [...buckets.values()];
  }

  const compactFrame = (f: GexZoneFrame): GexZoneFrame => ({
    ...f,
    net_gex: Math.round(f.net_gex || 0),
    net_dex: f.net_dex !== undefined ? Math.round(f.net_dex) : undefined,
    strikes: (f.strikes || [])
      .slice()
      .sort((a, b) => Math.abs(a.s - (f.spot || 0)) - Math.abs(b.s - (f.spot || 0)))
      .slice(0, 120)
      .map((st) => ({
        s: Number(st.s.toFixed(2)),
        g: Math.round(st.g),
        ...(typeof st.d === 'number' && st.d !== 0 ? { d: Math.round(st.d) } : {}),
      })),
  });

  const outFrames = [...dailyOut, ...intradayOut].sort((a, b) => a.t - b.t).map(compactFrame);

  const totalCount = rawFrames.length + alpacaFrames.length + vaultEntries.length + archivedFrames.length;
  const earliestCandidates: number[] = [];
  if (rawFrames.length > 0) earliestCandidates.push(rawFrames[0].t);
  if (alpacaFrames.length > 0) earliestCandidates.push(alpacaFrames[0].t);
  if (vaultEntries.length > 0) earliestCandidates.push(vaultEntries[0].ts);
  const allArch = loadArchivedGexDays(spec.id);
  if (allArch.length > 0) earliestCandidates.push(allArch[0].ts);
  const earliestMs = earliestCandidates.length > 0 ? Math.min(...earliestCandidates) : null;

  return {
    symbol: spec.id,
    days: clampedDays,
    timeframe_ms: tfMs,
    total_frames_recorded: totalCount,
    earliest_iso: earliestMs ? new Date(earliestMs).toISOString() : null,
    frames: outFrames,
  };
}

export async function buildHistoricalGexTimeline(spec: MarketSpec, days = 365): Promise<GexTimelineResponse> {
  const [cboeVol, spotBars] = await Promise.all([
    getCboeHistoricalVolSeries(),
    getYahooMaxDailySeries(spec.yahooFallbackSymbol),
  ]);

  const rvMap = computeRollingRv20(spotBars);
  const cutoffMs = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const filteredBars = cutoffMs > 0 ? spotBars.filter((b) => b.t >= cutoffMs) : spotBars;

  // Map archived EOD days + vault snapshots by ET trading date (preferring exact live Vault over EOD archive if same date)
  const archivedDays = loadArchivedGexDays(spec.id);
  const vaultEntries = loadGexVault(spec.id);
  const dayDataByDate = new Map<string, { ts: number; spot: number; vix?: number; vxn_proxy?: number; em_1sd?: number; net_gex: number; call_wall_nq: number | null; put_wall_nq: number | null; gamma_flip_nq: number | null; regime?: string }>();

  for (const a of archivedDays) {
    dayDataByDate.set(a.date, {
      ts: a.ts,
      spot: a.spot,
      vxn_proxy: a.ivPct,
      net_gex: a.netGex,
      call_wall_nq: a.callWall,
      put_wall_nq: a.putWall,
      gamma_flip_nq: a.gammaFlip,
      regime: a.netGex >= 0 ? 'Positive GEX Regime (Mean-Reverting)' : 'Negative GEX Regime (Volatile)',
    });
  }
  for (const v of vaultEntries) {
    const d = toEtTradingDateStr(v.ts);
    const prev = dayDataByDate.get(d);
    if (!prev || v.ts >= prev.ts) {
      dayDataByDate.set(d, {
        ts: v.ts,
        spot: v.spot,
        vix: v.vix,
        vxn_proxy: v.vxn_proxy,
        em_1sd: v.em_1sd,
        net_gex: v.net_gex,
        call_wall_nq: v.call_wall_nq,
        put_wall_nq: v.put_wall_nq,
        gamma_flip_nq: v.gamma_flip_nq,
        regime: v.regime,
      });
    }
  }

  const sortedVixDates = Object.keys(cboeVol.vixByDate).sort();
  const findNearestBefore = (dict: Record<string, number>, iso: string): number => {
    if (dict[iso]) return dict[iso];
    const dt = Date.parse(`${iso}T00:00:00Z`);
    for (let d = 1; d <= 5; d++) {
      const prevIso = new Date(dt - d * 86_400_000).toISOString().slice(0, 10);
      if (dict[prevIso]) return dict[prevIso];
    }
    return 0;
  };

  const maxChartPts = 420;
  const stride = filteredBars.length > maxChartPts ? Math.ceil(filteredBars.length / maxChartPts) : 1;

  const points: GexTimelinePoint[] = [];
  for (let i = 0; i < filteredBars.length; i++) {
    const b = filteredBars[i];
    const isEdge = i === 0 || i >= filteredBars.length - 3;
    const vault = dayDataByDate.get(b.date);
    if (stride > 1 && i % stride !== 0 && !isEdge && !vault) continue;

    const vix = findNearestBefore(cboeVol.vixByDate, b.date);
    const vxn = findNearestBefore(cboeVol.vxnByDate, b.date);
    const vvix = findNearestBefore(cboeVol.vvixByDate, b.date);
    const rv20 = rvMap.get(b.date) || 0;

    const ref = vault && (vault.vxn_proxy || 0) > 0
      ? { ivPct: vault.vxn_proxy!, label: 'Archive IV' }
      : pickReferenceVol(spec, vix, vxn, rv20);
    const emPct = ref.ivPct > 0 ? Number(((ref.ivPct / 100) * Math.sqrt(1 / 252) * 100).toFixed(3)) : 0;
    const emPoints = vault && (vault.em_1sd || 0) > 0
      ? Number(vault.em_1sd!.toFixed(2))
      : emPct > 0
        ? Number(((b.c * emPct) / 100).toFixed(2))
        : 0;

    points.push({
      date: b.date,
      t: b.t,
      spot: Number((vault?.spot || b.c).toFixed(2)),
      vix,
      vxn,
      vvix,
      rv20,
      em_pct: emPct,
      em_points: emPoints,
      upper_1sd: Number((b.c + emPoints).toFixed(2)),
      lower_1sd: Number((b.c - emPoints).toFixed(2)),
      regime: vault?.regime || classifyVolRegime(ref.ivPct || vix || 18, vvix || null),
      vault_net_gex: vault ? Number(vault.net_gex.toFixed(2)) : null,
      vault_call_wall: vault?.call_wall_nq ?? null,
      vault_put_wall: vault?.put_wall_nq ?? null,
      vault_gamma_flip: vault?.gamma_flip_nq ?? null,
    });
  }

  for (const [vDate, lastVault] of [...dayDataByDate.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-5)) {
    const existingIdx = points.findIndex((p) => p.date === vDate);
    if (existingIdx >= 0) {
      points[existingIdx].vault_net_gex = Number(lastVault.net_gex.toFixed(2));
      points[existingIdx].vault_call_wall = lastVault.call_wall_nq;
      points[existingIdx].vault_put_wall = lastVault.put_wall_nq;
      points[existingIdx].vault_gamma_flip = lastVault.gamma_flip_nq;
      if (lastVault.regime) points[existingIdx].regime = lastVault.regime;
    } else if (cutoffMs === 0 || lastVault.ts >= cutoffMs) {
      points.push({
        date: vDate,
        t: lastVault.ts,
        spot: Number((lastVault.spot || 0).toFixed(2)),
        vix: lastVault.vix || 0,
        vxn: lastVault.vxn_proxy || 0,
        vvix: 0,
        rv20: 0,
        em_pct: 0,
        em_points: Number((lastVault.em_1sd || 0).toFixed(2)),
        upper_1sd: Number(((lastVault.spot || 0) + (lastVault.em_1sd || 0)).toFixed(2)),
        lower_1sd: Number(((lastVault.spot || 0) - (lastVault.em_1sd || 0)).toFixed(2)),
        regime: lastVault.regime || 'Balanced Regime',
        vault_net_gex: Number(lastVault.net_gex.toFixed(2)),
        vault_call_wall: lastVault.call_wall_nq,
        vault_put_wall: lastVault.put_wall_nq,
        vault_gamma_flip: lastVault.gamma_flip_nq,
      });
    }
  }
  points.sort((a, b) => a.t - b.t);

  const vaultStats = getGexVaultStats(spec.id);
  const earliestSpot = spotBars[0]?.date || null;
  const earliestVix = sortedVixDates[0] || '1990-01-02';
  const earliestArch = archivedDays.length > 0 ? `${archivedDays[0].date}T21:00:00.000Z` : null;
  const combinedEarliest =
    vaultStats.earliestIso && earliestArch
      ? vaultStats.earliestIso < earliestArch
        ? vaultStats.earliestIso
        : earliestArch
      : vaultStats.earliestIso || earliestArch;

  return {
    symbol: spec.id,
    yahoo_symbol: spec.yahooFallbackSymbol,
    days,
    vol_source_label:
      spec.id === 'BTC'
        ? 'Deribit Opt (2018+) + 20d Realized Vol'
        : spec.id === 'NQ'
          ? 'QQQ EOD Chain OI + Cboe VXN (2009+)'
          : spec.id === 'ES'
            ? 'SPY EOD Chain OI + Cboe VIX (1990+)'
            : 'Cboe VIX (1990+) + VVIX (2006+)',
    earliest_spot_date: earliestSpot,
    earliest_vol_date: earliestVix,
    vault_count: vaultStats.count + archivedDays.length,
    vault_earliest_iso: combinedEarliest,
    points,
  };
}

export async function lookupHistoricalGexAt(
  spec: MarketSpec,
  targetTsMs: number,
  includeBsmFallback = false,
): Promise<HistoricalGexLookup> {
  const iso = new Date(targetTsMs).toISOString();
  const dateStr = iso.slice(0, 10);

  // 1. Check exact local GEX Vault first (±4 hours window)
  const vaultMatch = findVaultSnapshotAt(spec.id, targetTsMs, 4 * 3_600_000);
  if (vaultMatch) {
    return {
      symbol: spec.id,
      requested_ts: targetTsMs,
      resolved_iso: new Date(vaultMatch.ts).toISOString(),
      mode: 'vault_exact',
      source_label: `Recorded GEX Vault Snapshot (${spec.cboePrimary} OI)`,
      spot: vaultMatch.spot,
      vix: vaultMatch.vix,
      vxn_proxy: vaultMatch.vxn_proxy,
      vvix: 0,
      em_1sd: vaultMatch.em_1sd,
      upper_1sd: Number((vaultMatch.spot + vaultMatch.em_1sd).toFixed(2)),
      lower_1sd: Number((vaultMatch.spot - vaultMatch.em_1sd).toFixed(2)),
      net_gex: vaultMatch.net_gex,
      net_dex: vaultMatch.net_dex,
      call_wall_nq: vaultMatch.call_wall_nq,
      put_wall_nq: vaultMatch.put_wall_nq,
      gamma_flip_nq: vaultMatch.gamma_flip_nq,
      regime: vaultMatch.regime,
      gex_levels_top: vaultMatch.gex_levels_top,
      gex_surface: vaultMatch.gex_surface,
      note: 'Exact strike-level Cboe OI + BSM Gamma/Delta profile replayed from persistent server vault.',
    };
  }

  // Load multi-decade CBOE vol + Yahoo daily spot in parallel
  const [cboeVol, spotBars] = await Promise.all([
    getCboeHistoricalVolSeries(),
    getYahooMaxDailySeries(spec.yahooFallbackSymbol),
  ]);

  let matchedSpotBar: DailySpotBar | null = null;
  let bestSpotDiff = Number.POSITIVE_INFINITY;
  for (const b of spotBars) {
    const diff = Math.abs(b.t - targetTsMs);
    if (diff < bestSpotDiff) {
      bestSpotDiff = diff;
      matchedSpotBar = b;
    }
  }
  const rvMap = computeRollingRv20(spotBars);
  const effDate = matchedSpotBar?.date || dateStr;
  const findVol = (dict: Record<string, number>) => {
    if (dict[dateStr]) return dict[dateStr];
    if (dict[effDate]) return dict[effDate];
    for (let d = 1; d <= 5; d++) {
      const p = new Date(Date.parse(`${effDate}T00:00:00Z`) - d * 86_400_000).toISOString().slice(0, 10);
      if (dict[p]) return dict[p];
    }
    return 0;
  };
  const vix = findVol(cboeVol.vixByDate);
  const vxn = findVol(cboeVol.vxnByDate);
  const vvix = findVol(cboeVol.vvixByDate);
  const rv20 = matchedSpotBar ? rvMap.get(matchedSpotBar.date) || 0 : 0;

  // 2. Check free persistent multi-year EOD options archive (real historical option chain OI & GEX/DEX)
  const archDay = lookupArchivedGexDay(spec.id, targetTsMs);
  if (archDay) {
    const ref = pickReferenceVol(spec, vix, vxn, rv20);
    const ivPct = archDay.ivPct || ref.ivPct || vix || rv20 || 18;
    const em = Number((archDay.spot * (ivPct / 100) * Math.sqrt(1 / 252)).toFixed(2));
    return {
      symbol: spec.id,
      requested_ts: targetTsMs,
      resolved_iso: new Date(archDay.ts).toISOString(),
      mode: 'eod_archive',
      source_label: archDay.sourceLabel,
      spot: archDay.spot,
      vix,
      vxn_proxy: ivPct,
      vvix,
      em_1sd: em,
      upper_1sd: Number((archDay.spot + em).toFixed(2)),
      lower_1sd: Number((archDay.spot - em).toFixed(2)),
      net_gex: archDay.netGex,
      net_dex: archDay.netDex,
      call_wall_nq: archDay.callWall,
      put_wall_nq: archDay.putWall,
      gamma_flip_nq: archDay.gammaFlip,
      regime: archDay.netGex >= 0 ? 'Positive GEX Regime (Mean-Reverting)' : 'Negative GEX Regime (Volatile)',
      gex_levels_top: archivedDayToStrikeRows(archDay),
      gex_surface: [],
      note: `Real historical EOD options chain open interest & Greeks from ${archDay.sourceLabel}. Zero synthetic OI.`,
    };
  }

  // 3. For BTC, query Deribit Public Historical Option Trades & compute genuine historical flow-weighted GEX + 3D Surface
  if (spec.id === 'BTC') {
    const deribit = await fetchDeribitHistoricalOptionGex('BTC', targetTsMs);
    if (deribit && deribit.gexRows.length >= 4) {
      const useVol = deribit.ivPct > 0 ? deribit.ivPct : rv20 || vxn || vix || 55;
      const em = Number((deribit.spot * (useVol / 100) * Math.sqrt(1 / 252)).toFixed(2));
      return {
        symbol: spec.id,
        requested_ts: targetTsMs,
        resolved_iso: iso,
        mode: 'deribit_flow',
        source_label: `Deribit Historical Option Trades (${deribit.tradesCount} trades) + BSM Γ/Δ`,
        spot: deribit.spot,
        vix,
        vxn_proxy: useVol,
        vvix,
        em_1sd: em,
        upper_1sd: Number((deribit.spot + em).toFixed(2)),
        lower_1sd: Number((deribit.spot - em).toFixed(2)),
        net_gex: deribit.netGex,
        net_dex: deribit.netDex,
        call_wall_nq: deribit.callWall,
        put_wall_nq: deribit.putWall,
        gamma_flip_nq: deribit.gammaFlip,
        regime: deribit.netGex >= 0 ? 'Positive Flow Gamma (Mean-Reverting)' : 'Negative Flow Gamma (Volatile)',
        gex_levels_top: deribit.gexRows,
        gex_surface: deribit.gexSurface,
        note: `Constructed directly from ${deribit.tradesCount.toLocaleString()} real historical Deribit ${spec.id} option trades within 24h of ${dateStr} + Black-Scholes Greeks.`,
      };
    }
  }

  // 4. Verified Cboe Volatility + 1-SD Expected Move + Spot Archive (NO synthetic OI fabrication when real chain is unavailable)
  const spot = matchedSpotBar?.c || 0;
  const ref = pickReferenceVol(spec, vix, vxn, rv20);
  const ivProxy = ref.ivPct;
  const em = spot > 0 && ivProxy > 0 ? Number((spot * (ivProxy / 100) * Math.sqrt(1 / 252)).toFixed(2)) : 0;

  return {
    symbol: spec.id,
    requested_ts: targetTsMs,
    resolved_iso: matchedSpotBar ? `${matchedSpotBar.date}T21:00:00Z` : iso,
    mode: includeBsmFallback ? 'cboe_vol_only' : 'cboe_vol_archive',
    source_label: `${ref.label} (${effDate}) + Yahoo ${spec.yahooFallbackSymbol}`,
    spot,
    vix,
    vxn_proxy: ivProxy,
    vvix,
    em_1sd: em,
    upper_1sd: Number((spot + em).toFixed(2)),
    lower_1sd: Number((spot - em).toFixed(2)),
    net_gex: null,
    net_dex: null,
    call_wall_nq: null,
    put_wall_nq: null,
    gamma_flip_nq: null,
    regime: classifyVolRegime(ivProxy || vix || 18, vvix || null),
    gex_levels_top: [],
    gex_surface: [],
    note: `Verified ${dateStr} historical Spot, ${ref.label}, VVIX & 1-SD Expected Move. Free public EOD options OI is not published for this specific asset/date; left blank without synthetic OI.`,
  };
}

// ---------- HISTORICAL BACKTESTER: AVAILABLE DAYS & FULL GEX/DEX/GREEKS TIMELINE ----------

function isCryptoMarket(spec: MarketSpec): boolean {
  return spec.id === 'BTC';
}

function getPointMultiplier(spec: MarketSpec): number {
  if (spec.id === 'NQ') return 20;
  if (spec.id === 'ES') return 50;
  if (spec.id === 'GC') return 100;
  return 1;
}

export async function getBacktestAvailability(
  spec: MarketSpec,
  cachedBacktestDays: string[] = [],
): Promise<BacktestAvailabilityResponse> {
  ensureDirs();
  const [cboeVol, spotBars] = await Promise.all([
    getCboeHistoricalVolSeries(),
    getYahooMaxDailySeries(spec.yahooFallbackSymbol),
  ]);

  const crypto = isCryptoMarket(spec);
  const isGold = spec.id === 'GC';
  const todayIso = new Date().toISOString().slice(0, 10);
  const availableSet = new Set<string>();

  if (crypto) {
    // Binance Vision daily/monthly klines + OKX continuous 24/7 since Aug 2017
    const startIso = '2017-08-17';
    let cur = Date.parse(`${startIso}T00:00:00Z`);
    const end = Date.parse(`${todayIso}T00:00:00Z`);
    while (cur <= end) {
      availableSet.add(new Date(cur).toISOString().slice(0, 10));
      cur += 86_400_000;
    }
  } else {
    for (const b of spotBars) {
      if (b.date && b.c > 0) availableSet.add(b.date);
    }
  }

  const vaultEntries = loadGexVault(spec.id);
  const archivedDays = loadArchivedGexDays(spec.id);
  const vaultDaysSet = new Set<string>();
  for (const a of archivedDays) {
    vaultDaysSet.add(a.date);
    availableSet.add(a.date);
  }
  for (const v of vaultEntries) {
    const d = new Date(v.ts).toISOString().slice(0, 10);
    vaultDaysSet.add(d);
    availableSet.add(d);
  }
  availableSet.add(todayIso);

  const availableDays = [...availableSet].sort();
  const earliestDate = availableDays[0] || todayIso;
  const latestDate = availableDays[availableDays.length - 1] || todayIso;
  const agoIso = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
  const clampStart = (minIso: string) => (minIso > earliestDate ? minIso : earliestDate);

  const paxgStart = '2020-09-01';
  const timeframes: BacktestTimeframeWindow[] = [
    {
      timeframe: '1m',
      supported: true,
      earliest_date: crypto ? earliestDate : isGold ? clampStart(paxgStart) : clampStart(agoIso(6)),
      latest_date: latestDate,
      max_lookback_days: crypto ? 3650 : isGold ? 1800 : 7,
      has_footprint: crypto || isGold,
      source_note: crypto
        ? 'Binance Vision 1m + aggTrades exact footprint (2017+) · OKX'
        : isGold
          ? 'Hyperliquid GOLD + Binance PAXGUSDT 1m + aggTrades (2020+)'
          : 'Hyperliquid 5k bars + Yahoo 1m (7d horizon)',
    },
    {
      timeframe: '5m',
      supported: true,
      earliest_date: crypto ? earliestDate : isGold ? clampStart(paxgStart) : clampStart(agoIso(58)),
      latest_date: latestDate,
      max_lookback_days: crypto ? 3650 : isGold ? 1800 : 58,
      has_footprint: crypto || isGold,
      source_note: crypto
        ? 'Binance Vision 1m resampled + OKX 5m'
        : isGold
          ? 'Hyperliquid + PAXGUSDT 1m resampled + OKX XAUT (2020+)'
          : 'Hyperliquid 5k bars + Yahoo 5m (58d horizon)',
    },
    {
      timeframe: '15m',
      supported: true,
      earliest_date: crypto ? earliestDate : isGold ? clampStart(paxgStart) : clampStart(agoIso(58)),
      latest_date: latestDate,
      max_lookback_days: crypto ? 3650 : isGold ? 1800 : 58,
      has_footprint: crypto || isGold,
      source_note: crypto
        ? 'Binance Vision 1m resampled to 15m'
        : isGold
          ? 'Hyperliquid + PAXGUSDT / OKX XAUT (2020+)'
          : 'Hyperliquid 50d + Yahoo 15m (58d horizon)',
    },
    {
      timeframe: '30m',
      supported: true,
      earliest_date: crypto ? earliestDate : isGold ? clampStart(paxgStart) : clampStart(agoIso(100)),
      latest_date: latestDate,
      max_lookback_days: crypto ? 3650 : isGold ? 1800 : 100,
      has_footprint: crypto || isGold,
      source_note: crypto
        ? 'Binance Vision 1m resampled to 30m'
        : isGold
          ? 'Hyperliquid + PAXGUSDT / OKX XAUT (2020+)'
          : 'Hyperliquid 5k bars (~100d) + Yahoo 30m',
    },
    {
      timeframe: '1h',
      supported: true,
      earliest_date: crypto ? earliestDate : isGold ? clampStart(paxgStart) : clampStart(agoIso(720)),
      latest_date: latestDate,
      max_lookback_days: crypto ? 3650 : isGold ? 1800 : 720,
      has_footprint: crypto || isGold,
      source_note: crypto
        ? 'Binance Vision 1m resampled to 1h'
        : isGold
          ? 'PAXGUSDT / OKX XAUT + Yahoo 1h (2020+)'
          : 'Hyperliquid + Yahoo 1h (720d horizon)',
    },
    {
      timeframe: '4h',
      supported: true,
      earliest_date: crypto ? earliestDate : isGold ? clampStart(paxgStart) : clampStart(agoIso(820)),
      latest_date: latestDate,
      max_lookback_days: crypto ? 3650 : isGold ? 1800 : 820,
      has_footprint: crypto || isGold,
      source_note: crypto
        ? 'Binance Vision 1m resampled to 4h'
        : isGold
          ? 'PAXGUSDT / OKX XAUT + Hyperliquid 4h (2020+)'
          : 'Hyperliquid 5k bars (~820d) + Yahoo 1h->4h',
    },
    {
      timeframe: '1d',
      supported: true,
      earliest_date: earliestDate,
      latest_date: latestDate,
      max_lookback_days: 10_000,
      has_footprint: crypto || isGold,
      source_note: crypto ? 'Binance Vision + OKX + Yahoo daily' : 'Yahoo Finance Daily + Cboe VIX/VXN (2000+)',
    },
  ];

  const vixDates = Object.keys(cboeVol.vixByDate).sort();
  const volumeDaysSet = new Set<string>();
  const orderflowDaysSet = new Set<string>();
  const dukaDays = listCachedDukascopyDays(spec.id);
  const alpacaOfDays = listCachedAlpacaOrderflowDays(spec.id);
  const binAggDays = listCachedBinanceAggDays(spec.id);
  const dukaSpec = getDukascopySpec(spec.id);
  const alpacaOn = isAlpacaConfigured();

  const footprintEarliestCandidates = [
    dukaSpec?.earliestDate || null,
    crypto ? '2017-08-17' : isGold ? '2020-09-01' : null,
  ].filter((d): d is string => Boolean(d)).sort();
  const footprintEarliest = footprintEarliestCandidates[0] || null;

  if (crypto) {
    // Binance Vision daily/monthly klines + aggTrades & Dukascopy btcusd continuous 24/7 since May 2017
    for (const d of availableDays) {
      if (d >= (footprintEarliest || '2017-05-07')) {
        volumeDaysSet.add(d);
        orderflowDaysSet.add(d);
      }
    }
  } else {
    for (const b of spotBars) {
      if (b.date && b.c > 0) {
        volumeDaysSet.add(b.date);
      }
    }
    // Include forever-free zero-key Dukascopy tick-by-tick Bid/Ask history (NQ 2013+, ES 2012+, GC 2003+)
    if (footprintEarliest) {
      let cur = Date.parse(`${footprintEarliest}T00:00:00Z`);
      const end = Date.parse(`${todayIso}T00:00:00Z`);
      while (cur <= end) {
        const dt = new Date(cur);
        const dow = dt.getUTCDay();
        if (dow !== 0 && dow !== 6) {
          orderflowDaysSet.add(dt.toISOString().slice(0, 10));
        }
        cur += 86_400_000;
      }
    }
  }

  for (const cd of cachedBacktestDays) {
    volumeDaysSet.add(cd);
  }
  const footprintCachedSet = new Set<string>(cachedBacktestDays);
  for (const dd of dukaDays) {
    volumeDaysSet.add(dd);
    orderflowDaysSet.add(dd);
    footprintCachedSet.add(dd);
  }
  for (const ad of alpacaOfDays) {
    volumeDaysSet.add(ad);
    orderflowDaysSet.add(ad);
    footprintCachedSet.add(ad);
  }
  for (const bad of binAggDays) {
    volumeDaysSet.add(bad);
    orderflowDaysSet.add(bad);
    footprintCachedSet.add(bad);
  }
  const footprintCachedSorted = [...footprintCachedSet].sort();
  const footprintLatest = footprintCachedSorted[footprintCachedSorted.length - 1] || null;
  const footprintSources = [
    dukaSpec ? `Dukascopy (${dukaSpec.instrument})` : null,
    crypto ? 'Binance Vision (BTCUSDT)' : isGold ? 'Binance Vision (PAXGUSDT)' : null,
    alpacaOn && !crypto ? `Alpaca IEX (${spec.id === 'NQ' ? 'QQQ' : spec.id === 'ES' ? 'SPY' : 'GLD'})` : null,
  ].filter(Boolean).join(' · ');

  const greeksDays = [...vaultDaysSet].sort();
  const volumeDays = [...volumeDaysSet].sort();
  const orderflowDays = [...orderflowDaysSet].sort();
  const matchedDays = greeksDays.filter((d) => volumeDaysSet.has(d));

  const ivIdx = getVolatilityIndexSummary(spec.id);
  const ivNote = ivIdx.available
    ? ` Plus ${ivIdx.count.toLocaleString()}d ${ivIdx.label} (${ivIdx.earliestDate} → ${ivIdx.latestDate}).`
    : '';

  const freeDataNote = crypto
    ? `BTC has ${orderflowDays.length.toLocaleString()}d forever-free footprint history (${footprintEarliest}+ · ${footprintCachedSorted.length}d cached) via Dukascopy btcusd & Binance Vision aggTrades, Deribit rolling 2y options, and Deribit DVOL (2021+).${ivNote}`
    : isGold
      ? `GC has ${orderflowDays.length.toLocaleString()}d forever-free footprint history (${footprintEarliest}+ · ${footprintCachedSorted.length}d cached) via Dukascopy XAUUSD & Binance PAXGUSDT aggTrades, plus GLD options and FRED GVZCLS gold IV (2008+).${ivNote}`
      : `${spec.id} has ${orderflowDays.length.toLocaleString()}d forever-free footprint history (${footprintEarliest}+ · ${footprintCachedSorted.length}d cached) via Dukascopy ${dukaSpec?.instrument || ''}, daily GEX/options (2008+), and Yahoo/Stooq daily (2000+).`;

  return {
    symbol: spec.id,
    yahoo_symbol: spec.yahooFallbackSymbol,
    is_crypto: crypto,
    point_multiplier: getPointMultiplier(spec),
    available_days: availableDays,
    earliest_date: earliestDate,
    latest_date: latestDate,
    vault_days: greeksDays,
    deribit_earliest_date: spec.id === 'BTC' ? '2018-04-01' : null,
    cboe_vol_earliest_date: vixDates[0] || '1990-01-02',
    cached_backtest_days: cachedBacktestDays,
    timeframes,
    greeks_days: greeksDays,
    volume_days: volumeDays,
    orderflow_days: orderflowDays,
    matched_days: matchedDays,
    greeks_earliest_date: greeksDays[0] || null,
    volume_earliest_date: volumeDays[0] || null,
    orderflow_earliest_date: orderflowDays[0] || null,
    matched_count: matchedDays.length,
    free_data_note: freeDataNote,
    iv_index_label: ivIdx.label,
    iv_index_days: ivIdx.count,
    iv_index_earliest: ivIdx.earliestDate,
    iv_index_latest: ivIdx.latestDate,
    iv_index_value: ivIdx.latestValue,
    footprint_cached_days: footprintCachedSorted.length,
    footprint_available_days: orderflowDays.length,
    footprint_earliest_date: footprintEarliest,
    footprint_latest_date: footprintLatest,
    footprint_sources: footprintSources || null,
  };
}

export async function buildHistoricalGreeksTimelineRange(
  spec: MarketSpec,
  startDate: string,
  endDate: string,
  rf1m = 0.043,
): Promise<HistoricalGreekProfile[]> {
  ensureDirs();
  const safeStart = startDate.slice(0, 10);
  const safeEnd = endDate.slice(0, 10);
  const todayIso = new Date().toISOString().slice(0, 10);
  const btDir = getBacktestDir(spec.id);
  fs.mkdirSync(btDir, { recursive: true });
  const cacheFile = path.join(btDir, `${spec.id}_greeks_${safeStart}_to_${safeEnd}.json.gz`);

  if (fs.existsSync(cacheFile)) {
    try {
      const stat = fs.statSync(cacheFile);
      const isPurePast = safeEnd < todayIso;
      if (isPurePast || Date.now() - stat.mtimeMs < 600_000) {
        const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf-8'));
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // ignore corrupt cache
    }
  }

  // Ensure archive backfill is running (and briefly await quick 2026 EOD sources if archive is currently empty)
  const archBefore = loadArchivedGexDays(spec.id);
  const backfillPromise = ensureHistoricalGexBackfill(spec.id, fetchDeribitHistoricalOptionGex);
  if (archBefore.length === 0) {
    await Promise.race([backfillPromise, new Promise((r) => setTimeout(r, 4_000))]);
  }

  const [cboeVol, spotBars] = await Promise.all([
    getCboeHistoricalVolSeries(),
    getYahooMaxDailySeries(spec.yahooFallbackSymbol),
  ]);

  const rvMap = computeRollingRv20(spotBars);
  const spotByDate = new Map<string, DailySpotBar>();
  for (const b of spotBars) spotByDate.set(b.date, b);

  const archivedDays = loadArchivedGexDays(spec.id);
  const archiveByDate = new Map<string, ArchivedGexDay>();
  for (const a of archivedDays) archiveByDate.set(a.date, a);

  // Index recorded exact GEX Vault entries by date
  const vaultEntries = loadGexVault(spec.id);
  const vaultByDate = new Map<string, GexVaultEntry>();
  for (const v of vaultEntries) {
    const d = new Date(v.ts).toISOString().slice(0, 10);
    const prev = vaultByDate.get(d);
    if (!prev || v.ts > prev.ts) vaultByDate.set(d, v);
  }

  const findNearestVol = (dict: Record<string, number>, iso: string): number => {
    if (dict[iso]) return dict[iso];
    const dt = Date.parse(`${iso}T00:00:00Z`);
    for (let d = 1; d <= 6; d++) {
      const p = new Date(dt - d * 86_400_000).toISOString().slice(0, 10);
      if (dict[p]) return dict[p];
    }
    return 0;
  };

  // Enumerate all dates in range
  const startMs = Date.parse(`${safeStart}T00:00:00Z`);
  const endMs = Date.parse(`${safeEnd}T00:00:00Z`);
  const dates: string[] = [];
  for (let t = startMs; t <= endMs; t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (spotByDate.has(d) || vaultByDate.has(d) || archiveByDate.has(d) || isCryptoMarket(spec) || d === todayIso) {
      dates.push(d);
    }
  }
  if (dates.length === 0) dates.push(safeEnd);

  // For BTC, fill any missing days within range using Deribit public historical option trades (up to 16 days synchronously)
  const deribitByDate = new Map<string, Awaited<ReturnType<typeof fetchDeribitHistoricalOptionGex>>>();
  if (spec.id === 'BTC') {
    const missingBtc = dates.filter((d) => !vaultByDate.has(d) && !archiveByDate.has(d));
    const stride = Math.max(1, Math.ceil(missingBtc.length / 12));
    const sampleDates = missingBtc.filter((_, idx) => idx % stride === 0).slice(0, 12);
    await Promise.all(
      sampleDates.map(async (d) => {
        const ts = Date.parse(`${d}T16:00:00Z`);
        if (ts >= Date.parse('2018-04-01T00:00:00Z') && ts <= Date.now()) {
          const der = await fetchDeribitHistoricalOptionGex('BTC', ts, rf1m);
          if (der) deribitByDate.set(d, der);
        }
      }),
    );
  }

  let lastKnownSpot = spotBars.length ? spotBars[spotBars.length - 1].c : 100;
  let lastKnownRv = 20;
  const profiles: HistoricalGreekProfile[] = [];

  for (const d of dates) {
    const spotBar = spotByDate.get(d);
    if (spotBar && spotBar.c > 0) lastKnownSpot = spotBar.c;
    const rv20 = rvMap.get(d) || lastKnownRv;
    if (rvMap.get(d)) lastKnownRv = rvMap.get(d)!;

    const vix = findNearestVol(cboeVol.vixByDate, d);
    const vxn = findNearestVol(cboeVol.vxnByDate, d);
    const vvix = findNearestVol(cboeVol.vvixByDate, d);
    const vault = vaultByDate.get(d);
    const arch = archiveByDate.get(d);
    const der = deribitByDate.get(d);
    const ts = Date.parse(`${d}T21:00:00Z`);

    if (vault) {
      const ivPct = vault.vxn_proxy || vxn || vix || rv20;
      const atm = computeBsmGreeks(vault.spot, vault.spot, 7 / 365, Math.max(ivPct / 100, 0.08), true, rf1m, spec.divYield);
      const em = vault.em_1sd || Number((vault.spot * (ivPct / 100) * Math.sqrt(1 / 252)).toFixed(2));
      profiles.push({
        ts: vault.ts,
        date: d,
        mode: 'vault_exact',
        source_label: `Recorded Cboe GEX Vault (${spec.cboePrimary})`,
        spot: vault.spot,
        vix: vault.vix || vix,
        iv_pct: Number(ivPct.toFixed(2)),
        vvix,
        rv20,
        em_1sd: em,
        upper_1sd: Number((vault.spot + em).toFixed(2)),
        lower_1sd: Number((vault.spot - em).toFixed(2)),
        net_gex: vault.net_gex,
        net_dex: vault.net_dex,
        net_vanna: vault.net_vanna ?? null,
        net_charm: vault.net_charm ?? null,
        net_vega: vault.net_vega ?? null,
        net_theta: vault.net_theta ?? null,
        call_wall_nq: vault.call_wall_nq,
        put_wall_nq: vault.put_wall_nq,
        gamma_flip_nq: vault.gamma_flip_nq,
        regime: vault.regime,
        atm_delta: vault.atm_delta ?? Number(atm.delta.toFixed(4)),
        atm_gamma: vault.atm_gamma ?? Number(atm.gamma.toFixed(6)),
        atm_vega: vault.atm_vega ?? Number(atm.vega.toFixed(2)),
        atm_theta: vault.atm_theta ?? Number(atm.theta.toFixed(2)),
        atm_vanna: vault.atm_vanna ?? Number(atm.vanna.toFixed(4)),
        atm_charm: vault.atm_charm ?? Number(atm.charm.toFixed(4)),
        strike_rows: [...vault.gex_levels_top]
          .sort((a, b) => Math.abs(a.nq_strike - vault.spot) - Math.abs(b.nq_strike - vault.spot))
          .slice(0, 160)
          .sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)),
      });
      continue;
    }

    if (arch && arch.strikes.length > 0) {
      const ref = pickReferenceVol(spec, vix, vxn, rv20);
      const ivPct = arch.ivPct || ref.ivPct || vix || rv20 || 18;
      const atm = computeBsmGreeks(arch.spot, arch.spot, 7 / 365, Math.max(ivPct / 100, 0.08), true, rf1m, spec.divYield);
      const em = Number((arch.spot * (ivPct / 100) * Math.sqrt(1 / 252)).toFixed(2));
      profiles.push({
        ts: arch.ts,
        date: d,
        mode: arch.sourceKind === 'deribit' ? 'deribit_flow' : 'eod_archive',
        source_label: arch.sourceLabel,
        spot: arch.spot,
        vix,
        iv_pct: Number(ivPct.toFixed(2)),
        vvix,
        rv20,
        em_1sd: em,
        upper_1sd: Number((arch.spot + em).toFixed(2)),
        lower_1sd: Number((arch.spot - em).toFixed(2)),
        net_gex: arch.netGex,
        net_dex: arch.netDex,
        net_vanna: arch.netVanna ?? null,
        net_charm: arch.netCharm ?? null,
        net_vega: arch.netVega ?? null,
        net_theta: arch.netTheta ?? null,
        call_wall_nq: arch.callWall,
        put_wall_nq: arch.putWall,
        gamma_flip_nq: arch.gammaFlip,
        regime: arch.netGex >= 0 ? 'Positive GEX Regime (Mean-Reverting)' : 'Negative GEX Regime (Volatile)',
        atm_delta: Number(atm.delta.toFixed(4)),
        atm_gamma: Number(atm.gamma.toFixed(6)),
        atm_vega: Number(atm.vega.toFixed(2)),
        atm_theta: Number(atm.theta.toFixed(2)),
        atm_vanna: Number(atm.vanna.toFixed(4)),
        atm_charm: Number(atm.charm.toFixed(4)),
        strike_rows: archivedDayToStrikeRows(arch)
          .sort((a, b) => Math.abs(a.nq_strike - arch.spot) - Math.abs(b.nq_strike - arch.spot))
          .slice(0, 160)
          .sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)),
      });
      continue;
    }

    if (der && der.gexRows.length > 0) {
      const ivPct = der.ivPct || rv20 || 55;
      const em = Number((der.spot * (ivPct / 100) * Math.sqrt(1 / 252)).toFixed(2));
      profiles.push({
        ts,
        date: d,
        mode: 'deribit_flow',
        source_label: `Deribit Historical Option Trades (${der.tradesCount}) + BSM Greeks`,
        spot: der.spot,
        vix,
        iv_pct: Number(ivPct.toFixed(2)),
        vvix,
        rv20,
        em_1sd: em,
        upper_1sd: Number((der.spot + em).toFixed(2)),
        lower_1sd: Number((der.spot - em).toFixed(2)),
        net_gex: der.netGex,
        net_dex: der.netDex,
        net_vanna: der.netVanna,
        net_charm: der.netCharm,
        net_vega: der.netVega,
        net_theta: der.netTheta,
        call_wall_nq: der.callWall,
        put_wall_nq: der.putWall,
        gamma_flip_nq: der.gammaFlip,
        regime: der.netGex >= 0 ? 'Positive Flow Gamma (Mean-Reverting)' : 'Negative Flow Gamma (Volatile)',
        atm_delta: der.atmDelta,
        atm_gamma: der.atmGamma,
        atm_vega: der.atmVega,
        atm_theta: der.atmTheta,
        atm_vanna: der.atmVanna,
        atm_charm: der.atmCharm,
        strike_rows: [...der.gexRows]
          .sort((a, b) => Math.abs(a.nq_strike - der.spot) - Math.abs(b.nq_strike - der.spot))
          .slice(0, 160)
          .sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)),
      });
      continue;
    }

    // Honest Volatility-Only fallback (never fabricates fake strike OI when real historical option chain OI isn't archived)
    const spot = spotBar?.c || lastKnownSpot;
    const ref = pickReferenceVol(spec, vix, vxn, rv20);
    const ivPct = ref.ivPct || vix || rv20 || 18;
    const em = spot > 0 ? Number((spot * (ivPct / 100) * Math.sqrt(1 / 252)).toFixed(2)) : 0;
    const atm = computeBsmGreeks(spot, spot, 7 / 365, Math.max(ivPct / 100, 0.08), true, rf1m, spec.divYield);

    profiles.push({
      ts,
      date: d,
      mode: 'cboe_vol_only',
      source_label: `${ref.label} + Spot (No Free OI Archive)`,
      spot,
      vix,
      iv_pct: Number(ivPct.toFixed(2)),
      vvix,
      rv20,
      em_1sd: em,
      upper_1sd: Number((spot + em).toFixed(2)),
      lower_1sd: Number((spot - em).toFixed(2)),
      net_gex: null,
      net_dex: null,
      net_vanna: null,
      net_charm: null,
      net_vega: null,
      net_theta: null,
      call_wall_nq: null,
      put_wall_nq: null,
      gamma_flip_nq: null,
      regime: classifyVolRegime(ivPct, vvix || null),
      atm_delta: Number(atm.delta.toFixed(4)),
      atm_gamma: Number(atm.gamma.toFixed(6)),
      atm_vega: Number(atm.vega.toFixed(2)),
      atm_theta: Number(atm.theta.toFixed(2)),
      atm_vanna: Number(atm.vanna.toFixed(4)),
      atm_charm: Number(atm.charm.toFixed(4)),
      strike_rows: [],
    });
  }

  // Only persist cache when not mid-backfill or pure past without missing EOD days
  if (profiles.length > 0 && (archBefore.length > 0 || safeEnd < '2023-01-01')) {
    try {
      const tmp = `${cacheFile}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(profiles)));
      fs.renameSync(tmp, cacheFile);
    } catch {
      // ignore disk errors
    }
  }

  return profiles;
}

