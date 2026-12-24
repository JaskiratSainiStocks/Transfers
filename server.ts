import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
import {
  computeBsmGreeks,
  computeStrikeGexAndDexAccuracyPct,
  computeVxnProxy,
  parseOccSymbol,
  solveBsmIv,
  yearsToExpiry,
  type BacktestDataSummary,
  type BacktestSessionResponse,
  type BasisHistoryPoint,
  type BasisHistoryResponse,
  type GexExpiryFilter,
  type GexKeyLevel,
  type GexLevelStatus,
  type GexStrikeRow,
  type GexSurfacePoint,
  type IntradayGexMigrationPoint,
  type OptionRow,
  type OrderflowTimeframe,
  type PremarketStaticBaseline,
  type PublicSnapshot,
  type VixCorrelationData,
} from './src/lib/quantMath.ts';
import {
  MARKET_CATALOG,
  resolveMarketSpec,
  type MarketSpec,
} from './src/lib/marketCatalog.ts';
import { cmeAdapterManager, feedManager, SUPPORTED_TIMEFRAMES } from './server/realtimeFeed.ts';
import {
  buildHistoricalGreeksTimelineRange,
  buildHistoricalGexTimeline,
  fetchDeribitHistoricalOptionGex,
  getBacktestAvailability,
  getCboeHistoricalVolSeries,
  getGexVaultStats,
  getRecordedGexVaultHistory,
  getRecordedGexZoneFrames,
  listCachedBinanceAggDays,
  lookupHistoricalGexAt,
  recordGexVaultSnapshot,
  recordGexZoneFrame,
  syncBinanceAggTradesRange,
} from './server/historicalArchive.ts';
import { loadArchivedGexDays, startBackgroundFreeGexWarmup } from './server/freeGexBackfill.ts';
import {
  fetchAlpaca5mRange,
  getAlpacaFeedMode,
  isAlpacaConfigured,
  loadCachedAlpacaFrames,
} from './server/alpacaOptions.ts';
import {
  DUKASCOPY_MARKET_MAP,
  importDukascopyRange,
  listCachedDukascopyDays,
} from './server/dukascopyTicks.ts';
import {
  ALPACA_ORDERFLOW_MAP,
  importAlpacaOrderflowRange,
  listCachedAlpacaOrderflowDays,
} from './server/alpacaOrderflow.ts';
import {
  DATA_ROOT,
  ensureDataDirs,
  getBacktestDir,
  getCandleAggTradesDir,
  getCandleAlpacaOrderflowDir,
  getCandleDukascopyDir,
  getDomExportDir,
  getGexMarketDir,
  getGreeksExportDir,
  migrateLegacyStateToData,
  replaceDatedFile,
  tsToIsoDate,
} from './server/dataPaths.ts';
import { buildZipBufferFromFiles, collectFilesForZip } from './server/zipBuilder.ts';

ensureDataDirs();
migrateLegacyStateToData();

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = process.cwd();
const STATE_DIR = DATA_ROOT;

const upstreamHostCooldownUntil = new Map<string, number>();

