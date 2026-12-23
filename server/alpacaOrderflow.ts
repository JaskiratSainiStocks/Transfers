import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { isAlpacaConfigured } from './alpacaOptions.ts';
import { ensureDataDirs, getCandleAlpacaOrderflowDir, sanitizeToken } from './dataPaths.ts';

const ALPACA_DATA_BASE = 'https://data.alpaca.markets';
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_ALPACA_IEX_DATE = '2016-01-01';
const MAX_DAYS_PER_IMPORT = 31;

export interface AlpacaIexTick {
  px: number;
  sz: number;
  aggressor: 'ASK_BUY' | 'BID_SELL';
  time: number;
}

export interface AlpacaIexBar {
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

export interface AlpacaOrderflowSpec {
  symbol: 'NQ' | 'ES' | 'GC';
  etf: 'QQQ' | 'SPY' | 'GLD';
  label: string;
  earliestDate: string;
  fallbackRatio: number;
  tickStep: number;
}

export const ALPACA_ORDERFLOW_MAP: Record<string, AlpacaOrderflowSpec> = {
  NQ: {
    symbol: 'NQ',
    etf: 'QQQ',
    label: 'QQQ (IEX free proxy for NQ)',
    earliestDate: MIN_ALPACA_IEX_DATE,
    fallbackRatio: 40.9,
    tickStep: 0.25,
  },
  ES: {
    symbol: 'ES',
    etf: 'SPY',
    label: 'SPY (IEX free proxy for ES)',
    earliestDate: MIN_ALPACA_IEX_DATE,
    fallbackRatio: 10.05,
    tickStep: 0.25,
  },
  GC: {
    symbol: 'GC',
    etf: 'GLD',
    label: 'GLD (IEX free proxy for GC)',
    earliestDate: MIN_ALPACA_IEX_DATE,
    fallbackRatio: 10.82,
    tickStep: 0.1,
  },
};

function getAlpacaHeaders(): Record<string, string> {
  return {
    'APCA-API-KEY-ID': (process.env.ALPACA_API_KEY || '').trim(),
    'APCA-API-SECRET-KEY': (process.env.ALPACA_API_SECRET || '').trim(),
    Accept: 'application/json',
  };
}

function getStockFeed(): 'iex' | 'sip' {
  const raw = (process.env.ALPACA_STOCKS_FEED || 'iex').trim().toLowerCase();
  return raw === 'sip' ? 'sip' : 'iex';
}

function snapPrice(px: number, step: number): number {
  if (!Number.isFinite(px) || px <= 0) return 0;
  const inv = 1 / step;
  return Math.round(px * inv) / inv;
}

interface AlpacaIexDayFile {
  date: string;
  symbol: string;
  etf: string;
  feed: 'iex' | 'sip';
  rawTradeCount: number;
  rawQuoteCount: number;
  ticks: AlpacaIexTick[];
  bars1m: AlpacaIexBar[];
}

function getDayPath(symbol: string, dateStr: string): string {
  const safeSym = sanitizeToken(symbol);
  const safeDate = dateStr.replace(/[^0-9-]/g, '');
  return path.join(getCandleAlpacaOrderflowDir(safeSym), `${safeSym}_alpaca_iex_${safeDate}.json.gz`);
}

export function getAlpacaOrderflowSpec(symbol: string): AlpacaOrderflowSpec | null {
  return ALPACA_ORDERFLOW_MAP[String(symbol || '').toUpperCase().trim()] || null;
}

export function listCachedAlpacaOrderflowDays(symbol: string): string[] {
  ensureDataDirs();
  const safeSym = sanitizeToken(symbol);
  const dir = getCandleAlpacaOrderflowDir(safeSym);
  if (!fs.existsSync(dir)) return [];
  const re = new RegExp(`^${safeSym}_alpaca_iex_(\\d{4}-\\d{2}-\\d{2})\\.json\\.gz$`);
  const dates: string[] = [];
  for (const f of fs.readdirSync(dir)) {
    const m = re.exec(f);
    if (m) dates.push(m[1]);
  }
  return dates.sort();
}

export function readCachedAlpacaOrderflowDay(symbol: string, dateStr: string): AlpacaIexDayFile | null {
  ensureDataDirs();
  if (!SAFE_DATE_RE.test(dateStr)) return null;
  const fp = getDayPath(symbol, dateStr);
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(fp)).toString('utf-8')) as AlpacaIexDayFile;
    if (parsed && Array.isArray(parsed.ticks) && Array.isArray(parsed.bars1m)) {
      return parsed;
    }
  } catch {
    // ignore corrupt cache file
  }
  return null;
}

