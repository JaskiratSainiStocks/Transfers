import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { computeBsmGreeks, type GexZoneFrame } from '../src/lib/quantMath.ts';
import {
  ensureDataDirs,
  getGexAlpacaUnderlyingDir,
  getGexMarketDir,
  listFilesRecursive,
} from './dataPaths.ts';

const ALPACA_DATA_BASE = 'https://data.alpaca.markets';
const ALPACA_TRADING_BASE =
  process.env.ALPACA_TRADING_BASE || 'https://paper-api.alpaca.markets';

const MIN_ALPACA_DATE = '2024-02-01';
const SAFE_SYM_RE = /^[A-Z0-9]{1,8}$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OCC_RE = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;

interface AlpacaParsedContract {
  symbol: string;
  root: string;
  expiryIso: string;
  expiryMs: number;
  isCall: boolean;
  strike: number;
}

interface AlpacaBarPoint {
  t: number; // ms UTC
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

const memDayCache = new Map<string, GexZoneFrame[]>();
const inFlightDayFetch = new Map<string, Promise<GexZoneFrame[]>>();

function ensureDir() {
  ensureDataDirs();
}

export function isAlpacaConfigured(): boolean {
  const key = (process.env.ALPACA_API_KEY || '').trim();
  const secret = (process.env.ALPACA_API_SECRET || '').trim();
  return key.length >= 6 && secret.length >= 6;
}

export function getAlpacaFeedMode(): string {
  const raw = (process.env.ALPACA_OPTIONS_FEED || 'indicative').trim().toLowerCase();
  return raw === 'opra' ? 'opra' : 'indicative';
}

function getAlpacaHeaders(): Record<string, string> {
  return {
    'APCA-API-KEY-ID': (process.env.ALPACA_API_KEY || '').trim(),
    'APCA-API-SECRET-KEY': (process.env.ALPACA_API_SECRET || '').trim(),
    Accept: 'application/json',
  };
}

export function getAlpacaUnderlyingsForMarket(sym: string): Array<{
  underlying: string;
  fallbackRatio: number;
  divYield: number;
}> {
  const s = sym.toUpperCase();
  if (s === 'NQ') {
    return [
      { underlying: 'QQQ', fallbackRatio: 40.9, divYield: 0.006 },
      { underlying: 'NDX', fallbackRatio: 1.005, divYield: 0.006 },
    ];
  }
  if (s === 'ES') {
    return [
      { underlying: 'SPY', fallbackRatio: 10.05, divYield: 0.013 },
      { underlying: 'SPX', fallbackRatio: 1.005, divYield: 0.013 },
    ];
  }
  if (s === 'GC') {
    return [{ underlying: 'GLD', fallbackRatio: 10.82, divYield: 0.0 }];
  }
  return [];
}

function parseOccSymbol(occ: string): AlpacaParsedContract | null {
  const m = OCC_RE.exec(String(occ || '').toUpperCase().trim());
  if (!m) return null;
  const yy = Number(m[2]);
  const mm = m[3];
  const dd = m[4];
  const expiryIso = `20${String(yy).padStart(2, '0')}-${mm}-${dd}`;
  const expiryMs = Date.parse(`${expiryIso}T21:00:00Z`);
  const strike = Number(m[6]) / 1000;
  if (!Number.isFinite(expiryMs) || !Number.isFinite(strike) || strike <= 0) return null;
  return {
    symbol: occ,
    root: m[1],
    expiryIso,
    expiryMs,
    isCall: m[5] === 'C',
    strike,
  };
}

function dayCachePath(sym: string, underlying: string, dateStr: string): string {
  const safeU = underlying.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const safeD = dateStr.replace(/[^0-9-]/g, '');
  return path.join(getGexAlpacaUnderlyingDir(sym, underlying), `${safeU}_5m_alpaca_${safeD}.json.gz`);
}

function readCachedDay(sym: string, underlying: string, dateStr: string): GexZoneFrame[] | null {
  const key = `${sym.toUpperCase()}|${underlying.toUpperCase()}|${dateStr}`;
  if (memDayCache.has(key)) return memDayCache.get(key)!;
  const fp = dayCachePath(sym, underlying, dateStr);
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(fp)).toString('utf-8'));
    if (Array.isArray(parsed)) {
      memDayCache.set(key, parsed);
      return parsed;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeCachedDay(sym: string, underlying: string, dateStr: string, frames: GexZoneFrame[]) {
  ensureDir();
  const key = `${sym.toUpperCase()}|${underlying.toUpperCase()}|${dateStr}`;
  memDayCache.set(key, frames);
  try {
    const fp = dayCachePath(sym, underlying, dateStr);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(frames)));
    fs.renameSync(tmp, fp);
  } catch {
    // ignore disk errors
  }
}

