import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { getHistoricalRates, type InstrumentType, type JsonItemTick } from 'dukascopy-node';
import { ensureDataDirs, getCandleDukascopyDir, sanitizeToken } from './dataPaths.ts';

export interface DukascopyArchivedTick {
  px: number;
  sz: number;
  aggressor: 'ASK_BUY' | 'BID_SELL';
  time: number;
}

export interface DukascopyArchivedBar {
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

export interface DukascopyInstrumentSpec {
  symbol: 'NQ' | 'ES' | 'GC' | 'BTC';
  instrument: InstrumentType;
  label: string;
  earliestDate: string;
  tickStep: number;
}

export const DUKASCOPY_MARKET_MAP: Record<string, DukascopyInstrumentSpec> = {
  NQ: {
    symbol: 'NQ',
    instrument: 'usatechidxusd',
    label: 'USATECHIDXUSD (Nasdaq-100 CFD proxy)',
    earliestDate: '2013-01-01',
    tickStep: 0.25,
  },
  ES: {
    symbol: 'ES',
    instrument: 'usa500idxusd',
    label: 'USA500IDXUSD (S&P 500 CFD proxy)',
    earliestDate: '2012-01-16',
    tickStep: 0.25,
  },
  GC: {
    symbol: 'GC',
    instrument: 'xauusd',
    label: 'XAUUSD (Spot Gold proxy)',
    earliestDate: '2003-05-05',
    tickStep: 0.1,
  },
  BTC: {
    symbol: 'BTC',
    instrument: 'btcusd',
    label: 'BTCUSD (Bitcoin spot CFD proxy)',
    earliestDate: '2017-05-07',
    tickStep: 0.5,
  },
};

const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS_PER_IMPORT = 31;
const dayFileInFlight = new Map<string, Promise<DukascopyDayBundle | null>>();

interface DukascopyDayBundle {
  date: string;
  symbol: string;
  instrument: string;
  source: 'dukascopy_tick_proxy';
  rawTickCount: number;
  ticks: DukascopyArchivedTick[];
  bars1m: DukascopyArchivedBar[];
}

function getDayFilePath(symbol: string, dateStr: string): string {
  const safeSym = sanitizeToken(symbol);
  const safeDate = dateStr.replace(/[^0-9-]/g, '');
  return path.join(getCandleDukascopyDir(safeSym), `${safeSym}_dukascopy_${safeDate}.json.gz`);
}

function snapPrice(px: number, step: number): number {
  if (!Number.isFinite(px) || px <= 0) return 0;
  const inv = 1 / step;
  return Math.round(px * inv) / inv;
}

export function getDukascopySpec(symbol: string): DukascopyInstrumentSpec | null {
  const key = String(symbol || '').toUpperCase().trim();
  return DUKASCOPY_MARKET_MAP[key] || null;
}

export function listCachedDukascopyDays(symbol: string): string[] {
  ensureDataDirs();
  const safeSym = sanitizeToken(symbol);
  const dir = getCandleDukascopyDir(safeSym);
  if (!fs.existsSync(dir)) return [];
  const re = new RegExp(`^${safeSym}_dukascopy_(\\d{4}-\\d{2}-\\d{2})\\.json\\.gz$`);
  const dates: string[] = [];
  for (const f of fs.readdirSync(dir)) {
    const m = re.exec(f);
    if (m) dates.push(m[1]);
  }
  return dates.sort();
}

export function readCachedDukascopyDay(symbol: string, dateStr: string): DukascopyDayBundle | null {
  ensureDataDirs();
  if (!SAFE_DATE_RE.test(dateStr)) return null;
  const fp = getDayFilePath(symbol, dateStr);
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(fp)).toString('utf-8')) as DukascopyDayBundle;
    if (parsed && Array.isArray(parsed.ticks) && Array.isArray(parsed.bars1m)) {
      return parsed;
    }
  } catch {
    // ignore corrupt cache file
  }
  return null;
}

/**
 * Loads cached Dukascopy tick-rule footprints within [startMs, endMs].
 * Optional `futuresPriceByDate` shifts each day's CFD prices onto the futures basis.
 */