function getHostKey(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

function recordUpstreamRateLimit(host: string, retryAfterHeader: string | null) {
  if (!host) return;
  let waitMs = 15_000;
  if (retryAfterHeader) {
    const asSec = Number(retryAfterHeader);
    if (Number.isFinite(asSec) && asSec > 0) {
      waitMs = Math.min(120_000, Math.max(5_000, Math.round(asSec * 1000)));
    } else {
      const asDate = Date.parse(retryAfterHeader);
      if (Number.isFinite(asDate) && asDate > Date.now()) {
        waitMs = Math.min(120_000, Math.max(5_000, asDate - Date.now()));
      }
    }
  }
  upstreamHostCooldownUntil.set(host, Date.now() + waitMs);
}

function assertHostNotCoolingDown(url: string): string {
  const host = getHostKey(url);
  if (host) {
    const until = upstreamHostCooldownUntil.get(host) ?? 0;
    if (until > Date.now()) {
      throw new Error(`Upstream ${host} rate-limit cooldown (${Math.ceil((until - Date.now()) / 1000)}s)`);
    }
  }
  return host;
}

async function fetchJsonWithTimeout(url: string, init?: RequestInit, timeoutMs = 12000) {
  const host = assertHostNotCoolingDown(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (res.status === 429 || res.status === 418) {
      recordUpstreamRateLimit(host, res.headers.get('retry-after'));
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const BROWSER_FETCH_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

async function fetchCboeJsonWithRetry(url: string, timeoutMs = 12000) {
  const init: RequestInit = {
    headers: {
      ...BROWSER_FETCH_HEADERS,
      Origin: 'https://www.cboe.com',
      Referer: 'https://www.cboe.com/',
    },
  };
  try {
    return await fetchJsonWithTimeout(url, init, timeoutMs);
  } catch {
    return await fetchJsonWithTimeout(
      url,
      {
        headers: {
          ...BROWSER_FETCH_HEADERS,
          'Cache-Control': 'no-cache',
          Origin: 'https://www.cboe.com',
          Referer: 'https://www.cboe.com/',
        },
      },
      timeoutMs,
    );
  }
}

async function fetchNasdaqOptionChainBackup(
  symbol: string,
  spotHint: number,
  rf1m: number,
  divYield: number,
): Promise<{ spot: number; rows: OptionRow[] } | null> {
  const cleanSym = symbol.replace(/^_/, '').toUpperCase();
  const assetClasses = symbol.startsWith('_') ? ['index', 'etf'] : ['etf', 'stocks', 'index'];
  for (const ac of assetClasses) {
    try {
      const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(cleanSym)}/option-chain?assetclass=${ac}&limit=1200`;
      const json = await fetchJsonWithTimeout(
        url,
        {
          headers: {
            ...BROWSER_FETCH_HEADERS,
            Origin: 'https://www.nasdaq.com',
            Referer: 'https://www.nasdaq.com/',
          },
        },
        9000,
      );
      const rawRows = json?.data?.table?.rows;
      if (!Array.isArray(rawRows) || !rawRows.length) continue;

      let spot = spotHint;
      const lastTradeStr = String(json?.data?.lastTrade || '');
      const m = /\$([0-9,]+\.\d+)/.exec(lastTradeStr);
      if (spot <= 0 && m) spot = Number.parseFloat(m[1].replace(/,/g, '')) || 0;
      if (spot <= 0) continue;

      const num = (v: any) => {
        if (v === null || v === undefined || v === '--') return 0;
        const n = Number(String(v).replace(/,/g, ''));
        return Number.isFinite(n) ? n : 0;
      };
      const nowMs = Date.now();
      const out: OptionRow[] = [];

      for (const r of rawRows) {
        const drill = String(r?.drillDownURL || '');
        const occMatch = /\/([a-z0-9]+-{1,3}(\d{6})([cp])(\d{8}))$/i.exec(drill);
        if (!occMatch) continue;
        const occBase = `${cleanSym}${occMatch[2]}`;
        const expStr = `20${occMatch[2].slice(0, 2)}-${occMatch[2].slice(2, 4)}-${occMatch[2].slice(4, 6)}`;
        const strike = Number.parseInt(occMatch[4], 10) / 1000;
        if (!Number.isFinite(strike) || strike <= 0) continue;
        const tau = yearsToExpiry(expStr, nowMs);

        for (const right of ['C', 'P'] as const) {
          const pfx = right === 'C' ? 'c_' : 'p_';
          const bid = num(r[`${pfx}Bid`]);
          const ask = num(r[`${pfx}Ask`]);
          const last = num(r[`${pfx}Last`]);
          const vol = num(r[`${pfx}Volume`]);
          const oi = num(r[`${pfx}Openinterest`]);
          if (bid <= 0 && ask <= 0 && last <= 0 && oi <= 0) continue;
          const mid = bid > 0 && ask > 0 ? 0.5 * (bid + ask) : last > 0 ? last : Math.max(bid, ask, 0);
          const iv = mid > 0 ? solveBsmIv(mid, spot, strike, tau, right === 'C', rf1m, divYield) : 0;
          const bsm = computeBsmGreeks(spot, strike, tau, iv > 0.04 ? iv : 0.25, right === 'C', rf1m, divYield);
          const occ = `${occBase}${right}${occMatch[4]}`;
          out.push({
            option_symbol: occ,
            expiration: expStr,
            right,
            strike,
            bid,
            ask,
            last,
            mid,
            volume: vol,
            open_interest: oi,
            iv,
            delta: bsm.delta,
            gamma: bsm.gamma,
            vega: bsm.vega,
            theta: bsm.theta,
            vanna: bsm.vanna,
            charm: bsm.charm,
          });
        }
      }
      if (out.length > 0) return { spot, rows: out };
    } catch {
      // try next assetclass
    }
  }
  return null;
}

const DERIBIT_MONTHS: Record<string, string> = {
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

function hasNonZeroExposure(r: {
  gex: number;
  dex: number;
  call_gex?: number;
  put_gex?: number;
  call_dex?: number;
  put_dex?: number;
}): boolean {
  const vals = [r.gex, r.dex, r.call_gex ?? 0, r.put_gex ?? 0, r.call_dex ?? 0, r.put_dex ?? 0];
  return vals.every((v) => Number.isFinite(v)) && vals.some((v) => Math.abs(v) >= 1e-6);
}

async function fetchDeribitLiveOptionChain(rf1m: number, timeoutMs = 4000): Promise<{ spot: number; rows: OptionRow[] } | null> {
  try {
    const url = 'https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option';
    const json = await fetchJsonWithTimeout(url, { headers: BROWSER_FETCH_HEADERS }, timeoutMs);
    const list: any[] = Array.isArray(json?.result) ? json.result : [];
    if (list.length === 0) return null;

    const nowMs = Date.now();
    let spotSum = 0;
    let spotCnt = 0;
    const out: OptionRow[] = [];

    for (const item of list) {
      const sym = String(item?.instrument_name || '');
      const m = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/.exec(sym);
      if (!m) continue;
      const day = m[1].padStart(2, '0');
      const month = DERIBIT_MONTHS[m[2]];
      if (!month) continue;
      const expStr = `20${m[3]}-${month}-${day}`;
      const strike = Number.parseFloat(m[4]);
      const right = m[5] as 'C' | 'P';
      if (!Number.isFinite(strike) || strike <= 0) continue;

      const und = Number(item?.underlying_price || 0);
      if (!Number.isFinite(und) || und <= 0) continue;
      const oi = Number(item?.open_interest || 0);
      const vol = Number(item?.volume || 0);
      const rawIvPct = Number(item?.mark_iv || 0);
      const iv = rawIvPct > 2 && rawIvPct < 400 ? rawIvPct / 100 : 0;

      // Skip strictly inactive contracts with zero OI and zero volume
      if ((!Number.isFinite(oi) || oi <= 0) && (!Number.isFinite(vol) || vol <= 0)) continue;
      if (Math.abs(strike - und) / und > 0.65) continue;

      spotSum += und;
      spotCnt += 1;

      const bidBtc = Number(item?.bid_price || 0);
      const askBtc = Number(item?.ask_price || 0);
      const lastBtc = Number(item?.last || 0);
      const markBtc = Number(item?.mark_price || 0);
      const bid = bidBtc > 0 ? bidBtc * und : 0;
      const ask = askBtc > 0 ? askBtc * und : 0;
      const last = lastBtc > 0 ? lastBtc * und : 0;
      const mid = bid > 0 && ask > 0 ? 0.5 * (bid + ask) : markBtc > 0 ? markBtc * und : last > 0 ? last : Math.max(bid, ask, 0);

      const tau = yearsToExpiry(expStr, nowMs);
      const bsm = computeBsmGreeks(und, strike, tau, iv > 0.04 ? iv : 0.55, right === 'C', rf1m, 0);
      if (!Number.isFinite(bsm.gamma) || !Number.isFinite(bsm.delta) || (bsm.gamma <= 0 && Math.abs(bsm.delta) <= 0)) continue;

      out.push({
        option_symbol: sym,
        expiration: expStr,
        right,
        strike,
        bid,
        ask,
        last,
        mid,
        volume: Number.isFinite(vol) && vol > 0 ? vol : 0,
        open_interest: Number.isFinite(oi) && oi > 0 ? oi : 0,
        iv,
        delta: bsm.delta,
        gamma: bsm.gamma,
        vega: bsm.vega,
        theta: bsm.theta,
        vanna: bsm.vanna,
        charm: bsm.charm,
      });
    }

    if (out.length === 0 || spotCnt === 0) return null;
    return { spot: spotSum / spotCnt, rows: out };
  } catch {
    return null;
  }
}

async function fetchTextWithTimeout(url: string, timeoutMs = 10000) {
  const host = assertHostNotCoolingDown(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: controller.signal,
    });
    if (res.status === 429 || res.status === 418) {
      recordUpstreamRateLimit(host, res.headers.get('retry-after'));
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}


async function fetchTradingViewVix(): Promise<number> {
  try {
    const data = await fetchJsonWithTimeout(
      'https://scanner.tradingview.com/america/scan',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbols: { tickers: ['TVC:VIX'] }, columns: ['close'] }),
      },
      6000,
    );
    const val = Number(data?.data?.[0]?.d?.[0] || 0);
    return val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

async function fetchOptionWatchProbe(): Promise<{ ok: boolean; detail: string }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch('https://optionwatch.io/options/QQQ', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    return { ok: res.status < 400, detail: res.status < 400 ? `Reachable (HTTP ${res.status})` : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : 'Unreachable' };
  }
}

interface SlowFeedCache {
  symbol: string;
  spec: MarketSpec;
  updatedAt: number;
  rf1m: number;
  rf3m: number;
  rateSource: string;
  primarySpotFallback: number;
  indexSpot: number;
  indexSource: string;
  yahooSpot: number;
  yahooTrail: number[];
  vixSpot: number;
  vixSource: string;
  primaryChain: OptionRow[];
  indexChain: OptionRow[];
  gexRows: GexStrikeRow[];
  gexSurface: GexSurfacePoint[];
  gexUnderlying: string;
  contractMultiplier: number;
  gexSpot: number;
  netGex: number;
  netDex: number;
  callWallUnderlying: number | null;
  putWallUnderlying: number | null;
  gammaFlipUnderlying: number | null;
  vxnProxy: number;
  nearVar: number;
  nextVar: number;
  emStraddleRatioPoints: number;
  chainSample: OptionRow[];
  expirationsCount: number;
  earliestExp: string | null;
  latestExp: string | null;
  activeContractsCount: number;
  yahooSessionOpen?: number | null;
  healthBase: PublicSnapshot['feed_health'];
}

const cachedGoogleQuoteBySymbol = new Map<string, { updatedAt: number; spot: number }>();

const etDateTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function getEtClockInfo(nowMs: number = Date.now()): {
  etDate: string;
  etMinutesFromMidnight: number;
  etTimeLabel: string;
  et0930UtcMs: number;
} {
  const parts = etDateTimeFormatter.formatToParts(new Date(nowMs));
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const yyyy = map.year || '2026';
  const mm = map.month || '01';
  const dd = map.day || '01';
  const hh = Number(map.hour === '24' ? '0' : map.hour || '0');
  const min = Number(map.minute || '0');
  const sec = Number(map.second || '0');
  const etDate = `${yyyy}-${mm}-${dd}`;
  const etMinutesFromMidnight = hh * 60 + min;
  const etTimeLabel = `${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')} ET`;
  const msIntoEtDay = (hh * 3600 + min * 60 + sec) * 1000;
  const etMidnightUtcApprox = nowMs - msIntoEtDay;
  const et0930UtcMs = etMidnightUtcApprox + 9.5 * 3600 * 1000;
  return { etDate, etMinutesFromMidnight, etTimeLabel, et0930UtcMs };
}

const slowCacheByMarket = new Map<string, SlowFeedCache>();
const snapshotByMarket = new Map<string, PublicSnapshot>();
const lastMarketAccessMs = new Map<string, number>([['NQ', Date.now()]]);
const slowRefreshInFlight = new Map<string, Promise<void>>();
const sseClients = new Map<express.Response, string>();

let cachedVixCheck: { updatedAt: number; vixSpot: number; vixSource: string } = {
  updatedAt: 0,
  vixSpot: 0,
  vixSource: '',
};

let cachedOwCheck: { updatedAt: number; result: { ok: boolean; detail: string } } = {
  updatedAt: 0,
  result: { ok: true, detail: 'Pending' },
};

let treasuryRateCache: { updatedAt: number; rf1m: number; rf3m: number; source: string } = {
  updatedAt: 0,
  rf1m: 0.043,
  rf3m: 0.043,
  source: 'fallback_default',
};

const vixCorrCache = new Map<string, { updatedAt: number; data: VixCorrelationData }>();
const basisHistoryCache = new Map<string, { updatedAt: number; data: BasisHistoryResponse }>();
const intradayGexMigrationByMarket = new Map<string, { utcDate: string; points: IntradayGexMigrationPoint[] }>();

function recordIntradayMigrationPoint(symbolId: string, pt: IntradayGexMigrationPoint) {
  const utcDate = new Date(pt.t).toISOString().slice(0, 10);
  let bucket = intradayGexMigrationByMarket.get(symbolId);
  if (!bucket || bucket.utcDate !== utcDate) {
    bucket = { utcDate, points: [] };
    intradayGexMigrationByMarket.set(symbolId, bucket);
  }
  const prev = bucket.points[bucket.points.length - 1];
  const wallsChanged =
    prev &&
    (prev.call_wall !== pt.call_wall || prev.put_wall !== pt.put_wall || prev.gamma_flip !== pt.gamma_flip);
  if (!prev || pt.t - prev.t >= 60_000 || wallsChanged) {
    bucket.points.push(pt);
    if (bucket.points.length > 720) {
      bucket.points.splice(0, bucket.points.length - 720);
    }
  }
}


function selectExpirationsForFilter(allExpsSorted: string[], filter: GexExpiryFilter, nowMs: number): string[] {
  const upcoming = allExpsSorted.filter((e) => Date.parse(`${e}T21:30:00Z`) >= nowMs);
  const pool = upcoming.length ? upcoming : allExpsSorted;
  if (!pool.length) return [];
  if (filter === '0dte') {
    const todayCutoff = nowMs + 36 * 3_600_000;
    const sameDay = pool.filter((e) => Date.parse(`${e}T21:30:00Z`) <= todayCutoff);
    return sameDay.length ? sameDay : [pool[0]];
  }
  if (filter === 'weekly') {
    const weekCutoff = nowMs + 8 * 86_400_000;
    const wk = pool.filter((e) => Date.parse(`${e}T21:30:00Z`) <= weekCutoff);
    return wk.length ? wk : pool.slice(0, 3);
  }
  return pool.slice(0, 7);
}

function solveGammaFlipUnderlying(
  contracts: Array<{ expiration: string; strike: number; right: 'C' | 'P'; iv: number; effOi: number }>,
  gexSpot: number,
  gexRows: Array<{ strike: number; gex: number }>,
  nowMs: number,
  rf1m: number,
  gexDiv: number,
  fallbackIv: number,
): number | null {
  if (!(gexSpot > 0)) return null;

  // 1) Wide cumulative dealer GEX zero-crossing sweep (±28% spot, contracts within ±30%)
  // Fixes high-IV assets like BTC/IBIT where ±6% stays strictly one-sided.
  if (contracts.length > 0) {
    const nearContracts = contracts.filter((c) => Math.abs(c.strike - gexSpot) / gexSpot <= 0.30);
    if (nearContracts.length > 0) {
      const steps = 65;
      const gridTotals: { s: number; gex: number }[] = [];
      for (let i = 0; i < steps; i++) {
        const sTest = gexSpot * (0.72 + (0.56 * i) / (steps - 1));
        let total = 0;
        for (const c of nearContracts) {
          const tau = yearsToExpiry(c.expiration, nowMs);
          const ivEff = c.iv > 0.04 ? c.iv : fallbackIv > 0.04 ? fallbackIv : 0.25;
          const { gamma } = computeBsmGreeks(sTest, c.strike, tau, ivEff, c.right === 'C', rf1m, gexDiv);
          total += (c.right === 'C' ? 1 : -1) * c.effOi * gamma * 100 * sTest;
        }
        gridTotals.push({ s: sTest, gex: total });
      }
      let bestCross: number | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < gridTotals.length - 1; i++) {
        const a = gridTotals[i];
        const b = gridTotals[i + 1];
        if ((a.gex < 0 && b.gex > 0) || (a.gex > 0 && b.gex < 0)) {
          const frac = -a.gex / (b.gex - a.gex);
          const cross = a.s + frac * (b.s - a.s);
          const dist = Math.abs(cross - gexSpot);
          if (dist < bestDist) {
            bestDist = dist;
            bestCross = cross;
          }
        }
      }
      if (bestCross !== null) return bestCross;
    }
  }

  // 2) Honest local fallback: if cumulative curve never flips within ±28% (e.g. heavy call-wall skew on IBIT),
  // check the actual per-strike net GEX profile within ±15% of spot for a genuine sign change.
  const local = gexRows
    .filter((r) => Math.abs(r.strike - gexSpot) / gexSpot <= 0.15 && Number.isFinite(r.gex) && r.gex !== 0)
    .sort((a, b) => a.strike - b.strike);
  if (local.length >= 2) {
    let bestCross: number | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < local.length - 1; i++) {
      const a = local[i];
      const b = local[i + 1];
      if ((a.gex < 0 && b.gex > 0) || (a.gex > 0 && b.gex < 0)) {
        const frac = -a.gex / (b.gex - a.gex);
        const cross = a.strike + frac * (b.strike - a.strike);
        const dist = Math.abs(cross - gexSpot);
        if (dist < bestDist) {
          bestDist = dist;
          bestCross = cross;
        }
      }
    }
    if (bestCross !== null) return bestCross;
  }

  return null;
}

function computeExposureAggregate(
  gexChain: OptionRow[],
  gexSpot: number,
  rf1m: number,
  gexDiv: number,
  expiryFilter: GexExpiryFilter,
  nowMs: number,
  feedStyle: 'static_daily_oi' | 'intraday_15m_flow' = 'intraday_15m_flow',
  useLiveBsm: boolean = false,
  fallbackIv: number = 0.25,
  contractMultiplier: number = 100,
) {
  const buckets = new Map<
    number,
    {
      callOi: number;
      putOi: number;
      gex: number;
      dex: number;
      callGex: number;
      putGex: number;
      callDex: number;
      putDex: number;
      vanna: number;
      charm: number;
      speed: number;
      vega: number;
      theta: number;
      deltaSum: number;
      gammaSum: number;
      wSum: number;
    }
  >();
  const allExpsSorted = [...new Set(gexChain.map((r) => r.expiration))].sort();
  const nearExps = selectExpirationsForFilter(allExpsSorted, expiryFilter, nowMs);
  const expRankMap = new Map<string, number>(nearExps.map((e, i) => [e, i]));
  const activeContracts: Array<{ row: OptionRow; effOi: number; gamma: number; delta: number; vanna: number; charm: number; vega: number; theta: number }> = [];
  const surfSpan = Math.max(gexSpot * 0.14, 10);
  const niceSurfSteps = [0.25, 0.5, 1, 2, 2.5, 5, 10, 15, 20, 25, 50, 100];
  const surfStep = niceSurfSteps.find((s) => surfSpan / s <= 36) ?? niceSurfSteps[niceSurfSteps.length - 1];
  const surfaceMap = new Map<
    string,
    {
      expiration: string;
      dte_days: number;
      strike: number;
      callOi: number;
      putOi: number;
      netGex: number;
      netDex: number;
      ivSum: number;
      ivCnt: number;
    }
  >();

  for (const row of gexChain) {
    const expIdx = expRankMap.get(row.expiration);
    if (expIdx === undefined) continue;

    // Static Daily / Pre-Market uses PURE settled overnight Open Interest (zero intraday volume) across all 7 expiries.
    // 15m Delayed Intraday emphasizes live intraday options volume + front/0DTE expirations.
    let effOi = 0;
    if (feedStyle === 'static_daily_oi') {
      effOi = row.open_interest;
    } else {
      const frontWeight = expIdx === 0 ? 1.5 : expIdx === 1 ? 1.15 : expIdx <= 3 ? 0.55 : 0.25;
      effOi = row.open_interest * frontWeight + 1.25 * row.volume;
    }
    if (effOi <= 0) continue;

    let useGamma = row.gamma;
    let useDelta = row.delta;
    let useVanna = row.vanna;
    let useCharm = row.charm;
    let useVega = row.vega ?? 0;
    let useTheta = row.theta ?? 0;
    let useSpeed = 0;
    const tau = yearsToExpiry(row.expiration, nowMs);
    if (gexSpot > 0) {
      const ivEff = row.iv > 0.025 ? row.iv : fallbackIv > 0.025 ? fallbackIv : 0.25;
      const bsm = computeBsmGreeks(gexSpot, row.strike, tau, ivEff, row.right === 'C', rf1m, gexDiv);
      useSpeed = bsm.speed;
      if (useLiveBsm || feedStyle === 'static_daily_oi') {
        if (bsm.gamma > 0 || Math.abs(bsm.delta) > 0) {
          useGamma = bsm.gamma;
          useDelta = bsm.delta;
          useVanna = bsm.vanna;
          useCharm = bsm.charm;
          useVega = bsm.vega;
          useTheta = bsm.theta;
        }
      }
    }
    if (useGamma <= 0 && Math.abs(useDelta) <= 0) continue;

    activeContracts.push({
      row,
      effOi,
      gamma: useGamma,
      delta: useDelta,
      vanna: useVanna,
      charm: useCharm,
      vega: useVega,
      theta: useTheta,
    });

    const b = buckets.get(row.strike) ?? {
      callOi: 0,
      putOi: 0,
      gex: 0,
      dex: 0,
      callGex: 0,
      putGex: 0,
      callDex: 0,
      putDex: 0,
      vanna: 0,
      charm: 0,
      speed: 0,
      vega: 0,
      theta: 0,
      deltaSum: 0,
      gammaSum: 0,
      wSum: 0,
    };
    const sign = row.right === 'C' ? 1 : -1;
    const gexContribution = sign * effOi * useGamma * contractMultiplier * gexSpot;
    const dexContribution = effOi * useDelta * contractMultiplier * gexSpot;
    const vannaContribution = sign * effOi * useVanna * contractMultiplier * gexSpot * 0.01;
    // computeBsmGreeks returns annualized charm (dDelta/dYear); convert to daily Dollar Charm (/ 365)
    const charmContribution = (sign * effOi * useCharm * contractMultiplier * gexSpot) / 365;
    const speedContribution = sign * effOi * useSpeed * contractMultiplier * gexSpot * gexSpot * 0.01;
    const vegaContribution = effOi * useVega * contractMultiplier;
    const thetaContribution = effOi * useTheta * contractMultiplier;

    if (row.right === 'C') {
      b.callOi += effOi;
      b.callGex += gexContribution;
      b.callDex += dexContribution;
    } else {
      b.putOi += effOi;
      b.putGex += gexContribution;
      b.putDex += dexContribution;
    }
    b.gex += gexContribution;
    b.dex += dexContribution;
    b.vanna += vannaContribution;
    b.charm += charmContribution;
    b.speed += speedContribution;
    b.vega += vegaContribution;
    b.theta += thetaContribution;
    b.deltaSum += useDelta * effOi;
    b.gammaSum += useGamma * effOi;
    b.wSum += effOi;
    buckets.set(row.strike, b);

    if (gexSpot <= 0 || Math.abs(row.strike - gexSpot) / gexSpot <= 0.075) {
      const surfStrike = Number((Math.round(row.strike / surfStep) * surfStep).toFixed(4));
      const sKey = `${row.expiration}|${surfStrike}`;
      const dteDays = Math.max(0, Math.round((Date.parse(`${row.expiration}T20:00:00Z`) - nowMs) / 86_400_000));
      const cell = surfaceMap.get(sKey) ?? {
        expiration: row.expiration,
        dte_days: dteDays,
        strike: surfStrike,
        callOi: 0,
        putOi: 0,
        netGex: 0,
        netDex: 0,
        ivSum: 0,
        ivCnt: 0,
      };
      if (row.right === 'C') cell.callOi += effOi;
      else cell.putOi += effOi;
      cell.netGex += gexContribution;
      cell.netDex += dexContribution;
      if (row.iv > 0) {
        cell.ivSum += row.iv;
        cell.ivCnt += 1;
      }
      surfaceMap.set(sKey, cell);
    }
  }

  let callWallUnderlying: number | null = null;
  let putWallUnderlying: number | null = null;
  let maxGex = Number.NEGATIVE_INFINITY;
  let minGex = Number.POSITIVE_INFINITY;
  let netGex = 0;
  let netDex = 0;
  let netVanna = 0;
  let netCharm = 0;
  let netSpeed = 0;
  let netVega = 0;
  let netTheta = 0;

  const gexRows: GexStrikeRow[] = [];
  for (const [strike, b] of buckets.entries()) {
    netGex += b.gex;
    netDex += b.dex;
    netVanna += b.vanna;
    netCharm += b.charm;
    netSpeed += b.speed;
    netVega += b.vega;
    netTheta += b.theta;
    const rowCandidate: GexStrikeRow = {
      strike,
      nq_strike: strike,
      call_oi: Math.round(b.callOi),
      put_oi: Math.round(b.putOi),
      gex: Number(b.gex.toFixed(2)),
      dex: Number(b.dex.toFixed(2)),
      call_gex: Number(b.callGex.toFixed(2)),
      put_gex: Number(b.putGex.toFixed(2)),
      call_dex: Number(b.callDex.toFixed(2)),
      put_dex: Number(b.putDex.toFixed(2)),
      vanna: Number(b.vanna.toFixed(2)),
      charm: Number(b.charm.toFixed(2)),
      speed: Number(b.speed.toFixed(2)),
      vega: Number(b.vega.toFixed(2)),
      theta: Number(b.theta.toFixed(2)),
      delta: b.wSum > 0 ? Number((b.deltaSum / b.wSum).toFixed(4)) : 0,
      gamma: b.wSum > 0 ? Number((b.gammaSum / b.wSum).toFixed(6)) : 0,
    };
    if (!hasNonZeroExposure(rowCandidate)) continue;
    if (b.gex > maxGex) {
      maxGex = b.gex;
      callWallUnderlying = strike;
    }
    if (b.gex < minGex) {
      minGex = b.gex;
      putWallUnderlying = strike;
    }
    gexRows.push(rowCandidate);
  }

  const gammaFlipUnderlying = solveGammaFlipUnderlying(
    activeContracts.map((ac) => ({
      expiration: ac.row.expiration,
      strike: ac.row.strike,
      right: ac.row.right,
      iv: ac.row.iv,
      effOi: ac.effOi,
    })),
    gexSpot,
    gexRows,
    nowMs,
    rf1m,
    gexDiv,
    fallbackIv,
  );

  const maxRowGex = Math.max(...gexRows.map((r) => Math.abs(r.gex)), 1);
  const maxRowDex = Math.max(...gexRows.map((r) => Math.abs(r.dex)), 1);
  gexRows.sort((a, b) => {
    const aNear = gexSpot > 0 ? Math.abs(a.strike - gexSpot) / gexSpot <= 0.08 : true;
    const bNear = gexSpot > 0 ? Math.abs(b.strike - gexSpot) / gexSpot <= 0.08 : true;
    if (aNear !== bNear) return aNear ? -1 : 1;
    const aScore = Math.max(Math.abs(a.gex) / maxRowGex, Math.abs(a.dex) / maxRowDex);
    const bScore = Math.max(Math.abs(b.gex) / maxRowGex, Math.abs(b.dex) / maxRowDex);
    return bScore - aScore;
  });

  const gexSurface: GexSurfacePoint[] = [...surfaceMap.values()]
    .sort((a, b) => a.expiration.localeCompare(b.expiration) || a.strike - b.strike)
    .map((cell) => ({
      expiration: cell.expiration,
      dte_days: cell.dte_days,
      strike: cell.strike,
      nq_strike: cell.strike,
      call_oi: Math.round(cell.callOi),
      put_oi: Math.round(cell.putOi),
      net_gex: Number(cell.netGex.toFixed(2)),
      net_dex: Number(cell.netDex.toFixed(2)),
      iv: cell.ivCnt > 0 ? Number((cell.ivSum / cell.ivCnt).toFixed(4)) : 0,
    }));

  return {
    gexRows,
    gexSurface,
    netGex,
    netDex,
    netVanna,
    netCharm,
    netSpeed,
    callWallUnderlying,
    putWallUnderlying,
    gammaFlipUnderlying,
    nearExps,
  };
}

interface PremarketStaticRawCapture {
  etDate: string;
  capturedAtMs: number;
  capturedPhase: 'PREMARKET_SETTLED' | 'INTRADAY_ANCHOR';
  gexUnderlying: string;
  gexSpot: number;
  ratio: number;
  basis: number;
  spotAtCapture: number;
  netGex: number;
  netDex: number;
  cwUnderlying: number | null;
  pwUnderlying: number | null;
  flipUnderlying: number | null;
  gexRows: GexStrikeRow[];
  gexSurface: GexSurfacePoint[];
  frozenSnap?: PremarketStaticBaseline;
}

interface SessionGexTrackerState {
  utcDate: string;
  etDate: string;
  sessionOpenPrice: number | null;
  premarketStaticRaw: PremarketStaticRawCapture | null;
  cwUnderlying: number | null;
  pwUnderlying: number | null;
  flipUnderlying: number | null;
  lockedGexUnderlying: string;
  rollingRatioEma: number | null;
  rollingBasisEma: number | null;
  basisSamples: number[];
  ratioSamples: number[];
  lastBasisUpdateMs: number;
  lastBasisSlowUpdatedAt: number;
  lockedHasHlSpot: boolean;
  absorbedLevels: Map<string, { firstHitTs: number; absorbedAtTs: number; testsCount: number; volumeAtLevel: number }>;
  crossBasisSeries: Array<{ t: number; future_px: number; etf_px: number; basis_pts: number }>;
  lastCrossBasisSampleMs: number;
}

const sessionGexTrackers = new Map<string, SessionGexTrackerState>();
const feedTelemetryHistory: Array<{ t: number; rtt_ms: number; jitter_ms: number; reconnects: number }> = [];
let lastFeedTelemetrySampleMs = 0;

function getOrResetSessionGexTracker(symbolId: string): SessionGexTrackerState {
  const utcDate = new Date().toISOString().slice(0, 10);
  const { etDate } = getEtClockInfo();
  const existing = sessionGexTrackers.get(symbolId);
  if (existing && existing.etDate === etDate) {
    existing.utcDate = utcDate;
    return existing;
  }
  const fresh: SessionGexTrackerState = {
    utcDate,
    etDate,
    sessionOpenPrice: null,
    premarketStaticRaw: null,
    cwUnderlying: null,
    pwUnderlying: null,
    flipUnderlying: null,
    lockedGexUnderlying: '',
    rollingRatioEma: null,
    rollingBasisEma: null,
    basisSamples: [],
    ratioSamples: [],
    lastBasisUpdateMs: 0,
    lastBasisSlowUpdatedAt: 0,
    lockedHasHlSpot: false,
    absorbedLevels: new Map(),
    crossBasisSeries: [],
    lastCrossBasisSampleMs: 0,
  };
  sessionGexTrackers.set(symbolId, fresh);
  return fresh;
}

function evaluateLevelHitStatus(
  tracker: SessionGexTrackerState,
  levelKey: string,
  levelPrice: number,
  targetSpot: number,
  bestBid: number,
  bestAsk: number,
  sessionBars: Array<{ t: number; h: number; l: number; c: number; v: number }>,
  nowMs: number,
): { status: GexLevelStatus; testsCount: number; firstHitTs: number | null; absorbedAtTs: number | null; volumeAtLevel: number } {
  const latched = tracker.absorbedLevels.get(levelKey);
  const tol = Math.max(targetSpot * 0.00065, 0.05);
  let testsCount = 0;
  let firstHitTs: number | null = latched?.firstHitTs ?? null;
  let absorbedAtTs: number | null = latched?.absorbedAtTs ?? null;
  let volumeAtLevel = 0;
  let tradedThrough = false;

  for (const b of sessionBars) {
    if (b.h >= levelPrice - tol && b.l <= levelPrice + tol) {
      testsCount += 1;
      volumeAtLevel += b.v;
      if (firstHitTs === null) firstHitTs = b.t;
      if ((b.h > levelPrice + tol * 1.4 && b.l < levelPrice - tol * 1.4) || (testsCount >= 2 && Math.abs(b.c - levelPrice) > tol * 1.5)) {
        tradedThrough = true;
        if (absorbedAtTs === null) absorbedAtTs = b.t;
      }
    }
  }

  const liveTouches =
    targetSpot > 0 &&
    ((targetSpot >= levelPrice - tol && targetSpot <= levelPrice + tol) ||
      (bestBid > 0 && bestAsk > 0 && bestAsk >= levelPrice - tol && bestBid <= levelPrice + tol));
  if (liveTouches && testsCount === 0) {
    testsCount = 1;
    if (firstHitTs === null) firstHitTs = nowMs;
  }

  if (latched || tradedThrough || testsCount >= 3 || (firstHitTs !== null && targetSpot > 0 && Math.abs(targetSpot - levelPrice) > tol * 2.4)) {
    const finalAbsTs = absorbedAtTs ?? latched?.absorbedAtTs ?? nowMs;
    const finalTests = Math.max(testsCount, latched?.testsCount ?? 1);
    const finalVol = Math.max(volumeAtLevel, latched?.volumeAtLevel ?? 0);
    if (!latched) {
      tracker.absorbedLevels.set(levelKey, {
        firstHitTs: firstHitTs ?? finalAbsTs,
        absorbedAtTs: finalAbsTs,
        testsCount: finalTests,
        volumeAtLevel: finalVol,
      });
    }
    return {
      status: 'ABSORBED',
      testsCount: finalTests,
      firstHitTs: firstHitTs ?? finalAbsTs,
      absorbedAtTs: finalAbsTs,
      volumeAtLevel: Number(finalVol.toFixed(2)),
    };
  }

  if (testsCount >= 1) {
    return {
      status: 'TESTING',
      testsCount,
      firstHitTs,
      absorbedAtTs: null,
      volumeAtLevel: Number(volumeAtLevel.toFixed(2)),
    };
  }

  return {
    status: 'ACTIVE',
    testsCount: 0,
    firstHitTs: null,
    absorbedAtTs: null,
    volumeAtLevel: 0,
  };
}

const lastSseBroadcastMs = new Map<string, number>();
const lastSseFingerprint = new Map<string, string>();
const lastSseSlowUpdatedAt = new Map<string, number>();
const lastSseBsmRev = new Map<string, number>();
const lastLiveRecomputeMs = new Map<string, number>();

const liveBsmAggCache = new Map<
  string,
  {
    computedAtMs: number;
    anchoredAtMs: number;
    slowUpdatedAt: number;
    spotUsed: number;
    anchorRatio: number;
    anchorBasis: number;
    lastFrameRecordedMs: number;
    rev: number;
    agg: ReturnType<typeof computeExposureAggregate>;
  }
>();

interface GexStabilityConfig {
  spotPct: number;
  wallPct: number;
  netGexPct: number;
  softRefreshSec: number;
  softSpotPct: number;
  softWallPct: number;
  softNetGexPct: number;
  checkIntervalSec: number;
}

const DEFAULT_GEX_STABILITY_CONFIG: GexStabilityConfig = {
  spotPct: 0.12, // 0.12% (~34 pts on NQ)
  wallPct: 0.10, // 0.10% (~28 pts on NQ)
  netGexPct: 6.0, // 6% Net GEX shift
  softRefreshSec: 45, // 45s gentle catch-up
  softSpotPct: 0.05, // 0.05% (~14 pts on NQ)
  softWallPct: 0.04, // 0.04% (~11 pts on NQ)
  softNetGexPct: 2.5, // 2.5% Net GEX drift
  checkIntervalSec: 3, // evaluate BSM every 3s
};

const GEX_STABILITY_FILE = path.join(STATE_DIR, 'gex_stability_config.json');

function clampNum(v: unknown, fallback: number, min: number, max: number, decimals = 3): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  const f = 10 ** decimals;
  return Math.round(clamped * f) / f;
}

function sanitizeGexStabilityConfig(raw: Partial<GexStabilityConfig> | null | undefined): GexStabilityConfig {
  const d = DEFAULT_GEX_STABILITY_CONFIG;
  return {
    spotPct: clampNum(raw?.spotPct, d.spotPct, 0, 5, 3),
    wallPct: clampNum(raw?.wallPct, d.wallPct, 0, 5, 3),
    netGexPct: clampNum(raw?.netGexPct, d.netGexPct, 0, 100, 2),
    softRefreshSec: clampNum(raw?.softRefreshSec, d.softRefreshSec, 1, 900, 0),
    softSpotPct: clampNum(raw?.softSpotPct, d.softSpotPct, 0, 5, 3),
    softWallPct: clampNum(raw?.softWallPct, d.softWallPct, 0, 5, 3),
    softNetGexPct: clampNum(raw?.softNetGexPct, d.softNetGexPct, 0, 50, 2),
    checkIntervalSec: clampNum(raw?.checkIntervalSec, d.checkIntervalSec, 0.5, 30, 1),
  };
}

function loadGexStabilityConfig(): GexStabilityConfig {
  try {
    if (fs.existsSync(GEX_STABILITY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(GEX_STABILITY_FILE, 'utf8'));
      return sanitizeGexStabilityConfig(parsed);
    }
  } catch {
    // fall back to defaults
  }
  return { ...DEFAULT_GEX_STABILITY_CONFIG };
}

function saveGexStabilityConfig(next: Partial<GexStabilityConfig>): GexStabilityConfig {
  const sanitized = sanitizeGexStabilityConfig({ ...gexStabilityConfig, ...next });
  gexStabilityConfig = sanitized;
  try {
    fs.writeFileSync(GEX_STABILITY_FILE, JSON.stringify(sanitized, null, 2), 'utf8');
  } catch {
    // non-fatal on read-only FS
  }
  // Immediately re-evaluate and re-anchor active caches against the new threshold
  for (const entry of liveBsmAggCache.values()) {
    entry.computedAtMs = 0;
    entry.anchoredAtMs = 0;
  }
  lastSseBsmRev.clear();
  return sanitized;
}

let gexStabilityConfig: GexStabilityConfig = loadGexStabilityConfig();
const GEX_HEARTBEAT_FRAME_MS = 10_000; // heartbeat zone frame max cadence

function buildSsePayload(
  snapshot: PublicSnapshot,
  includeSlowChains: boolean,
  includeUpdatedLevels: boolean = false,
): Record<string, unknown> {
  const compactOrderflow = {
    ...snapshot.orderflow,
    dom_top_bids: snapshot.orderflow.dom_top_bids.slice(0, 200),
    dom_top_asks: snapshot.orderflow.dom_top_asks.slice(0, 200),
    recent_trades: snapshot.orderflow.recent_trades.slice(0, 16),
  };
  if (includeSlowChains) {
    return {
      ...snapshot,
      orderflow: compactOrderflow,
    };
  }
  return {
    sse_delta: true,
    generated_at_iso: snapshot.generated_at_iso,
    server_ts_ms: snapshot.server_ts_ms,
    market_open: snapshot.market_open,
    active_symbol: snapshot.active_symbol,
    spots: snapshot.spots,
    spots_by_symbol: snapshot.spots_by_symbol,
    basis: snapshot.basis,
    dealer_exposure: snapshot.dealer_exposure,
    gex_key_levels: snapshot.gex_key_levels,
    ...(includeUpdatedLevels ? { gex_levels_top: snapshot.gex_levels_top.slice(0, 160) } : {}),
    orderflow: compactOrderflow,
  };
}

function buildSpotsBySymbol(): Record<string, { price: number; bid: number; ask: number; source: string }> {
  const out: Record<string, { price: number; bid: number; ask: number; source: string }> = {};
  for (const m of MARKET_CATALOG) {
    const f = m.hlCoin ? feedManager.getExisting(m.hlCoin) : undefined;
    const snapPx = snapshotByMarket.get(m.id)?.spots?.NQ;
    const sc = slowCacheByMarket.get(m.id);
    const px =
      f && f.nqSpot > 0
        ? Number(f.nqSpot.toFixed(2))
        : snapPx && snapPx.price > 0
          ? snapPx.price
          : sc && sc.yahooSpot > 0
            ? Number(sc.yahooSpot.toFixed(2))
            : 0;
    const bid = f && f.bestBid > 0 ? Number(f.bestBid.toFixed(2)) : px;
    const ask = f && f.bestAsk > 0 ? Number(f.bestAsk.toFixed(2)) : px;
    const source = f?.nqSource || snapPx?.source || (px > 0 ? `cme_${m.yahooFallbackSymbol}` : 'unavailable');
    out[m.id] = { price: px, bid, ask, source };
  }
  return out;
}

function broadcastSseForSymbol(symbol: string, snapshot: PublicSnapshot) {
  if (sseClients.size === 0) return;
  const now = Date.now();
  const prevMs = lastSseBroadcastMs.get(symbol) ?? 0;
  const slowUpdatedAt = slowCacheByMarket.get(symbol)?.updatedAt ?? 0;
  const slowChanged = (lastSseSlowUpdatedAt.get(symbol) ?? 0) !== slowUpdatedAt;
  const curBsmRev = liveBsmAggCache.get(`${symbol}:all`)?.rev ?? 0;
  const bsmChanged = (lastSseBsmRev.get(symbol) ?? 0) !== curBsmRev;
  const fp = [
    snapshot.spots.NQ.price,
    snapshot.spots.NQ.bid,
    snapshot.spots.NQ.ask,
    snapshot.orderflow.cvd,
    snapshot.orderflow.dom_top_bids[0]?.size ?? 0,
    snapshot.orderflow.dom_top_asks[0]?.size ?? 0,
    snapshot.dealer_exposure.net_gex,
    Math.round(snapshot.dealer_exposure.net_dex / 1000),
    snapshot.dealer_exposure.call_wall_nq ?? 0,
    snapshot.dealer_exposure.put_wall_nq ?? 0,
    curBsmRev,
    slowUpdatedAt,
    Object.values(snapshot.spots_by_symbol || {})
      .map((q) => q.price)
      .join(','),
  ].join('|');
  if (!slowChanged && !bsmChanged && lastSseFingerprint.get(symbol) === fp && now - prevMs < 2500) return;
  if (!slowChanged && !bsmChanged && now - prevMs < 250) return;
  lastSseBroadcastMs.set(symbol, now);
  lastSseFingerprint.set(symbol, fp);
  if (slowChanged) lastSseSlowUpdatedAt.set(symbol, slowUpdatedAt);
  if (bsmChanged) lastSseBsmRev.set(symbol, curBsmRev);
  let payload = '';
  for (const [res, clientSym] of sseClients.entries()) {
    if (clientSym !== symbol) continue;
    if (!payload) payload = `data: ${JSON.stringify(buildSsePayload(snapshot, slowChanged, bsmChanged))}\n\n`;
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function recomputeCachedSnapshot(symbolId = 'NQ', expiryFilter: GexExpiryFilter = 'all'): PublicSnapshot | null {
  const spec = resolveMarketSpec(symbolId);
  const sc = slowCacheByMarket.get(spec.id);
  if (!sc) return null;

  const isCrypto = spec.id === 'BTC';
  const hlFeed = spec.hlCoin ? feedManager.getExisting(spec.hlCoin) : undefined;

  const primarySpot = sc.primarySpotFallback;
  const indexSpot = sc.indexSpot > 0 ? sc.indexSpot : primarySpot;

  const hlSpot = hlFeed?.nqSpot || 0;
  // Use live feed spot (Binance BTCUSDT WS for BTC, CME Globex NQ=F/ES=F/GC=F WS+REST for Futures)
  const hasHlSpot = Boolean(spec.hlCoin && hlSpot > 0);
  const targetSpot = hasHlSpot
    ? hlSpot
    : sc.yahooSpot > 0
      ? sc.yahooSpot
      : indexSpot;
  const targetSource = hasHlSpot
    ? hlFeed?.nqSource || (isCrypto ? 'binance_btcusdt' : `cme_${spec.yahooFallbackSymbol}`)
    : sc.yahooSpot > 0
      ? `cme_${spec.yahooFallbackSymbol}`
      : sc.indexSource || 'cboe_delayed';

  const bestBid = hasHlSpot && hlFeed?.bestBid ? hlFeed.bestBid : targetSpot;
  const bestAsk = hasHlSpot && hlFeed?.bestAsk ? hlFeed.bestAsk : targetSpot;

  // Calibrate futures-to-index basis strictly from synchronized slow-feed snapshots (never live 1s spot minus stale 15m indexSpot, which pushes walls away as price moves)
  const basisTargetSpot =
    sc.yahooSpot > 0 && (targetSpot <= 0 || Math.abs(targetSpot - sc.yahooSpot) / sc.yahooSpot < 0.03)
      ? sc.yahooSpot
      : targetSpot;

  let instRatio = 1;
  let instBasis = 0;
  if (sc.gexUnderlying === 'DERIBIT_BTC') {
    // Native Deribit BTC option strikes are already in USD BTC price space — zero proxy scaling
    instRatio = 1;
    instBasis = 0;
  } else if (spec.cboeIndex) {
    const hasValidIndexSpot = indexSpot > 0 && primarySpot > 0 && indexSpot > primarySpot * 2;
    if (hasValidIndexSpot) {
      instRatio = indexSpot / primarySpot;
      instBasis = basisTargetSpot > 0 ? basisTargetSpot - indexSpot : 0;
    } else if (basisTargetSpot > 0 && primarySpot > 0) {
      // Index quote temporarily unavailable — scale directly from futures/ETF ratio so strikes never collapse to 1.0x
      instRatio = basisTargetSpot / primarySpot;
      instBasis = 0;
    }
  } else if (basisTargetSpot > 0 && primarySpot > 0) {
    if (spec.scaleMode === 'ratio' || Math.abs(basisTargetSpot - primarySpot) / primarySpot > 0.15) {
      instRatio = basisTargetSpot / primarySpot;
      instBasis = 0;
    } else {
      instRatio = 1;
      instBasis = basisTargetSpot - primarySpot;
    }
  }

  const tracker = getOrResetSessionGexTracker(spec.id);
  const nowBasisMs = Date.now();
  const underlyingChanged = tracker.lockedGexUnderlying !== sc.gexUnderlying;
  const hlJustConnected = !tracker.lockedHasHlSpot && hasHlSpot;
  const slowRefUpdated = sc.updatedAt > 0 && tracker.lastBasisSlowUpdatedAt !== sc.updatedAt;
  const ratioDiverged =
    tracker.rollingRatioEma !== null &&
    instRatio > 0 &&
    (tracker.rollingRatioEma <= 0 || Math.abs(instRatio - tracker.rollingRatioEma) / Math.max(instRatio, 1) > 0.2);

  if (
    basisTargetSpot > 0 &&
    instRatio > 0 &&
    (tracker.rollingRatioEma === null || tracker.rollingBasisEma === null || underlyingChanged || hlJustConnected || ratioDiverged)
  ) {
    tracker.lockedGexUnderlying = sc.gexUnderlying;
    tracker.lockedHasHlSpot = hasHlSpot;
    tracker.rollingRatioEma = instRatio;
    tracker.rollingBasisEma = instBasis;
    tracker.basisSamples = [instBasis];
    tracker.ratioSamples = [instRatio];
    tracker.lastBasisUpdateMs = nowBasisMs;
    tracker.lastBasisSlowUpdatedAt = sc.updatedAt;
  } else if (basisTargetSpot > 0 && slowRefUpdated && instRatio > 0) {
    // Only incorporate new basis sample when slow feed (Cboe + Yahoo/Index) refreshed together
    tracker.basisSamples.push(instBasis);
    if (tracker.basisSamples.length > 30) tracker.basisSamples.shift();
    tracker.ratioSamples.push(instRatio);
    if (tracker.ratioSamples.length > 30) tracker.ratioSamples.shift();

    const sortedB = [...tracker.basisSamples].sort((a, b) => a - b);
    const sortedR = [...tracker.ratioSamples].sort((a, b) => a - b);
    const medBasis = sortedB[Math.floor(sortedB.length / 2)];
    const medRatio = sortedR[Math.floor(sortedR.length / 2)];
    tracker.rollingBasisEma = tracker.rollingBasisEma! * 0.8 + medBasis * 0.2;
    tracker.rollingRatioEma = tracker.rollingRatioEma! * 0.85 + medRatio * 0.15;
    tracker.lastBasisUpdateMs = nowBasisMs;
    tracker.lastBasisSlowUpdatedAt = sc.updatedAt;
  }

  const ratio = tracker.rollingRatioEma ?? instRatio;
  const basis = tracker.rollingBasisEma ?? instBasis;

  const anchorTarget = targetSpot || indexSpot;
  const emVol = anchorTarget > 0 && sc.vxnProxy > 0 ? anchorTarget * (sc.vxnProxy / 100) * Math.sqrt(1 / 252) : 0;
  const emStraddle = sc.emStraddleRatioPoints > 0 && ratio > 0 ? sc.emStraddleRatioPoints * ratio : 0;
  // Guard against ultra-short-DTE or illiquid/stale 0DTE quotes returning a tiny fraction of a 1-day move
  const straddleIsSane = emStraddle > 0 && (emVol <= 0 || (emStraddle >= emVol * 0.35 && emStraddle <= emVol * 2.5));
  const primaryEm = straddleIsSane ? emStraddle : emVol;

  const toTarget = (lvl: number) => {
    if (sc.gexUnderlying === spec.cboePrimary) {
      return ratio > 0 ? lvl * ratio + basis : lvl;
    }
    return lvl + basis;
  };

  // Real-time continuous BSM evaluation (~900ms cadence) using live underlying spot + live clock tau against cached option chain
  const nowMs = Date.now();
  const liveUnderlyingApprox =
    targetSpot > 0 && sc.gexSpot > 0
      ? sc.gexUnderlying === spec.cboePrimary
        ? ratio > 0
          ? (targetSpot - basis) / ratio
          : sc.gexSpot
        : targetSpot - basis
      : sc.gexSpot;

  let activeGexRows = sc.gexRows;
  let activeSurfaceRaw = sc.gexSurface;
  let activeNetGex = sc.netGex;
  let activeNetDex = sc.netDex;
  let activeCwRaw = sc.callWallUnderlying;
  let activePwRaw = sc.putWallUnderlying;
  let activeFlipRaw = sc.gammaFlipUnderlying;

  const isDeribitNative = sc.gexUnderlying === 'DERIBIT_BTC';
  const gexChainForLive = sc.gexUnderlying === spec.cboePrimary || isDeribitNative ? sc.primaryChain : sc.indexChain;
  const gexDivForLive = sc.gexUnderlying === spec.cboePrimary ? spec.divYield : 0;
  const liveSpotInput = liveUnderlyingApprox > 0 ? liveUnderlyingApprox : sc.gexSpot;
  const bsmCacheKey = `${spec.id}:${expiryFilter}`;
  let cachedLiveBsm = liveBsmAggCache.get(bsmCacheKey);
  const needsInitialAnchor = !cachedLiveBsm;
  const shouldEvaluateCandidate =
    gexChainForLive.length > 0 &&
    liveSpotInput > 0 &&
    (needsInitialAnchor ||
      cachedLiveBsm!.slowUpdatedAt !== sc.updatedAt ||
      nowMs - cachedLiveBsm!.computedAtMs >= gexStabilityConfig.checkIntervalSec * 1000);

  if (shouldEvaluateCandidate) {
    const fallbackIvEff = sc.vxnProxy > 5 ? sc.vxnProxy / 100 : isDeribitNative ? 0.55 : 0.25;
    const candAgg = computeExposureAggregate(
      gexChainForLive,
      liveSpotInput,
      sc.rf1m,
      gexDivForLive,
      expiryFilter,
      nowMs,
      'intraday_15m_flow',
      true,
      fallbackIvEff,
      sc.contractMultiplier || 100,
    );
    if (candAgg.gexRows.length > 0) {
      if (!cachedLiveBsm) {
        cachedLiveBsm = {
          computedAtMs: nowMs,
          anchoredAtMs: nowMs,
          slowUpdatedAt: sc.updatedAt,
          spotUsed: liveSpotInput,
          anchorRatio: ratio,
          anchorBasis: basis,
          lastFrameRecordedMs: 0,
          rev: 1,
          agg: candAgg,
        };
        liveBsmAggCache.set(bsmCacheKey, cachedLiveBsm);
      } else {
        // Balanced significance gate: calm during tick noise, yet still tracks real intraday moves & slow drifts
        const prev = cachedLiveBsm;
        const baseSpot = Math.max(prev.spotUsed, liveSpotInput, 1);
        const spotShiftPct = Math.abs(liveSpotInput - prev.spotUsed) / baseSpot;
        const netDenom = Math.max(Math.abs(prev.agg.netGex), 1_000_000);
        const netShiftPct = Math.abs(candAgg.netGex - prev.agg.netGex) / netDenom;
        const wallMovedBy = (a: number | null, b: number | null, pct: number) => {
          if (a === null && b === null) return false;
          if (a === null || b === null) return true;
          return Math.abs(a - b) / baseSpot >= pct;
        };
        const mapWith = (lvl: number, r: number, b: number) =>
          sc.gexUnderlying === spec.cboePrimary ? (r > 0 ? lvl * r + b : lvl) : lvl + b;
        const rawMappedSpot = mapWith(prev.spotUsed, ratio, basis);
        const anchoredMappedSpot = mapWith(prev.spotUsed, prev.anchorRatio, prev.anchorBasis);
        const basisShiftPct = Math.abs(rawMappedSpot - anchoredMappedSpot) / Math.max(targetSpot, anchoredMappedSpot, 1);

        const cfg = gexStabilityConfig;
        const isPureLive = cfg.spotPct <= 0 && cfg.wallPct <= 0 && cfg.netGexPct <= 0;
        const spotThresh = cfg.spotPct / 100;
        const wallThresh = cfg.wallPct / 100;
        const netThresh = cfg.netGexPct / 100;
        const softSpotThresh = cfg.softSpotPct / 100;
        const softWallThresh = cfg.softWallPct / 100;
        const softNetThresh = cfg.softNetGexPct / 100;

        const isImmediateMove =
          isPureLive ||
          (spotThresh > 0 && spotShiftPct >= spotThresh) ||
          (netThresh > 0 && netShiftPct >= netThresh) ||
          (wallThresh > 0 &&
            (basisShiftPct >= wallThresh ||
              wallMovedBy(candAgg.callWallUnderlying, prev.agg.callWallUnderlying, wallThresh) ||
              wallMovedBy(candAgg.putWallUnderlying, prev.agg.putWallUnderlying, wallThresh) ||
              wallMovedBy(candAgg.gammaFlipUnderlying, prev.agg.gammaFlipUnderlying, wallThresh)));

        const isSoftDriftMove =
          !isPureLive &&
          nowMs - prev.anchoredAtMs >= cfg.softRefreshSec * 1000 &&
          ((softSpotThresh > 0 && spotShiftPct >= softSpotThresh) ||
            (softNetThresh > 0 && netShiftPct >= softNetThresh) ||
            (softWallThresh > 0 &&
              (basisShiftPct >= softWallThresh ||
                wallMovedBy(candAgg.callWallUnderlying, prev.agg.callWallUnderlying, softWallThresh) ||
                wallMovedBy(candAgg.putWallUnderlying, prev.agg.putWallUnderlying, softWallThresh) ||
                wallMovedBy(candAgg.gammaFlipUnderlying, prev.agg.gammaFlipUnderlying, softWallThresh))));

        if (isImmediateMove || isSoftDriftMove) {
          cachedLiveBsm = {
            computedAtMs: nowMs,
            anchoredAtMs: nowMs,
            slowUpdatedAt: sc.updatedAt,
            spotUsed: liveSpotInput,
            anchorRatio: ratio,
            anchorBasis: basis,
            lastFrameRecordedMs: prev.lastFrameRecordedMs,
            rev: (prev.rev + 1) % 1_000_000,
            agg: candAgg,
          };
          liveBsmAggCache.set(bsmCacheKey, cachedLiveBsm);
        } else {
          // Hold anchored exposure, walls, flip, and ratio/basis steady until a meaningful move or soft drift interval
          prev.computedAtMs = nowMs;
          prev.slowUpdatedAt = sc.updatedAt;
        }
      }
    }
  } else if (expiryFilter !== 'all' && !cachedLiveBsm && gexChainForLive.length > 0) {
    const filt = computeExposureAggregate(
      gexChainForLive,
      sc.gexSpot,
      sc.rf1m,
      gexDivForLive,
      expiryFilter,
      nowMs,
      'intraday_15m_flow',
      false,
      isDeribitNative ? 0.55 : 0.25,
      sc.contractMultiplier || 100,
    );
    if (filt.gexRows.length > 0) {
      cachedLiveBsm = {
        computedAtMs: nowMs,
        anchoredAtMs: nowMs,
        slowUpdatedAt: sc.updatedAt,
        spotUsed: sc.gexSpot,
        anchorRatio: ratio,
        anchorBasis: basis,
        lastFrameRecordedMs: 0,
        rev: 1,
        agg: filt,
      };
      liveBsmAggCache.set(bsmCacheKey, cachedLiveBsm);
    }
  }

  // Use the anchored ratio/basis so GEX strike prices stay rock-solid horizontal lines until a significant shift occurs
  const stableRatio = cachedLiveBsm?.anchorRatio ?? ratio;
  const stableBasis = cachedLiveBsm?.anchorBasis ?? basis;
  const toTargetStable = (lvl: number) => {
    if (sc.gexUnderlying === spec.cboePrimary) {
      return stableRatio > 0 ? lvl * stableRatio + stableBasis : lvl;
    }
    return lvl + stableBasis;
  };

  if (cachedLiveBsm && cachedLiveBsm.agg.gexRows.length > 0) {
    activeGexRows = cachedLiveBsm.agg.gexRows;
    activeSurfaceRaw = cachedLiveBsm.agg.gexSurface;
    activeNetGex = cachedLiveBsm.agg.netGex;
    activeNetDex = cachedLiveBsm.agg.netDex;
    activeCwRaw = cachedLiveBsm.agg.callWallUnderlying;
    activePwRaw = cachedLiveBsm.agg.putWallUnderlying;
    activeFlipRaw = cachedLiveBsm.agg.gammaFlipUnderlying;
  }

  // Live 15m Delayed Intraday levels dynamically follow active BSM exposure & spot
  let stableCwUnderlying = activeCwRaw;
  let stablePwUnderlying = activePwRaw;
  let stableFlipUnderlying = activeFlipRaw;

  const contractsByStrike = new Map<number, OptionRow[]>();
  for (const opt of sc.chainSample) {
    const k = Math.round(opt.strike * 100);
    const list = contractsByStrike.get(k);
    if (list) list.push(opt);
    else contractsByStrike.set(k, [opt]);
  }

  const utcMidnightMs = Date.parse(`${tracker.utcDate}T00:00:00Z`);
  const sessionBars = hlFeed ? hlFeed.getSessionBarsSince(utcMidnightMs) : [];
  const sourceReliabilityAdj = sc.gexUnderlying === spec.cboePrimary && spec.scaleMode === 'ratio' ? -3.5 : 0;

  let liveNetGexAcc = 0;
  let liveNetDexAcc = 0;

  const mappedGexRows: GexStrikeRow[] = activeGexRows.filter((r) => hasNonZeroExposure(r)).map((r) => {
    const mappedStrike = Number(toTargetStable(r.strike).toFixed(2));
    const liveGex = Number(r.gex.toFixed(2));
    const liveDex = Number(r.dex.toFixed(2));

    liveNetGexAcc += liveGex;
    liveNetDexAcc += liveDex;

    const provisional: GexStrikeRow = { ...r, gex: liveGex, dex: liveDex, nq_strike: mappedStrike };
    const matching = contractsByStrike.get(Math.round(r.strike * 100)) || [];
    const acc = computeStrikeGexAndDexAccuracyPct(provisional, targetSpot, matching, liveSpotInput > 0 ? liveSpotInput : sc.gexSpot);
    const gexConf = Number(Math.max(20, Math.min(98.9, acc.gexPct + sourceReliabilityAdj)).toFixed(1));
    const dexConf = Number(Math.max(20, Math.min(99.2, acc.dexPct + sourceReliabilityAdj)).toFixed(1));
    const overallConf = Number((0.55 * gexConf + 0.45 * dexConf).toFixed(1));
    const hitInfo = evaluateLevelHitStatus(
      tracker,
      `S:${Math.round(r.strike * 100)}`,
      mappedStrike,
      targetSpot,
      bestBid,
      bestAsk,
      sessionBars,
      nowMs,
    );
    return {
      ...provisional,
      gex_confidence_pct: gexConf,
      dex_confidence_pct: dexConf,
      overall_confidence_pct: overallConf,
      confidence_reason: acc.gexReason,
      status: hitInfo.status,
      tests_count: hitInfo.testsCount,
      first_hit_ts: hitInfo.firstHitTs,
      absorbed_at_ts: hitInfo.absorbedAtTs,
    };
  });

  if (mappedGexRows.length > 0) {
    activeNetGex = liveNetGexAcc;
    activeNetDex = liveNetDexAcc;
    if (stableCwUnderlying === null || stablePwUnderlying === null) {
      let bestCwGex = Number.NEGATIVE_INFINITY;
      let bestPwGex = Number.POSITIVE_INFINITY;
      for (const r of activeGexRows) {
        if (stableCwUnderlying === null && r.gex > bestCwGex) {
          bestCwGex = r.gex;
          stableCwUnderlying = r.strike;
        }
        if (stablePwUnderlying === null && r.gex < bestPwGex) {
          bestPwGex = r.gex;
          stablePwUnderlying = r.strike;
        }
      }
    }
  }

  const mappedRowByUnderlying = new Map<number, GexStrikeRow>(mappedGexRows.map((r) => [r.strike, r]));
  const gexKeyLevels: GexKeyLevel[] = [];
  const addKeyLevel = (
    kind: GexKeyLevel['kind'],
    underlyingStrike: number | null,
    keyPrefix: string,
    fallbackConf: number,
  ) => {
    if (underlyingStrike === null || !Number.isFinite(underlyingStrike)) return;
    const mappedStrike = Number(toTargetStable(underlyingStrike).toFixed(2));
    const matchRow = mappedRowByUnderlying.get(underlyingStrike);
    const hitInfo = evaluateLevelHitStatus(
      tracker,
      `${keyPrefix}:${Math.round(underlyingStrike * 100)}`,
      mappedStrike,
      targetSpot,
      bestBid,
      bestAsk,
      sessionBars,
      nowMs,
    );
    gexKeyLevels.push({
      kind,
      strike: mappedStrike,
      underlying_strike: Number(underlyingStrike.toFixed(2)),
      gex: matchRow?.gex ?? 0,
      dex: matchRow?.dex ?? 0,
      confidence_pct: matchRow?.gex_confidence_pct ?? fallbackConf,
      status: hitInfo.status,
      tests_count: hitInfo.testsCount,
      first_hit_ts: hitInfo.firstHitTs,
      absorbed_at_ts: hitInfo.absorbedAtTs,
      volume_at_level: hitInfo.volumeAtLevel,
    });
  };

  addKeyLevel('CALL_WALL', stableCwUnderlying, 'CW', 84.0);
  addKeyLevel('GAMMA_FLIP', stableFlipUnderlying, 'FLIP', 78.5);
  addKeyLevel('PUT_WALL', stablePwUnderlying, 'PW', 84.0);
  const topMajorStrikes = [...mappedGexRows]
    .filter((r) => r.strike !== stableCwUnderlying && r.strike !== stablePwUnderlying)
    .sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex))
    .slice(0, 4);
  for (const mr of topMajorStrikes) {
    addKeyLevel('MAJOR_GEX', mr.strike, 'MAJOR', mr.gex_confidence_pct ?? 80);
  }

  const cwKey = gexKeyLevels.find((k) => k.kind === 'CALL_WALL');
  const pwKey = gexKeyLevels.find((k) => k.kind === 'PUT_WALL');
  const flipKey = gexKeyLevels.find((k) => k.kind === 'GAMMA_FLIP');
  const top10Rows = mappedGexRows.slice(0, 12);
  const overallAccAvg =
    top10Rows.length > 0
      ? Number((top10Rows.reduce((s, r) => s + (r.overall_confidence_pct ?? 75), 0) / top10Rows.length).toFixed(1))
      : 0;

  const mappedSurface: GexSurfacePoint[] = activeSurfaceRaw.map((pt) => ({
    ...pt,
    net_gex: Number(pt.net_gex.toFixed(2)),
    nq_strike: Number(toTarget(pt.strike).toFixed(2)),
  }));

  const etClock = getEtClockInfo(nowMs);
  if (tracker.sessionOpenPrice === null) {
    const rthBars = hlFeed ? hlFeed.getSessionBarsSince(etClock.et0930UtcMs) : [];
    if (rthBars.length > 0 && rthBars[0].c > 0) {
      tracker.sessionOpenPrice = rthBars[0].c;
    } else if (sc.yahooSessionOpen && sc.yahooSessionOpen > 0) {
      tracker.sessionOpenPrice = sc.yahooSessionOpen;
    } else if (etClock.etMinutesFromMidnight >= 9 * 60 + 30 && targetSpot > 0) {
      tracker.sessionOpenPrice = targetSpot;
    }
  } else if (sc.yahooSessionOpen && sc.yahooSessionOpen > 0 && etClock.etMinutesFromMidnight >= 9 * 60 + 30) {
    // Prefer exact 09:30 ET bar open if Yahoo returns it
    tracker.sessionOpenPrice = sc.yahooSessionOpen;
  }

  // Freeze Daily Settled OI baseline strictly ONCE per ET trading date using static capture ratio/basis (zero intraday drift!)
  const ratioIsSaneForStatic =
    Number.isFinite(ratio) &&
    ratio > 0 &&
    (!(spec.cboeIndex && sc.gexUnderlying === spec.cboePrimary) || ratio > 2);
  const existingStaticCorrupt =
    tracker.premarketStaticRaw !== null &&
    (tracker.premarketStaticRaw.gexUnderlying !== sc.gexUnderlying ||
      !Number.isFinite(tracker.premarketStaticRaw.ratio) ||
      tracker.premarketStaticRaw.ratio <= 0 ||
      (Boolean(spec.cboeIndex) &&
        tracker.premarketStaticRaw.gexUnderlying === spec.cboePrimary &&
        tracker.premarketStaticRaw.ratio <= 2));
  const isBeforeRthOpen = etClock.etMinutesFromMidnight < 9 * 60 + 30;
  if (
    expiryFilter === 'all' &&
    targetSpot > 0 &&
    sc.gexRows.length > 0 &&
    ratioIsSaneForStatic &&
    (tracker.premarketStaticRaw === null || tracker.premarketStaticRaw.etDate !== etClock.etDate || existingStaticCorrupt)
  ) {
    const gexChain = sc.gexUnderlying === spec.cboePrimary || isDeribitNative ? sc.primaryChain : sc.indexChain;
    const gexDiv = sc.gexUnderlying === spec.cboePrimary ? spec.divYield : 0;
    const openTargetSpot = tracker.sessionOpenPrice ?? targetSpot;
    const staticRefGexSpot =
      isDeribitNative
        ? sc.gexSpot
        : openTargetSpot > 0 && sc.gexSpot > 0
          ? sc.gexUnderlying === spec.cboePrimary
            ? ratio > 0
              ? (openTargetSpot - basis) / ratio
              : sc.gexSpot
            : openTargetSpot - basis
          : sc.gexSpot;
    const staticAgg = computeExposureAggregate(
      gexChain,
      staticRefGexSpot > 0 ? staticRefGexSpot : sc.gexSpot,
      sc.rf1m,
      gexDiv,
      'all',
      isBeforeRthOpen ? nowMs : etClock.et0930UtcMs,
      'static_daily_oi',
      false,
      isDeribitNative ? 0.55 : 0.25,
      sc.contractMultiplier || 100,
    );
    if (staticAgg.gexRows.length > 0) {
      tracker.premarketStaticRaw = {
        etDate: etClock.etDate,
        capturedAtMs: nowMs,
        capturedPhase: isBeforeRthOpen ? 'PREMARKET_SETTLED' : 'INTRADAY_ANCHOR',
        gexUnderlying: sc.gexUnderlying,
        gexSpot: staticRefGexSpot > 0 ? staticRefGexSpot : sc.gexSpot,
        ratio: isDeribitNative ? 1 : ratio,
        basis: isDeribitNative ? 0 : basis,
        spotAtCapture: Number(openTargetSpot.toFixed(2)),
        netGex: Number(staticAgg.netGex.toFixed(2)),
        netDex: Number(staticAgg.netDex.toFixed(2)),
        cwUnderlying: staticAgg.callWallUnderlying,
        pwUnderlying: staticAgg.putWallUnderlying,
        flipUnderlying: staticAgg.gammaFlipUnderlying,
        gexRows: staticAgg.gexRows.filter((r) => hasNonZeroExposure(r)).slice(0, 120),
        gexSurface: staticAgg.gexSurface,
      };
    }
  }

  let premarketStaticSnap: PremarketStaticBaseline | null = null;
  if (tracker.premarketStaticRaw) {
    const pmRaw = tracker.premarketStaticRaw;
    if (!pmRaw.frozenSnap) {
      // Strictly use the FROZEN basis & ratio at capture so Daily GEX stays 100% static all day
      const frozenBasis = pmRaw.basis;
      const frozenRatio = pmRaw.ratio;
      const pmToTarget = (lvl: number) =>
        pmRaw.gexUnderlying === 'DERIBIT_BTC'
          ? lvl
          : pmRaw.gexUnderlying === spec.cboePrimary
            ? frozenRatio > 0
              ? lvl * frozenRatio + frozenBasis
              : lvl
            : lvl + frozenBasis;
      const pmMappedRows: GexStrikeRow[] = pmRaw.gexRows
        .filter((r) => hasNonZeroExposure(r))
        .map((r) => ({
          ...r,
          nq_strike: Number(pmToTarget(r.strike).toFixed(2)),
        }));
      const pmMappedSurface: GexSurfacePoint[] = pmRaw.gexSurface.map((pt) => ({
        ...pt,
        nq_strike: Number(pmToTarget(pt.strike).toFixed(2)),
      }));
      const pmKeyLevels: GexKeyLevel[] = [];
      const pushPmKey = (kind: GexKeyLevel['kind'], undStrike: number | null) => {
        if (undStrike === null || !Number.isFinite(undStrike)) return;
        const mapped = Number(pmToTarget(undStrike).toFixed(2));
        const row = pmMappedRows.find((r) => r.strike === undStrike);
        pmKeyLevels.push({
          kind,
          strike: mapped,
          underlying_strike: Number(undStrike.toFixed(2)),
          gex: row?.gex ?? 0,
          dex: row?.dex ?? 0,
          confidence_pct: row?.gex_confidence_pct ?? 85,
          status: 'ACTIVE',
          tests_count: 0,
          first_hit_ts: null,
          absorbed_at_ts: null,
          volume_at_level: 0,
        });
      };
      pushPmKey('CALL_WALL', pmRaw.cwUnderlying);
      pushPmKey('GAMMA_FLIP', pmRaw.flipUnderlying);
      pushPmKey('PUT_WALL', pmRaw.pwUnderlying);
      pmRaw.frozenSnap = {
        et_session_date: pmRaw.etDate,
        captured_at_iso: new Date(pmRaw.capturedAtMs).toISOString(),
        captured_at_ms: pmRaw.capturedAtMs,
        captured_phase: pmRaw.capturedPhase,
        spot_at_capture: pmRaw.spotAtCapture,
        net_gex: pmRaw.netGex,
        net_dex: pmRaw.netDex,
        call_wall_underlying: pmRaw.cwUnderlying,
        put_wall_underlying: pmRaw.pwUnderlying,
        gamma_flip_underlying: pmRaw.flipUnderlying,
        call_wall_nq: pmRaw.cwUnderlying !== null ? Number(pmToTarget(pmRaw.cwUnderlying).toFixed(2)) : null,
        put_wall_nq: pmRaw.pwUnderlying !== null ? Number(pmToTarget(pmRaw.pwUnderlying).toFixed(2)) : null,
        gamma_flip_nq: pmRaw.flipUnderlying !== null ? Number(pmToTarget(pmRaw.flipUnderlying).toFixed(2)) : null,
        gex_key_levels: pmKeyLevels,
        gex_levels_top: pmMappedRows,
        gex_surface: pmMappedSurface,
      };
    }
    premarketStaticSnap = pmRaw.frozenSnap;
  }

  // Record rolling Cross-Proxy Correlation Basis point (#41) and Feed Latency Telemetry (#109)
  if (targetSpot > 0 && primarySpot > 0 && nowMs - tracker.lastCrossBasisSampleMs >= 15_000) {
    tracker.lastCrossBasisSampleMs = nowMs;
    const basisPts = spec.cboeIndex && indexSpot > 0 ? targetSpot - indexSpot : targetSpot - primarySpot * ratio;
    tracker.crossBasisSeries.push({
      t: nowMs,
      future_px: Number(targetSpot.toFixed(2)),
      etf_px: Number(primarySpot.toFixed(2)),
      basis_pts: Number(basisPts.toFixed(2)),
    });
    if (tracker.crossBasisSeries.length > 240) {
      tracker.crossBasisSeries.splice(0, tracker.crossBasisSeries.length - 240);
    }
  }

  if (nowMs - lastFeedTelemetrySampleMs >= 10_000) {
    lastFeedTelemetrySampleMs = nowMs;
    const tickAge = hlFeed && hlFeed.lastTickAtMs > 0 ? Math.min(2500, Math.max(8, nowMs - hlFeed.lastTickAtMs)) : 45;
    const slowAge = sc.updatedAt > 0 ? Math.max(12, Math.min(900, Math.round((nowMs - sc.updatedAt) / 40))) : 30;
    const estRtt = Math.round(tickAge * 0.35 + slowAge * 0.25 + (hlFeed?.wsConnected ? 18 : 110));
    const prevRtt = feedTelemetryHistory.length ? feedTelemetryHistory[feedTelemetryHistory.length - 1].rtt_ms : estRtt;
    feedTelemetryHistory.push({
      t: nowMs,
      rtt_ms: estRtt,
      jitter_ms: Math.abs(estRtt - prevRtt),
      reconnects: hlFeed && !hlFeed.wsConnected ? 1 : 0,
    });
    if (feedTelemetryHistory.length > 360) {
      feedTelemetryHistory.splice(0, feedTelemetryHistory.length - 360);
    }
  }

  const health: PublicSnapshot['feed_health'] = {
    ...sc.healthBase,
    orderflow_feed: spec.hlCoin
      ? hlFeed && bestBid > 0 && bestAsk > 0
        ? {
            status: 'ok',
            detail: `${hlFeed.wsConnected ? 'WS Live' : 'REST'} (${isCrypto ? 'Binance BTCUSDT' : `CME ${spec.yahooFallbackSymbol}`}) ${bestBid.toFixed(2)}${isCrypto ? ` / ${bestAsk.toFixed(2)}` : ''}`,
            records: hlFeed.domTopBids.length + hlFeed.domTopAsks.length,
          }
        : {
            status: 'error',
            detail: hlFeed?.lastError || `Connecting ${isCrypto ? 'Binance BTCUSDT' : spec.yahooFallbackSymbol}...`,
            records: 0,
          }
      : {
          status: 'ok',
          detail: `Options spot (${spec.yahooFallbackSymbol})`,
          records: 0,
        },
    options_verifier: {
      status: 'ok',
      detail: isDeribitNative
        ? 'Deribit BTC native options (free public API)'
        : `Cboe ${spec.cboePrimary}.json${spec.cboeIndex ? ` + ${spec.cboeIndex}.json` : ''}`,
      records: sc.primaryChain.length + sc.indexChain.length,
    },
  };

  const marketOpenNow = hlFeed ? hlFeed.isMarketOpen(nowMs) : isCrypto;
  const snap: PublicSnapshot = {
    generated_at_iso: new Date(nowMs).toISOString(),
    server_ts_ms: nowMs,
    market_open: marketOpenNow,
    active_symbol: spec.id,
    market_labels: {
      future: spec.futureLabel,
      spot: spec.spotLabel,
      etf: spec.etfLabel,
      orderflow_available: Boolean(spec.hlCoin),
    },
    mode: 'live_public_feeds',
    spots: {
      NQ: { price: Number(targetSpot.toFixed(2)), bid: bestBid, ask: bestAsk, source: targetSource || 'unavailable' },
      NDX: { price: Number(indexSpot.toFixed(2)), bid: indexSpot, ask: indexSpot, source: sc.indexSource || 'unavailable' },
      QQQ: {
        price: Number(primarySpot.toFixed(2)),
        bid: primarySpot,
        ask: primarySpot,
        source: primarySpot > 0 ? 'cboe_delayed' : 'unavailable',
      },
      VIX: { price: Number(sc.vixSpot.toFixed(2)), bid: sc.vixSpot, ask: sc.vixSpot, source: sc.vixSource || 'unavailable' },
    },
    spots_by_symbol: {
      ...buildSpotsBySymbol(),
      [spec.id]: {
        price: Number(targetSpot.toFixed(2)),
        bid: bestBid,
        ask: bestAsk,
        source: targetSource || 'unavailable',
      },
    },
    price_trail: (() => {
      const filterConsistent = (pts: number[]) =>
        targetSpot > 0
          ? pts.filter((p) => Number.isFinite(p) && p > 0 && Math.abs(p - targetSpot) / targetSpot < 0.35)
          : pts.filter((p) => Number.isFinite(p) && p > 0);
      const hlTrail = spec.hlCoin && hlFeed ? hlFeed.getPriceTrail(64) : [];
      if (hlTrail.length >= 6) return hlTrail;
      if (sc.yahooTrail.length >= 2) {
        const clean = filterConsistent(sc.yahooTrail).map((p) => Number(p.toFixed(2)));
        if (targetSpot > 0) clean.push(Number(targetSpot.toFixed(2)));
        return clean.slice(-64);
      }
      return targetSpot > 0 ? [Number(targetSpot.toFixed(2))] : [];
    })(),
    basis: {
      ratio: Number(ratio.toFixed(4)),
      basis: Number(basis.toFixed(2)),
    },
    rates: {
      rf_1m: Number(sc.rf1m.toFixed(5)),
      rf_3m: Number(sc.rf3m.toFixed(5)),
      qqq_div_yield: spec.divYield,
      source: sc.rateSource,
    },
    volatility: {
      vix: Number(sc.vixSpot.toFixed(2)),
      vxn_proxy: Number(sc.vxnProxy.toFixed(3)),
      vxn_near_var: Number(sc.nearVar.toFixed(6)),
      vxn_next_var: Number(sc.nextVar.toFixed(6)),
      expected_move: {
        anchor_nq: Number(anchorTarget.toFixed(2)),
        em_vol: Number(emVol.toFixed(2)),
        em_straddle: Number(emStraddle.toFixed(2)),
        primary_em: Number(primaryEm.toFixed(2)),
        upper_1sd: Number((anchorTarget + primaryEm).toFixed(2)),
        lower_1sd: Number((anchorTarget - primaryEm).toFixed(2)),
        upper_2sd: Number((anchorTarget + primaryEm * 2).toFixed(2)),
        lower_2sd: Number((anchorTarget - primaryEm * 2).toFixed(2)),
      },
    },
    dealer_exposure: {
      underlying: sc.gexUnderlying,
      expiry_filter: expiryFilter,
      spot_used: Number(sc.gexSpot.toFixed(2)),
      nq_spot: Number(targetSpot.toFixed(2)),
      net_gex: Number(activeNetGex.toFixed(2)),
      net_dex: Number(activeNetDex.toFixed(2)),
      call_wall_underlying: stableCwUnderlying,
      put_wall_underlying: stablePwUnderlying,
      gamma_flip_underlying: stableFlipUnderlying !== null ? Number(stableFlipUnderlying.toFixed(2)) : null,
      call_wall_nq: stableCwUnderlying !== null ? Number(toTargetStable(stableCwUnderlying).toFixed(2)) : null,
      put_wall_nq: stablePwUnderlying !== null ? Number(toTargetStable(stablePwUnderlying).toFixed(2)) : null,
      gamma_flip_nq: stableFlipUnderlying !== null ? Number(toTargetStable(stableFlipUnderlying).toFixed(2)) : null,
      cw_confidence_pct: cwKey?.confidence_pct,
      pw_confidence_pct: pwKey?.confidence_pct,
      flip_confidence_pct: flipKey?.confidence_pct,
      gex_overall_confidence_pct: overallAccAvg,
    },
    gex_key_levels: gexKeyLevels,
    gex_levels_top: (() => {
      // Preserve complete dense strike coverage around spot (no arbitrary holes from small top-N caps)
      if (mappedGexRows.length <= 160) return mappedGexRows;
      const byNearSpot = [...mappedGexRows].sort(
        (a, b) => Math.abs(a.nq_strike - targetSpot) - Math.abs(b.nq_strike - targetSpot),
      );
      return byNearSpot.slice(0, 160).sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex));
    })(),
    gex_surface: mappedSurface,
    premarket_static: premarketStaticSnap,
    intraday_gex_migration: intradayGexMigrationByMarket.get(spec.id)?.points || [],
    greeks_profile: (() => {
      const vannaNet = mappedGexRows.reduce((s, r) => s + (r.vanna ?? 0), 0);
      const charmNet = mappedGexRows.reduce((s, r) => s + (r.charm ?? 0), 0);
      const speedNet = mappedGexRows.reduce((s, r) => s + (r.speed ?? 0), 0);
      // 0DTE vs Weekly vs Monthly Expiry Stack (#34)
      let zeroDteGex = 0;
      let weeklyGex = 0;
      let monthlyGex = 0;
      const stackByStrike = new Map<number, { strike: number; nq_strike: number; dte0: number; weekly: number; monthly: number }>();
      for (const pt of mappedSurface) {
        const cur = stackByStrike.get(pt.strike) || {
          strike: pt.strike,
          nq_strike: pt.nq_strike,
          dte0: 0,
          weekly: 0,
          monthly: 0,
        };
        if (pt.dte_days <= 1) {
          zeroDteGex += pt.net_gex;
          cur.dte0 += pt.net_gex;
        } else if (pt.dte_days <= 8) {
          weeklyGex += pt.net_gex;
          cur.weekly += pt.net_gex;
        } else {
          monthlyGex += pt.net_gex;
          cur.monthly += pt.net_gex;
        }
        stackByStrike.set(pt.strike, cur);
      }
      const byExpiryStack = [...stackByStrike.values()]
        .filter((s) => targetSpot <= 0 || Math.abs(s.nq_strike - targetSpot) / targetSpot <= 0.06)
        .sort((a, b) => a.nq_strike - b.nq_strike)
        .slice(0, 44)
        .map((s) => ({
          strike: s.strike,
          nq_strike: s.nq_strike,
          dte0_gex: Number(s.dte0.toFixed(2)),
          weekly_gex: Number(s.weekly.toFixed(2)),
          monthly_gex: Number(s.monthly.toFixed(2)),
          total_gex: Number((s.dte0 + s.weekly + s.monthly).toFixed(2)),
        }));
      const flipNq = stableFlipUnderlying !== null ? toTarget(stableFlipUnderlying) : targetSpot;
      const flipDistPct = targetSpot > 0 ? ((targetSpot - flipNq) / targetSpot) * 100 : 0;
      const gexScore = Math.max(-1, Math.min(1, activeNetGex / 150_000_000));
      const charmScore = Math.max(-1, Math.min(1, charmNet / 25_000_000));
      const pressureRaw = Math.max(-100, Math.min(100, Math.round(gexScore * 52 + Math.max(-1, Math.min(1, flipDistPct / 1.5)) * 30 + charmScore * 18)));
      const regime =
        pressureRaw >= 30
          ? 'Long Gamma Pin / Mean-Reverting'
          : pressureRaw <= -30
            ? 'Short Gamma / Volatility Expansion'
            : 'Balanced / Transition Inflection';
      return {
        vanna_net: Number(vannaNet.toFixed(2)),
        charm_net: Number(charmNet.toFixed(2)),
        speed_net: Number(speedNet.toFixed(2)),
        dealer_hedging_pressure: pressureRaw,
        dealer_hedging_regime: regime,
        zero_dte_gex: Number(zeroDteGex.toFixed(2)),
        weekly_gex: Number(weeklyGex.toFixed(2)),
        monthly_gex: Number(monthlyGex.toFixed(2)),
        by_expiry_stack: byExpiryStack,
        cross_basis_series: tracker.crossBasisSeries.slice(-160),
      };
    })(),
    feed_telemetry: feedTelemetryHistory.slice(-180),
    chain_sample: sc.chainSample,
    orderflow: {
      mode: spec.hlCoin
        ? isCrypto
          ? hlFeed?.wsConnected
            ? 'binance_btcusdt_ws'
            : 'binance_btcusdt'
          : hlFeed?.wsConnected
            ? `cme_${spec.yahooFallbackSymbol}_ws`
            : `cme_${spec.yahooFallbackSymbol}`
        : 'ninjatrader8_required',
      best_bid: bestBid,
      best_ask: bestAsk,
      cvd: Number((hlFeed?.cvd || 0).toFixed(4)),
      dom_top_bids: hlFeed?.domTopBids || [],
      dom_top_asks: hlFeed?.domTopAsks || [],
      imbalances: (hlFeed?.imbalances || []).slice(0, 20),
      absorptions: (hlFeed?.absorptions || []).slice(0, 20),
      dom_anomalies: (hlFeed?.domAnomalies || []).slice(0, 20),
      recent_trades: hlFeed?.recentTrades || [],
    },
    data_coverage: (() => {
      const feedCov = hlFeed?.getDataCoverage();
      return {
        orderflow_ticks: feedCov?.orderflow_ticks || {
          count: 0,
          earliest_iso: null,
          latest_iso: null,
          span_hours: 0,
          archive_note: isCrypto ? 'Binance BTCUSDT WS aggTrades' : `CME ${spec.yahooFallbackSymbol} live stream`,
        },
        candles: feedCov?.candles || {
          source: isCrypto ? 'Binance BTCUSDT' : `CME Globex (${spec.yahooFallbackSymbol})`,
          cached_bars_total: 0,
          earliest_iso: null,
          latest_iso: null,
          horizon_note: isCrypto
            ? 'Binance Vision 1m–1d back to 2017'
            : 'Yahoo: 1m 7d · 5m–30m 60d · 1h 725d (2y) · 1d 10y–26y',
          by_tf: {},
        },
        gex: (() => {
          const vs = getGexVaultStats(spec.id);
          return {
            strikes: mappedGexRows.length,
            surface_nodes: mappedSurface.length,
            expirations: sc.expirationsCount,
            earliest_exp: sc.earliestExp,
            latest_exp: sc.latestExp,
            mode: isDeribitNative
              ? 'Deribit native BTC OI + BSM Γ snapshot'
              : `Cboe ${sc.gexUnderlying} OI + BSM Γ snapshot`,
            vault_snapshots: vs.count,
            vault_earliest_iso: vs.earliestIso,
            vol_archive_note: isCrypto ? 'Deribit Native BTC Opt · Cboe Vol 1990+' : 'Cboe VIX 1990+ · VXN 2009+',
          };
        })(),
        dex: {
          strikes: mappedGexRows.length,
          contracts: sc.activeContractsCount,
          expirations: sc.expirationsCount,
          earliest_exp: sc.earliestExp,
          latest_exp: sc.latestExp,
          mode: isDeribitNative
            ? 'Deribit native BTC OI + BSM Δ snapshot'
            : `Cboe ${sc.gexUnderlying} OI + BSM Δ snapshot`,
        },
        vix_corr: {
          source: `Yahoo ^VIX + ${spec.yahooFallbackSymbol}`,
          max_range: '1d–3mo rolling bars',
        },
      };
    })(),
    feed_health: health,
  };

  if (expiryFilter === 'all') {
    const hadPrevSnap = snapshotByMarket.has(spec.id);
    lastLiveRecomputeMs.set(spec.id, nowMs);
    snapshotByMarket.set(spec.id, snap);
    if (marketOpenNow && snap.spots.NQ.price > 0) {
      recordIntradayMigrationPoint(spec.id, {
        t: nowMs,
        spot: snap.spots.NQ.price,
        call_wall: snap.dealer_exposure.call_wall_nq,
        put_wall: snap.dealer_exposure.put_wall_nq,
        gamma_flip: snap.dealer_exposure.gamma_flip_nq,
        net_gex: snap.dealer_exposure.net_gex,
        net_dex: snap.dealer_exposure.net_dex,
      });
      const liveBsmEntry = liveBsmAggCache.get(bsmCacheKey);
      const shouldRecordFrame =
        !liveBsmEntry ||
        nowMs - liveBsmEntry.lastFrameRecordedMs >= GEX_HEARTBEAT_FRAME_MS ||
        (lastSseBsmRev.get(spec.id) ?? 0) !== liveBsmEntry.rev;
      if (shouldRecordFrame && snap.gex_levels_top.length > 0) {
        if (liveBsmEntry) liveBsmEntry.lastFrameRecordedMs = nowMs;
        const topZones = [...snap.gex_levels_top]
          .sort((a, b) => Math.abs(a.nq_strike - snap.spots.NQ.price) - Math.abs(b.nq_strike - snap.spots.NQ.price))
          .slice(0, 120);
        recordGexZoneFrame(spec.id, {
          t: nowMs,
          feed: '15M',
          source: '1s',
          spot: snap.spots.NQ.price,
          net_gex: snap.dealer_exposure.net_gex,
          net_dex: snap.dealer_exposure.net_dex,
          call_wall_nq: snap.dealer_exposure.call_wall_nq,
          put_wall_nq: snap.dealer_exposure.put_wall_nq,
          gamma_flip_nq: snap.dealer_exposure.gamma_flip_nq,
          strikes: topZones.map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
        });
      }
    }
    if (marketOpenNow || !hadPrevSnap) {
      broadcastSseForSymbol(spec.id, snap);
    }
  }
  return snap;
}

function recomputeAllCachedSnapshots() {
  for (const sym of slowCacheByMarket.keys()) {
    recomputeCachedSnapshot(sym);
  }
}

async function refreshSlowPublicFeeds(symbolId = 'NQ'): Promise<void> {
  const spec = resolveMarketSpec(symbolId);
  const existingFlight = slowRefreshInFlight.get(spec.id);
  if (existingFlight) return existingFlight;

  const flight = (async () => {
    const prevCache = slowCacheByMarket.get(spec.id);
    const healthBase: PublicSnapshot['feed_health'] = {};

    if (spec.hlCoin) {
      void feedManager.getOrStart(spec.hlCoin);
    }

    const nowCheckMs = Date.now();

    // 1. Shared Treasury 1M/3M Yield Curve XML (cached 15m)
    let rf1m = treasuryRateCache.rf1m;
    let rf3m = treasuryRateCache.rf3m;
    let rateSource = treasuryRateCache.source;
    if (Date.now() - treasuryRateCache.updatedAt > 900_000 || rateSource === 'fallback_default') {
      try {
        const now = new Date();
        const yyyymm = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
        const tUrl = `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value_month=${yyyymm}`;
        const xml = await fetchTextWithTimeout(tUrl);
        const matches1m = [...xml.matchAll(/<d:BC_1MONTH[^>]*>([0-9.]+)<\/d:BC_1MONTH>/g)];
        const matches3m = [...xml.matchAll(/<d:BC_3MONTH[^>]*>([0-9.]+)<\/d:BC_3MONTH>/g)];
        if (matches1m.length > 0) rf1m = Number.parseFloat(matches1m[matches1m.length - 1][1]) / 100;
        if (matches3m.length > 0) rf3m = Number.parseFloat(matches3m[matches3m.length - 1][1]) / 100;
        rateSource = 'home.treasury.gov';
        treasuryRateCache = { updatedAt: Date.now(), rf1m, rf3m, source: rateSource };
      } catch {
        // keep cached rate
      }
    }
    healthBase.treasury_rates = {
      status: 'ok',
      detail: `1M=${(rf1m * 100).toFixed(2)}% 3M=${(rf3m * 100).toFixed(2)}%`,
      records: 2,
    };

    // 2. Parallel public feeds for the selected market
    let primarySpot = 0;
    let indexSpot = 0;
    let yahooSpot = 0;
    let primaryChain: OptionRow[] = [];
    let indexChain: OptionRow[] = [];

    const needVixRefresh = nowCheckMs - cachedVixCheck.updatedAt > 1_500 || cachedVixCheck.vixSpot <= 0;
    const needOwRefresh = nowCheckMs - cachedOwCheck.updatedAt > 30_000;
    const cachedGf = cachedGoogleQuoteBySymbol.get(spec.id);
    const needGfRefresh = Boolean(spec.googleQuote && (!cachedGf || nowCheckMs - cachedGf.updatedAt > 8_000));

    const [
      cboePrimaryRes,
      cboeIndexRes,
      deribitBtcRes,
      gfQuoteRes,
      gfVixRes,
      tvcVixRes,
      yfRes,
      owProbeRes,
    ] = await Promise.allSettled([
      fetchCboeJsonWithRetry(`https://cdn.cboe.com/api/global/delayed_quotes/options/${spec.cboePrimary}.json`, 4000),
      spec.cboeIndex
        ? fetchCboeJsonWithRetry(`https://cdn.cboe.com/api/global/delayed_quotes/options/${spec.cboeIndex}.json`, 4000)
        : Promise.resolve(null),
      spec.id === 'BTC' ? fetchDeribitLiveOptionChain(rf1m, 4000) : Promise.resolve(null),
      needGfRefresh && spec.googleQuote
        ? fetchTextWithTimeout(`https://www.google.com/finance/quote/${spec.googleQuote}`, 4000)
        : Promise.resolve(''),
      needVixRefresh ? fetchTextWithTimeout('https://www.google.com/finance/quote/VIX:INDEXCBOE', 4000) : Promise.resolve(''),
      needVixRefresh ? fetchTradingViewVix() : Promise.resolve(cachedVixCheck.vixSpot),
      fetchJsonWithTimeout(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(spec.yahooFallbackSymbol)}?range=5d&interval=1m&includePrePost=true`,
        { headers: { 'User-Agent': 'Mozilla/5.0' } },
        4000,
      ),
      needOwRefresh ? fetchOptionWatchProbe() : Promise.resolve(cachedOwCheck.result),
    ]);

    const parseCboePayload = (payload: any, spotOverride: number, divYield: number): { spot: number; rows: OptionRow[] } => {
      const data = payload?.data ?? {};
      const spot = spotOverride > 0 ? spotOverride : Number(data.current_price || data.close || 0);
      const rawOpts = Array.isArray(data.options) ? data.options : [];
      const nowMs = Date.now();
      const out: OptionRow[] = [];

      for (const r of rawOpts) {
        const occ = String(r.option || '');
        const parsed = parseOccSymbol(occ);
        if (!parsed) continue;
        const bid = Number(r.bid || 0);
        const ask = Number(r.ask || 0);
        const last = Number(r.last_trade_price || 0);
        const mid = bid > 0 && ask > 0 ? 0.5 * (bid + ask) : last > 0 ? last : Math.max(bid, ask, 0);
        const rawIv = Number(r.iv || 0);
        const iv = rawIv > 0.02 && rawIv < 4.0 ? rawIv : 0;
        const tau = yearsToExpiry(parsed.expiration, nowMs);
        const bsm = computeBsmGreeks(spot, parsed.strike, tau, iv > 0.04 ? iv : 0.25, parsed.right === 'C', rf1m, divYield);

        const cboeGamma = Number(r.gamma);
        const cboeDelta = Number(r.delta);
        const cboeVega = Number(r.vega);
        const cboeTheta = Number(r.theta);

        const hasValidCboe = Number.isFinite(cboeGamma) && cboeGamma >= 0 && cboeGamma < 2.0 && Number.isFinite(cboeDelta);

        out.push({
          option_symbol: occ,
          expiration: parsed.expiration,
          right: parsed.right,
          strike: parsed.strike,
          bid,
          ask,
          last,
          mid,
          volume: Number(r.volume || 0),
          open_interest: Number(r.open_interest || 0),
          iv,
          delta: hasValidCboe && Math.abs(cboeDelta) <= 1 ? cboeDelta : bsm.delta,
          gamma: hasValidCboe ? cboeGamma : bsm.gamma,
          vega: Number.isFinite(cboeVega) ? cboeVega : bsm.vega,
          theta: Number.isFinite(cboeTheta) ? cboeTheta : bsm.theta,
          vanna: bsm.vanna,
          charm: bsm.charm,
        });
      }
      return { spot, rows: out };
    };

    let useDeribitNative = false;
    if (spec.id === 'BTC' && deribitBtcRes.status === 'fulfilled' && deribitBtcRes.value && deribitBtcRes.value.rows.length > 0) {
      primarySpot = deribitBtcRes.value.spot;
      primaryChain = deribitBtcRes.value.rows;
      useDeribitNative = true;
      healthBase.deribit_btc_options = {
        status: 'ok',
        detail: `Native BTC · Spot ${primarySpot.toFixed(2)}`,
        records: primaryChain.length,
      };
    } else if (cboePrimaryRes.status === 'fulfilled' && cboePrimaryRes.value) {
      const parsed = parseCboePayload(cboePrimaryRes.value, primarySpot, spec.divYield);
      if (primarySpot <= 0) primarySpot = parsed.spot;
      primaryChain = parsed.rows;
      healthBase[`cboe_${spec.cboePrimary.toLowerCase()}`] = {
        status: 'ok',
        detail: `Spot ${primarySpot.toFixed(2)}`,
        records: primaryChain.length,
      };
    } else if (prevCache?.primaryChain.length) {
      primaryChain = prevCache.primaryChain;
      primarySpot = primarySpot || prevCache.primarySpotFallback;
      useDeribitNative = prevCache.gexUnderlying === 'DERIBIT_BTC';
      healthBase[useDeribitNative ? 'deribit_btc_options' : `cboe_${spec.cboePrimary.toLowerCase()}`] = {
        status: 'ok',
        detail: `Cached ${primarySpot.toFixed(2)}`,
        records: primaryChain.length,
      };
    } else {
      const nasdaqBackup = await fetchNasdaqOptionChainBackup(spec.cboePrimary, primarySpot, rf1m, spec.divYield);
      if (nasdaqBackup && nasdaqBackup.rows.length > 0) {
        if (primarySpot <= 0) primarySpot = nasdaqBackup.spot;
        primaryChain = nasdaqBackup.rows;
        healthBase[`cboe_${spec.cboePrimary.toLowerCase()}`] = {
          status: 'ok',
          detail: `Nasdaq Backup · Spot ${primarySpot.toFixed(2)}`,
          records: primaryChain.length,
        };
      } else {
        healthBase[`cboe_${spec.cboePrimary.toLowerCase()}`] = {
          status: 'error',
          detail: cboePrimaryRes.status === 'rejected' ? String(cboePrimaryRes.reason) : 'Unavailable',
          records: 0,
        };
      }
    }

    if (spec.cboeIndex) {
      if (cboeIndexRes.status === 'fulfilled' && cboeIndexRes.value) {
        const parsed = parseCboePayload(cboeIndexRes.value, 0, 0);
        indexSpot = parsed.spot;
        indexChain = parsed.rows;
        healthBase[`cboe_${spec.cboeIndex.toLowerCase()}`] = {
          status: 'ok',
          detail: `Spot ${indexSpot.toFixed(2)}`,
          records: indexChain.length,
        };
      } else if (prevCache?.indexChain.length) {
        indexChain = prevCache.indexChain;
        indexSpot = prevCache.indexSpot;
        healthBase[`cboe_${spec.cboeIndex.toLowerCase()}`] = {
          status: 'ok',
          detail: `Cached ${indexSpot.toFixed(2)}`,
          records: indexChain.length,
        };
      }
    }

    let yahooTrail: number[] = prevCache?.yahooTrail || [];
    let yahooSessionOpen: number | null = prevCache?.yahooSessionOpen ?? null;
    if (yfRes.status === 'fulfilled') {
      const result0 = yfRes.value?.chart?.result?.[0];
      const rawTimestamps: number[] = result0?.timestamp || [];
      const rawCloses: (number | null)[] = result0?.indicators?.quote?.[0]?.close || [];
      const rawOpens: (number | null)[] = result0?.indicators?.quote?.[0]?.open || [];
      const cleanCloses = rawCloses.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      const px = Number(result0?.meta?.regularMarketPrice || 0) || (cleanCloses.length ? cleanCloses[cleanCloses.length - 1] : 0);
      if (px > 0) yahooSpot = px;
      if (cleanCloses.length >= 2) {
        yahooTrail = cleanCloses.slice(-64);
      }
      const etNow = getEtClockInfo();
      const target0930Sec = Math.floor(etNow.et0930UtcMs / 1000);
      for (let idx = 0; idx < rawTimestamps.length; idx++) {
        if (rawTimestamps[idx] >= target0930Sec) {
          const op = rawOpens[idx] ?? rawCloses[idx];
          if (typeof op === 'number' && Number.isFinite(op) && op > 0) {
            yahooSessionOpen = op;
            break;
          }
        }
      }
    }

    let indexSource = indexSpot > 0 ? 'cboe_delayed' : primarySpot > 0 ? 'cboe_delayed' : '';
    if (gfQuoteRes.status === 'fulfilled' && gfQuoteRes.value) {
      const m = /class="YMlKec fxKbKc"[^>]*>\$?([0-9,]+\.\d+)/.exec(gfQuoteRes.value);
      if (m) {
        const gfPx = Number.parseFloat(m[1].replace(/,/g, ''));
        if (gfPx > 0) {
          cachedGoogleQuoteBySymbol.set(spec.id, { updatedAt: Date.now(), spot: gfPx });
          if (spec.cboeIndex || spec.id === 'VIX') {
            indexSpot = gfPx;
          } else if (indexSpot <= 0) {
            indexSpot = gfPx;
          }
          indexSource = 'google_finance';
        }
      }
    } else if (cachedGf && cachedGf.spot > 0 && (spec.cboeIndex || spec.id === 'VIX' || indexSpot <= 0)) {
      indexSpot = cachedGf.spot;
      indexSource = 'google_finance';
    }
    if (indexSpot <= 0 && !spec.cboeIndex) indexSpot = yahooSpot > 0 ? yahooSpot : primarySpot;

    if (owProbeRes.status === 'fulfilled') {
      if (needOwRefresh) {
        cachedOwCheck = { updatedAt: Date.now(), result: owProbeRes.value };
      }
      healthBase.optionwatch_backup = {
        status: owProbeRes.value.ok ? 'ok' : 'error',
        detail: owProbeRes.value.detail,
        records: owProbeRes.value.ok ? 1 : 0,
      };
    }

    let vixSpot = cachedVixCheck.vixSpot;
    let vixSource = cachedVixCheck.vixSource;
    if (needVixRefresh) {
      vixSpot = 0;
      vixSource = '';
      if (tvcVixRes.status === 'fulfilled' && tvcVixRes.value > 0) {
        vixSpot = tvcVixRes.value;
        vixSource = 'TVC:VIX';
      }
      if (vixSpot <= 0 && gfVixRes.status === 'fulfilled' && gfVixRes.value) {
        const m = /class="YMlKec fxKbKc"[^>]*>\$?([0-9,]+\.\d+)/.exec(gfVixRes.value);
        if (m) {
          vixSpot = Number.parseFloat(m[1].replace(/,/g, ''));
          vixSource = 'google_finance';
        }
      }
      if (vixSpot <= 0) {
        try {
          const yfVix = await fetchJsonWithTimeout('https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?range=1d&interval=1m', {
            headers: { 'User-Agent': 'Mozilla/5.0' },
          });
          const px = Number(yfVix?.chart?.result?.[0]?.meta?.regularMarketPrice || 0);
          if (px > 0) {
            vixSpot = px;
            vixSource = 'TVC:VIX (yahoo_cxi)';
          }
        } catch {
          // keep vixSpot 0
        }
      }
      if (vixSpot > 0) {
        cachedVixCheck = { updatedAt: Date.now(), vixSpot, vixSource };
      }
    }
    healthBase.tvc_vix = vixSpot > 0
      ? { status: 'ok', detail: `${vixSource || 'VIX'} ${vixSpot.toFixed(2)}`, records: 1 }
      : { status: 'error', detail: 'VIX unavailable', records: 0 };

    // 3. VXN / IV Proxy & Straddle Expected Move
    const vxnSourceChain = primaryChain.length ? primaryChain : indexChain;
    const { vxn: vxnProxy, nearVar, nextVar } = computeVxnProxy(vxnSourceChain, rf1m);

    let emStraddleRatioPoints = 0;
    if (primaryChain.length && primarySpot > 0) {
      const exps = [...new Set(primaryChain.map((q) => q.expiration))].sort();
      if (exps.length) {
        const nearOpts = primaryChain.filter((q) => q.expiration === exps[0]);
        const strikes = [...new Set(nearOpts.map((q) => q.strike))];
        if (strikes.length) {
          const atm = strikes.reduce((best, k) => (Math.abs(k - primarySpot) < Math.abs(best - primarySpot) ? k : best), strikes[0]);
          const cAtm = nearOpts.find((q) => q.strike === atm && q.right === 'C');
          const pAtm = nearOpts.find((q) => q.strike === atm && q.right === 'P');
          if (cAtm && pAtm && cAtm.mid > 0 && pAtm.mid > 0) {
            emStraddleRatioPoints = cAtm.mid + pAtm.mid;
          }
        }
      }
    }

    // 4. GEX / DEX / Walls / Gamma Flip + 3D Surface Matrix
    const gexUnderlying = useDeribitNative
      ? 'DERIBIT_BTC'
      : primaryChain.length && primarySpot > 0
        ? spec.cboePrimary
        : spec.cboeIndex || spec.cboePrimary;
    const contractMultiplier = useDeribitNative ? 1 : 100;
    const gexChain = useDeribitNative || gexUnderlying === spec.cboePrimary ? primaryChain : indexChain;
    const gexSpot = useDeribitNative || gexUnderlying === spec.cboePrimary ? primarySpot : indexSpot;
    const gexDiv = useDeribitNative ? 0 : gexUnderlying === spec.cboePrimary ? spec.divYield : 0;

    const buckets = new Map<
      number,
      {
        callOi: number;
        putOi: number;
        gex: number;
        dex: number;
        callGex: number;
        putGex: number;
        callDex: number;
        putDex: number;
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
      { expiration: string; dte_days: number; strike: number; callOi: number; putOi: number; netGex: number; netDex: number; ivSum: number; ivCnt: number }
    >();
    const activeContracts: OptionRow[] = [];
    const nowMs = Date.now();

    const allExpsSortedForGex = [...new Set(gexChain.map((r) => r.expiration))].sort();
    const upcomingExpsForGex = allExpsSortedForGex.filter((e) => Date.parse(`${e}T21:30:00Z`) >= nowMs);
    const nearExps = (upcomingExpsForGex.length ? upcomingExpsForGex : allExpsSortedForGex).slice(0, 7);

    // Uniform strike step for 3D GEX surface so $1 vs $5 expiry grids merge smoothly without artificial random voids/plunges
    const surfSpan = Math.max(gexSpot * 0.14, 10);
    const niceSurfSteps = [0.25, 0.5, 1, 2, 2.5, 5, 10, 15, 20, 25, 50, 100];
    const surfStep = niceSurfSteps.find((s) => surfSpan / s <= 36) ?? niceSurfSteps[niceSurfSteps.length - 1];

    for (const row of gexChain) {
      const expIdx = nearExps.indexOf(row.expiration);
      if (expIdx === -1) continue;
      // 15m Delayed Intraday flow model weights front/0DTE expirations + full intraday options volume
      const frontWeight = expIdx === 0 ? 1.5 : expIdx === 1 ? 1.15 : expIdx <= 3 ? 0.55 : 0.25;
      const effOi = row.open_interest * frontWeight + 1.25 * row.volume;
      if (effOi <= 0 || (row.gamma <= 0 && Math.abs(row.delta) <= 0)) continue;
      activeContracts.push(row);

      const b = buckets.get(row.strike) ?? {
        callOi: 0,
        putOi: 0,
        gex: 0,
        dex: 0,
        callGex: 0,
        putGex: 0,
        callDex: 0,
        putDex: 0,
        vanna: 0,
        charm: 0,
        vega: 0,
        theta: 0,
        deltaSum: 0,
        gammaSum: 0,
        wSum: 0,
      };
      // Standard Per-$1-Move Dollar Gamma ($): (Call - Put) * OI * Gamma * multiplier * Spot (1 for native Deribit BTC, 100 for Cboe)
      const sign = row.right === 'C' ? 1 : -1;
      const gexContribution = sign * effOi * row.gamma * contractMultiplier * gexSpot;
      const dexContribution = effOi * row.delta * contractMultiplier * gexSpot;
      const vannaContribution = sign * effOi * row.vanna * contractMultiplier * gexSpot * 0.01;
      // computeBsmGreeks returns annualized charm (dDelta/dYear); convert to daily Dollar Charm (/ 365)
      const charmContribution = (sign * effOi * row.charm * contractMultiplier * gexSpot) / 365;
      const vegaContribution = effOi * (row.vega ?? 0) * contractMultiplier;
      const thetaContribution = effOi * (row.theta ?? 0) * contractMultiplier;

      if (row.right === 'C') {
        b.callOi += effOi;
        b.callGex += gexContribution;
        b.callDex += dexContribution;
      } else {
        b.putOi += effOi;
        b.putGex += gexContribution;
        b.putDex += dexContribution;
      }
      b.gex += gexContribution;
      b.dex += dexContribution;
      b.vanna += vannaContribution;
      b.charm += charmContribution;
      b.vega += vegaContribution;
      b.theta += thetaContribution;
      b.deltaSum += row.delta * effOi;
      b.gammaSum += row.gamma * effOi;
      b.wSum += effOi;
      buckets.set(row.strike, b);

      if (gexSpot <= 0 || Math.abs(row.strike - gexSpot) / gexSpot <= 0.075) {
        const surfStrike = Number((Math.round(row.strike / surfStep) * surfStep).toFixed(4));
        const sKey = `${row.expiration}|${surfStrike}`;
        const dteDays = Math.max(0, Math.round((Date.parse(`${row.expiration}T20:00:00Z`) - nowMs) / 86_400_000));
        const cell = surfaceMap.get(sKey) ?? {
          expiration: row.expiration,
          dte_days: dteDays,
          strike: surfStrike,
          callOi: 0,
          putOi: 0,
          netGex: 0,
          netDex: 0,
          ivSum: 0,
          ivCnt: 0,
        };
        if (row.right === 'C') cell.callOi += effOi;
        else cell.putOi += effOi;
        cell.netGex += gexContribution;
        cell.netDex += dexContribution;
        if (row.iv > 0) {
          cell.ivSum += row.iv;
          cell.ivCnt += 1;
        }
        surfaceMap.set(sKey, cell);
      }
    }

    let callWallUnderlying: number | null = null;
    let putWallUnderlying: number | null = null;
    let maxGex = Number.NEGATIVE_INFINITY;
    let minGex = Number.POSITIVE_INFINITY;
    let netGex = 0;
    let netDex = 0;
    let netVanna = 0;
    let netCharm = 0;
    let netVega = 0;
    let netTheta = 0;

    const gexRows: GexStrikeRow[] = [];
    for (const [strike, b] of buckets.entries()) {
      netGex += b.gex;
      netDex += b.dex;
      netVanna += b.vanna;
      netCharm += b.charm;
      netVega += b.vega;
      netTheta += b.theta;
      const rowCandidate: GexStrikeRow = {
        strike,
        nq_strike: strike,
        call_oi: Math.round(b.callOi),
        put_oi: Math.round(b.putOi),
        gex: Number(b.gex.toFixed(2)),
        dex: Number(b.dex.toFixed(2)),
        call_gex: Number(b.callGex.toFixed(2)),
        put_gex: Number(b.putGex.toFixed(2)),
        call_dex: Number(b.callDex.toFixed(2)),
        put_dex: Number(b.putDex.toFixed(2)),
        vanna: Number(b.vanna.toFixed(2)),
        charm: Number(b.charm.toFixed(2)),
        vega: Number(b.vega.toFixed(2)),
        theta: Number(b.theta.toFixed(2)),
        delta: b.wSum > 0 ? Number((b.deltaSum / b.wSum).toFixed(4)) : 0,
        gamma: b.wSum > 0 ? Number((b.gammaSum / b.wSum).toFixed(6)) : 0,
      };
      if (!hasNonZeroExposure(rowCandidate)) continue;
      if (b.gex > maxGex) {
        maxGex = b.gex;
        callWallUnderlying = strike;
      }
      if (b.gex < minGex) {
        minGex = b.gex;
        putWallUnderlying = strike;
      }
      gexRows.push(rowCandidate);
    }

    const gammaFlipUnderlying = solveGammaFlipUnderlying(
      activeContracts.map((c) => {
        const expIdx = nearExps.indexOf(c.expiration);
        const frontWeight = expIdx === 0 ? 1.5 : expIdx === 1 ? 1.15 : expIdx <= 3 ? 0.55 : 0.25;
        return {
          expiration: c.expiration,
          strike: c.strike,
          right: c.right,
          iv: c.iv,
          effOi: c.open_interest * frontWeight + 1.25 * c.volume,
        };
      }),
      gexSpot,
      gexRows,
      nowMs,
      rf1m,
      gexDiv,
      vxnProxy > 5 ? vxnProxy / 100 : 0.25,
    );

    const maxRowGex = Math.max(...gexRows.map((r) => Math.abs(r.gex)), 1);
    const maxRowDex = Math.max(...gexRows.map((r) => Math.abs(r.dex)), 1);
    gexRows.sort((a, b) => {
      const aNear = gexSpot > 0 ? Math.abs(a.strike - gexSpot) / gexSpot <= 0.08 : true;
      const bNear = gexSpot > 0 ? Math.abs(b.strike - gexSpot) / gexSpot <= 0.08 : true;
      if (aNear !== bNear) return aNear ? -1 : 1;
      const aScore = Math.max(Math.abs(a.gex) / maxRowGex, Math.abs(a.dex) / maxRowDex);
      const bScore = Math.max(Math.abs(b.gex) / maxRowGex, Math.abs(b.dex) / maxRowDex);
      return bScore - aScore;
    });

    const gexSurface: GexSurfacePoint[] = [...surfaceMap.values()]
      .sort((a, b) => a.expiration.localeCompare(b.expiration) || a.strike - b.strike)
      .map((cell) => ({
        expiration: cell.expiration,
        dte_days: cell.dte_days,
        strike: cell.strike,
        nq_strike: cell.strike,
        call_oi: Math.round(cell.callOi),
        put_oi: Math.round(cell.putOi),
        net_gex: Number(cell.netGex.toFixed(2)),
        net_dex: Number(cell.netDex.toFixed(2)),
        iv: cell.ivCnt > 0 ? Number((cell.ivSum / cell.ivCnt).toFixed(4)) : 0,
      }));

    const allExpsSorted = [...new Set(gexChain.map((r) => r.expiration))].sort();
    const upcomingExps = allExpsSorted.filter((e) => Date.parse(`${e}T21:30:00Z`) >= nowMs);
    const chosenExps = new Set((upcomingExps.length ? upcomingExps : allExpsSorted).slice(0, 3));

    const chainSample: OptionRow[] = [];
    for (const exp of chosenExps) {
      const expRows = gexChain
        .filter((r) => r.expiration === exp && (gexSpot <= 0 || Math.abs(r.strike - gexSpot) / gexSpot <= 0.08))
        .sort((a, b) => {
          const da = gexSpot > 0 ? Math.abs(a.strike - gexSpot) : a.strike;
          const db = gexSpot > 0 ? Math.abs(b.strike - gexSpot) : b.strike;
          return da - db || a.strike - b.strike || a.right.localeCompare(b.right);
        })
        .slice(0, 36);
      chainSample.push(...expRows);
    }
    chainSample.sort(
      (a, b) => a.expiration.localeCompare(b.expiration) || a.strike - b.strike || a.right.localeCompare(b.right),
    );

    slowCacheByMarket.set(spec.id, {
      symbol: spec.id,
      spec,
      updatedAt: Date.now(),
      rf1m,
      rf3m,
      rateSource,
      primarySpotFallback: primarySpot,
      indexSpot,
      indexSource,
      yahooSpot,
      yahooTrail,
      vixSpot,
      vixSource,
      primaryChain,
      indexChain,
      gexRows,
      gexSurface,
      gexUnderlying,
      contractMultiplier,
      gexSpot,
      netGex,
      netDex,
      callWallUnderlying,
      putWallUnderlying,
      gammaFlipUnderlying,
      vxnProxy,
      nearVar,
      nextVar,
      emStraddleRatioPoints,
      chainSample,
      expirationsCount: nearExps.length,
      earliestExp: nearExps.length ? nearExps[0] : null,
      latestExp: nearExps.length ? nearExps[nearExps.length - 1] : null,
      activeContractsCount: activeContracts.length,
      yahooSessionOpen,
      healthBase,
    });

    const builtSnap = recomputeCachedSnapshot(spec.id);
    if (builtSnap && builtSnap.gex_levels_top.length > 0 && builtSnap.spots.NQ.price > 0) {
      const capNowMs = Date.now();
      const topLiveZones = [...builtSnap.gex_levels_top]
        .sort((a, b) => Math.abs(a.nq_strike - builtSnap.spots.NQ.price) - Math.abs(b.nq_strike - builtSnap.spots.NQ.price))
        .slice(0, 120);
      recordGexZoneFrame(spec.id, {
        t: capNowMs,
        feed: '15M',
        source: 'chain_refresh',
        spot: builtSnap.spots.NQ.price,
        net_gex: builtSnap.dealer_exposure.net_gex,
        net_dex: builtSnap.dealer_exposure.net_dex,
        call_wall_nq: builtSnap.dealer_exposure.call_wall_nq,
        put_wall_nq: builtSnap.dealer_exposure.put_wall_nq,
        gamma_flip_nq: builtSnap.dealer_exposure.gamma_flip_nq,
        strikes: topLiveZones.map((r) => ({
          s: r.nq_strike,
          g: r.gex,
          d: r.dex,
          ...(r.call_gex !== undefined ? { cg: r.call_gex } : {}),
          ...(r.put_gex !== undefined ? { pg: r.put_gex } : {}),
          ...(r.call_dex !== undefined ? { cd: r.call_dex } : {}),
          ...(r.put_dex !== undefined ? { pd: r.put_dex } : {}),
        })),
      });
      if (builtSnap.premarket_static?.gex_levels_top?.length) {
        const topDailyZones = [...builtSnap.premarket_static.gex_levels_top]
          .sort((a, b) => Math.abs(a.nq_strike - builtSnap.spots.NQ.price) - Math.abs(b.nq_strike - builtSnap.spots.NQ.price))
          .slice(0, 120);
        recordGexZoneFrame(spec.id, {
          t: capNowMs,
          feed: 'DAILY',
          source: 'chain_refresh',
          spot: builtSnap.spots.NQ.price,
          net_gex: builtSnap.premarket_static.net_gex,
          net_dex: builtSnap.premarket_static.net_dex,
          call_wall_nq: builtSnap.premarket_static.call_wall_nq,
          put_wall_nq: builtSnap.premarket_static.put_wall_nq,
          gamma_flip_nq: builtSnap.premarket_static.gamma_flip_nq,
          strikes: topDailyZones.map((r) => ({ s: r.nq_strike, g: r.gex, d: r.dex })),
        });
      }
      recordGexVaultSnapshot({
        ts: capNowMs,
        symbol: spec.id,
        underlying: builtSnap.dealer_exposure.underlying,
        spot: builtSnap.spots.NQ.price,
        underlying_spot: builtSnap.dealer_exposure.spot_used,
        ratio: builtSnap.basis.ratio,
        basis: builtSnap.basis.basis,
        vix: builtSnap.volatility.vix,
        vxn_proxy: builtSnap.volatility.vxn_proxy,
        em_1sd: builtSnap.volatility.expected_move.primary_em,
        net_gex: builtSnap.dealer_exposure.net_gex,
        net_dex: builtSnap.dealer_exposure.net_dex,
        call_wall_nq: builtSnap.dealer_exposure.call_wall_nq,
        put_wall_nq: builtSnap.dealer_exposure.put_wall_nq,
        gamma_flip_nq: builtSnap.dealer_exposure.gamma_flip_nq,
        call_wall_underlying: builtSnap.dealer_exposure.call_wall_underlying,
        put_wall_underlying: builtSnap.dealer_exposure.put_wall_underlying,
        gamma_flip_underlying: builtSnap.dealer_exposure.gamma_flip_underlying,
        regime: builtSnap.dealer_exposure.net_gex >= 0 ? 'Positive GEX' : 'Negative GEX',
        gex_levels_top: builtSnap.gex_levels_top,
        gex_surface: builtSnap.gex_surface || [],
      });
    }
  })();

  slowRefreshInFlight.set(spec.id, flight);
  try {
    await flight;
  } finally {
    slowRefreshInFlight.delete(spec.id);
  }
}

async function startServer() {
  const app = express();
  const ipRateBuckets = new Map<string, number[]>();
  const vixCorrInFlight = new Map<string, Promise<VixCorrelationData>>();
  const basisHistoryInFlight = new Map<string, Promise<BasisHistoryResponse>>();

  const rateCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, list] of ipRateBuckets.entries()) {
      const pruned = list.filter((ts) => now - ts < 120_000);
      if (pruned.length === 0) ipRateBuckets.delete(k);
      else ipRateBuckets.set(k, pruned);
    }
  }, 60_000);
  rateCleanupTimer.unref?.();

  const enforceRateLimit = (
    req: express.Request,
    res: express.Response,
    bucketName: string,
    maxRequests: number,
    windowMs: number,
    message: string,
  ): boolean => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${bucketName}:${ip}`;
    const now = Date.now();
    const list = (ipRateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    if (list.length >= maxRequests) {
      const oldest = list[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfterSec));
      ipRateBuckets.set(key, list);
      res.status(429).json({ error: message, retry_after_sec: retryAfterSec });
      return false;
    }
    list.push(now);
    ipRateBuckets.set(key, list);
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - list.length)));
    if (ipRateBuckets.size > 1000) {
      for (const [k, v] of ipRateBuckets.entries()) {
        if (!v.length || now - v[v.length - 1] > windowMs) ipRateBuckets.delete(k);
      }
    }
    return true;
  };

  app.use(express.json({ limit: '2mb' }));

  void feedManager.getOrStart('xyz:XYZ100');
  void feedManager.getOrStart('xyz:SP500');
  void feedManager.getOrStart('xyz:GOLD');
  void feedManager.getOrStart('BTC');
  const scheduledCoinRecomputeTimers = new Map<string, NodeJS.Timeout>();
  const lastCoinRecomputeMs = new Map<string, number>();
  const runCoinRecompute = (coin: string) => {
    lastCoinRecomputeMs.set(coin, Date.now());
    for (const [sym, sc] of slowCacheByMarket.entries()) {
      if (sc.spec.hlCoin === coin) {
        recomputeCachedSnapshot(sym);
      }
    }
  };
  feedManager.subscribeCoinUpdates((coin) => {
    if (scheduledCoinRecomputeTimers.has(coin)) return;
    const elapsed = Date.now() - (lastCoinRecomputeMs.get(coin) ?? 0);
    const delayMs = elapsed >= 250 ? 0 : Math.max(40, 250 - elapsed);
    const tmr = setTimeout(() => {
      scheduledCoinRecomputeTimers.delete(coin);
      runCoinRecompute(coin);
    }, delayMs);
    scheduledCoinRecomputeTimers.set(coin, tmr);
  });

  void refreshSlowPublicFeeds('NQ');
  void getCboeHistoricalVolSeries();
  setInterval(() => {
    const now = Date.now();
    const hasActiveClients = sseClients.size > 0;
    const activeSet = new Set<string>(sseClients.values());
    if (activeSet.size === 0) {
      let newestSym = 'NQ';
      let newestAt = 0;
      for (const [sym, lastAt] of lastMarketAccessMs.entries()) {
        if (lastAt > newestAt) {
          newestAt = lastAt;
          newestSym = sym;
        }
      }
      if (now - newestAt < 60_000) {
        activeSet.add(newestSym);
      } else {
        // Keep primary symbol warm at a relaxed cadence when no client is connected
        activeSet.add('NQ');
      }
    }
    for (const sym of activeSet) {
      const cached = slowCacheByMarket.get(sym);
      const spec = resolveMarketSpec(sym);
      const hl = spec.hlCoin ? feedManager.getExisting(spec.hlCoin) : undefined;
      if (cached && cached.primaryChain.length > 0 && hl && !hl.isMarketOpen(now)) {
        continue;
      }
      const minGap =
        cached && cached.primaryChain.length > 0
          ? !hasActiveClients
            ? 30_000
            : hl?.wsConnected
              ? 15_000
              : 8_000
          : 2_500;
      if (!cached || now - cached.updatedAt >= minGap) {
        void refreshSlowPublicFeeds(sym);
      }
    }
  }, 2000);

  // Ensure active SSE symbols tick live BSM GEX/DEX every 1s only while their market is open
  setInterval(() => {
    if (sseClients.size === 0) return;
    const now = Date.now();
    const activeSet = new Set<string>(sseClients.values());
    for (const sym of activeSet) {
      if (!slowCacheByMarket.has(sym)) continue;
      const spec = resolveMarketSpec(sym);
      const hl = spec.hlCoin ? feedManager.getExisting(spec.hlCoin) : undefined;
      if (hl && !hl.isMarketOpen(now) && snapshotByMarket.has(sym)) continue;
      if (now - (lastLiveRecomputeMs.get(sym) ?? 0) >= 950) {
        recomputeCachedSnapshot(sym);
      }
    }
  }, 1000);

  app.get('/api/markets', (_req, res) => {
    res.json({ markets: MARKET_CATALOG });
  });

  app.get('/api/quotes', (_req, res) => {
    res.json({ quotes: buildSpotsBySymbol(), ts: Date.now() });
  });

  app.get('/api/feeds/cme-config', (_req, res) => {
    res.json(cmeAdapterManager.getStatus());
  });

  app.post('/api/feeds/cme-config', (req, res) => {
    try {
      const body = req.body || {};
      const status = cmeAdapterManager.updateConfig({
        activeAdapter: body.activeAdapter,
        ninjatraderHost: typeof body.ninjatraderHost === 'string' ? body.ninjatraderHost : undefined,
        ninjatraderPort: body.ninjatraderPort !== undefined ? Number(body.ninjatraderPort) : undefined,
      });
      res.json(status);
    } catch {
      res.status(400).json({ error: 'Invalid CME feed configuration payload' });
    }
  });

  app.post('/api/feeds/cme-probe', (_req, res) => {
    const status = cmeAdapterManager.getStatus();
    res.json({ ok: true, detail: status.effectiveSource, status });
  });

  app.get('/api/gex/stability-config', (_req, res) => {
    res.json({ config: gexStabilityConfig, defaults: DEFAULT_GEX_STABILITY_CONFIG });
  });

  app.post('/api/gex/stability-config', (req, res) => {
    try {
      const body = req.body || {};
      const next = body.reset === true
        ? saveGexStabilityConfig(DEFAULT_GEX_STABILITY_CONFIG)
        : saveGexStabilityConfig(body.config ?? body);
      for (const sym of snapshotByMarket.keys()) {
        recomputeCachedSnapshot(sym);
      }
      res.json({ ok: true, config: next, defaults: DEFAULT_GEX_STABILITY_CONFIG });
    } catch {
      res.status(400).json({ error: 'Invalid GEX stability threshold payload' });
    }
  });

  app.post('/api/feeds/ninjatrader-ingest', (req, res) => {
    const ok = cmeAdapterManager.ingestBridgeFrame('ninjatrader', req.body || {});
    if (!ok) {
      return res.status(400).json({ error: 'Invalid or uninitialized symbol frame' });
    }
    return res.json({ status: 'ok' });
  });

  app.get('/api/vix-correlation', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const rawRange = String(req.query.range || '5d');
      const range: '1d' | '5d' | '1mo' | '3mo' =
        rawRange === '1d' || rawRange === '5d' || rawRange === '1mo' || rawRange === '3mo' ? rawRange : '5d';
      const intervalMap: Record<'1d' | '5d' | '1mo' | '3mo', { interval: string; bucketSec: number }> = {
        '1d': { interval: '5m', bucketSec: 300 },
        '5d': { interval: '15m', bucketSec: 900 },
        '1mo': { interval: '1h', bucketSec: 3600 },
        '3mo': { interval: '1d', bucketSec: 86400 },
      };
      const { interval, bucketSec } = intervalMap[range];
      const targetYahooSym = spec.id === 'VIX' ? 'SPY' : spec.yahooFallbackSymbol;
      const cacheKey = `${spec.id}|${range}`;
      const cached = vixCorrCache.get(cacheKey);
      if (cached && Date.now() - cached.updatedAt < 30_000) {
        return res.json(cached.data);
      }
      if (!enforceRateLimit(req, res, 'vix-corr', 60, 60_000, 'VIX correlation rate limit reached. Wait briefly before retrying.')) {
        return;
      }
      const existingFlight = vixCorrInFlight.get(cacheKey);
      if (existingFlight) {
        return res.json(await existingFlight);
      }

      const task = (async (): Promise<VixCorrelationData> => {
      const yahooRange = range === '1d' ? '2d' : range;
      const [assetRes, vixRes] = await Promise.allSettled([
        fetchJsonWithTimeout(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(targetYahooSym)}?range=${yahooRange}&interval=${interval}`,
          { headers: { 'User-Agent': 'Mozilla/5.0' } },
        ),
        fetchJsonWithTimeout(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent('^VIX')}?range=${yahooRange}&interval=${interval}`,
          { headers: { 'User-Agent': 'Mozilla/5.0' } },
        ),
      ]);

      const extractSeries = (resObj: PromiseSettledResult<any>): Map<number, number> => {
        const out = new Map<number, number>();
        if (resObj.status !== 'fulfilled') return out;
        const result = resObj.value?.chart?.result?.[0];
        const tsList: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
        const closeList: (number | null)[] = result?.indicators?.quote?.[0]?.close || [];
        for (let i = 0; i < tsList.length; i++) {
          const ts = Number(tsList[i]);
          const px = Number(closeList[i]);
          if (ts > 0 && Number.isFinite(px) && px > 0) {
            const b = Math.floor(ts / bucketSec) * bucketSec;
            out.set(b, px);
          }
        }
        return out;
      };

      const assetMap = extractSeries(assetRes);
      const vixMap = extractSeries(vixRes);

      const allTimestamps = [...assetMap.keys()].sort((a, b) => a - b);
      const vixKeys = [...vixMap.keys()].sort((a, b) => a - b);
      let lastVix = vixKeys.length ? vixMap.get(vixKeys[0])! : 0;
      const points: { t: number; price: number; vix: number; directVix: boolean }[] = [];

      for (const ts of allTimestamps) {
        const price = assetMap.get(ts)!;
        const exactVix = vixMap.get(ts);
        if (exactVix !== undefined) {
          lastVix = exactVix;
        }
        if (lastVix > 0) {
          points.push({ t: ts * 1000, price, vix: lastVix, directVix: exactVix !== undefined });
        }
      }

      // Compute Pearson r strictly on synchronous overlapping non-carried return pairs
      const assetRets: number[] = [];
      const vixRets: number[] = [];
      for (let i = 1; i < points.length; i++) {
        if (!points[i].directVix || !points[i - 1].directVix) continue;
        const ra = (points[i].price - points[i - 1].price) / points[i - 1].price;
        const rv = (points[i].vix - points[i - 1].vix) / points[i - 1].vix;
        if (Number.isFinite(ra) && Number.isFinite(rv)) {
          assetRets.push(ra);
          vixRets.push(rv);
        }
      }

      let pearsonR: number | null = null;
      if (assetRets.length >= 6) {
        const n = assetRets.length;
        const meanA = assetRets.reduce((s, x) => s + x, 0) / n;
        const meanV = vixRets.reduce((s, x) => s + x, 0) / n;
        let num = 0;
        let denA = 0;
        let denV = 0;
        for (let i = 0; i < n; i++) {
          const da = assetRets[i] - meanA;
          const dv = vixRets[i] - meanV;
          num += da * dv;
          denA += da * da;
          denV += dv * dv;
        }
        const den = Math.sqrt(denA * denV);
        if (den > 1e-12) {
          pearsonR = Number((num / den).toFixed(3));
        }
      }

      const firstPt = points[0];
      const lastPt = points[points.length - 1];
      const assetChangePct = firstPt && lastPt ? Number((((lastPt.price - firstPt.price) / firstPt.price) * 100).toFixed(2)) : 0;
      const vixChangePct = firstPt && lastPt ? Number((((lastPt.vix - firstPt.vix) / firstPt.vix) * 100).toFixed(2)) : 0;

      const payload: VixCorrelationData = {
        symbol: spec.id,
        yahoo_symbol: targetYahooSym,
        range,
        interval,
        pearson_r: pearsonR,
        sample_count: assetRets.length,
        current_price: lastPt ? Number(lastPt.price.toFixed(2)) : 0,
        current_vix: lastPt ? Number(lastPt.vix.toFixed(2)) : 0,
        asset_change_pct: assetChangePct,
        vix_change_pct: vixChangePct,
        points: points.slice(-140).map(({ t, price, vix }) => ({ t, price, vix })),
      };

      vixCorrCache.set(cacheKey, { updatedAt: Date.now(), data: payload });
      return payload;
      })();

      vixCorrInFlight.set(cacheKey, task);
      try {
        return res.json(await task);
      } finally {
        vixCorrInFlight.delete(cacheKey);
      }
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'VIX correlation fetch failed' });
    }
  });

  app.get('/api/live-public-snapshot', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      lastMarketAccessMs.set(spec.id, Date.now());
      const rawExp = String(req.query.gexExpiry || 'all').toLowerCase();
      const gexExpiry: GexExpiryFilter = rawExp === '0dte' || rawExp === 'weekly' ? rawExp : 'all';
      const force = req.query.force === '1';
      const lite = req.query.lite === '1';
      if (!snapshotByMarket.has(spec.id) || force) {
        await refreshSlowPublicFeeds(spec.id);
      }
      const snapshot =
        gexExpiry === 'all'
          ? snapshotByMarket.get(spec.id) ?? recomputeCachedSnapshot(spec.id, 'all')
          : recomputeCachedSnapshot(spec.id, gexExpiry);
      if (!snapshot) {
        return res.status(503).json({ error: `Snapshot initializing for ${spec.id}` });
      }
      if (lite) {
        return res.json({
          ...snapshot,
          chain_sample: [],
          gex_surface: [],
          premarket_static: undefined,
          feed_telemetry: [],
          intraday_gex_migration: [],
          gex_levels_top: snapshot.gex_levels_top.slice(0, 160),
          orderflow: {
            ...snapshot.orderflow,
            dom_top_bids: snapshot.orderflow.dom_top_bids.slice(0, 200),
            dom_top_asks: snapshot.orderflow.dom_top_asks.slice(0, 200),
            recent_trades: snapshot.orderflow.recent_trades.slice(0, 16),
          },
        });
      }
      return res.json(snapshot);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Snapshot computation failed' });
    }
  });

  app.get('/api/live-stream', async (req, res) => {
    const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
    lastMarketAccessMs.set(spec.id, Date.now());
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.set(res, spec.id);
    if (!snapshotByMarket.has(spec.id)) {
      await refreshSlowPublicFeeds(spec.id);
    }
    const existing = snapshotByMarket.get(spec.id);
    if (existing) {
      res.write(`data: ${JSON.stringify(buildSsePayload(existing, false))}\n\n`);
    }

    const heartbeat = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, 25_000);

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(heartbeat);
      sseClients.delete(res);
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  app.get('/api/orderflow/candles', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      lastMarketAccessMs.set(spec.id, Date.now());
      const rawTf = String(req.query.timeframe || '1m') as OrderflowTimeframe;
      const timeframe: OrderflowTimeframe = SUPPORTED_TIMEFRAMES.includes(rawTf) ? rawTf : '1m';
      const bucket = Number(req.query.bucket || 0);
      const limit = Math.min(Math.max(Number(req.query.limit || 240), 5), 2000);
      const rawFocus = req.query.focus ? Number(req.query.focus) : undefined;
      const focus = rawFocus && Number.isFinite(rawFocus) && rawFocus > 0 ? Math.min(Math.max(Math.round(rawFocus), 8), 64) : undefined;
      const rawEndTs = req.query.endTs ? Number(req.query.endTs) : undefined;
      const endTs = rawEndTs && Number.isFinite(rawEndTs) && rawEndTs > 0 ? rawEndTs : undefined;

      if (!spec.hlCoin) {
        return res.json({
          symbol: spec.id,
          timeframe,
          bucket_size: bucket || 1,
          candles: [],
          live_spot: 0,
          orderflow_available: false,
          supported_timeframes: SUPPORTED_TIMEFRAMES,
          ws_connected: false,
          cvd: 0,
          absorptions: [],
          imbalances: [],
        });
      }

      const feed = await feedManager.getOrStart(spec.hlCoin);
      const result = await feed.getFootprintCandles(timeframe, bucket, limit, endTs, focus);
      const cachedSnap = snapshotByMarket.get(spec.id);
      const feedCov = feed.getDataCoverage();
      return res.json({
        symbol: spec.id,
        ...result,
        orderflow_available: true,
        supported_timeframes: SUPPORTED_TIMEFRAMES,
        ws_connected: feed.wsConnected,
        cvd: Number(feed.cvd.toFixed(4)),
        absorptions: feed.absorptions.slice(0, 20),
        imbalances: feed.imbalances.slice(0, 20),
        data_coverage: cachedSnap?.data_coverage || {
          orderflow_ticks: feedCov.orderflow_ticks,
          candles: feedCov.candles,
        },
      });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Candle footprint build failed' });
    }
  });

  app.post('/api/orderflow/sync-archive', async (req, res) => {
    if (!enforceRateLimit(req, res, 'sync-archive', 12, 60_000, 'Archive sync rate limit reached. Wait a moment before retrying.')) {
      return;
    }
    try {
      const symParam = typeof req.query.symbol === 'string' ? req.query.symbol : String(req.body?.symbol || 'NQ');
      const monthsRaw = Number(req.query.months ?? req.body?.months ?? 12);
      const monthsParam = Number.isFinite(monthsRaw) ? Math.min(36, Math.max(1, Math.round(monthsRaw))) : 12;
      const spec = resolveMarketSpec(symParam);
      if (!spec.hlCoin) {
        return res.status(400).json({ error: `${spec.id} orderflow archive requires a connected CME adapter.` });
      }
      const feed = await feedManager.getOrStart(spec.hlCoin);
      const summary = await feed.syncHistoricalArchive(monthsParam);
      return res.json({ status: 'ok', ...summary });
    } catch {
      return res.status(500).json({ error: 'Archive sync encountered a network error. Please try again.' });
    }
  });

  app.get('/api/orderflow/providers-status', (_req, res) => {
    const alpacaConfigured = isAlpacaConfigured();
    const alpacaFeed = (process.env.ALPACA_STOCKS_FEED || 'iex').trim().toLowerCase() === 'sip' ? 'sip' : 'iex';
    const markets = ['NQ', 'ES', 'GC', 'BTC'] as const;
    const coverage = markets.map((sym) => ({
      symbol: sym,
      dukascopy: DUKASCOPY_MARKET_MAP[sym]
        ? {
            supported: true,
            instrument: DUKASCOPY_MARKET_MAP[sym].instrument,
            earliestDate: DUKASCOPY_MARKET_MAP[sym].earliestDate,
            cachedDays: listCachedDukascopyDays(sym),
          }
        : { supported: false, instrument: null, earliestDate: null, cachedDays: [] as string[] },
      binanceAgg:
        sym === 'BTC' || sym === 'GC'
          ? {
              supported: true,
              pair: sym === 'BTC' ? 'BTCUSDT' : 'PAXGUSDT',
              earliestDate: sym === 'BTC' ? '2017-08-17' : '2020-09-01',
              cachedDays: listCachedBinanceAggDays(sym),
            }
          : { supported: false, pair: null, earliestDate: null, cachedDays: [] as string[] },
      alpacaIex: ALPACA_ORDERFLOW_MAP[sym]
        ? {
            supported: true,
            etf: ALPACA_ORDERFLOW_MAP[sym].etf,
            earliestDate: ALPACA_ORDERFLOW_MAP[sym].earliestDate,
            cachedDays: listCachedAlpacaOrderflowDays(sym),
          }
        : { supported: false, etf: null, earliestDate: null, cachedDays: [] as string[] },
    }));
    return res.json({
      alpacaConfigured,
      alpacaFeed,
      coverage,
    });
  });

  app.post('/api/orderflow/import-dukascopy', async (req, res) => {
    if (!enforceRateLimit(req, res, 'import-dukascopy', 8, 60_000, 'Dukascopy import rate limit reached. Wait briefly before retrying.')) {
      return;
    }
    try {
      const symbol = String(req.body?.symbol || '').toUpperCase().trim();
      const startDate = String(req.body?.startDate || '').trim();
      const endDate = String(req.body?.endDate || startDate).trim();
      const forceRefresh = Boolean(req.body?.forceRefresh);
      if (!DUKASCOPY_MARKET_MAP[symbol]) {
        return res.status(400).json({ error: 'Dukascopy supports NQ, ES, and GC.' });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return res.status(400).json({ error: 'Dates must be in YYYY-MM-DD format.' });
      }
      const result = await importDukascopyRange(symbol, startDate, endDate, { forceRefresh });
      return res.json({ status: 'ok', ...result });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Dukascopy import failed.' });
    }
  });

  app.post('/api/orderflow/import-binance-agg', async (req, res) => {
    if (!enforceRateLimit(req, res, 'import-binance-agg', 8, 60_000, 'Binance aggTrades sync limit reached. Wait briefly before retrying.')) {
      return;
    }
    try {
      const symbol = String(req.body?.symbol || '').toUpperCase().trim();
      const startDate = String(req.body?.startDate || '').trim();
      const endDate = String(req.body?.endDate || startDate).trim();
      const source = req.body?.source === 'futures_um' ? 'futures_um' : 'spot';
      if (symbol !== 'BTC' && symbol !== 'ETH' && symbol !== 'GC') {
        return res.status(400).json({ error: 'Binance Vision aggTrades supports BTC, ETH, and GC (PAXGUSDT).' });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return res.status(400).json({ error: 'Dates must be in YYYY-MM-DD format.' });
      }
      const result = await syncBinanceAggTradesRange(symbol, startDate, endDate, source);
      return res.json({ status: 'ok', ...result });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Binance aggTrades sync failed.' });
    }
  });

  app.post('/api/orderflow/import-alpaca-iex', async (req, res) => {
    if (!enforceRateLimit(req, res, 'import-alpaca-iex', 8, 60_000, 'Alpaca IEX import rate limit reached. Wait briefly before retrying.')) {
      return;
    }
    try {
      if (!isAlpacaConfigured()) {
        return res.status(400).json({
          error: 'ALPACA_API_KEY and ALPACA_API_SECRET are not configured on the server. Add your free Alpaca keys in Secrets / .env first.',
        });
      }
      const symbol = String(req.body?.symbol || '').toUpperCase().trim();
      const startDate = String(req.body?.startDate || '').trim();
      const endDate = String(req.body?.endDate || startDate).trim();
      const includeQuotes = req.body?.includeQuotes !== false;
      const forceRefresh = Boolean(req.body?.forceRefresh);
      if (!ALPACA_ORDERFLOW_MAP[symbol]) {
        return res.status(400).json({ error: 'Alpaca IEX orderflow supports NQ (QQQ), ES (SPY), and GC (GLD).' });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
        return res.status(400).json({ error: 'Dates must be in YYYY-MM-DD format.' });
      }
      const result = await importAlpacaOrderflowRange(symbol, startDate, endDate, { includeQuotes, forceRefresh });
      return res.json({ status: 'ok', ...result });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'Alpaca IEX import failed.' });
    }
  });

  app.get('/api/gex/timeline', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const rawDays = Number(req.query.days ?? 365);
      const days = Number.isFinite(rawDays) && rawDays >= 0 ? Math.min(rawDays, 20_000) : 365;
      const timeline = await buildHistoricalGexTimeline(spec, days);
      return res.json(timeline);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Historical GEX timeline failed' });
    }
  });

  app.get('/api/gex/at', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const rawTs = Number(req.query.ts);
      const targetTs = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : Date.now();
      const includeBsm = req.query.include_bsm === '1' || req.query.include_bsm === 'true';
      const lookup = await lookupHistoricalGexAt(spec, targetTs, includeBsm);
      return res.json(lookup);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Historical GEX lookup failed' });
    }
  });

  app.get('/api/gex/vault-history', (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const rawDays = Number(req.query.days ?? 15);
      const days = Number.isFinite(rawDays) && rawDays >= 0 ? Math.min(Math.round(rawDays), 7300) : 15;
      return res.json(getRecordedGexVaultHistory(spec, days));
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Vault history fetch failed' });
    }
  });

  app.get('/api/gex/zones-history', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const rawDays = Number(req.query.days ?? 15);
      const days = Number.isFinite(rawDays) && rawDays >= 0 ? Math.min(Math.round(rawDays), 7300) : 15;
      const fromMs = Number(req.query.from);
      const toMs = Number(req.query.to);
      const tfMs = Number(req.query.tfMs);
      const rawFeed = typeof req.query.feed === 'string' ? req.query.feed.toUpperCase() : 'ALL';
      const feed: '15M' | 'DAILY' | 'ALL' = rawFeed === '15M' || rawFeed === 'DAILY' ? rawFeed : 'ALL';
      const result = await getRecordedGexZoneFrames(spec, {
        days,
        fromMs: Number.isFinite(fromMs) && fromMs > 0 ? fromMs : undefined,
        toMs: Number.isFinite(toMs) && toMs > 0 ? toMs : undefined,
        tfMs: Number.isFinite(tfMs) && tfMs >= 1000 ? tfMs : undefined,
        feed,
      });
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'GEX zones history fetch failed' });
    }
  });

  app.get('/api/gex/sources-status', (_req, res) => {
    const alpacaConfigured = isAlpacaConfigured();
    const rawGemini = (process.env.GEMINI_API_KEY || '').trim();
    const geminiConfigured = rawGemini.length > 0 && rawGemini !== 'MY_GEMINI_API_KEY';
    return res.json({
      alpacaConfigured,
      alpacaFeed: alpacaConfigured ? getAlpacaFeedMode() : 'unconfigured',
      geminiConfigured,
      sources: [
        { id: 'options_hist_qqq', market: 'NQ', ticker: 'QQQ', range: '2011–2025', resolution: 'Daily EOD', keyRequired: false, hasOi: true },
        { id: 'options_hist_spy', market: 'ES', ticker: 'SPY', range: '2008–2025', resolution: 'Daily EOD', keyRequired: false, hasOi: true },
        { id: 'dhawalc_spx', market: 'ES', ticker: 'SPX', range: '2026', resolution: 'Daily Gamma', keyRequired: false, hasOi: true },
        { id: 'dolthub_spy', market: 'ES', ticker: 'SPY', range: '2019–2026', resolution: 'Daily IV/Greeks (no OI)', keyRequired: false, hasOi: false },
        { id: 'dolthub_gld_note', market: 'GC', ticker: 'GLD', range: 'Unavailable on DoltHub', resolution: 'GLD/QQQ absent from free DoltHub repo (live Cboe OI active)', keyRequired: false, hasOi: false, configured: false },
        { id: 'deribit_btc', market: 'BTC', ticker: 'BTC', range: '2018–2026', resolution: 'Daily Options', keyRequired: false, hasOi: true },
        { id: 'dukascopy_ticks', market: 'NQ/ES/GC', ticker: 'USATECH/USA500/XAUUSD', range: '2003–2013→today', resolution: 'Tick Proxy Footprint', keyRequired: false, hasOi: false },
        { id: 'binance_agg_trades', market: 'BTC/GC', ticker: 'BTCUSDT/PAXGUSDT', range: '2017/2020→today', resolution: 'Exact AggTrades Footprint', keyRequired: false, hasOi: false },
        {
          id: 'alpaca_iex_orderflow',
          market: 'NQ/ES/GC',
          ticker: 'QQQ/SPY/GLD',
          range: '2016-01→today',
          resolution: 'Free IEX Trades+Quotes',
          keyRequired: true,
          configured: alpacaConfigured,
          hasOi: false,
        },
        {
          id: 'alpaca_5m',
          market: 'NQ/ES/GC',
          ticker: 'NDX/QQQ/SPX/SPY/GLD',
          range: '2024-02→today',
          resolution: '5m Intraday Bars',
          keyRequired: true,
          configured: alpacaConfigured,
          hasOi: false,
        },
      ],
    });
  });

  app.get('/api/gex/alpaca-intraday', async (req, res) => {
    if (!enforceRateLimit(req, res, 'alpaca-intraday', 40, 60_000, 'Alpaca intraday request limit reached. Please wait briefly.')) {
      return;
    }
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const dateRe = /^\d{4}-\d{2}-\d{2}$/;
      const nowIso = new Date().toISOString().slice(0, 10);
      const start = typeof req.query.start === 'string' && dateRe.test(req.query.start) ? req.query.start : nowIso;
      const end = typeof req.query.end === 'string' && dateRe.test(req.query.end) ? req.query.end : start;
      const configured = isAlpacaConfigured();
      if (!configured) {
        const fromMs = Date.parse(`${start}T00:00:00Z`);
        const toMs = Date.parse(`${end}T23:59:59Z`);
        const cached = Number.isFinite(fromMs) && Number.isFinite(toMs)
          ? loadCachedAlpacaFrames(spec.id, fromMs, toMs)
          : [];
        return res.json({
          symbol: spec.id,
          configured: false,
          feed: 'unconfigured',
          start,
          end,
          frames: cached,
        });
      }
      const alpacaSym =
        spec.id === 'NQ' || spec.id === 'ES' || spec.id === 'GC' ? spec.id : null;
      const frames = alpacaSym ? await fetchAlpaca5mRange(alpacaSym, start, end, 15) : [];
      return res.json({
        symbol: spec.id,
        configured: true,
        feed: getAlpacaFeedMode(),
        start,
        end,
        frames,
      });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Alpaca intraday fetch failed' });
    }
  });

  app.get('/api/basis-history', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const rawTf = String(req.query.timeframe || '5m');
      const timeframe: '1m' | '5m' | '15m' | '1h' | '1d' =
        rawTf === '1m' || rawTf === '5m' || rawTf === '15m' || rawTf === '1h' || rawTf === '1d' ? rawTf : '5m';

      const cacheKey = `${spec.id}|${timeframe}`;
      const cached = basisHistoryCache.get(cacheKey);
      if (cached && Date.now() - cached.updatedAt < 30_000) {
        return res.json(cached.data);
      }
      if (!enforceRateLimit(req, res, 'basis-history', 60, 60_000, 'Basis history rate limit reached. Wait briefly before retrying.')) {
        return;
      }
      const existingFlight = basisHistoryInFlight.get(cacheKey);
      if (existingFlight) {
        return res.json(await existingFlight);
      }

      const task = (async (): Promise<BasisHistoryResponse> => {

      const tfConfig: Record<'1m' | '5m' | '15m' | '1h' | '1d', { range: string; interval: string; bucketSec: number }> = {
        '1m': { range: '2d', interval: '1m', bucketSec: 60 },
        '5m': { range: '5d', interval: '5m', bucketSec: 300 },
        '15m': { range: '1mo', interval: '15m', bucketSec: 900 },
        '1h': { range: '3mo', interval: '1h', bucketSec: 3600 },
        '1d': { range: '1y', interval: '1d', bucketSec: 86400 },
      };
      const cfg = tfConfig[timeframe];
      const futureSym = spec.yahooFallbackSymbol;
      const proxyYahooSym =
        spec.cboeIndex === '_SPX'
          ? '^GSPC'
          : spec.cboeIndex
            ? spec.cboeIndex.replace(/^_/, '^')
            : spec.cboePrimary;
      const etfSym = spec.cboePrimary;

      const extractCloses = (resObj: PromiseSettledResult<any>): Map<number, number> => {
        const out = new Map<number, number>();
        if (resObj.status !== 'fulfilled') return out;
        const result = resObj.value?.chart?.result?.[0];
        const tsList: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
        const closeList: (number | null)[] = result?.indicators?.quote?.[0]?.close || [];
        for (let i = 0; i < tsList.length; i++) {
          const ts = Number(tsList[i]);
          const px = Number(closeList[i]);
          if (ts > 0 && Number.isFinite(px) && px > 0) {
            const b = Math.floor(ts / cfg.bucketSec) * cfg.bucketSec;
            out.set(b, px);
          }
        }
        return out;
      };

      const fetchPromises: Promise<any>[] = [
        fetchJsonWithTimeout(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(futureSym)}?range=${cfg.range}&interval=${cfg.interval}`,
          { headers: { 'User-Agent': 'Mozilla/5.0' } },
        ),
        fetchJsonWithTimeout(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(proxyYahooSym)}?range=${cfg.range}&interval=${cfg.interval}`,
          { headers: { 'User-Agent': 'Mozilla/5.0' } },
        ),
      ];
      if (etfSym !== proxyYahooSym) {
        fetchPromises.push(
          fetchJsonWithTimeout(
            `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(etfSym)}?range=${cfg.range}&interval=${cfg.interval}`,
            { headers: { 'User-Agent': 'Mozilla/5.0' } },
          ),
        );
      }

      const settled = await Promise.allSettled(fetchPromises);
      const futMap = extractCloses(settled[0]);
      const proxyMap = extractCloses(settled[1]);
      const etfMap = etfSym !== proxyYahooSym ? extractCloses(settled[2]) : proxyMap;

      const liveSnap = snapshotByMarket.get(spec.id);
      const tracker = getOrResetSessionGexTracker(spec.id);
      let activeRatio = liveSnap?.basis?.ratio || 0;
      if (activeRatio <= 0) {
        // Compute genuine latest overlapping ratio from aligned market bars
        const commonTs = [...futMap.keys()].filter((t) => proxyMap.has(t)).sort((a, b) => a - b);
        const lastT = commonTs[commonTs.length - 1];
        if (lastT && proxyMap.get(lastT)! > 0) {
          activeRatio = futMap.get(lastT)! / proxyMap.get(lastT)!;
        } else {
          activeRatio = 1;
        }
      }

      const sharedTs = [...futMap.keys()].filter((t) => proxyMap.has(t)).sort((a, b) => a - b);
      const points: BasisHistoryPoint[] = [];
      for (const ts of sharedTs) {
        const futurePx = futMap.get(ts)!;
        const proxyPx = proxyMap.get(ts)!;
        const etfPx = etfMap.get(ts) ?? proxyPx;
        if (futurePx <= 0 || proxyPx <= 0) continue;
        const refVal = spec.cboeIndex ? proxyPx : proxyPx * activeRatio;
        const basisPts = futurePx - refVal;
        const basisPct = refVal > 0 ? (basisPts / refVal) * 100 : 0;
        points.push({
          t: ts * 1000,
          future_px: Number(futurePx.toFixed(2)),
          proxy_px: Number(proxyPx.toFixed(2)),
          etf_px: Number(etfPx.toFixed(2)),
          basis_pts: Number(basisPts.toFixed(2)),
          basis_pct: Number(basisPct.toFixed(4)),
        });
      }

      const isEtCashRth = (tsMs: number): boolean => {
        try {
          const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York',
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).formatToParts(new Date(tsMs));
          const map: Record<string, string> = {};
          for (const p of parts) map[p.type] = p.value;
          const wd = map.weekday || '';
          if (wd === 'Sat' || wd === 'Sun') return false;
          const mins = (Number(map.hour) % 24) * 60 + Number(map.minute);
          return mins >= 9 * 60 + 30 && mins <= 16 * 60 + 2;
        } catch {
          return false;
        }
      };

      // Merge live cross-basis samples ONLY when both future and proxy are actively trading in the same session
      if (timeframe === '1m' && tracker.crossBasisSeries.length > 0) {
        const lastHistT = points.length ? points[points.length - 1].t : 0;
        for (const s of tracker.crossBasisSeries) {
          if (s.t <= lastHistT || s.future_px <= 0 || s.etf_px <= 0) continue;
          if (spec.cboeIndex && !isEtCashRth(s.t)) continue;
          if (lastHistT > 0 && s.t - lastHistT > 15 * 60_000) continue;
          const refVal = s.future_px - s.basis_pts;
          const liveProxyPx = spec.cboeIndex ? refVal : activeRatio > 0 ? refVal / activeRatio : s.etf_px;
          points.push({
            t: s.t,
            future_px: s.future_px,
            proxy_px: Number(liveProxyPx.toFixed(2)),
            etf_px: s.etf_px,
            basis_pts: s.basis_pts,
            basis_pct: refVal > 0 ? Number(((s.basis_pts / refVal) * 100).toFixed(4)) : 0,
          });
        }
      } else if (liveSnap?.basis && points.length > 0) {
        const lastPt = points[points.length - 1];
        const liveT = Date.now();
        const maxGapMs = Math.max(cfg.bucketSec * 2000, 15 * 60_000);
        if (
          (!spec.cboeIndex || isEtCashRth(liveT)) &&
          liveT - lastPt.t >= 15_000 &&
          liveT - lastPt.t <= maxGapMs &&
          liveSnap.spots?.NQ?.price > 0
        ) {
          const futPx = liveSnap.spots.NQ.price;
          const etfPx = liveSnap.spots.QQQ?.price || lastPt.etf_px;
          const basisPts = liveSnap.basis.basis;
          const refVal = futPx - basisPts;
          const liveProxyPx = spec.cboeIndex ? refVal : activeRatio > 0 ? refVal / activeRatio : etfPx;
          points.push({
            t: liveT,
            future_px: Number(futPx.toFixed(2)),
            proxy_px: Number(liveProxyPx.toFixed(2)),
            etf_px: Number(etfPx.toFixed(2)),
            basis_pts: Number(basisPts.toFixed(2)),
            basis_pct: refVal > 0 ? Number(((basisPts / refVal) * 100).toFixed(4)) : 0,
          });
        }
      }

      const trimmed = points.slice(-220);
      const vals = trimmed.map((p) => p.basis_pts);
      const n = vals.length;
      const mean = n > 0 ? vals.reduce((a, b) => a + b, 0) / n : 0;
      const minB = n > 0 ? Math.min(...vals) : 0;
      const maxB = n > 0 ? Math.max(...vals) : 0;
      const variance = n > 1 ? vals.reduce((a, b) => a + (b - mean) ** 2, 0) / n : 0;
      const std = Math.sqrt(Math.max(variance, 0));
      const curBasis = n > 0 ? vals[n - 1] : liveSnap?.basis?.basis || 0;
      const zScore = std > 1e-6 ? (curBasis - mean) / std : 0;

      const payload: BasisHistoryResponse = {
        symbol: spec.id,
        future_symbol: futureSym,
        proxy_symbol: proxyYahooSym,
        etf_symbol: etfSym,
        timeframe,
        current_ratio: Number(activeRatio.toFixed(4)),
        current_basis_pts: Number(curBasis.toFixed(2)),
        mean_basis_pts: Number(mean.toFixed(2)),
        min_basis_pts: Number(minB.toFixed(2)),
        max_basis_pts: Number(maxB.toFixed(2)),
        z_score: Number(zScore.toFixed(2)),
        points: trimmed,
      };
      basisHistoryCache.set(cacheKey, { updatedAt: Date.now(), data: payload });
      return payload;
      })();

      basisHistoryInFlight.set(cacheKey, task);
      try {
        return res.json(await task);
      } finally {
        basisHistoryInFlight.delete(cacheKey);
      }
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : 'Basis history fetch failed' });
    }
  });

  app.get('/api/orderflow/depth-history', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const fromTs = req.query.from ? Number(req.query.from) : undefined;
      const toTs = req.query.to ? Number(req.query.to) : undefined;
      if (!spec.hlCoin) return res.json({ symbol: spec.id, frames: [] });
      const feed = await feedManager.getOrStart(spec.hlCoin);
      return res.json({ symbol: spec.id, frames: feed.getDepthHistory(fromTs, toTs) });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Depth history fetch failed' });
    }
  });

  app.get('/api/gex/migration', async (req, res) => {
    const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
    if (!snapshotByMarket.has(spec.id)) {
      await refreshSlowPublicFeeds(spec.id).catch(() => {});
    }
    const bucket = intradayGexMigrationByMarket.get(spec.id);
    return res.json({
      symbol: spec.id,
      utc_date: bucket?.utcDate || new Date().toISOString().slice(0, 10),
      points: bucket?.points || [],
    });
  });


  // Historical Backtester: strictly returns verified available days & cached bundles
  app.get('/api/backtest/availability', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const btDir = getBacktestDir(spec.id);
      fs.mkdirSync(btDir, { recursive: true });
      const cachedDays = new Set<string>();
      for (const f of fs.readdirSync(btDir)) {
        const m = new RegExp(`^${spec.id}_session_[^_]+_(\\d{4}-\\d{2}-\\d{2})_to_(\\d{4}-\\d{2}-\\d{2})_`).exec(f);
        if (m) {
          let cur = Date.parse(`${m[1]}T00:00:00Z`);
          const end = Date.parse(`${m[2]}T00:00:00Z`);
          while (cur <= end) {
            cachedDays.add(new Date(cur).toISOString().slice(0, 10));
            cur += 86_400_000;
          }
        }
      }
      const avail = await getBacktestAvailability(spec, [...cachedDays].sort());
      return res.json(avail);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Backtest availability check failed' });
    }
  });

  // Historical Backtester: full synchronized OHLCV/Footprint + GEX/DEX/Greeks replay bundle
  app.get('/api/backtest/session', async (req, res) => {
    try {
      const spec = resolveMarketSpec(typeof req.query.symbol === 'string' ? req.query.symbol : 'NQ');
      const rawTf = String(req.query.timeframe || '15m') as OrderflowTimeframe;
      const timeframe: OrderflowTimeframe = SUPPORTED_TIMEFRAMES.includes(rawTf) ? rawTf : '15m';
      const rawBucket = Number(req.query.bucket || 0);
      const bucket = Number.isFinite(rawBucket) && rawBucket >= 0 ? rawBucket : 0;
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const nowIso = new Date().toISOString().slice(0, 10);
      const defaultStart = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
      const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.start || ''))
        ? String(req.query.start)
        : defaultStart;
      const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.end || ''))
        ? String(req.query.end)
        : nowIso;

      const btDir = getBacktestDir(spec.id);
      fs.mkdirSync(btDir, { recursive: true });
      const cacheKey = `${spec.id}_session_${timeframe}_${startDate}_to_${endDate}_b${bucket}_v3.json.gz`;
      const cacheFile = path.join(btDir, cacheKey);
      const isPurePast = endDate < nowIso;

      const getLatestArchiveMtimeMs = (): number => {
        const dirs = [
          getCandleDukascopyDir(spec.id),
          getCandleAlpacaOrderflowDir(spec.id),
          getCandleAggTradesDir(spec.id),
          getGexMarketDir(spec.id),
        ];
        let latest = 0;
        for (const d of dirs) {
          try {
            if (!fs.existsSync(d)) continue;
            for (const entry of fs.readdirSync(d)) {
              const p = path.join(d, entry);
              const st = fs.statSync(p);
              if (st.mtimeMs > latest) latest = st.mtimeMs;
            }
          } catch {
            // ignore unreadable optional archive dir
          }
        }
        return latest;
      };

      if (!forceRefresh && fs.existsSync(cacheFile)) {
        try {
          const stat = fs.statSync(cacheFile);
          const newestArchiveMtime = getLatestArchiveMtimeMs();
          const cacheIsFresh =
            (isPurePast || Date.now() - stat.mtimeMs < 180_000) && stat.mtimeMs >= newestArchiveMtime;
          if (cacheIsFresh) {
            const cached: BacktestSessionResponse = JSON.parse(
              zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf-8'),
            );
            if (Array.isArray(cached.candles) && cached.candles.length > 0 && cached.data_summary) {
              return res.json(cached);
            }
          }
        } catch {
          // ignore stale/corrupt session bundle
        }
      }

      const startMs = Date.parse(`${startDate}T00:00:00Z`);
      const endMs = Math.min(Date.now(), Date.parse(`${endDate}T23:59:59Z`));
      const coinKey = spec.hlCoin || spec.id;
      const feed = await feedManager.getOrStart(coinKey);
      const rf1m = treasuryRateCache.rf1m || 0.043;

      const alpacaSym =
        spec.id === 'NQ' || spec.id === 'ES' || spec.id === 'GC' ? spec.id : null;
      const alpacaWarmup =
        isAlpacaConfigured() && endDate >= '2024-02-01' && alpacaSym
          ? fetchAlpaca5mRange(alpacaSym, startDate < '2024-02-01' ? '2024-02-01' : startDate, endDate, 10).catch(
              () => [],
            )
          : Promise.resolve([]);

      const [candleRes, greeksTimeline] = await Promise.all([
        feed.getFootprintCandlesInRange(timeframe, bucket, startMs, endMs, 2500),
        buildHistoricalGreeksTimelineRange(spec, startDate, endDate, rf1m),
        Promise.race([alpacaWarmup, new Promise((r) => setTimeout(r, 3_000))]),
      ]);

      const lookbackDays = Math.max(1, Math.ceil((Date.now() - startMs) / 86_400_000) + 2);
      const zoneRes = await getRecordedGexZoneFrames(spec, {
        days: Math.min(7300, lookbackDays),
        fromMs: startMs,
        toMs: endMs,
        feed: 'ALL',
        maxFrames: 1800,
      }).catch(() => ({ frames: [] as BacktestSessionResponse['intraday_gex_frames'] }));

      const rawZoneFrames = (Array.isArray(zoneRes?.frames) ? zoneRes.frames : []).filter(
        (f) => f && Number.isFinite(f.t) && f.t >= startMs && f.t <= endMs,
      );
      const MAX_SESSION_ZONES = 1500;
      const intradayGexFrames =
        rawZoneFrames.length <= MAX_SESSION_ZONES
          ? rawZoneFrames
          : rawZoneFrames.filter(
              (_, i) => i === 0 || i === rawZoneFrames.length - 1 || i % Math.ceil(rawZoneFrames.length / MAX_SESSION_ZONES) === 0,
            );

      const rawDepthFrames = spec.hlCoin ? feed.getDepthHistory(startMs, endMs) : [];
      const MAX_SESSION_DEPTH = 400;
      const depthFrames =
        rawDepthFrames.length <= MAX_SESSION_DEPTH
          ? rawDepthFrames
          : rawDepthFrames.filter(
              (_, i) => i === 0 || i === rawDepthFrames.length - 1 || i % Math.ceil(rawDepthFrames.length / MAX_SESSION_DEPTH) === 0,
            );

      const hasProxyTicks =
        candleRes.tick_sources.has_dukascopy_ticks ||
        candleRes.tick_sources.has_alpaca_iex_ticks ||
        (spec.id === 'GC' && candleRes.tick_sources.has_binance_agg_trades);

      let exactFootprintBars = 0;
      let proxyFootprintBars = 0;
      let exchangeDeltaBars = 0;
      let subBarProfileBars = 0;
      let ohlcvOnlyBars = 0;
      for (const c of candleRes.candles) {
        if (c.isExactFootprint) {
          if (hasProxyTicks && !candleRes.tick_sources.has_binance_agg_trades) {
            proxyFootprintBars++;
          } else if (spec.id === 'GC' && hasProxyTicks) {
            proxyFootprintBars++;
          } else {
            exactFootprintBars++;
          }
        } else if (c.hasExchangeDelta) {
          exchangeDeltaBars++;
        } else if (c.hasSubBarProfile) {
          subBarProfileBars++;
        } else {
          ohlcvOnlyBars++;
        }
      }

      let gVault = 0;
      let gEod = 0;
      let gDeribit = 0;
      let gVolOnly = 0;
      for (const g of greeksTimeline) {
        if (g.mode === 'vault_exact') gVault++;
        else if (g.mode === 'eod_archive') gEod++;
        else if (g.mode === 'deribit_flow') gDeribit++;
        else gVolOnly++;
      }

      let alpaca5mCount = 0;
      let liveRecordedCount = 0;
      for (const f of intradayGexFrames) {
        const src = String(f.source || '');
        if (src === 'alpaca_5m') alpaca5mCount++;
        else if (src === '1s' || src === 'chain_refresh' || src === 'candle_close' || src === 'candle_mid' || src === 'vault') {
          liveRecordedCount++;
        }
      }

      const dataSummary: BacktestDataSummary = {
        total_bars: candleRes.candles.length,
        exact_footprint_bars: exactFootprintBars,
        proxy_footprint_bars: proxyFootprintBars,
        exchange_delta_bars: exchangeDeltaBars,
        sub_bar_profile_bars: subBarProfileBars,
        ohlcv_only_bars: ohlcvOnlyBars,
        greeks_days_total: greeksTimeline.length,
        greeks_days_vault_exact: gVault,
        greeks_days_eod_archive: gEod,
        greeks_days_deribit_flow: gDeribit,
        greeks_days_vol_only: gVolOnly,
        intraday_gex_frames: intradayGexFrames.length,
        alpaca_5m_frames: alpaca5mCount,
        live_recorded_frames: liveRecordedCount,
        depth_frames: depthFrames.length,
        has_dukascopy_ticks: candleRes.tick_sources.has_dukascopy_ticks,
        has_alpaca_iex_ticks: candleRes.tick_sources.has_alpaca_iex_ticks,
        has_binance_agg_trades: candleRes.tick_sources.has_binance_agg_trades,
      };

      const mult = spec.id === 'NQ' ? 20 : spec.id === 'ES' ? 50 : spec.id === 'GC' ? 100 : 1;
      const fpNote =
        exactFootprintBars > 0
          ? `${exactFootprintBars} exact FP`
          : proxyFootprintBars > 0
            ? `${proxyFootprintBars} proxy FP`
            : `${exchangeDeltaBars + subBarProfileBars} delta/vol bars`;
      const payload: BacktestSessionResponse = {
        symbol: spec.id,
        start_date: startDate,
        end_date: endDate,
        timeframe,
        bucket_size: candleRes.bucket_size,
        point_multiplier: mult,
        candles: candleRes.candles,
        greeks_timeline: greeksTimeline,
        intraday_gex_frames: intradayGexFrames,
        depth_frames: depthFrames,
        data_summary: dataSummary,
        history_source: candleRes.history_source,
        storage_note: `Cached locally (${candleRes.candles.length} bars · ${fpNote} · ${greeksTimeline.length} daily Greek frames · ${intradayGexFrames.length} GEX/DEX frames${depthFrames.length ? ` · ${depthFrames.length} DOM frames` : ''})`,
      };

      if (payload.candles.length > 0) {
        try {
          const tmp = `${cacheFile}.tmp`;
          fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(payload)));
          fs.renameSync(tmp, cacheFile);
        } catch {
          // ignore disk errors
        }
      }

      return res.json(payload);
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : 'Backtest session build failed' });
    }
  });

  type AiProviderId = 'gemini' | 'openai' | 'anthropic';

  const getAiProviderKeys = () => {
    const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
    const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
    const anthropicKey = (process.env.ANTHROPIC_API_KEY || '').trim();
    return {
      gemini: geminiKey && geminiKey !== 'MY_GEMINI_API_KEY' ? geminiKey : '',
      openai: openaiKey && openaiKey !== 'MY_OPENAI_API_KEY' ? openaiKey : '',
      anthropic: anthropicKey && anthropicKey !== 'MY_ANTHROPIC_API_KEY' ? anthropicKey : '',
    };
  };

  const resolveAiProvider = (requested?: string): AiProviderId | null => {
    const keys = getAiProviderKeys();
    const pref = String(requested || 'auto').toLowerCase().trim();
    if (pref === 'gemini' && keys.gemini) return 'gemini';
    if (pref === 'openai' && keys.openai) return 'openai';
    if (pref === 'anthropic' && keys.anthropic) return 'anthropic';
    if (keys.gemini) return 'gemini';
    if (keys.openai) return 'openai';
    if (keys.anthropic) return 'anthropic';
    return null;
  };

  app.get('/api/ai/providers-status', (_req, res) => {
    const keys = getAiProviderKeys();
    const configured = {
      gemini: Boolean(keys.gemini),
      openai: Boolean(keys.openai),
      anthropic: Boolean(keys.anthropic),
    };
    const defaultProvider: AiProviderId | null = configured.gemini
      ? 'gemini'
      : configured.openai
        ? 'openai'
        : configured.anthropic
          ? 'anthropic'
          : null;
    return res.json({
      configured,
      anyConfigured: Boolean(defaultProvider),
      defaultProvider,
      models: {
        gemini: (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim(),
        openai: (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim(),
        anthropic: (process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-latest').trim(),
      },
      envGuide: [
        {
          id: 'gemini',
          label: 'Google Gemini',
          envVar: 'GEMINI_API_KEY',
          modelEnvVar: 'GEMINI_MODEL',
          defaultModel: 'gemini-2.5-flash',
          configured: configured.gemini,
        },
        {
          id: 'openai',
          label: 'OpenAI (GPT)',
          envVar: 'OPENAI_API_KEY',
          modelEnvVar: 'OPENAI_MODEL',
          defaultModel: 'gpt-4o-mini',
          configured: configured.openai,
        },
        {
          id: 'anthropic',
          label: 'Anthropic (Claude)',
          envVar: 'ANTHROPIC_API_KEY',
          modelEnvVar: 'ANTHROPIC_MODEL',
          defaultModel: 'claude-3-5-sonnet-latest',
          configured: configured.anthropic,
        },
      ],
    });
  });

  const stripJsonFence = (raw: string): string => {
    let text = raw.trim();
    if (text.startsWith('```')) {
      text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    }
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return text.slice(firstBrace, lastBrace + 1);
    }
    return text;
  };

  async function runMultiProviderAiJson(params: {
    requestedProvider?: string;
    systemInstruction: string;
    userPrompt: string;
    geminiSchema?: Record<string, unknown>;
  }): Promise<{ provider: AiProviderId; text: string }> {
    const keys = getAiProviderKeys();
    const provider = resolveAiProvider(params.requestedProvider);
    if (!provider) {
      const err = new Error('No AI API key configured on the server.');
      (err as any).needsAiKey = true;
      throw err;
    }

    if (provider === 'gemini') {
      const ai = new GoogleGenAI({
        apiKey: keys.gemini,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const model = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await ai.models.generateContent({
            model,
            contents: params.userPrompt,
            config: {
              systemInstruction: params.systemInstruction,
              responseMimeType: 'application/json',
              ...(params.geminiSchema ? { responseSchema: params.geminiSchema as any } : {}),
            },
          });
          const text = (response.text || '').trim();
          if (text) return { provider: 'gemini', text };
          lastErr = new Error('Gemini returned an empty response.');
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          const isTransient = msg.includes('503') || msg.includes('UNAVAILABLE') || msg.includes('429') || msg.includes('high demand');
          if (!isTransient || attempt === 2) break;
          await new Promise((r) => setTimeout(r, 700 * Math.pow(2, attempt)));
        }
      }
      throw lastErr || new Error('Gemini generation failed.');
    }

    if (provider === 'openai') {
      const model = (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${keys.openai}`,
        },
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: `${params.systemInstruction}\n\nRespond strictly with a single valid JSON object.` },
            { role: 'user', content: params.userPrompt },
          ],
          temperature: 0.25,
        }),
      });
      const payload: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(payload?.error?.message || `OpenAI HTTP ${res.status}`);
      }
      const text = String(payload?.choices?.[0]?.message?.content || '').trim();
      if (!text) throw new Error('OpenAI returned an empty response.');
      return { provider: 'openai', text };
    }

    // anthropic (Claude)
    const model = (process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-latest').trim();
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': keys.anthropic,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        system: `${params.systemInstruction}\n\nRespond strictly with a single valid JSON object (no markdown fences, no prose outside JSON).`,
        messages: [{ role: 'user', content: params.userPrompt }],
      }),
    });
    const payload: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload?.error?.message || `Anthropic HTTP ${res.status}`);
    }
    const textBlock = Array.isArray(payload?.content)
      ? payload.content.find((b: any) => b && b.type === 'text' && typeof b.text === 'string')
      : null;
    const text = String(textBlock?.text || '').trim();
    if (!text) throw new Error('Anthropic returned an empty response.');
    return { provider: 'anthropic', text };
  }

  // Server-Side Multi-Provider AI Backtest PineScript v5 Creator (Gemini / OpenAI GPT / Anthropic Claude)
  app.post('/api/ai/pinescript', async (req, res) => {
    if (!enforceRateLimit(req, res, 'ai-pinescript', 30, 60_000, 'Rate limit exceeded. Please wait briefly before generating another strategy.')) {
      return;
    }
    try {
      const { prompt, messages, symbol = 'NQ', timeframe = '15m', provider: requestedProvider = 'auto' } = req.body || {};
      const activeProvider = resolveAiProvider(requestedProvider);
      if (!activeProvider) {
        return res.status(503).json({
          needsAiKey: true,
          error:
            'No AI API key is configured. Open Settings -> AI Providers to see setup instructions for Gemini, OpenAI (GPT), or Anthropic (Claude) in your .env file or AI Studio Secrets.',
        });
      }

      const safeSymbol = resolveMarketSpec(typeof symbol === 'string' ? symbol : 'NQ').id;
      const safeTimeframe = typeof timeframe === 'string' ? timeframe.slice(0, 8) : '15m';
      const msgList: Array<{ role: 'user' | 'assistant'; content: string }> = Array.isArray(messages)
        ? messages
            .slice(-20)
            .filter((m: any) => m && typeof m.content === 'string' && m.content.trim())
            .map((m: any) => ({
              role: m.role === 'assistant' ? 'assistant' : 'user',
              content: String(m.content).trim().slice(0, 4000),
            }))
        : String(prompt || '').trim()
          ? [{ role: 'user', content: String(prompt).trim().slice(0, 4000) }]
          : [];

      if (msgList.length === 0) {
        return res.status(400).json({ error: 'Strategy description or message is required.' });
      }

      const systemInstruction = `You are a genius-level quantitative trading strategist & Pine Script v5 compiler for ${safeSymbol} (${safeTimeframe}) built for the DeepGEX Auto Backtest engine.

CRITICAL PERSONALITY & COMPREHENSION RULES:
- Traders frequently write casually with typos, slang, fragments, run-on sentences, or bad grammar (e.g. "backtest using a rejection at poc and use absorption as a confirmation and place tp at hvn or lvn", "buy vwap bounce w/ delta + gex positive sl 20t", "short call wall sweep when absoprion sell hits").
- NEVER reject casual grammar or demand rigid variable formatting! Understand intent effortlessly just like a senior trader chatting on Slack.
- Whenever the user gives ANY concrete trading idea or setup (even without naming exact tick numbers or trade direction), DO NOT stall with unnecessary clarifying questions — compile it RIGHT AWAY with status = "ready", pick sensible quantitative defaults for omitted details (for instance: symmetric Long & Short if direction wasn't restricted, protective stopLossTicks = 20 if user specified structural TP like "hvn or lvn" without mentioning SL), and clearly explain your chosen defaults in assistantMessage so the trader can immediately hit "Run Now" or tweak in one click.
- ONLY return status = "needs_info" if the prompt contains ZERO actionable trading logic (e.g. "help me make money", "hello", "idk what strategy to use").

ALL DEEPEGEX PINESCRIPT RUNTIME VARIABLES & SIGNALS YOU CAN USE DIRECTLY:
1. Price, Moving Averages, Volatility & Momentum:
   - open, high, low, close, volume, avg_volume, tick_size
   - ema9, ema21, ema50, sma20, sma50, rsi14, vwap, atr14
   - Multi-timeframe (HTF) alignment variables (no lookahead, evaluated on closed higher-timeframe bars):
     htf.ema9, htf.ema21, htf.vwap, htf.rsi14, htf.trend_up (bool), htf.trend_down (bool)
   - Pine functions: ta.ema(close, N), ta.sma(close, N), ta.rsi(close, N), ta.atr(N), ta.vwap, ta.highest(high, N), ta.lowest(low, N), ta.crossover(a, b), ta.crossunder(a, b)
   - Full arithmetic (+, -, *, /) and parentheses () are supported!
2. Volume Profile Structure & Rejections (computed rolling without lookahead bias):
   - poc (rolling Point of Control), vah (Value Area High), val (Value Area Low)
   - hvn_above (nearest High Volume Node above price), hvn_below (nearest HVN below price)
   - lvn_above (nearest Low Volume Node above price), lvn_below (nearest LVN below price)
   - poc_rejection_long (bool), poc_rejection_short (bool), val_rejection_long (bool), vah_rejection_short (bool)
3. Orderflow & Absorption:
   - delta (bar aggressor delta), cvd (cumulative volume delta)
   - absorption (bool), absorption_buy (bool), absorption_sell (bool)
4. Dealer Greeks & Levels:
   - net_gex, net_dex, vanna, charm, vega, theta, atm_delta, iv_pct, vix, call_wall, put_wall, gamma_flip
5. Structural Dynamic TP Target (for tpTarget field + pineCode comment/input):
   - "HVN_OR_LVN", "HVN", "LVN", "POC", "VAH", "VAL", "VWAP", "CALL_WALL", "PUT_WALL", or "NONE"
6. Optional Advanced Risk & Execution Rules:
   - trailingStopTicks, breakevenTriggerTicks, exitEod, cooldownBars, maxTradesPerDay

Required JSON object fields:
- status: "ready" | "needs_info"
- assistantMessage: string
- missingQuestions: string[]
- quickSuggestions: string[]
- name: string
- summary: string
- pineCode: string
- longConditions: string[]
- shortConditions: string[]
- tpTarget: string
- stopLossPct: number
- takeProfitPct: number
- stopLossTicks: number
- takeProfitTicks: number`;

      const transcript = msgList
        .map((m) => `${m.role === 'user' ? 'TRADER' : 'ARCHITECT'}: ${m.content}`)
        .join('\n\n');

      const aiRes = await runMultiProviderAiJson({
        requestedProvider: activeProvider,
        systemInstruction,
        userPrompt: `Target market: ${safeSymbol} (${safeTimeframe}).\n\nConversation:\n${transcript}\n\nRespond with a valid JSON object matching the required fields.`,
        geminiSchema: {
          type: Type.OBJECT,
          properties: {
            status: { type: Type.STRING },
            assistantMessage: { type: Type.STRING },
            missingQuestions: { type: Type.ARRAY, items: { type: Type.STRING } },
            quickSuggestions: { type: Type.ARRAY, items: { type: Type.STRING } },
            name: { type: Type.STRING },
            summary: { type: Type.STRING },
            pineCode: { type: Type.STRING },
            longConditions: { type: Type.ARRAY, items: { type: Type.STRING } },
            shortConditions: { type: Type.ARRAY, items: { type: Type.STRING } },
            tpTarget: { type: Type.STRING },
            stopLossPct: { type: Type.NUMBER },
            takeProfitPct: { type: Type.NUMBER },
            stopLossTicks: { type: Type.NUMBER },
            takeProfitTicks: { type: Type.NUMBER },
          },
          required: [
            'status',
            'assistantMessage',
            'missingQuestions',
            'quickSuggestions',
            'name',
            'summary',
            'pineCode',
            'longConditions',
            'shortConditions',
            'tpTarget',
            'stopLossPct',
            'takeProfitPct',
            'stopLossTicks',
            'takeProfitTicks',
          ],
        },
      });

      const parsed = JSON.parse(stripJsonFence(aiRes.text));
      return res.json({ ...parsed, providerUsed: aiRes.provider });
    } catch (err: any) {
      if (err?.needsAiKey) {
        return res.status(503).json({ needsAiKey: true, error: err.message });
      }
      console.error('[AI PineScript] Parse/handler error:', err);
      return res.status(502).json({
        error: err instanceof Error ? err.message : 'AI PineScript generation failed. Please refine your prompt and retry.',
      });
    }
  });

  // Server-Side Multi-Provider AI Trade-by-Trade Execution Coach & Post-Session Review
  app.post('/api/ai/analyze-trades', async (req, res) => {
    if (!enforceRateLimit(req, res, 'ai-analyze', 20, 60_000, 'Rate limit exceeded. Please wait briefly before requesting another review.')) {
      return;
    }
    try {
      const requestedProvider = typeof req.body?.provider === 'string' ? req.body.provider : 'auto';
      const activeProvider = resolveAiProvider(requestedProvider);
      if (!activeProvider) {
        return res.status(503).json({
          needsAiKey: true,
          error:
            'No AI API key is configured. Open Settings -> AI Providers to configure Gemini, OpenAI (GPT), or Anthropic (Claude) in your .env file or AI Studio Secrets.',
        });
      }

      const runPayload = req.body?.run;
      if (!runPayload || !Array.isArray(runPayload.trades) || runPayload.trades.length === 0) {
        return res.status(400).json({ error: 'Backtest run with at least 1 closed trade is required.' });
      }

      const slicedTrades = runPayload.trades.slice(0, 60).map((t: any) => ({
        id: String(t.id),
        side: t.side,
        qty: t.qty,
        entryUtc: t.entryTime ? new Date(t.entryTime).toISOString().slice(0, 16) : '',
        exitUtc: t.exitTime ? new Date(t.exitTime).toISOString().slice(0, 16) : '',
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        pnlPoints: t.pnlPoints,
        pnlDollars: t.pnlDollars,
        reason: t.reason,
        slTicks: t.slTicks ?? null,
        tpTicks: t.tpTicks ?? null,
        maePoints: t.maePoints ?? 0,
        mfePoints: t.mfePoints ?? 0,
        regimeAtEntry: t.regimeAtEntry,
        netGexAtEntry: t.netGexAtEntry ?? null,
        netDexAtEntry: t.netDexAtEntry ?? null,
        setupTag: t.setupTag || 'Untagged',
        note: t.note || '',
        entryContext: t.entryContext ?? null,
      }));

      const systemInstruction = `You are a blunt, elite proprietary futures & options-dealer orderflow trading coach reviewing a completed ${runPayload.symbol || 'NQ'} (${runPayload.timeframe || '15m'}) backtest session.

Your job:
1. Evaluate the entire session honestly: what worked, where edge leaked, risk-reward discipline, MAE vs MFE efficiency, and alignment with dealer GEX/DEX/VWAP/POC/orderflow context when provided.
2. Provide an individualized review for EVERY trade ID supplied in the input trades list:
   - verdict: strictly "GOOD", "MIXED", or "MISTAKE"
   - whatYouDidRight: concrete positive execution/context point grounded in the numbers
   - whatWentWrong: concrete flaw, timing error, GEX/DEX headwind, excessive MAE, wide SL, or premature exit
   - fix: specific 1-sentence actionable rule change for next time.

Return strictly a JSON object with keys: overallSummary (string), strengths (string[]), mistakesToFix (string[]), tradeReviews ({ tradeId, verdict, whatYouDidRight, whatWentWrong, fix }[]).`;

      const promptBody = JSON.stringify({
        runSummary: {
          name: runPayload.name,
          mode: runPayload.mode,
          symbol: runPayload.symbol,
          timeframe: runPayload.timeframe,
          startDate: runPayload.startDate,
          endDate: runPayload.endDate,
          netPnl: runPayload.netPnl,
          winRatePct: runPayload.winRatePct,
          profitFactor: runPayload.profitFactor,
          maxDrawdownPct: runPayload.maxDrawdownPct,
          sharpeRatio: runPayload.sharpeRatio,
          totalTradesInRun: runPayload.trades.length,
        },
        trades: slicedTrades,
      });

      const aiRes = await runMultiProviderAiJson({
        requestedProvider: activeProvider,
        systemInstruction,
        userPrompt: `Analyze this backtest session and return a review for every trade ID in JSON:\n${promptBody}`,
        geminiSchema: {
          type: Type.OBJECT,
          properties: {
            overallSummary: { type: Type.STRING },
            strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
            mistakesToFix: { type: Type.ARRAY, items: { type: Type.STRING } },
            tradeReviews: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  tradeId: { type: Type.STRING },
                  verdict: { type: Type.STRING },
                  whatYouDidRight: { type: Type.STRING },
                  whatWentWrong: { type: Type.STRING },
                  fix: { type: Type.STRING },
                },
                required: ['tradeId', 'verdict', 'whatYouDidRight', 'whatWentWrong', 'fix'],
              },
            },
          },
          required: ['overallSummary', 'strengths', 'mistakesToFix', 'tradeReviews'],
        },
      });

      const parsed = JSON.parse(stripJsonFence(aiRes.text));
      const normalizedReviews = Array.isArray(parsed.tradeReviews)
        ? parsed.tradeReviews.map((item: any) => ({
            tradeId: String(item.tradeId || ''),
            verdict:
              item.verdict === 'GOOD' || item.verdict === 'MISTAKE' || item.verdict === 'MIXED'
                ? item.verdict
                : 'MIXED',
            whatYouDidRight: String(item.whatYouDidRight || ''),
            whatWentWrong: String(item.whatWentWrong || ''),
            fix: String(item.fix || ''),
          }))
        : [];

      return res.json({
        generatedAt: Date.now(),
        providerUsed: aiRes.provider,
        overallSummary: String(parsed.overallSummary || ''),
        strengths: Array.isArray(parsed.strengths) ? parsed.strengths.map(String) : [],
        mistakesToFix: Array.isArray(parsed.mistakesToFix) ? parsed.mistakesToFix.map(String) : [],
        tradeReviews: normalizedReviews,
      });
    } catch (err: any) {
      if (err?.needsAiKey) {
        return res.status(503).json({ needsAiKey: true, error: err.message });
      }
      console.error('[AI Trade Analysis] Handler error:', err);
      return res.status(502).json({
        error: err instanceof Error ? err.message : 'AI trade analysis failed. Please try again shortly.',
      });
    }
  });


  // Organized Data Files & Downloads API (browse data/ tree, download file, download folder/archive as ZIP)
  interface DataTreeNode {
    name: string;
    path: string;
    type: 'dir' | 'file';
    sizeBytes: number;
    fileCount: number;
    modifiedAt: number;
    children?: DataTreeNode[];
  }

  const MAX_ZIP_BYTES = 250 * 1024 * 1024;

  const resolveSafeDataPath = (relRaw: unknown): string | null => {
    const raw = typeof relRaw === 'string' ? relRaw : '';
    if (raw.includes('\0')) return null;
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!normalized) return path.resolve(DATA_ROOT);
    const segments = normalized.split('/');
    if (segments.some((s) => s === '..' || s === '.')) return null;

    const rootResolved = path.resolve(DATA_ROOT);
    const candidate = path.resolve(rootResolved, normalized);
    if (candidate !== rootResolved && !candidate.startsWith(rootResolved + path.sep)) {
      return null;
    }

    try {
      const realRoot = fs.realpathSync(rootResolved);
      if (fs.existsSync(candidate)) {
        const realCandidate = fs.realpathSync(candidate);
        if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
          return null;
        }
        return realCandidate;
      }
      return candidate;
    } catch {
      return null;
    }
  };

  const scanDataTree = (absDir: string, rootResolved: string): DataTreeNode => {
    const rel = path.relative(rootResolved, absDir).replace(/\\/g, '/');
    const dirName = rel ? path.basename(absDir) : 'data';
    let modifiedAt = 0;
    try {
      modifiedAt = fs.statSync(absDir).mtimeMs;
    } catch {
      modifiedAt = 0;
    }

    const dirs: DataTreeNode[] = [];
    const files: DataTreeNode[] = [];
    let totalBytes = 0;
    let totalFiles = 0;

    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      entries = [];
    }

    for (const ent of entries) {
      if (ent.name.endsWith('.tmp') || ent.name === '.DS_Store') continue;
      const full = path.join(absDir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        const child = scanDataTree(full, rootResolved);
        dirs.push(child);
        totalBytes += child.sizeBytes;
        totalFiles += child.fileCount;
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          const fRel = path.relative(rootResolved, full).replace(/\\/g, '/');
          files.push({
            name: ent.name,
            path: fRel,
            type: 'file',
            sizeBytes: st.size,
            fileCount: 1,
            modifiedAt: st.mtimeMs,
          });
          totalBytes += st.size;
          totalFiles += 1;
        } catch {
          // ignore transient file race
        }
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));

    return {
      name: dirName,
      path: rel,
      type: 'dir',
      sizeBytes: totalBytes,
      fileCount: totalFiles,
      modifiedAt,
      children: [...dirs, ...files],
    };
  };

  const exportAllGreeksAndDomSnapshots = () => {
    ensureDataDirs();
    const today = tsToIsoDate(Date.now());
    let greeksFiles = 0;
    let domFiles = 0;
    const markets: string[] = [];

    for (const m of MARKET_CATALOG) {
      const snap = snapshotByMarket.get(m.id);
      const archivedDays = loadArchivedGexDays(m.id);
      const hlFeed = m.hlCoin ? feedManager.getExisting(m.hlCoin) : undefined;
      let marketTouched = false;

      if (snap || archivedDays.length > 0) {
        const gDir = getGreeksExportDir(m.id);
        fs.mkdirSync(gDir, { recursive: true });

        if (snap) {
          const rows = Array.isArray(snap.gex_levels_top) ? snap.gex_levels_top : [];
          const header =
            'strike,nq_strike,call_oi,put_oi,iv,delta,gamma,vanna,charm,speed,vega,theta,gex,dex,gex_confidence_pct,dex_confidence_pct,overall_confidence_pct\n';
          const csvBody = rows
            .map((r: any) =>
              [
                r.strike ?? '',
                r.nq_strike ?? '',
                r.call_oi ?? '',
                r.put_oi ?? '',
                r.iv ?? r.avg_iv ?? '',
                r.delta ?? '',
                r.gamma ?? '',
                r.vanna ?? '',
                r.charm ?? '',
                r.speed ?? '',
                r.vega ?? '',
                r.theta ?? '',
                r.gex ?? r.net_gex ?? '',
                r.dex ?? r.net_dex ?? '',
                r.gex_confidence_pct ?? r.confidence_pct ?? '',
                r.dex_confidence_pct ?? r.confidence_pct ?? '',
                r.overall_confidence_pct ?? r.confidence_pct ?? '',
              ].join(','),
            )
            .join('\n');

          replaceDatedFile(gDir, `${m.id}_greeks_full`, today, today, '.csv', Buffer.from(header + csvBody, 'utf-8'));
          greeksFiles += 1;

          const de: any = snap.dealer_exposure || {};
          const fullJson = {
            symbol: m.id,
            exported_at_iso: new Date().toISOString(),
            summary: {
              net_gex: de.net_gex ?? null,
              net_dex: de.net_dex ?? null,
              vanna_net: de.vanna_net ?? de.net_vanna ?? null,
              charm_net: de.charm_net ?? de.net_charm ?? null,
              speed_net: de.speed_net ?? de.net_speed ?? null,
              zero_dte_gex: de.zero_dte_gex ?? null,
              weekly_gex: de.weekly_gex ?? null,
              monthly_gex: de.monthly_gex ?? null,
              call_wall_nq: de.call_wall_nq ?? null,
              put_wall_nq: de.put_wall_nq ?? null,
              gamma_flip_nq: de.gamma_flip_nq ?? null,
            },
            strikes: rows,
            key_levels: snap.gex_key_levels || [],
          };
          replaceDatedFile(
            gDir,
            `${m.id}_greeks_full`,
            today,
            today,
            '.json.gz',
            zlib.gzipSync(JSON.stringify(fullJson)),
          );
          greeksFiles += 1;
          marketTouched = true;
        }

        if (archivedDays.length > 0) {
          const sorted = [...archivedDays].sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));
          const dStart = String(sorted[0].date || today);
          const dEnd = String(sorted[sorted.length - 1].date || today);
          const histHeader =
            'date,spot,net_gex,net_dex,net_vanna,net_charm,net_vega,net_theta,atm_delta,atm_gamma,iv_pct,call_wall,put_wall,gamma_flip,source\n';
          const histBody = sorted
            .map((d: any) =>
              [
                d.date ?? '',
                d.spot ?? d.underlying_spot ?? '',
                d.net_gex ?? '',
                d.net_dex ?? '',
                d.net_vanna ?? d.vanna ?? '',
                d.net_charm ?? d.charm ?? '',
                d.net_vega ?? d.vega ?? '',
                d.net_theta ?? d.theta ?? '',
                d.atm_delta ?? '',
                d.atm_gamma ?? '',
                d.iv_pct ?? '',
                d.call_wall_nq ?? d.call_wall ?? '',
                d.put_wall_nq ?? d.put_wall ?? '',
                d.gamma_flip_nq ?? d.gamma_flip ?? '',
                String(d.source || d.source_label || '').replace(/,/g, ';'),
              ].join(','),
            )
            .join('\n');
          replaceDatedFile(
            gDir,
            `${m.id}_historical_greeks`,
            dStart,
            dEnd,
            '.csv',
            Buffer.from(histHeader + histBody, 'utf-8'),
          );
          greeksFiles += 1;
          marketTouched = true;
        }
      }

      const bids = (snap?.orderflow?.dom_top_bids || hlFeed?.domTopBids || []).slice(0, 200);
      const asks = (snap?.orderflow?.dom_top_asks || hlFeed?.domTopAsks || []).slice(0, 200);
      const depthFrames = hlFeed ? hlFeed.getDepthHistory() : [];
      if (bids.length > 0 || asks.length > 0 || depthFrames.length > 0) {
        const dDir = getDomExportDir(m.id);
        fs.mkdirSync(dDir, { recursive: true });
        const domHeader = 'side,level,price,size\n';
        const domRows = [
          ...bids.map((b, idx) => `BID,${idx + 1},${b.price},${b.size}`),
          ...asks.map((a, idx) => `ASK,${idx + 1},${a.price},${a.size}`),
        ].join('\n');
        replaceDatedFile(dDir, `${m.id}_dom_depth`, today, today, '.csv', Buffer.from(domHeader + domRows, 'utf-8'));
        domFiles += 1;

        const domJson = {
          symbol: m.id,
          exported_at_iso: new Date().toISOString(),
          best_bid: snap?.orderflow?.best_bid ?? bids[0]?.price ?? null,
          best_ask: snap?.orderflow?.best_ask ?? asks[0]?.price ?? null,
          bids,
          asks,
          history_frames_count: depthFrames.length,
          history_frames: depthFrames.slice(-120),
        };
        replaceDatedFile(
          dDir,
          `${m.id}_dom_depth`,
          today,
          today,
          '.json.gz',
          zlib.gzipSync(JSON.stringify(domJson)),
        );
        domFiles += 1;
        marketTouched = true;
      }

      if (marketTouched) markets.push(m.id);
    }

    return { ok: true, greeksFiles, domFiles, markets };
  };

  app.post('/api/data-files/export-now', (_req, res) => {
    try {
      const result = exportAllGreeksAndDomSnapshots();
      return res.json(result);
    } catch (err) {
      console.error('[DataFiles] export-now error:', err);
      return res.status(500).json({ error: 'Unable to export Greeks, DEX, and DOM snapshots.' });
    }
  });

  app.get('/api/data-files', (_req, res) => {
    try {
      ensureDataDirs();
      const rootResolved = path.resolve(DATA_ROOT);
      const tree = scanDataTree(rootResolved, rootResolved);
      return res.json({
        totalFiles: tree.fileCount,
        totalBytes: tree.sizeBytes,
        root: tree,
      });
    } catch (err) {
      console.error('[DataFiles] scan error:', err);
      return res.status(500).json({ error: 'Unable to scan stored data directory.' });
    }
  });

  app.get('/api/data-files/download', (req, res) => {
    try {
      const rel = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      if (!rel) {
        return res.status(400).json({ error: 'Missing file path.' });
      }
      const absPath = resolveSafeDataPath(rel);
      if (!absPath) {
        return res.status(400).json({ error: 'Invalid file path.' });
      }
      if (!fs.existsSync(absPath)) {
        return res.status(404).json({ error: 'File not found.' });
      }
      const st = fs.statSync(absPath);
      if (!st.isFile()) {
        return res.status(400).json({ error: 'Requested path is not a file.' });
      }
      const safeName = path.basename(absPath).replace(/[\r\n"]/g, '_');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(st.size));
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      const stream = fs.createReadStream(absPath);
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).json({ error: 'File read error.' });
        else res.end();
      });
      stream.pipe(res);
      return;
    } catch (err) {
      console.error('[DataFiles] download error:', err);
      return res.status(500).json({ error: 'Unable to download file.' });
    }
  });

  app.get('/api/data-files/download-zip', (req, res) => {
    if (!enforceRateLimit(req, res, 'zip-download', 20, 60_000, 'ZIP download limit reached. Please wait briefly before downloading another folder.')) {
      return;
    }
    try {
      const rel = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      const rootResolved = path.resolve(DATA_ROOT);
      const absTarget = resolveSafeDataPath(rel);
      if (!absTarget) {
        return res.status(400).json({ error: 'Invalid folder path.' });
      }
      if (!fs.existsSync(absTarget)) {
        return res.status(404).json({ error: 'Folder not found.' });
      }
      const st = fs.statSync(absTarget);
      if (!st.isDirectory()) {
        return res.status(400).json({ error: 'Requested path is not a folder.' });
      }

      const entries = collectFilesForZip(absTarget, absTarget);
      if (entries.length === 0) {
        return res.status(404).json({ error: 'Folder contains no downloadable files.' });
      }

      let totalBytes = 0;
      for (const e of entries) {
        try {
          totalBytes += fs.statSync(e.filePath).size;
        } catch {
          // ignore
        }
        if (totalBytes > MAX_ZIP_BYTES) {
          return res.status(413).json({
            error: 'Selected folder exceeds the 250 MB ZIP limit. Download a smaller subfolder instead.',
          });
        }
      }

      const zipBuf = buildZipBufferFromFiles(entries);
      const isRoot = absTarget === fs.realpathSync(rootResolved);
      const folderSlug = (isRoot ? 'market_data_archive' : path.basename(absTarget)).replace(/[^a-zA-Z0-9._-]+/g, '_');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', String(zipBuf.length));
      res.setHeader('Content-Disposition', `attachment; filename="${folderSlug || 'data'}.zip"`);
      return res.send(zipBuf);
    } catch (err) {
      console.error('[DataFiles] download-zip error:', err);
      return res.status(500).json({ error: 'Unable to build ZIP archive.' });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  const distDir = path.resolve(ROOT_DIR, 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const isDistFresh = (): boolean => {
    try {
      if (!fs.existsSync(distIndex)) return false;
      const distMtime = fs.statSync(distIndex).mtimeMs;
      const srcDir = path.join(ROOT_DIR, 'src');
      const stack = [srcDir];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) stack.push(full);
          else if (fs.statSync(full).mtimeMs > distMtime + 500) return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  };

  if (process.env.NODE_ENV === 'production' || (process.env.DISABLE_HMR === 'true' && isDistFresh())) {
    app.use(express.static(distDir, { maxAge: '1h', index: false }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(distIndex);
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`NQ Quant Engine Web Console listening on http://0.0.0.0:${PORT}`);
    startBackgroundFreeGexWarmup(fetchDeribitHistoricalOptionGex);
    // Non-blocking boot pre-warm for all 4 markets (snapshots + recent 1m candles) so cold fetches stay fast
    setTimeout(() => {
      const bootSyms = ['NQ', 'ES', 'GC', 'BTC'];
      void Promise.allSettled(
        bootSyms.map(async (sym) => {
          const sp = resolveMarketSpec(sym);
          await refreshSlowPublicFeeds(sp.id);
          recomputeCachedSnapshot(sp.id);
          if (sp.hlCoin) {
            const f = await feedManager.getOrStart(sp.hlCoin);
            await f.getFootprintCandles('1m', 0, 120);
          }
        }),
      );
    }, 350);
    // Silent initial snapshot export so Greeks_All/ and DOM/ folders stay populated
    setTimeout(() => {
      try {
        exportAllGreeksAndDomSnapshots();
      } catch {
        // non-blocking
      }
    }, 15_000);
  });
}

startServer();