export function loadCachedAlpacaFrames(
  sym: string,
  fromMs?: number,
  toMs?: number,
): GexZoneFrame[] {
  ensureDir();
  const out: GexZoneFrame[] = [];
  const marketDir = getGexMarketDir(sym);
  const files = listFilesRecursive(marketDir).filter((full) => /_5m_alpaca_\d{4}-\d{2}-\d{2}\.json\.gz$/.test(full));
  files.sort();
  for (const full of files) {
    const base = path.basename(full);
    const m = /^([A-Z0-9]+)_5m_alpaca_(\d{4}-\d{2}-\d{2})\.json\.gz$/.exec(base);
    if (!m) continue;
    const underlying = m[1];
    const dateStr = m[2];
    const dayStart = Date.parse(`${dateStr}T00:00:00Z`);
    const dayEnd = dayStart + 2 * 86_400_000;
    if (fromMs !== undefined && dayEnd < fromMs) continue;
    if (toMs !== undefined && dayStart > toMs) continue;
    const cached = readCachedDay(sym, underlying, dateStr);
    if (!cached) continue;
    for (const f of cached) {
      if (fromMs !== undefined && f.t < fromMs) continue;
      if (toMs !== undefined && f.t > toMs) continue;
      out.push(f);
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

const hostCooldownUntil = new Map<string, number>();

async function fetchJsonWithTimeout(url: string, headers: Record<string, string>, timeoutMs = 12_000): Promise<any | null> {
  let host = '';
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    host = '';
  }
  if (host && (hostCooldownUntil.get(host) ?? 0) > Date.now()) {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after') || 0);
      const waitMs = ra > 0 ? Math.min(120_000, Math.max(5_000, ra * 1000)) : 20_000;
      if (host) hostCooldownUntil.set(host, Date.now() + waitMs);
      return null;
    }
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYahoo5mMapForDay(yahooSym: string, dateStr: string): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  const dayStart = Math.floor(Date.parse(`${dateStr}T00:00:00Z`) / 1000);
  const dayEnd = dayStart + 2 * 86_400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?period1=${dayStart}&period2=${dayEnd}&interval=5m&includePrePost=false`;
  const json = await fetchJsonWithTimeout(url, { 'User-Agent': 'Mozilla/5.0' }, 8_000);
  const result = json?.chart?.result?.[0];
  const tsList: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
  const closes: (number | null)[] = result?.indicators?.quote?.[0]?.close || [];
  for (let i = 0; i < tsList.length; i++) {
    const tMs = Math.floor(Number(tsList[i]) / 300) * 300_000;
    const c = Number(closes[i]);
    if (tMs > 0 && Number.isFinite(c) && c > 0) {
      map.set(tMs, c);
    }
  }
  return map;
}

async function fetchAlpacaContractsForDay(
  underlying: string,
  dateStr: string,
  spotPrice: number,
): Promise<Array<AlpacaParsedContract & { openInterest: number }>> {
  if (!SAFE_SYM_RE.test(underlying) || !SAFE_DATE_RE.test(dateStr)) return [];
  const minExp = dateStr;
  const maxExpDate = new Date(Date.parse(`${dateStr}T00:00:00Z`) + 14 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const minStrike = spotPrice > 0 ? Math.max(1, Math.floor(spotPrice * 0.92)) : 0;
  const maxStrike = spotPrice > 0 ? Math.ceil(spotPrice * 1.08) : 0;
  const statusParam = dateStr >= new Date().toISOString().slice(0, 10) ? 'active' : 'inactive';

  const qs = new URLSearchParams({
    underlying_symbols: underlying,
    expiration_date_gte: minExp,
    expiration_date_lte: maxExpDate,
    limit: '100',
    status: statusParam,
  });
  if (minStrike > 0 && maxStrike > minStrike) {
    qs.set('strike_price_gte', String(minStrike));
    qs.set('strike_price_lte', String(maxStrike));
  }

  const url = `${ALPACA_TRADING_BASE}/v2/options/contracts?${qs.toString()}`;
  const json = await fetchJsonWithTimeout(url, getAlpacaHeaders(), 12_000);
  const rawList: any[] = Array.isArray(json?.option_contracts) ? json.option_contracts : [];
  const out: Array<AlpacaParsedContract & { openInterest: number }> = [];
  for (const item of rawList) {
    const parsed = parseOccSymbol(item?.symbol);
    if (!parsed) continue;
    const oi = Number(item?.open_interest || 0);
    out.push({
      ...parsed,
      openInterest: Number.isFinite(oi) && oi > 0 ? oi : 0,
    });
  }
  return out.slice(0, 80);
}

/**
 * Fetches 5-minute intraday option bars from Alpaca Basic API (Feb 2024 -> today),
 * derives BSM Delta & Gamma at every 5m timestamp, and stores compressed frames on disk.
 * Never throws or leaks API keys.
 */
export async function fetchAlpaca5mGexFramesForDay(
  sym: 'NQ' | 'ES' | 'GC',
  dateStr: string,
  opts?: { underlyingOverride?: string; rf1m?: number },
): Promise<GexZoneFrame[]> {
  if (!isAlpacaConfigured() || !SAFE_DATE_RE.test(dateStr) || dateStr < MIN_ALPACA_DATE) {
    return [];
  }
  const configs = getAlpacaUnderlyingsForMarket(sym);
  const override = opts?.underlyingOverride?.toUpperCase();
  const cfg = override
    ? configs.find((c) => c.underlying === override) || configs[0]
    : configs[0];
  if (!cfg) return [];

  const cached = readCachedDay(sym, cfg.underlying, dateStr);
  if (cached && (dateStr < new Date().toISOString().slice(0, 10) || cached.length > 0)) {
    return cached;
  }

  const lockKey = `${sym}|${cfg.underlying}|${dateStr}`;
  const existingLock = inFlightDayFetch.get(lockKey);
  if (existingLock) return existingLock;

  const task = (async (): Promise<GexZoneFrame[]> => {
    try {
      const yahooFut = sym === 'NQ' ? 'NQ=F' : sym === 'ES' ? 'ES=F' : 'GC=F';
      const [etf5m, fut5m] = await Promise.all([
        fetchYahoo5mMapForDay(cfg.underlying === 'SPX' ? '^GSPC' : cfg.underlying === 'NDX' ? '^NDX' : cfg.underlying, dateStr),
        fetchYahoo5mMapForDay(yahooFut, dateStr),
      ]);
      const spotSamples = [...etf5m.values()].filter((v) => v > 0);
      const refSpot = spotSamples.length > 0 ? spotSamples[Math.floor(spotSamples.length / 2)] : 0;
      if (refSpot <= 0) return [];

      const contracts = await fetchAlpacaContractsForDay(cfg.underlying, dateStr, refSpot);
      if (contracts.length === 0) return [];

      const contractBySym = new Map(contracts.map((c) => [c.symbol, c]));
      const symbolsList = contracts.map((c) => c.symbol).slice(0, 80);
      const qs = new URLSearchParams({
        symbols: symbolsList.join(','),
        timeframe: '5Min',
        start: `${dateStr}T13:30:00Z`,
        end: `${dateStr}T21:15:00Z`,
        limit: '10000',
        feed: getAlpacaFeedMode(),
      });
      const barsUrl = `${ALPACA_DATA_BASE}/v1beta1/options/bars?${qs.toString()}`;
      const json = await fetchJsonWithTimeout(barsUrl, getAlpacaHeaders(), 16_000);
      const barMap: Record<string, AlpacaBarPoint[]> = json?.bars && typeof json.bars === 'object' ? json.bars : {};

      const rf = opts?.rf1m ?? 0.043;
      const byBucket = new Map<
        number,
        {
          etfSpot: number;
          futSpot: number;
          strikes: Map<number, { g: number; d: number }>;
        }
      >();

      for (const [occSym, bars] of Object.entries(barMap)) {
        const meta = contractBySym.get(occSym);
        if (!meta || !Array.isArray(bars)) continue;
        for (const raw of bars as any[]) {
          const tMs = Math.floor(Date.parse(String(raw?.t || '')) / 300_000) * 300_000;
          const optClose = Number(raw?.c || 0);
          const barVol = Number(raw?.v || 0);
          if (!Number.isFinite(tMs) || tMs <= 0 || optClose <= 0) continue;

          const etfSpot = etf5m.get(tMs) || refSpot;
          const futSpot = fut5m.get(tMs) || etfSpot * cfg.fallbackRatio;
          if (etfSpot <= 0) continue;

          // Approximate DTE in years down to minutes for 0DTE responsiveness
          const tau = Math.max((meta.expiryMs - tMs) / (365 * 86_400_000), 1 / (365 * 24));
          // Use conservative IV proxy scaled from intrinsic/time value
          const intrinsic = meta.isCall ? Math.max(0, etfSpot - meta.strike) : Math.max(0, meta.strike - etfSpot);
          const timeVal = Math.max(0.01, optClose - intrinsic);
          const estIv = Math.min(1.8, Math.max(0.08, (timeVal / (etfSpot * Math.sqrt(tau) * 0.4))));
          const bsm = computeBsmGreeks(etfSpot, meta.strike, tau, estIv, meta.isCall, rf, cfg.divYield);

          // Prefer contract OI when supplied; otherwise weight by real 5m bar volume (honest activity-weighted Greeks)
          const weight = meta.openInterest > 0 ? meta.openInterest : Math.max(barVol, 1);
          const sign = meta.isCall ? 1 : -1;
          const gex = sign * weight * 100 * bsm.gamma * etfSpot * etfSpot * 0.01;
          const dex = weight * 100 * bsm.delta * etfSpot;

          let bucket = byBucket.get(tMs);
          if (!bucket) {
            bucket = { etfSpot, futSpot, strikes: new Map() };
            byBucket.set(tMs, bucket);
          }
          const prev = bucket.strikes.get(meta.strike) ?? { g: 0, d: 0 };
          prev.g += gex;
          prev.d += dex;
          bucket.strikes.set(meta.strike, prev);
        }
      }

      const frames: GexZoneFrame[] = [];
      for (const [tMs, b] of [...byBucket.entries()].sort((a, b2) => a[0] - b2[0])) {
        const ratio = b.etfSpot > 0 ? b.futSpot / b.etfSpot : cfg.fallbackRatio;
        let netGex = 0;
        let netDex = 0;
        let maxG = -Infinity;
        let minG = Infinity;
        let maxD = -Infinity;
        let minD = Infinity;
        let cw: number | null = null;
        let pw: number | null = null;
        let dcw: number | null = null;
        let dpw: number | null = null;
        const strikeRows: Array<{ s: number; g: number; d: number }> = [];

        for (const [k, v] of b.strikes.entries()) {
          netGex += v.g;
          netDex += v.d;
          const scaledK = Number((k * ratio).toFixed(2));
          if (v.g > maxG) {
            maxG = v.g;
            cw = scaledK;
          }
          if (v.g < minG) {
            minG = v.g;
            pw = scaledK;
          }
          if (v.d > maxD) {
            maxD = v.d;
            dcw = scaledK;
          }
          if (v.d < minD) {
            minD = v.d;
            dpw = scaledK;
          }
          strikeRows.push({ s: scaledK, g: Number(v.g.toFixed(2)), d: Number(v.d.toFixed(2)) });
        }

        if (strikeRows.length === 0) continue;
        strikeRows.sort((a, b2) => Math.abs(b2.g) - Math.abs(a.g));
        const topStrikes = strikeRows.slice(0, 32).sort((a, b2) => a.s - b2.s);

        // Locate closest zero-gamma crossing
        let gammaFlip: number | null = null;
        let bestDist = Infinity;
        const spotScaled = Number(b.futSpot.toFixed(2));
        for (let i = 0; i < topStrikes.length - 1; i++) {
          const a = topStrikes[i];
          const c2 = topStrikes[i + 1];
          if ((a.g < 0 && c2.g > 0) || (a.g > 0 && c2.g < 0)) {
            const frac = Math.abs(a.g) / (Math.abs(a.g) + Math.abs(c2.g));
            const flip = a.s + frac * (c2.s - a.s);
            const dist = Math.abs(flip - spotScaled);
            if (dist < bestDist) {
              bestDist = dist;
              gammaFlip = Number(flip.toFixed(2));
            }
          }
        }

        frames.push({
          t: tMs,
          feed: '15M',
          source: 'alpaca_5m',
          spot: spotScaled,
          net_gex: Math.round(netGex),
          net_dex: Math.round(netDex),
          call_wall_nq: cw,
          put_wall_nq: pw,
          gamma_flip_nq: gammaFlip,
          dex_call_wall_nq: dcw,
          dex_put_wall_nq: dpw,
          strikes: topStrikes,
        });
      }

      if (frames.length > 0) {
        writeCachedDay(sym, cfg.underlying, dateStr, frames);
      }
      return frames;
    } catch {
      return [];
    } finally {
      inFlightDayFetch.delete(lockKey);
    }
  })();

  inFlightDayFetch.set(lockKey, task);
  return task;
}

export async function fetchAlpaca5mRange(
  sym: 'NQ' | 'ES' | 'GC',
  startDate: string,
  endDate: string,
  maxDays = 10,
): Promise<GexZoneFrame[]> {
  if (!isAlpacaConfigured()) return [];
  const safeStart = startDate < MIN_ALPACA_DATE ? MIN_ALPACA_DATE : startDate;
  const startMs = Date.parse(`${safeStart}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [];

  const dates: string[] = [];
  for (let t = endMs; t >= startMs && dates.length < maxDays; t -= 86_400_000) {
    const dt = new Date(t);
    const day = dt.getUTCDay();
    if (day === 0 || day === 6) continue;
    dates.push(dt.toISOString().slice(0, 10));
  }
  dates.reverse();

  const out: GexZoneFrame[] = [];
  const primaryUnderlying = getAlpacaUnderlyingsForMarket(sym)[0]?.underlying || '';
  let didLiveFetch = false;
  for (const d of dates) {
    const wasCached = primaryUnderlying ? Boolean(readCachedDay(sym, primaryUnderlying, d)) : false;
    if (!wasCached && didLiveFetch) {
      await new Promise((r) => setTimeout(r, 120));
    }
    const frames = await fetchAlpaca5mGexFramesForDay(sym, d);
    if (!wasCached) didLiveFetch = true;
    out.push(...frames);
  }
  return out.sort((a, b) => a.t - b.t);
}