export function loadDukascopyTicksInRange(
  symbol: string,
  startMs: number,
  endMs: number,
  futuresPriceByDate?: Map<string, number>,
): DukascopyArchivedTick[] {
  const spec = getDukascopySpec(symbol);
  if (!spec || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];

  const cachedDays = listCachedDukascopyDays(spec.symbol);
  if (cachedDays.length === 0) return [];
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  const endDate = new Date(endMs).toISOString().slice(0, 10);

  const out: DukascopyArchivedTick[] = [];
  for (const d of cachedDays) {
    if (d < startDate || d > endDate) continue;
    const bundle = readCachedDukascopyDay(spec.symbol, d);
    if (!bundle || bundle.bars1m.length === 0) continue;

    let offset = 0;
    const futClose = futuresPriceByDate?.get(d);
    if (futClose && futClose > 0) {
      const cfdClose = bundle.bars1m[bundle.bars1m.length - 1].c;
      if (cfdClose > 0) {
        const diff = futClose - cfdClose;
        // Sanity check: only align if CFD & futures are within 15% of each other
        if (Math.abs(diff) / cfdClose <= 0.15) {
          offset = diff;
        }
      }
    }

    for (const tk of bundle.ticks) {
      if (tk.time < startMs || tk.time > endMs) continue;
      out.push({
        px: offset !== 0 ? snapPrice(tk.px + offset, spec.tickStep) : tk.px,
        sz: tk.sz,
        aggressor: tk.aggressor,
        time: tk.time,
      });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

/**
 * Loads cached Dukascopy 1m OHLCV bars (with tick-rule takerBuyQuoteVol) within [startMs, endMs].
 */
export function loadDukascopy1mBarsInRange(
  symbol: string,
  startMs: number,
  endMs: number,
  futuresPriceByDate?: Map<string, number>,
): DukascopyArchivedBar[] {
  const spec = getDukascopySpec(symbol);
  if (!spec || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];

  const cachedDays = listCachedDukascopyDays(spec.symbol);
  if (cachedDays.length === 0) return [];
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  const endDate = new Date(endMs).toISOString().slice(0, 10);

  const out: DukascopyArchivedBar[] = [];
  for (const d of cachedDays) {
    if (d < startDate || d > endDate) continue;
    const bundle = readCachedDukascopyDay(spec.symbol, d);
    if (!bundle || bundle.bars1m.length === 0) continue;

    let offset = 0;
    const futClose = futuresPriceByDate?.get(d);
    if (futClose && futClose > 0) {
      const cfdClose = bundle.bars1m[bundle.bars1m.length - 1].c;
      if (cfdClose > 0 && Math.abs(futClose - cfdClose) / cfdClose <= 0.15) {
        offset = futClose - cfdClose;
      }
    }

    for (const b of bundle.bars1m) {
      if (b.T < startMs || b.t > endMs) continue;
      if (offset === 0) {
        out.push(b);
      } else {
        out.push({
          ...b,
          o: snapPrice(b.o + offset, spec.tickStep),
          h: snapPrice(b.h + offset, spec.tickStep),
          l: snapPrice(b.l + offset, spec.tickStep),
          c: snapPrice(b.c + offset, spec.tickStep),
        });
      }
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Converts raw Dukascopy bid/ask ticks into:
 * - Losslessly minute+price+aggressor aggregated ArchivedTick[] using the quote/tick rule
 * - Clean 1m OHLCV bars with takerBuyQuoteVol for instant multi-timeframe footprint resampling
 */
function aggregateDukascopyTicks(
  rawTicks: JsonItemTick[],
  spec: DukascopyInstrumentSpec,
  dateStr: string,
): DukascopyDayBundle | null {
  if (!Array.isArray(rawTicks) || rawTicks.length === 0) return null;

  const sorted = [...rawTicks]
    .filter((tk) => Number.isFinite(tk.timestamp) && tk.timestamp > 0)
    .sort((a, b) => a.timestamp - b.timestamp);
  if (sorted.length === 0) return null;

  const tickAgg = new Map<string, DukascopyArchivedTick>();
  const barAgg = new Map<
    number,
    {
      t: number;
      T: number;
      o: number;
      h: number;
      l: number;
      c: number;
      v: number;
      n: number;
      quoteVol: number;
      takerBuyQuoteVol: number;
    }
  >();

  let prevMid = 0;
  let lastSide: 'ASK_BUY' | 'BID_SELL' = 'ASK_BUY';
  let validTicks = 0;

  for (let i = 0; i < sorted.length; i++) {
    const tk = sorted[i];
    const bid = Number(tk.bidPrice);
    const ask = Number(tk.askPrice);
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) continue;
    const mid = (bid + ask) * 0.5;
    const bidVol = Number(tk.bidVolume || 0);
    const askVol = Number(tk.askVolume || 0);
    // Dukascopy reports top-of-book liquidity volume; use normalized tick-activity weight
    const totalQuoteVol = (Number.isFinite(bidVol) ? Math.max(0, bidVol) : 0) + (Number.isFinite(askVol) ? Math.max(0, askVol) : 0);
    const tickWeight = totalQuoteVol > 0 ? Math.min(totalQuoteVol, 50) : 1;

    let side: 'ASK_BUY' | 'BID_SELL';
    if (prevMid > 0 && mid > prevMid + 1e-8) {
      side = 'ASK_BUY';
    } else if (prevMid > 0 && mid < prevMid - 1e-8) {
      side = 'BID_SELL';
    } else if (bidVol > askVol * 1.15) {
      // Heavy bid liquidity absorbing vs thinner ask side leans upward
      side = 'ASK_BUY';
    } else if (askVol > bidVol * 1.15) {
      side = 'BID_SELL';
    } else {
      side = lastSide;
    }

    prevMid = mid;
    lastSide = side;
    validTicks++;

    const tradePx = snapPrice(side === 'ASK_BUY' ? ask : bid, spec.tickStep);
    const midSnap = snapPrice(mid, spec.tickStep);
    const minTs = Math.floor(tk.timestamp / 60_000) * 60_000;

    const tkKey = `${minTs}|${tradePx}|${side === 'ASK_BUY' ? 1 : 0}`;
    const prevTk = tickAgg.get(tkKey);
    if (prevTk) {
      prevTk.sz += tickWeight;
    } else {
      tickAgg.set(tkKey, {
        px: tradePx,
        sz: tickWeight,
        aggressor: side,
        time: tk.timestamp,
      });
    }

    const qVol = tickWeight * midSnap;
    const prevBar = barAgg.get(minTs);
    if (!prevBar) {
      barAgg.set(minTs, {
        t: minTs,
        T: minTs + 59_999,
        o: midSnap,
        h: midSnap,
        l: midSnap,
        c: midSnap,
        v: tickWeight,
        n: 1,
        quoteVol: qVol,
        takerBuyQuoteVol: side === 'ASK_BUY' ? qVol : 0,
      });
    } else {
      if (midSnap > prevBar.h) prevBar.h = midSnap;
      if (midSnap < prevBar.l) prevBar.l = midSnap;
      prevBar.c = midSnap;
      prevBar.v += tickWeight;
      prevBar.n += 1;
      prevBar.quoteVol += qVol;
      if (side === 'ASK_BUY') prevBar.takerBuyQuoteVol += qVol;
    }
  }

  if (validTicks === 0) return null;

  const ticks = [...tickAgg.values()]
    .map((t) => ({ ...t, sz: Number(t.sz.toFixed(4)) }))
    .sort((a, b) => a.time - b.time);

  const bars1m: DukascopyArchivedBar[] = [...barAgg.values()]
    .sort((a, b) => a.t - b.t)
    .map((b) => ({
      ...b,
      v: Number(b.v.toFixed(4)),
      quoteVol: Number(b.quoteVol.toFixed(2)),
      takerBuyQuoteVol: Number(b.takerBuyQuoteVol.toFixed(2)),
    }));

  return {
    date: dateStr,
    symbol: spec.symbol,
    instrument: spec.instrument,
    source: 'dukascopy_tick_proxy',
    rawTickCount: validTicks,
    ticks,
    bars1m,
  };
}

export async function fetchDukascopyDay(
  symbol: string,
  dateStr: string,
  forceRefresh = false,
): Promise<DukascopyDayBundle | null> {
  ensureDataDirs();
  const spec = getDukascopySpec(symbol);
  if (!spec || !SAFE_DATE_RE.test(dateStr)) return null;
  if (dateStr < spec.earliestDate) return null;
  const todayIso = new Date().toISOString().slice(0, 10);
  if (dateStr > todayIso) return null;

  const isCompletedDay = dateStr < todayIso;
  if (!forceRefresh && isCompletedDay) {
    const cached = readCachedDukascopyDay(spec.symbol, dateStr);
    if (cached) return cached;
  }

  const lockKey = `${spec.symbol}|${dateStr}`;
  const inFlight = dayFileInFlight.get(lockKey);
  if (inFlight) return inFlight;

  const task = (async (): Promise<DukascopyDayBundle | null> => {
    try {
      const fromDate = new Date(`${dateStr}T00:00:00.000Z`);
      const toDate = new Date(`${dateStr}T23:59:59.999Z`);
      if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) return null;

      const raw = (await getHistoricalRates({
        instrument: spec.instrument,
        dates: { from: fromDate, to: toDate },
        timeframe: 'tick',
        volumes: true,
        format: 'json',
        batchSize: 6,
        pauseBetweenBatchesMs: 250,
        retryCount: 2,
        rateLimitRetryCount: 2,
        pauseBetweenRetriesMs: 500,
        useCache: false,
      })) as JsonItemTick[];

      const bundle = aggregateDukascopyTicks(raw, spec, dateStr);
      if (bundle && bundle.ticks.length > 0) {
        const dir = getCandleDukascopyDir(spec.symbol);
        fs.mkdirSync(dir, { recursive: true });
        const fp = getDayFilePath(spec.symbol, dateStr);
        const tmp = `${fp}.tmp`;
        fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(bundle)));
        fs.renameSync(tmp, fp);
      }
      return bundle;
    } catch (err) {
      console.warn(
        `[Dukascopy] Failed ${spec.symbol} (${spec.instrument}) ${dateStr}:`,
        err instanceof Error ? err.message : err,
      );
      return null;
    } finally {
      dayFileInFlight.delete(lockKey);
    }
  })();

  dayFileInFlight.set(lockKey, task);
  return task;
}

export interface DukascopyImportResult {
  symbol: string;
  instrument: string;
  label: string;
  startDate: string;
  endDate: string;
  daysRequested: number;
  daysSaved: number;
  daysSkippedWeekendOrEmpty: number;
  daysAlreadyCached: number;
  rawTicksProcessed: number;
  aggregatedTicksSaved: number;
  bars1mSaved: number;
  totalCachedDays: number;
}

export async function importDukascopyRange(
  symbol: string,
  startDate: string,
  endDate: string,
  opts?: { forceRefresh?: boolean },
): Promise<DukascopyImportResult> {
  const spec = getDukascopySpec(symbol);
  if (!spec) {
    throw new Error(`Dukascopy supports NQ, ES, and GC (got "${symbol}").`);
  }
  if (!SAFE_DATE_RE.test(startDate) || !SAFE_DATE_RE.test(endDate)) {
    throw new Error('Dates must use YYYY-MM-DD format.');
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  const clampedStart = startDate < spec.earliestDate ? spec.earliestDate : startDate;
  const clampedEnd = endDate > todayIso ? todayIso : endDate;
  const startMs = Date.parse(`${clampedStart}T00:00:00Z`);
  const endMs = Date.parse(`${clampedEnd}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new Error(`Invalid date range for ${spec.symbol} (earliest: ${spec.earliestDate}).`);
  }

  const dates: string[] = [];
  for (let t = startMs; t <= endMs && dates.length < MAX_DAYS_PER_IMPORT; t += 86_400_000) {
    const dt = new Date(t);
    const day = dt.getUTCDay();
    // Skip Saturday (Dukascopy equity/gold feeds closed all Saturday)
    if (day === 6) continue;
    dates.push(dt.toISOString().slice(0, 10));
  }

  let daysSaved = 0;
  let daysSkippedWeekendOrEmpty = 0;
  let daysAlreadyCached = 0;
  let rawTicksProcessed = 0;
  let aggregatedTicksSaved = 0;
  let bars1mSaved = 0;

  for (const d of dates) {
    const hadCache = !opts?.forceRefresh && d < todayIso && Boolean(readCachedDukascopyDay(spec.symbol, d));
    const bundle = await fetchDukascopyDay(spec.symbol, d, Boolean(opts?.forceRefresh));
    if (!bundle) {
      daysSkippedWeekendOrEmpty++;
      continue;
    }
    if (hadCache) {
      daysAlreadyCached++;
    } else {
      daysSaved++;
    }
    rawTicksProcessed += bundle.rawTickCount;
    aggregatedTicksSaved += bundle.ticks.length;
    bars1mSaved += bundle.bars1m.length;
    if (!hadCache) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  const totalCachedDays = listCachedDukascopyDays(spec.symbol).length;
  return {
    symbol: spec.symbol,
    instrument: spec.instrument,
    label: spec.label,
    startDate: clampedStart,
    endDate: dates[dates.length - 1] || clampedEnd,
    daysRequested: dates.length,
    daysSaved,
    daysSkippedWeekendOrEmpty,
    daysAlreadyCached,
    rawTicksProcessed,
    aggregatedTicksSaved,
    bars1mSaved,
    totalCachedDays,
  };
}