function resolveScaleRatio(bundle: AlpacaIexDayFile, spec: AlpacaOrderflowSpec, futuresClose?: number): number {
  if (futuresClose && futuresClose > 0 && bundle.bars1m.length > 0) {
    const etfClose = bundle.bars1m[bundle.bars1m.length - 1].c;
    if (etfClose > 0) {
      const ratio = futuresClose / etfClose;
      if (ratio >= spec.fallbackRatio * 0.6 && ratio <= spec.fallbackRatio * 1.6) {
        return ratio;
      }
    }
  }
  return spec.fallbackRatio;
}

export function loadAlpacaOrderflowTicksInRange(
  symbol: string,
  startMs: number,
  endMs: number,
  futuresPriceByDate?: Map<string, number>,
): AlpacaIexTick[] {
  const spec = getAlpacaOrderflowSpec(symbol);
  if (!spec || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];

  const cachedDays = listCachedAlpacaOrderflowDays(spec.symbol);
  if (cachedDays.length === 0) return [];
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  const endDate = new Date(endMs).toISOString().slice(0, 10);

  const out: AlpacaIexTick[] = [];
  for (const d of cachedDays) {
    if (d < startDate || d > endDate) continue;
    const bundle = readCachedAlpacaOrderflowDay(spec.symbol, d);
    if (!bundle) continue;
    const ratio = resolveScaleRatio(bundle, spec, futuresPriceByDate?.get(d));
    for (const tk of bundle.ticks) {
      if (tk.time < startMs || tk.time > endMs) continue;
      out.push({
        px: snapPrice(tk.px * ratio, spec.tickStep),
        sz: tk.sz,
        aggressor: tk.aggressor,
        time: tk.time,
      });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

export function loadAlpacaOrderflow1mBarsInRange(
  symbol: string,
  startMs: number,
  endMs: number,
  futuresPriceByDate?: Map<string, number>,
): AlpacaIexBar[] {
  const spec = getAlpacaOrderflowSpec(symbol);
  if (!spec || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];

  const cachedDays = listCachedAlpacaOrderflowDays(spec.symbol);
  if (cachedDays.length === 0) return [];
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  const endDate = new Date(endMs).toISOString().slice(0, 10);

  const out: AlpacaIexBar[] = [];
  for (const d of cachedDays) {
    if (d < startDate || d > endDate) continue;
    const bundle = readCachedAlpacaOrderflowDay(spec.symbol, d);
    if (!bundle) continue;
    const ratio = resolveScaleRatio(bundle, spec, futuresPriceByDate?.get(d));
    for (const b of bundle.bars1m) {
      if (b.T < startMs || b.t > endMs) continue;
      out.push({
        ...b,
        o: snapPrice(b.o * ratio, spec.tickStep),
        h: snapPrice(b.h * ratio, spec.tickStep),
        l: snapPrice(b.l * ratio, spec.tickStep),
        c: snapPrice(b.c * ratio, spec.tickStep),
      });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

async function fetchAlpacaPagedList(
  endpointPath: '/v2/stocks/trades' | '/v2/stocks/quotes',
  etf: string,
  startIso: string,
  endIso: string,
  feed: 'iex' | 'sip',
  maxPages = 8,
): Promise<any[]> {
  const keyField = endpointPath.endsWith('trades') ? 'trades' : 'quotes';
  const collected: any[] = [];
  let pageToken: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({
      symbols: etf,
      feed,
      start: startIso,
      end: endIso,
      limit: '10000',
    });
    if (pageToken) qs.set('page_token', pageToken);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16_000);
    try {
      const res = await fetch(`${ALPACA_DATA_BASE}${endpointPath}?${qs.toString()}`, {
        headers: getAlpacaHeaders(),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) break;
      const json = (await res.json()) as Record<string, any>;
      const batch = Array.isArray(json?.[keyField]?.[etf]) ? json[keyField][etf] : [];
      if (batch.length > 0) collected.push(...batch);
      pageToken = typeof json?.next_page_token === 'string' && json.next_page_token ? json.next_page_token : null;
      if (!pageToken) break;
    } catch {
      clearTimeout(timer);
      break;
    }
  }
  return collected;
}

async function fetchAlpaca1mBarsFallback(
  etf: string,
  startIso: string,
  endIso: string,
  feed: 'iex' | 'sip',
): Promise<AlpacaIexBar[]> {
  const qs = new URLSearchParams({
    symbols: etf,
    feed,
    timeframe: '1Min',
    start: startIso,
    end: endIso,
    limit: '10000',
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);
  try {
    const res = await fetch(`${ALPACA_DATA_BASE}/v2/stocks/bars?${qs.toString()}`, {
      headers: getAlpacaHeaders(),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const json = (await res.json()) as Record<string, any>;
    const rawBars: any[] = Array.isArray(json?.bars?.[etf]) ? json.bars[etf] : [];
    const out: AlpacaIexBar[] = [];
    for (const b of rawBars) {
      const t = Date.parse(String(b?.t || ''));
      const o = Number(b?.o);
      const h = Number(b?.h);
      const l = Number(b?.l);
      const c = Number(b?.c);
      const v = Number(b?.v || 0);
      if (!Number.isFinite(t) || o <= 0 || c <= 0) continue;
      out.push({
        t,
        T: t + 59_999,
        o,
        h,
        l,
        c,
        v: Math.max(0, v),
        n: Number(b?.n || 0),
        quoteVol: Math.max(0, v) * c,
        takerBuyQuoteVol: 0,
      });
    }
    return out.sort((a, b) => a.t - b.t);
  } catch {
    clearTimeout(timer);
    return [];
  }
}

async function fetchAlpacaIexDay(
  spec: AlpacaOrderflowSpec,
  dateStr: string,
  includeQuotes: boolean,
): Promise<AlpacaIexDayFile | null> {
  const feed = getStockFeed();
  const startIso = `${dateStr}T13:30:00Z`;
  const endIso = `${dateStr}T21:00:00Z`;

  const [rawTrades, rawQuotes] = await Promise.all([
    fetchAlpacaPagedList('/v2/stocks/trades', spec.etf, startIso, endIso, feed, 8),
    includeQuotes ? fetchAlpacaPagedList('/v2/stocks/quotes', spec.etf, startIso, endIso, feed, 4) : Promise.resolve([]),
  ]);

  if (rawTrades.length === 0) {
    const bars1m = await fetchAlpaca1mBarsFallback(spec.etf, startIso, endIso, feed);
    if (bars1m.length === 0) return null;
    return {
      date: dateStr,
      symbol: spec.symbol,
      etf: spec.etf,
      feed,
      rawTradeCount: 0,
      rawQuoteCount: 0,
      ticks: [],
      bars1m,
    };
  }

  // Normalize & sort quotes for fast two-pointer Lee-Ready bid/ask matching
  const quotes = rawQuotes
    .map((q) => ({
      t: Date.parse(String(q?.t || '')),
      bp: Number(q?.bp || 0),
      ap: Number(q?.ap || 0),
    }))
    .filter((q) => Number.isFinite(q.t) && q.bp > 0 && q.ap > 0)
    .sort((a, b) => a.t - b.t);

  const trades = rawTrades
    .map((tr) => ({
      t: Date.parse(String(tr?.t || '')),
      p: Number(tr?.p || 0),
      s: Number(tr?.s || 0),
    }))
    .filter((tr) => Number.isFinite(tr.t) && tr.p > 0 && tr.s > 0)
    .sort((a, b) => a.t - b.t);

  const tickAgg = new Map<string, AlpacaIexTick>();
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

  let qIdx = 0;
  let lastBid = 0;
  let lastAsk = 0;
  let prevPx = 0;
  let lastSide: 'ASK_BUY' | 'BID_SELL' = 'ASK_BUY';

  for (let i = 0; i < trades.length; i++) {
    const tr = trades[i];
    while (qIdx < quotes.length && quotes[qIdx].t <= tr.t) {
      lastBid = quotes[qIdx].bp;
      lastAsk = quotes[qIdx].ap;
      qIdx++;
    }

    let side: 'ASK_BUY' | 'BID_SELL';
    if (lastBid > 0 && lastAsk > lastBid) {
      const mid = (lastBid + lastAsk) * 0.5;
      if (tr.p >= lastAsk - 1e-6 || tr.p > mid + 1e-6) {
        side = 'ASK_BUY';
      } else if (tr.p <= lastBid + 1e-6 || tr.p < mid - 1e-6) {
        side = 'BID_SELL';
      } else if (prevPx > 0 && tr.p > prevPx) {
        side = 'ASK_BUY';
      } else if (prevPx > 0 && tr.p < prevPx) {
        side = 'BID_SELL';
      } else {
        side = lastSide;
      }
    } else if (prevPx > 0 && tr.p > prevPx) {
      side = 'ASK_BUY';
    } else if (prevPx > 0 && tr.p < prevPx) {
      side = 'BID_SELL';
    } else {
      side = lastSide;
    }

    prevPx = tr.p;
    lastSide = side;

    const minTs = Math.floor(tr.t / 60_000) * 60_000;
    const px = Number(tr.p.toFixed(4));
    const tkKey = `${minTs}|${px}|${side === 'ASK_BUY' ? 1 : 0}`;
    const prevTk = tickAgg.get(tkKey);
    if (prevTk) {
      prevTk.sz += tr.s;
    } else {
      tickAgg.set(tkKey, { px, sz: tr.s, aggressor: side, time: tr.t });
    }

    const qVol = tr.s * px;
    const prevBar = barAgg.get(minTs);
    if (!prevBar) {
      barAgg.set(minTs, {
        t: minTs,
        T: minTs + 59_999,
        o: px,
        h: px,
        l: px,
        c: px,
        v: tr.s,
        n: 1,
        quoteVol: qVol,
        takerBuyQuoteVol: side === 'ASK_BUY' ? qVol : 0,
      });
    } else {
      if (px > prevBar.h) prevBar.h = px;
      if (px < prevBar.l) prevBar.l = px;
      prevBar.c = px;
      prevBar.v += tr.s;
      prevBar.n += 1;
      prevBar.quoteVol += qVol;
      if (side === 'ASK_BUY') prevBar.takerBuyQuoteVol += qVol;
    }
  }

  return {
    date: dateStr,
    symbol: spec.symbol,
    etf: spec.etf,
    feed,
    rawTradeCount: trades.length,
    rawQuoteCount: quotes.length,
    ticks: [...tickAgg.values()].sort((a, b) => a.time - b.time),
    bars1m: [...barAgg.values()]
      .sort((a, b) => a.t - b.t)
      .map((b) => ({
        ...b,
        quoteVol: Number(b.quoteVol.toFixed(2)),
        takerBuyQuoteVol: Number(b.takerBuyQuoteVol.toFixed(2)),
      })),
  };
}

export interface AlpacaOrderflowImportResult {
  symbol: string;
  etf: string;
  feed: 'iex' | 'sip';
  startDate: string;
  endDate: string;
  daysRequested: number;
  daysSaved: number;
  daysAlreadyCached: number;
  daysSkippedClosed: number;
  rawTradesProcessed: number;
  aggregatedTicksSaved: number;
  bars1mSaved: number;
  totalCachedDays: number;
}

export async function importAlpacaOrderflowRange(
  symbol: string,
  startDate: string,
  endDate: string,
  opts?: { includeQuotes?: boolean; forceRefresh?: boolean },
): Promise<AlpacaOrderflowImportResult> {
  if (!isAlpacaConfigured()) {
    throw new Error('ALPACA_API_KEY and ALPACA_API_SECRET are not configured yet. Add your free Alpaca keys in Secrets / .env.');
  }
  const spec = getAlpacaOrderflowSpec(symbol);
  if (!spec) {
    throw new Error(`Alpaca IEX orderflow supports NQ (QQQ), ES (SPY), and GC (GLD). Got "${symbol}".`);
  }
  if (!SAFE_DATE_RE.test(startDate) || !SAFE_DATE_RE.test(endDate)) {
    throw new Error('Dates must use YYYY-MM-DD format.');
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const clampedStart = startDate < MIN_ALPACA_IEX_DATE ? MIN_ALPACA_IEX_DATE : startDate;
  const clampedEnd = endDate > todayIso ? todayIso : endDate;
  const startMs = Date.parse(`${clampedStart}T00:00:00Z`);
  const endMs = Date.parse(`${clampedEnd}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new Error(`Invalid date range (Alpaca IEX history starts ${MIN_ALPACA_IEX_DATE}).`);
  }

  const dates: string[] = [];
  for (let t = startMs; t <= endMs && dates.length < MAX_DAYS_PER_IMPORT; t += 86_400_000) {
    const dt = new Date(t);
    const day = dt.getUTCDay();
    if (day === 0 || day === 6) continue;
    dates.push(dt.toISOString().slice(0, 10));
  }

  ensureDataDirs();
  const dir = getCandleAlpacaOrderflowDir(spec.symbol);
  fs.mkdirSync(dir, { recursive: true });
  const feed = getStockFeed();

  let daysSaved = 0;
  let daysAlreadyCached = 0;
  let daysSkippedClosed = 0;
  let rawTradesProcessed = 0;
  let aggregatedTicksSaved = 0;
  let bars1mSaved = 0;

  for (const d of dates) {
    if (!opts?.forceRefresh && d < todayIso) {
      const cached = readCachedAlpacaOrderflowDay(spec.symbol, d);
      if (cached) {
        daysAlreadyCached++;
        rawTradesProcessed += cached.rawTradeCount;
        aggregatedTicksSaved += cached.ticks.length;
        bars1mSaved += cached.bars1m.length;
        continue;
      }
    }

    const bundle = await fetchAlpacaIexDay(spec, d, opts?.includeQuotes !== false);
    if (!bundle) {
      daysSkippedClosed++;
      continue;
    }

    const fp = getDayPath(spec.symbol, d);
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(bundle)));
    fs.renameSync(tmp, fp);

    daysSaved++;
    rawTradesProcessed += bundle.rawTradeCount;
    aggregatedTicksSaved += bundle.ticks.length;
    bars1mSaved += bundle.bars1m.length;
    await new Promise((r) => setTimeout(r, 180));
  }

  return {
    symbol: spec.symbol,
    etf: spec.etf,
    feed,
    startDate: clampedStart,
    endDate: dates[dates.length - 1] || clampedEnd,
    daysRequested: dates.length,
    daysSaved,
    daysAlreadyCached,
    daysSkippedClosed,
    rawTradesProcessed,
    aggregatedTicksSaved,
    bars1mSaved,
    totalCachedDays: listCachedAlpacaOrderflowDays(spec.symbol).length,
  };
}
