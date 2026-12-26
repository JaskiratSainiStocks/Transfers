import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { parquetReadObjects, asyncBufferFromUrl } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import {
  GEX_DIR,
  ensureDataDirs,
  getGexMarketDir,
  getGreeksExportDir,
  listFilesRecursive,
  replaceDatedFile,
  resolveGexUnderlyingBucket,
} from './dataPaths.ts';
import {
  computeBsmGreeks,
  type GexZoneFrame,
} from '../src/lib/quantMath.ts';
import type { MarketSpec } from '../src/lib/marketCatalog.ts';

export interface ArchivedGexStrike {
  s: number;
  g: number;
  d: number;
  callOi?: number;
  putOi?: number;
  iv?: number;
}

export interface ArchivedGexDay {
  date: string;
  ts: number;
  symbol: string;
  spot: number;
  etfSpot: number;
  ratio: number;
  netGex: number;
  netDex: number;
  netVanna?: number;
  netCharm?: number;
  netVega?: number;
  netTheta?: number;
  callWall: number | null;
  putWall: number | null;
  gammaFlip: number | null;
  dexCallWall: number | null;
  dexPutWall: number | null;
  ivPct?: number;
  sourceLabel: string;
  sourceKind: 'eod_archive' | 'deribit';
  strikes: ArchivedGexStrike[];
}

const ARCHIVE_DIR = GEX_DIR;
const MANIFEST_FILE = path.join(ARCHIVE_DIR, 'manifest.json');

const daysCache = new Map<string, Map<string, ArchivedGexDay>>();
const inFlightTasks = new Map<string, Promise<void>>();
let warmupStarted = false;

interface BackfillManifest {
  completedSources: Record<string, { completedAt: number; daysAdded: number }>;
}

function ensureArchiveDir() {
  ensureDataDirs();
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
}

function readManifest(): BackfillManifest {
  ensureArchiveDir();
  try {
    if (fs.existsSync(MANIFEST_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.completedSources) {
        return parsed as BackfillManifest;
      }
    }
  } catch {
    // ignore corrupt manifest
  }
  return { completedSources: {} };
}

function writeManifest(manifest: BackfillManifest) {
  ensureArchiveDir();
  try {
    const tmp = `${MANIFEST_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
    fs.renameSync(tmp, MANIFEST_FILE);
  } catch {
    // ignore disk errors
  }
}

function markSourceCompleted(key: string, daysAdded: number) {
  const manifest = readManifest();
  manifest.completedSources[key] = { completedAt: Date.now(), daysAdded };
  writeManifest(manifest);
}

function isSourceCompleted(key: string, maxAgeMs = Infinity): boolean {
  const manifest = readManifest();
  const entry = manifest.completedSources[key];
  if (!entry) return false;
  if (!Number.isFinite(maxAgeMs)) return true;
  return Date.now() - entry.completedAt < maxAgeMs;
}

function getDaysMap(sym: string): Map<string, ArchivedGexDay> {
  const key = sym.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const existing = daysCache.get(key);
  if (existing) return existing;

  ensureArchiveDir();
  const map = new Map<string, ArchivedGexDay>();
  const marketDir = getGexMarketDir(key);
  const files = listFilesRecursive(marketDir).filter(
    (f) => f.endsWith('.json.gz') && f.includes('_daily_'),
  );
  for (const file of files) {
    try {
      const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf-8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.date === 'string' && Array.isArray(item.strikes)) {
            const prev = map.get(item.date);
            if (!prev || item.strikes.length >= prev.strikes.length) {
              map.set(item.date, item as ArchivedGexDay);
            }
          }
        }
      }
    } catch {
      // ignore corrupt archive cache
    }
  }
  daysCache.set(key, map);
  return map;
}

function saveDaysMap(sym: string, map: Map<string, ArchivedGexDay>) {
  ensureArchiveDir();
  const key = sym.toUpperCase().replace(/[^A-Z0-9]/g, '');
  daysCache.set(key, map);
  const sorted = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  const buckets = new Map<string, { dir: string; ticker: string; kind: string; items: ArchivedGexDay[] }>();
  for (const item of sorted) {
    const b = resolveGexUnderlyingBucket(key, item.sourceLabel, item.sourceKind);
    const bKey = `${b.dir}|${b.ticker}|${b.kind}`;
    let entry = buckets.get(bKey);
    if (!entry) {
      entry = { ...b, items: [] };
      buckets.set(bKey, entry);
    }
    entry.items.push(item);
  }
  try {
    for (const bucket of buckets.values()) {
      const d1 = bucket.items[0].date;
      const d2 = bucket.items[bucket.items.length - 1].date;
      replaceDatedFile(
        bucket.dir,
        `${bucket.ticker}_${bucket.kind}`,
        d1,
        d2,
        '.json.gz',
        zlib.gzipSync(JSON.stringify(bucket.items)),
      );
    }
  } catch {
    // ignore disk errors
  }
}

function upsertArchivedDays(sym: string, items: ArchivedGexDay[]) {
  if (items.length === 0) return;
  const map = getDaysMap(sym);
  for (const item of items) {
    const prev = map.get(item.date);
    // Prefer richer strike chains over summary-only snapshots
    if (!prev || item.strikes.length >= prev.strikes.length) {
      map.set(item.date, item);
    }
  }
  saveDaysMap(sym, map);
}

export function loadArchivedGexDays(sym: string): ArchivedGexDay[] {
  const map = getDaysMap(sym);
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function lookupArchivedGexDay(sym: string, targetTsMs: number): ArchivedGexDay | null {
  const iso = new Date(targetTsMs).toISOString().slice(0, 10);
  const map = getDaysMap(sym);
  if (map.has(iso)) return map.get(iso)!;

  // Check nearest trading day strictly within ±4 days
  let best: ArchivedGexDay | null = null;
  let bestDiff = 4 * 86_400_000;
  for (const day of map.values()) {
    const diff = Math.abs(day.ts - targetTsMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = day;
    }
  }
  return best;
}

export function loadArchivedGexFrames(
  sym: string,
  fromMs?: number,
  toMs?: number,
): GexZoneFrame[] {
  const days = loadArchivedGexDays(sym);
  const out: GexZoneFrame[] = [];
  for (const d of days) {
    if (fromMs !== undefined && d.ts < fromMs) continue;
    if (toMs !== undefined && d.ts > toMs) continue;
    out.push({
      t: d.ts,
      feed: 'DAILY',
      source: d.sourceKind === 'deribit' ? 'deribit' : 'eod_archive',
      spot: d.spot,
      net_gex: Number(d.netGex.toFixed(2)),
      net_dex: Number(d.netDex.toFixed(2)),
      call_wall_nq: d.callWall,
      put_wall_nq: d.putWall,
      gamma_flip_nq: d.gammaFlip,
      dex_call_wall_nq: d.dexCallWall,
      dex_put_wall_nq: d.dexPutWall,
      strikes: d.strikes.slice(0, 42).map((r) => ({
        s: Number(r.s.toFixed(2)),
        g: Number(r.g.toFixed(2)),
        d: Number(r.d.toFixed(2)),
      })),
    });
  }
  return out;
}

function findNearestSpotClose(
  futMap: Map<string, number>,
  dateStr: string,
): number | null {
  if (futMap.has(dateStr)) return futMap.get(dateStr)!;
  const baseMs = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) return null;
  for (let d = 1; d <= 5; d++) {
    const prev = new Date(baseMs - d * 86_400_000).toISOString().slice(0, 10);
    if (futMap.has(prev)) return futMap.get(prev)!;
    const next = new Date(baseMs + d * 86_400_000).toISOString().slice(0, 10);
    if (futMap.has(next)) return futMap.get(next)!;
  }
  return null;
}

async function fetchYahooDailyCloseMap(yahooSym: string): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const period1 = Math.floor(Date.parse('2008-01-01T00:00:00Z') / 1000);
  const period2 = Math.floor(Date.now() / 1000) + 86_400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?period1=${period1}&period2=${period2}&interval=1d`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return map;
    const json: any = await res.json();
    const result = json?.chart?.result?.[0];
    const tsList: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
    const closes: (number | null)[] = result?.indicators?.quote?.[0]?.close || [];
    for (let i = 0; i < tsList.length; i++) {
      const ts = Number(tsList[i]);
      const c = Number(closes[i]);
      if (ts > 0 && Number.isFinite(c) && c > 0) {
        const iso = new Date(ts * 1000).toISOString().slice(0, 10);
        map.set(iso, c);
      }
    }
  } catch {
    // ignore network failure
  }
  return map;
}

function computeSmoothGammaFlip(
  strikeList: Array<{ s: number; g: number }>,
  spot: number,
  ratio: number,
): number | null {
  if (strikeList.length < 2 || spot <= 0) return null;
  const bandMin = spot * 0.85;
  const bandMax = spot * 1.15;
  const sorted = strikeList
    .filter((x) => x.s >= bandMin && x.s <= bandMax)
    .sort((a, b) => a.s - b.s);
  if (sorted.length < 2) return null;

  // Smooth strike-by-strike GEX using 3-strike moving average and locate nearest zero crossing to spot
  const smoothed = sorted.map((x, idx) => {
    const prev = sorted[Math.max(0, idx - 1)].g;
    const next = sorted[Math.min(sorted.length - 1, idx + 1)].g;
    return { s: x.s, g: prev * 0.25 + x.g * 0.5 + next * 0.25 };
  });

  let bestFlip: number | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < smoothed.length - 1; i++) {
    const a = smoothed[i];
    const b = smoothed[i + 1];
    if ((a.g < 0 && b.g > 0) || (a.g > 0 && b.g < 0)) {
      const frac = Math.abs(a.g) / (Math.abs(a.g) + Math.abs(b.g));
      const flipRaw = a.s + frac * (b.s - a.s);
      const dist = Math.abs(flipRaw - spot);
      if (dist < bestDist) {
        bestDist = dist;
        bestFlip = Number((flipRaw * ratio).toFixed(2));
      }
    }
  }
  return bestFlip;
}

function finalizeDayFromStrikeBuckets(
  sym: string,
  dateStr: string,
  etfSpot: number,
  futClose: number | null,
  fallbackRatio: number,
  sourceLabel: string,
  buckets: Map<number, { gex: number; dex: number; callOi: number; putOi: number; ivSum: number; ivWeight: number }>,
): ArchivedGexDay | null {
  if (buckets.size === 0 || etfSpot <= 0) return null;
  const ratio = futClose && futClose > 0 ? futClose / etfSpot : fallbackRatio;
  const scaledSpot = Number((etfSpot * ratio).toFixed(2));

  let netGex = 0;
  let netDex = 0;
  let maxG = Number.NEGATIVE_INFINITY;
  let minG = Number.POSITIVE_INFINITY;
  let maxD = Number.NEGATIVE_INFINITY;
  let minD = Number.POSITIVE_INFINITY;
  let callWallRaw: number | null = null;
  let putWallRaw: number | null = null;
  let dexCallRaw: number | null = null;
  let dexPutRaw: number | null = null;
  let totalIvSum = 0;
  let totalIvW = 0;

  const rawStrikesForFlip: Array<{ s: number; g: number }> = [];
  const allRows: ArchivedGexStrike[] = [];

  for (const [k, b] of buckets.entries()) {
    netGex += b.gex;
    netDex += b.dex;
    if (b.gex > maxG) {
      maxG = b.gex;
      callWallRaw = k;
    }
    if (b.gex < minG) {
      minG = b.gex;
      putWallRaw = k;
    }
    if (b.dex > maxD) {
      maxD = b.dex;
      dexCallRaw = k;
    }
    if (b.dex < minD) {
      minD = b.dex;
      dexPutRaw = k;
    }
    rawStrikesForFlip.push({ s: k, g: b.gex });
    if (b.ivWeight > 0) {
      totalIvSum += b.ivSum;
      totalIvW += b.ivWeight;
    }
    allRows.push({
      s: Number((k * ratio).toFixed(2)),
      g: Number(b.gex.toFixed(2)),
      d: Number(b.dex.toFixed(2)),
      callOi: Math.round(b.callOi),
      putOi: Math.round(b.putOi),
      iv: b.ivWeight > 0 ? Number(((b.ivSum / b.ivWeight) * 100).toFixed(2)) : undefined,
    });
  }

  // Retain top 42 strikes around spot by |GEX| + |DEX| importance
  const nearRows = allRows.filter((r) => Math.abs(r.s - scaledSpot) / scaledSpot <= 0.18);
  const chosenRows = (nearRows.length >= 16 ? nearRows : allRows)
    .sort((a, b) => Math.abs(b.g) + Math.abs(b.d) * 0.25 - (Math.abs(a.g) + Math.abs(a.d) * 0.25))
    .slice(0, 42)
    .sort((a, b) => a.s - b.s);

  const gammaFlip = computeSmoothGammaFlip(rawStrikesForFlip, etfSpot, ratio);

  return {
    date: dateStr,
    ts: Date.parse(`${dateStr}T21:00:00Z`),
    symbol: sym,
    spot: scaledSpot,
    etfSpot: Number(etfSpot.toFixed(2)),
    ratio: Number(ratio.toFixed(6)),
    netGex: Number(netGex.toFixed(2)),
    netDex: Number(netDex.toFixed(2)),
    callWall: callWallRaw !== null ? Number((callWallRaw * ratio).toFixed(2)) : null,
    putWall: putWallRaw !== null ? Number((putWallRaw * ratio).toFixed(2)) : null,
    gammaFlip,
    dexCallWall: dexCallRaw !== null ? Number((dexCallRaw * ratio).toFixed(2)) : null,
    dexPutWall: dexPutRaw !== null ? Number((dexPutRaw * ratio).toFixed(2)) : null,
    ivPct: totalIvW > 0 ? Number(((totalIvSum / totalIvW) * 100).toFixed(2)) : undefined,
    sourceLabel,
    sourceKind: 'eod_archive',
    strikes: chosenRows,
  };
}

const remoteParquetCooldownMs = new Map<string, number>();
let githubRawCooldownUntilMs = 0;

function isTransientHttpError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504|timeout|abort|econnreset|fetch failed|head failed)\b/i.test(msg);
}

function isGithubRawUrl(url: string): boolean {
  return url.includes('raw.githubusercontent.com');
}

function isHostCoolingDown(url: string): boolean {
  const now = Date.now();
  if (isGithubRawUrl(url) && githubRawCooldownUntilMs > now) return true;
  return (remoteParquetCooldownMs.get(url) ?? 0) > now;
}

function markRemoteCooldown(url: string, durationMs = 20 * 60_000) {
  const until = Date.now() + durationMs;
  remoteParquetCooldownMs.set(url, until);
  if (isGithubRawUrl(url)) {
    githubRawCooldownUntilMs = Math.max(githubRawCooldownUntilMs, until);
  }
}

async function loadRemoteParquetBuffer(url: string, allowFullGetFallback = true) {
  if (isHostCoolingDown(url)) return null;

  const delays = [0, 600, 1500];
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) {
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
    try {
      const rawFile = await asyncBufferFromUrl({ url });
      remoteParquetCooldownMs.delete(url);
      // Wrap per-chunk Range reads with retry + backoff so a single CDN 503 doesn't abort the entire year
      return {
        byteLength: rawFile.byteLength,
        slice: async (start: number, end?: number) => {
          const sliceDelays = [0, 500, 1200, 2400];
          let sliceErr: unknown = null;
          for (let sAttempt = 0; sAttempt < sliceDelays.length; sAttempt++) {
            if (sliceDelays[sAttempt] > 0) {
              await new Promise((r) => setTimeout(r, sliceDelays[sAttempt] + Math.floor(Math.random() * 200)));
            }
            try {
              return await rawFile.slice(start, end);
            } catch (err) {
              sliceErr = err;
              if (!isTransientHttpError(err)) throw err;
            }
          }
          markRemoteCooldown(url);
          throw sliceErr;
        },
      };
    } catch (err) {
      lastErr = err;
      if (!isTransientHttpError(err)) break;
    }
  }

  if (allowFullGetFallback) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const ab = await res.arrayBuffer();
        remoteParquetCooldownMs.delete(url);
        return {
          byteLength: ab.byteLength,
          slice: (start: number, end?: number) => ab.slice(start, end),
        };
      }
      lastErr = new Error(`GET ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
  }

  markRemoteCooldown(url);
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(msg);
}

/**
 * 1) anahatsingh-ui/options-dataset-hist (QQQ & SPY real daily option chain + OI parquet archive, 2008-2025)
 * Uses hyparquet HTTP Range reads picking ONLY the columns required to keep downloads fast & minimal.
 */
async function backfillAnahatsinghParquetYear(
  sym: 'NQ' | 'ES',
  etfDir: 'qqq' | 'spy',
  year: number,
  etfCloseMap: Map<string, number>,
  futCloseMap: Map<string, number>,
  fallbackRatio: number,
): Promise<number> {
  const manifestKey = `anahatsingh:${sym}:${year}`;
  if (isSourceCompleted(manifestKey) || etfCloseMap.size === 0) return 0;

  const url = `https://raw.githubusercontent.com/anahatsingh-ui/options-dataset-hist/main/${etfDir}/options_${year}.parquet`;
  if (isHostCoolingDown(url)) return 0;
  try {
    const file = await loadRemoteParquetBuffer(url, false);
    if (!file) return 0;
    const rows = await parquetReadObjects({
      file,
      compressors,
      columns: ['date', 'strike', 'type', 'open_interest', 'gamma', 'delta', 'implied_volatility'],
    });

    type BucketMap = Map<number, { gex: number; dex: number; callOi: number; putOi: number; ivSum: number; ivWeight: number }>;
    const byDate = new Map<string, BucketMap>();

    for (let i = 0; i < rows.length; i++) {
      const r: any = rows[i];
      const dateStr = String(r.date || '').slice(0, 10);
      if (!dateStr) continue;
      const spot = etfCloseMap.get(dateStr) || 0;
      if (spot <= 0) continue;
      const strike = Number(r.strike || 0);
      if (!Number.isFinite(strike) || strike <= 0) continue;
      // Filter far noise strikes (>35% OTM/ITM) cleanly to keep zone bands focused around price action
      if (Math.abs(strike - spot) / spot > 0.35) continue;

      const oi = Number(r.open_interest ?? 0);
      if (!Number.isFinite(oi) || oi <= 0) continue;

      const typeStr = String(r.type || '').toLowerCase();
      const isCall = typeStr === 'call' || typeStr === 'c';
      const gamma = Number(r.gamma ?? 0);
      const delta = Number(r.delta ?? 0);
      const iv = Number(r.implied_volatility ?? 0);
      if (!Number.isFinite(gamma) && !Number.isFinite(delta)) continue;

      const sign = isCall ? 1 : -1;
      const gex = Number.isFinite(gamma) ? sign * oi * 100 * gamma * spot * spot * 0.01 : 0;
      const dex = Number.isFinite(delta) ? oi * 100 * delta * spot : 0;

      let dayMap = byDate.get(dateStr);
      if (!dayMap) {
        dayMap = new Map();
        byDate.set(dateStr, dayMap);
      }
      const b = dayMap.get(strike) ?? { gex: 0, dex: 0, callOi: 0, putOi: 0, ivSum: 0, ivWeight: 0 };
      b.gex += gex;
      b.dex += dex;
      if (isCall) b.callOi += oi;
      else b.putOi += oi;
      if (Number.isFinite(iv) && iv > 0.02 && iv < 3 && Math.abs(strike - spot) / spot <= 0.08) {
        b.ivSum += iv * oi;
        b.ivWeight += oi;
      }
      dayMap.set(strike, b);
    }

    const built: ArchivedGexDay[] = [];
    for (const [dateStr, buckets] of byDate.entries()) {
      const etfSpot = etfCloseMap.get(dateStr) || 0;
      if (etfSpot <= 0) continue;
      const futClose = findNearestSpotClose(futCloseMap, dateStr);
      const day = finalizeDayFromStrikeBuckets(
        sym,
        dateStr,
        etfSpot,
        futClose,
        fallbackRatio,
        `Historical ${etfDir.toUpperCase()} EOD Options Chain OI (${year})`,
        buckets,
      );
      if (day) built.push(day);
    }

    upsertArchivedDays(sym, built);
    markSourceCompleted(manifestKey, built.length);
    console.log(`[FreeGexBackfill] ${sym} ${year} (${etfDir.toUpperCase()} parquet): stored ${built.length} trading days.`);
    return built.length;
  } catch (err) {
    if (!isTransientHttpError(err)) {
      console.warn(`[FreeGexBackfill] Failed ${sym} ${year} parquet:`, err instanceof Error ? err.message : err);
    }
    return 0;
  }
}

async function fetchAnahatsinghUnderlyingCloseMap(etfDir: 'qqq' | 'spy'): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const url = `https://raw.githubusercontent.com/anahatsingh-ui/options-dataset-hist/main/${etfDir}/underlying_prices.parquet`;
  if (isHostCoolingDown(url)) return map;
  try {
    const file = await loadRemoteParquetBuffer(url, true);
    if (!file) return map;
    const rows = await parquetReadObjects({
      file,
      compressors,
      columns: ['date', 'close'],
    });
    for (const r of rows as any[]) {
      const d = String(r.date || '').slice(0, 10);
      const c = Number(r.close || 0);
      if (d && Number.isFinite(c) && c > 0) map.set(d, c);
    }
  } catch (err) {
    if (!isTransientHttpError(err)) {
      console.warn(`[FreeGexBackfill] Failed underlying_prices (${etfDir}):`, err instanceof Error ? err.message : err);
    }
  }
  return map;
}

/**
 * 2) marilux-data/spy-options-eod-chains-sample (SPY Nov 2026 EOD chains with OI + BSM fallback for blank greeks)
 */
async function backfillMariluxSpy2026(
  futCloseMap: Map<string, number>,
  fallbackRatio: number,
): Promise<number> {
  const manifestKey = 'marilux:ES:2026-11';
  if (isSourceCompleted(manifestKey)) return 0;

  const url = 'https://huggingface.co/datasets/marilux-data/spy-options-eod-chains-sample/resolve/main/SPY_options_eod_2026-11.csv';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35_000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return 0;
    const text = await res.text();
    const lines = text.split('\n');
    if (lines.length < 2) return 0;

    type BucketMap = Map<number, { gex: number; dex: number; callOi: number; putOi: number; ivSum: number; ivWeight: number }>;
    const byDate = new Map<string, { spot: number; buckets: BucketMap }>();

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const p = line.split(',');
      if (p.length < 18) continue;
      const dateStr = p[0].slice(0, 10);
      const expStr = p[2].slice(0, 10);
      const typeStr = p[3].trim().toUpperCase();
      const strike = Number(p[4]);
      const oi = Number(p[15]);
      const spot = Number(p[16]);
      if (!dateStr || !Number.isFinite(strike) || !Number.isFinite(oi) || oi <= 0 || !Number.isFinite(spot) || spot <= 0) continue;
      if (Math.abs(strike - spot) / spot > 0.35) continue;

      const isCall = typeStr === 'C' || typeStr === 'CALL';
      let iv = Number(p[17]);
      let delta = Number(p[18]);
      let gamma = Number(p[19]);

      if (!Number.isFinite(gamma) || !Number.isFinite(delta) || p[18] === '' || p[19] === '') {
        const effIv = Number.isFinite(iv) && iv > 0.03 && iv < 3 ? iv : 0.18;
        const expMs = Date.parse(`${expStr}T21:00:00Z`);
        const curMs = Date.parse(`${dateStr}T21:00:00Z`);
        const tau = Number.isFinite(expMs) && Number.isFinite(curMs) ? Math.max((expMs - curMs) / (365 * 86_400_000), 1 / 365) : 7 / 365;
        const bsm = computeBsmGreeks(spot, strike, tau, effIv, isCall, 0.043, 0.013);
        delta = bsm.delta;
        gamma = bsm.gamma;
        if (!Number.isFinite(iv) || iv <= 0) iv = effIv;
      }

      const sign = isCall ? 1 : -1;
      const gex = sign * oi * 100 * gamma * spot * spot * 0.01;
      const dex = oi * 100 * delta * spot;

      let entry = byDate.get(dateStr);
      if (!entry) {
        entry = { spot, buckets: new Map() };
        byDate.set(dateStr, entry);
      }
      const b = entry.buckets.get(strike) ?? { gex: 0, dex: 0, callOi: 0, putOi: 0, ivSum: 0, ivWeight: 0 };
      b.gex += gex;
      b.dex += dex;
      if (isCall) b.callOi += oi;
      else b.putOi += oi;
      if (Number.isFinite(iv) && iv > 0.02 && iv < 3 && Math.abs(strike - spot) / spot <= 0.08) {
        b.ivSum += iv * oi;
        b.ivWeight += oi;
      }
      entry.buckets.set(strike, b);
    }

    const built: ArchivedGexDay[] = [];
    for (const [dateStr, entry] of byDate.entries()) {
      const futClose = findNearestSpotClose(futCloseMap, dateStr);
      const day = finalizeDayFromStrikeBuckets(
        'ES',
        dateStr,
        entry.spot,
        futClose,
        fallbackRatio,
        'SPY EOD Options Chain OI (2026-11)',
        entry.buckets,
      );
      if (day) built.push(day);
    }

    upsertArchivedDays('ES', built);
    markSourceCompleted(manifestKey, built.length);
    console.log(`[FreeGexBackfill] ES 2026-11 (Marilux SPY CSV): stored ${built.length} trading days.`);
    return built.length;
  } catch (err) {
    console.warn('[FreeGexBackfill] Marilux CSV failed:', err instanceof Error ? err.message : err);
    return 0;
  }
}

/**
 * 3) eunhoon/options-market-structure-daily (HuggingFace daily JSON structure for QQQ/SPY 2026)
 */
async function backfillEunhoonSnapshots(
  nqFutMap: Map<string, number>,
  esFutMap: Map<string, number>,
): Promise<number> {
  const manifestKey = 'eunhoon:daily_jsons';
  if (isSourceCompleted(manifestKey, 24 * 3_600_000)) return 0;

  try {
    const treeRes = await fetch('https://huggingface.co/api/datasets/eunhoon/options-market-structure-daily/tree/main');
    if (!treeRes.ok) return 0;
    const files: any[] = await treeRes.json();
    const jsonFiles = Array.isArray(files)
      ? files.map((f) => String(f.path || '')).filter((p) => /^\d{4}-\d{2}-\d{2}\.json$/.test(p))
      : [];

    const nqDays: ArchivedGexDay[] = [];
    const esDays: ArchivedGexDay[] = [];

    for (const fileName of jsonFiles) {
      const dateStr = fileName.slice(0, 10);
      const raw = await (
        await fetch(`https://huggingface.co/datasets/eunhoon/options-market-structure-daily/resolve/main/${fileName}`)
      ).json();
      const tickers = raw?.tickers || {};
      const specs: Array<{ sym: 'NQ' | 'ES'; tk: string; futMap: Map<string, number>; fallbackRatio: number }> = [
        { sym: 'NQ', tk: 'QQQ', futMap: nqFutMap, fallbackRatio: 40.9 },
        { sym: 'ES', tk: 'SPY', futMap: esFutMap, fallbackRatio: 10.05 },
      ];

      for (const s of specs) {
        const d = tickers[s.tk];
        if (!d || !(d.spot > 0)) continue;
        const futClose = findNearestSpotClose(s.futMap, dateStr);
        const ratio = futClose && futClose > 0 ? futClose / d.spot : s.fallbackRatio;
        const cw = d.callWall > 0 ? Number((d.callWall * ratio).toFixed(2)) : null;
        const pw = d.putFloor > 0 ? Number((d.putFloor * ratio).toFixed(2)) : null;
        const gf = d.gammaFlip > 0 ? Number((d.gammaFlip * ratio).toFixed(2)) : null;
        const netGex = Number(d.netGex || 0);
        const mag = Math.max(Math.abs(netGex) * 0.45, 50_000_000);
        const strikes: ArchivedGexStrike[] = [];
        if (cw !== null) strikes.push({ s: cw, g: mag, d: 0 });
        if (pw !== null && pw !== cw) strikes.push({ s: pw, g: -mag, d: 0 });

        const item: ArchivedGexDay = {
          date: dateStr,
          ts: Date.parse(`${dateStr}T21:00:00Z`),
          symbol: s.sym,
          spot: Number((d.spot * ratio).toFixed(2)),
          etfSpot: Number(d.spot.toFixed(2)),
          ratio: Number(ratio.toFixed(6)),
          netGex,
          netDex: 0,
          callWall: cw,
          putWall: pw,
          gammaFlip: gf,
          dexCallWall: null,
          dexPutWall: null,
          sourceLabel: `Historical ${s.tk} Daily Structure (${dateStr})`,
          sourceKind: 'eod_archive',
          strikes,
        };
        if (s.sym === 'NQ') nqDays.push(item);
        else esDays.push(item);
      }
    }

    upsertArchivedDays('NQ', nqDays);
    upsertArchivedDays('ES', esDays);
    const total = nqDays.length + esDays.length;
    markSourceCompleted(manifestKey, total);
    return total;
  } catch {
    return 0;
  }
}

/**
 * 4) Bullflow public closing GEX summary (SPY / QQQ / GLD latest EOD closing snapshot, zero API key)
 */
async function backfillBullflowLatest(
  sym: 'NQ' | 'ES' | 'GC',
  etfTicker: 'QQQ' | 'SPY' | 'GLD',
  futCloseMap: Map<string, number>,
  fallbackRatio: number,
): Promise<number> {
  const manifestKey = `bullflow:${sym}`;
  if (isSourceCompleted(manifestKey, 6 * 3_600_000)) return 0;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const res = await fetch(`https://api.bullflow.io/v1/gexClosingSnapshotSummary?ticker=${etfTicker}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return 0;
    const json: any = await res.json();
    const dateStr = String(json?.snapshot_date || '').slice(0, 10);
    const etfSpot = Number(json?.spot_price || 0);
    const topStrikes: Array<{ strike: number; net_gex: number }> = Array.isArray(json?.top_strikes) ? json.top_strikes : [];
    if (!dateStr || !(etfSpot > 0) || topStrikes.length === 0) return 0;

    const futClose = findNearestSpotClose(futCloseMap, dateStr);
    const ratio = futClose && futClose > 0 ? futClose / etfSpot : fallbackRatio;
    const scaledSpot = Number((etfSpot * ratio).toFixed(2));
    const strikes: ArchivedGexStrike[] = topStrikes
      .filter((t) => Number(t.strike) > 0 && Number.isFinite(Number(t.net_gex)))
      .map((t) => ({
        s: Number((Number(t.strike) * ratio).toFixed(2)),
        g: Number(Number(t.net_gex).toFixed(2)),
        d: 0,
      }))
      .sort((a, b) => a.s - b.s);

    const cwRaw = Number(json?.max_positive?.strike || 0);
    const pwRaw = Number(json?.max_negative?.strike || 0);
    const rawForFlip = topStrikes.map((t) => ({ s: Number(t.strike), g: Number(t.net_gex) }));

    const item: ArchivedGexDay = {
      date: dateStr,
      ts: Date.parse(`${dateStr}T21:00:00Z`),
      symbol: sym,
      spot: scaledSpot,
      etfSpot: Number(etfSpot.toFixed(2)),
      ratio: Number(ratio.toFixed(6)),
      netGex: Number(json?.total_net_gex || 0),
      netDex: 0,
      callWall: cwRaw > 0 ? Number((cwRaw * ratio).toFixed(2)) : null,
      putWall: pwRaw > 0 ? Number((pwRaw * ratio).toFixed(2)) : null,
      gammaFlip: computeSmoothGammaFlip(rawForFlip, etfSpot, ratio),
      dexCallWall: null,
      dexPutWall: null,
      sourceLabel: `Bullflow ${etfTicker} EOD Closing GEX (${dateStr})`,
      sourceKind: 'eod_archive',
      strikes,
    };

    upsertArchivedDays(sym, [item]);
    markSourceCompleted(manifestKey, 1);
    return 1;
  } catch {
    return 0;
  }
}

/**
 * 6) dhawalc/spx-gamma-levels (Free CC-licensed SPX daily dealer GEX levels through Dec 2026)
 * Direct raw CSV with spot, net_gex_dollars, zero_gamma_flip, call_wall, put_wall, vol_trigger, abs_gamma_strike.
 */
async function backfillDhawalcSpx2026(
  futCloseMap: Map<string, number>,
  fallbackRatio: number,
): Promise<number> {
  const manifestKey = 'dhawalc:ES:spx';
  if (isSourceCompleted(manifestKey, 24 * 3_600_000)) return 0;

  const url = 'https://raw.githubusercontent.com/dhawalc/spx-gamma-levels/main/data/spx-gamma-levels.csv';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return 0;
    const text = await res.text();
    const lines = text.split('\n');
    if (lines.length < 2) return 0;

    const built: ArchivedGexDay[] = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const p = line.split(',');
      if (p.length < 10) continue;
      const dateStr = p[0].slice(0, 10);
      const spxSpot = Number(p[2]);
      const netGex = Number(p[3]);
      const zeroFlipRaw = Number(p[4]);
      const cwRaw = Number(p[5]);
      const pwRaw = Number(p[6]);
      const volTrigRaw = Number(p[7]);
      const absGammaRaw = Number(p[8]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !(spxSpot > 0)) continue;

      const futClose = findNearestSpotClose(futCloseMap, dateStr);
      // SPX is ~1x ES (usually ES ≈ SPX + basis); guard against bad ratio fallback
      const ratio = futClose && futClose > spxSpot * 0.8 && futClose < spxSpot * 1.25
        ? futClose / spxSpot
        : fallbackRatio > 5
          ? 1.005
          : fallbackRatio;

      const scaledSpot = Number((spxSpot * ratio).toFixed(2));
      const cw = Number.isFinite(cwRaw) && cwRaw > 0 ? Number((cwRaw * ratio).toFixed(2)) : null;
      const pw = Number.isFinite(pwRaw) && pwRaw > 0 ? Number((pwRaw * ratio).toFixed(2)) : null;
      const gf = Number.isFinite(zeroFlipRaw) && zeroFlipRaw > 0 ? Number((zeroFlipRaw * ratio).toFixed(2)) : null;
      const vt = Number.isFinite(volTrigRaw) && volTrigRaw > 0 ? Number((volTrigRaw * ratio).toFixed(2)) : null;
      const ag = Number.isFinite(absGammaRaw) && absGammaRaw > 0 ? Number((absGammaRaw * ratio).toFixed(2)) : null;

      const mag = Math.max(Math.abs(netGex) * 0.45, 50_000_000);
      const strikeMap = new Map<number, ArchivedGexStrike>();
      if (cw !== null) strikeMap.set(cw, { s: cw, g: mag, d: 0 });
      if (pw !== null && pw !== cw) strikeMap.set(pw, { s: pw, g: -mag, d: 0 });
      if (ag !== null && !strikeMap.has(ag)) strikeMap.set(ag, { s: ag, g: netGex >= 0 ? mag * 0.65 : -mag * 0.65, d: 0 });
      if (vt !== null && !strikeMap.has(vt)) strikeMap.set(vt, { s: vt, g: netGex >= 0 ? mag * 0.35 : -mag * 0.35, d: 0 });

      built.push({
        date: dateStr,
        ts: Date.parse(`${dateStr}T21:00:00Z`),
        symbol: 'ES',
        spot: scaledSpot,
        etfSpot: Number(spxSpot.toFixed(2)),
        ratio: Number(ratio.toFixed(6)),
        netGex: Number.isFinite(netGex) ? Number(netGex.toFixed(2)) : 0,
        netDex: 0,
        callWall: cw,
        putWall: pw,
        gammaFlip: gf,
        dexCallWall: null,
        dexPutWall: null,
        sourceLabel: `SPX Dealer Gamma Archive (dhawalc, ${dateStr})`,
        sourceKind: 'eod_archive',
        strikes: [...strikeMap.values()].sort((a, b) => a.s - b.s),
      });
    }

    if (built.length > 0) {
      upsertArchivedDays('ES', built);
      markSourceCompleted(manifestKey, built.length);
      console.log(`[FreeGexBackfill] ES (dhawalc SPX CSV): stored ${built.length} trading days.`);
    }
    return built.length;
  } catch (err) {
    console.warn('[FreeGexBackfill] dhawalc SPX CSV failed:', err instanceof Error ? err.message : err);
    return 0;
  }
}

/**
 * 7) DoltHub post-no-preference/options (Free public SQL DB, 2019 -> 2026)
 * NOTE: Schema contains bid, ask, vol (IV!), delta, gamma, theta, vega, rho — NO open_interest column.
 * We honestly store real IV & per-contract Greek density profiles labeled "(no OI)" without fabricating OI.
 */
async function backfillDoltHubVolatilityAndGreeks(
  sym: 'NQ' | 'ES' | 'GC',
  etfTicker: 'QQQ' | 'SPY' | 'GLD',
  futCloseMap: Map<string, number>,
  fallbackRatio: number,
  sinceDate = '2026-01-01',
): Promise<number> {
  const manifestKey = `dolthub:${sym}:${etfTicker}:${sinceDate}`;
  if (isSourceCompleted(manifestKey, 24 * 3_600_000)) return 0;

  const querySql = async (sql: string, timeoutMs = 22_000): Promise<any[]> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://www.dolthub.com/api/v1alpha1/post-no-preference/options/master?q=${encodeURIComponent(sql)}`;
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
      if (!res.ok) return [];
      const json: any = await res.json();
      if (json?.query_execution_status !== 'Success' || !Array.isArray(json?.rows)) return [];
      return json.rows;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    // Primary key of option_chain is (date, act_symbol, expiration, strike, call_put).
    // Filtering by explicit date IN (...) avoids DoltHub full-table scan timeouts.
    const existing = getDaysMap(sym);
    const candidateDates: string[] = [];
    const nowMs = Date.now();
    const minMs = Date.parse(`${sinceDate}T00:00:00Z`);
    const maxSampleDays = 18;
    // Pick recent Mon/Wed/Fri trading dates working backwards from yesterday
    for (let d = 1; d <= 120 && candidateDates.length < maxSampleDays; d++) {
      const t = nowMs - d * 86_400_000;
      if (t < minMs) break;
      const dt = new Date(t);
      const dow = dt.getUTCDay();
      if (dow === 0 || dow === 6) continue;
      if (dow === 1 || dow === 3 || dow === 5) {
        const ds = dt.toISOString().slice(0, 10);
        const prev = existing.get(ds);
        if (!prev || prev.strikes.length < 4) candidateDates.push(ds);
      }
    }
    if (candidateDates.length === 0) {
      markSourceCompleted(manifestKey, 0);
      return 0;
    }

    const rows: any[] = [];
    for (let i = 0; i < candidateDates.length; i += 6) {
      const chunk = candidateDates.slice(i, i + 6);
      const inList = chunk.map((d) => `'${d}'`).join(',');
      const batchRows = await querySql(
        `SELECT date, expiration, strike, call_put, vol, delta, gamma FROM option_chain WHERE date IN (${inList}) AND act_symbol = '${etfTicker}' LIMIT 1200`,
        22_000,
      );
      if (batchRows.length > 0) rows.push(...batchRows);
    }
    if (!rows.length) {
      markSourceCompleted(manifestKey, 0);
      return 0;
    }

    type StrikeMap = Map<number, { g: number; d: number; cg: number; pg: number; cd: number; pd: number; ivSum: number; ivCnt: number }>;
    const byDate = new Map<string, StrikeMap>();
    for (const r of rows) {
      const dateStr = String(r?.date || '').slice(0, 10);
      const strike = Number(r?.strike || 0);
      const iv = Number(r?.vol || 0);
      const delta = Number(r?.delta || 0);
      const gamma = Number(r?.gamma || 0);
      const isCall = String(r?.call_put || '').toLowerCase().startsWith('c');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !(strike > 0)) continue;
      if (!Number.isFinite(gamma) && !Number.isFinite(delta)) continue;

      const sign = isCall ? 1 : -1;
      let sm = byDate.get(dateStr);
      if (!sm) {
        sm = new Map();
        byDate.set(dateStr, sm);
      }
      const prev = sm.get(strike) ?? { g: 0, d: 0, cg: 0, pg: 0, cd: 0, pd: 0, ivSum: 0, ivCnt: 0 };
      const gTerm = Number.isFinite(gamma) ? sign * gamma : 0;
      const dTerm = Number.isFinite(delta) ? delta : 0;
      prev.g += gTerm;
      prev.d += dTerm;
      if (isCall) {
        prev.cg += gTerm;
        prev.cd += dTerm;
      } else {
        prev.pg += gTerm;
        prev.pd += dTerm;
      }
      if (Number.isFinite(iv) && iv > 0.02 && iv < 3) {
        prev.ivSum += iv;
        prev.ivCnt += 1;
      }
      sm.set(strike, prev);
    }

    const built: ArchivedGexDay[] = [];
    for (const [dateStr, sm] of byDate.entries()) {
      // Never overwrite a real OI-backed archive day with DoltHub Greek-density-only data
      const prev = existing.get(dateStr);
      if (prev && prev.strikes.length >= 4 && !prev.sourceLabel.includes('no OI')) continue;

      const futClose = findNearestSpotClose(futCloseMap, dateStr);
      const strikesSorted = [...sm.keys()].sort((a, b) => a - b);
      const etfSpotApprox = strikesSorted[Math.floor(strikesSorted.length / 2)] || 0;
      if (etfSpotApprox <= 0) continue;

      const ratio = futClose && futClose > 0 ? futClose / etfSpotApprox : fallbackRatio;
      const scaledSpot = Number((etfSpotApprox * ratio).toFixed(2));
      let ivSum = 0;
      let ivCnt = 0;
      let maxG = -Infinity;
      let minG = Infinity;
      let cw: number | null = null;
      let pw: number | null = null;
      let netG = 0;
      let netD = 0;
      const strikeRows: ArchivedGexStrike[] = [];

      for (const [k, v] of sm.entries()) {
        const scaledK = Number((k * ratio).toFixed(2));
        netG += v.g;
        netD += v.d;
        if (v.g > maxG) {
          maxG = v.g;
          cw = scaledK;
        }
        if (v.g < minG) {
          minG = v.g;
          pw = scaledK;
        }
        if (v.ivCnt > 0) {
          ivSum += v.ivSum;
          ivCnt += v.ivCnt;
        }
        strikeRows.push({
          s: scaledK,
          g: Number((v.g * 1000).toFixed(3)),
          d: Number((v.d * 100).toFixed(3)),
          iv: v.ivCnt > 0 ? Number(((v.ivSum / v.ivCnt) * 100).toFixed(2)) : undefined,
        });
      }

      if (strikeRows.length === 0) continue;
      built.push({
        date: dateStr,
        ts: Date.parse(`${dateStr}T21:00:00Z`),
        symbol: sym,
        spot: scaledSpot,
        etfSpot: Number(etfSpotApprox.toFixed(2)),
        ratio: Number(ratio.toFixed(6)),
        netGex: Number((netG * 1000).toFixed(3)),
        netDex: Number((netD * 100).toFixed(3)),
        callWall: cw,
        putWall: pw,
        gammaFlip: computeSmoothGammaFlip(
          [...sm.entries()].map(([s, v]) => ({ s, g: v.g })),
          etfSpotApprox,
          ratio,
        ),
        dexCallWall: null,
        dexPutWall: null,
        ivPct: ivCnt > 0 ? Number(((ivSum / ivCnt) * 100).toFixed(2)) : undefined,
        sourceLabel: `DoltHub ${etfTicker} Greeks/IV (no OI)`,
        sourceKind: 'eod_archive',
        strikes: strikeRows.sort((a, b) => a.s - b.s).slice(0, 42),
      });
    }

    if (built.length > 0) {
      upsertArchivedDays(sym, built);
    }
    markSourceCompleted(manifestKey, built.length);
    return built.length;
  } catch {
    return 0;
  }
}

/**
 * 5) Forever-Free Implied Volatility Index Archives:
 *    - GC: FRED GVZCLS (Cboe Gold ETF Volatility Index, 2008-06-03 -> latest, ~4,660+ trading days)
 *    - BTC: Deribit DVOL (Bitcoin Volatility Index, 2021-03-24 -> today, ~2,100+ days)
 *    Stored separately in data/Greeks_All/<MARKET>/ so they never pollute strike-level OI/GEX.
 */
export interface DailyIvIndexPoint {
  date: string;
  close: number;
  open?: number;
  high?: number;
  low?: number;
}

export interface DailyIvIndexFile {
  symbol: 'GC' | 'BTC';
  label: string;
  source: string;
  updatedAt: number;
  points: DailyIvIndexPoint[];
}

export interface DailyIvIndexSummary {
  available: boolean;
  symbol: string;
  label: string | null;
  source: string | null;
  count: number;
  earliestDate: string | null;
  latestDate: string | null;
  latestValue: number | null;
}

const ivFileCache = new Map<string, DailyIvIndexFile>();

function getIvIndexFilePath(symbol: 'GC' | 'BTC'): string {
  const dir = getGreeksExportDir(symbol);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, symbol === 'GC' ? 'gvz_daily.json.gz' : 'dvol_daily.json.gz');
}

export function loadVolatilityIndexFile(symbol: string): DailyIvIndexFile | null {
  const sym = String(symbol || '').toUpperCase().trim();
  if (sym !== 'GC' && sym !== 'BTC') return null;
  const cached = ivFileCache.get(sym);
  if (cached) return cached;
  const fp = getIvIndexFilePath(sym);
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(fp)).toString('utf-8')) as DailyIvIndexFile;
    if (parsed && Array.isArray(parsed.points)) {
      ivFileCache.set(sym, parsed);
      return parsed;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

export function getVolatilityIndexSummary(symbol: string): DailyIvIndexSummary {
  const sym = String(symbol || '').toUpperCase().trim();
  const file = loadVolatilityIndexFile(sym);
  if (!file || file.points.length === 0) {
    return {
      available: false,
      symbol: sym,
      label: sym === 'GC' ? 'Cboe Gold IV (GVZ)' : sym === 'BTC' ? 'Deribit BTC DVOL' : null,
      source: sym === 'GC' ? 'FRED GVZCLS' : sym === 'BTC' ? 'Deribit DVOL API' : null,
      count: 0,
      earliestDate: null,
      latestDate: null,
      latestValue: null,
    };
  }
  const first = file.points[0];
  const last = file.points[file.points.length - 1];
  return {
    available: true,
    symbol: sym,
    label: file.label,
    source: file.source,
    count: file.points.length,
    earliestDate: first.date,
    latestDate: last.date,
    latestValue: Number.isFinite(last.close) ? Number(last.close.toFixed(2)) : null,
  };
}

export async function backfillFredGvzSeries(force = false): Promise<DailyIvIndexSummary> {
  const manifestKey = 'fred:GC:gvzcls';
  if (!force && isSourceCompleted(manifestKey, 6 * 3_600_000) && loadVolatilityIndexFile('GC')) {
    return getVolatilityIndexSummary('GC');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch('https://fred.stlouisfed.org/graph/fredgraph.csv?id=GVZCLS', {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) throw new Error(`FRED GVZCLS HTTP ${res.status}`);
    const csv = await res.text();
    const byDate = new Map<string, DailyIvIndexPoint>();
    const existing = loadVolatilityIndexFile('GC');
    if (existing) {
      for (const p of existing.points) byDate.set(p.date, p);
    }
    const lines = csv.split(/\r?\n/);
    for (let i = 1; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw) continue;
      const comma = raw.indexOf(',');
      if (comma < 0) continue;
      const dateStr = raw.slice(0, comma).trim();
      const valStr = raw.slice(comma + 1).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !valStr || valStr === '.') continue;
      const val = Number(valStr);
      if (!Number.isFinite(val) || val <= 0) continue;
      byDate.set(dateStr, { date: dateStr, close: Number(val.toFixed(2)) });
    }
    const points = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (points.length > 0) {
      const payload: DailyIvIndexFile = {
        symbol: 'GC',
        label: 'Cboe Gold IV (GVZ)',
        source: 'FRED GVZCLS',
        updatedAt: Date.now(),
        points,
      };
      const fp = getIvIndexFilePath('GC');
      const tmp = `${fp}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(payload)));
      fs.renameSync(tmp, fp);
      ivFileCache.set('GC', payload);
      markSourceCompleted(manifestKey, points.length);
    }
  } catch (err) {
    console.warn('[FreeGexBackfill] FRED GVZCLS fetch notice:', err instanceof Error ? err.message : err);
  } finally {
    clearTimeout(timer);
  }
  return getVolatilityIndexSummary('GC');
}

export async function backfillDeribitDvolSeries(force = false): Promise<DailyIvIndexSummary> {
  const manifestKey = 'deribit:BTC:dvol_daily';
  if (!force && isSourceCompleted(manifestKey, 6 * 3_600_000) && loadVolatilityIndexFile('BTC')) {
    return getVolatilityIndexSummary('BTC');
  }
  const byDate = new Map<string, DailyIvIndexPoint>();
  const existing = loadVolatilityIndexFile('BTC');
  if (existing) {
    for (const p of existing.points) byDate.set(p.date, p);
  }
  // Deribit DVOL launched 2021-03-24; fetch in 900-day chunks up to today
  const startFloor = Date.parse('2021-03-24T00:00:00Z');
  const nowMs = Date.now();
  const chunkMs = 900 * 86_400_000;
  try {
    let cursor = startFloor;
    while (cursor < nowMs) {
      const end = Math.min(nowMs, cursor + chunkMs);
      const url = `https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${cursor}&end_timestamp=${end}&resolution=1D`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (res.ok) {
          const json = (await res.json()) as { result?: { data?: number[][] } };
          const rows = json?.result?.data || [];
          for (const row of rows) {
            if (!Array.isArray(row) || row.length < 5) continue;
            const ts = Number(row[0]);
            const o = Number(row[1]);
            const h = Number(row[2]);
            const l = Number(row[3]);
            const c = Number(row[4]);
            if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;
            const dateStr = new Date(ts).toISOString().slice(0, 10);
            byDate.set(dateStr, {
              date: dateStr,
              open: Number.isFinite(o) ? Number(o.toFixed(2)) : undefined,
              high: Number.isFinite(h) ? Number(h.toFixed(2)) : undefined,
              low: Number.isFinite(l) ? Number(l.toFixed(2)) : undefined,
              close: Number(c.toFixed(2)),
            });
          }
        }
      } finally {
        clearTimeout(timer);
      }
      cursor = end;
      if (cursor < nowMs) await new Promise((r) => setTimeout(r, 120));
    }
    const points = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (points.length > 0) {
      const payload: DailyIvIndexFile = {
        symbol: 'BTC',
        label: 'Deribit BTC DVOL',
        source: 'Deribit Public API (DVOL 1D)',
        updatedAt: Date.now(),
        points,
      };
      const fp = getIvIndexFilePath('BTC');
      const tmp = `${fp}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(payload)));
      fs.renameSync(tmp, fp);
      ivFileCache.set('BTC', payload);
      markSourceCompleted(manifestKey, points.length);
    }
  } catch (err) {
    console.warn('[FreeGexBackfill] Deribit DVOL fetch notice:', err instanceof Error ? err.message : err);
  }
  return getVolatilityIndexSummary('BTC');
}

/**
 * 6) BTC Rolling 2-Year Options GEX + DEX Backfill via Unauthenticated Deribit History API
 *    Sweeps newest-first (yesterday -> ~760d back) without wasting requests on purged pre-2024 dates.
 */
async function backfillDeribitBtcDays(
  fetchDeribitFn: (currency: 'BTC' | 'ETH', tsMs: number) => Promise<any>,
  lookbackDays = 760,
): Promise<void> {
  const manifestKey = 'deribit:BTC:rolling_2y_v2';
  if (isSourceCompleted(manifestKey, 6 * 3_600_000)) return;

  const existing = getDaysMap('BTC');
  const nowMs = Date.now();
  const minTs = nowMs - lookbackDays * 86_400_000;
  const missingDates: string[] = [];
  for (let d = 1; d <= lookbackDays; d++) {
    const t = nowMs - d * 86_400_000;
    if (t < minTs) break;
    const dt = new Date(t).toISOString().slice(0, 10);
    if (!existing.has(dt)) missingDates.push(dt);
  }
  if (missingDates.length === 0) {
    markSourceCompleted(manifestKey, 0);
    return;
  }

  const batch: ArchivedGexDay[] = [];
  let fetched = 0;
  let saved = 0;
  let consecutiveEmpty = 0;
  for (const dateStr of missingDates) {
    const ts = Date.parse(`${dateStr}T20:00:00Z`);
    if (ts < minTs || ts > Date.now()) continue;
    let hadData = false;
    try {
      const der = await fetchDeribitFn('BTC', ts);
      if (der && Array.isArray(der.gexRows) && der.gexRows.length >= 4 && der.spot > 0) {
        hadData = true;
        let dexCall: number | null = null;
        let dexPut: number | null = null;
        let maxD = Number.NEGATIVE_INFINITY;
        let minD = Number.POSITIVE_INFINITY;
        const strikes: ArchivedGexStrike[] = der.gexRows.slice(0, 42).map((r: any) => {
          const dVal = Number(r.dex || 0);
          if (dVal > maxD) {
            maxD = dVal;
            dexCall = r.nq_strike;
          }
          if (dVal < minD) {
            minD = dVal;
            dexPut = r.nq_strike;
          }
          return {
            s: Number(r.nq_strike.toFixed(2)),
            g: Number(r.gex.toFixed(2)),
            d: Number(dVal.toFixed(2)),
            callOi: Math.round(Number(r.call_oi || 0)),
            putOi: Math.round(Number(r.put_oi || 0)),
          };
        });

        batch.push({
          date: dateStr,
          ts,
          symbol: 'BTC',
          spot: der.spot,
          etfSpot: der.spot,
          ratio: 1,
          netGex: Number(der.netGex.toFixed(2)),
          netDex: Number(der.netDex.toFixed(2)),
          netVanna: der.netVanna,
          netCharm: der.netCharm,
          netVega: der.netVega,
          netTheta: der.netTheta,
          callWall: der.callWall,
          putWall: der.putWall,
          gammaFlip: der.gammaFlip,
          dexCallWall: dexCall,
          dexPutWall: dexPut,
          ivPct: der.ivPct > 0 ? der.ivPct : undefined,
          sourceLabel: `Deribit Historical Option Flow (${dateStr})`,
          sourceKind: 'deribit',
          strikes: strikes.sort((a, b) => a.s - b.s),
        });
        saved++;
      }
    } catch {
      // continue on transient Deribit errors
    }

    if (hadData) {
      consecutiveEmpty = 0;
    } else {
      consecutiveEmpty++;
      // Only stop early once past the most recent 60 days so a few quiet weekends never halt a sweep
      if (fetched > 60 && consecutiveEmpty >= 18) break;
    }

    fetched++;
    if (batch.length >= 20) {
      upsertArchivedDays('BTC', batch.splice(0, batch.length));
    }
    await new Promise((r) => setTimeout(r, 140));
    if (fetched >= 420) break;
  }

  if (batch.length > 0) {
    upsertArchivedDays('BTC', batch);
  }
  markSourceCompleted(manifestKey, saved);
}

const QQQ_PARQUET_YEARS = [
  2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017, 2016, 2015, 2014, 2013, 2012, 2011,
];
const SPY_PARQUET_YEARS = [
  2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017, 2016, 2015, 2014, 2013, 2012, 2011, 2010, 2009, 2008,
];

export function ensureHistoricalGexBackfill(
  symOrSpec: MarketSpec | string,
  fetchDeribitFn?: (currency: 'BTC' | 'ETH', tsMs: number) => Promise<any>,
): Promise<void> {
  const sym = (typeof symOrSpec === 'string' ? symOrSpec : symOrSpec.id).toUpperCase();
  const key = `backfill:${sym}`;
  const existing = inFlightTasks.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      if (sym === 'NQ') {
        const [etfMap, futMap] = await Promise.all([
          fetchAnahatsinghUnderlyingCloseMap('qqq'),
          fetchYahooDailyCloseMap('NQ=F'),
        ]);
        const fallbackRatio = 40.9;
        await Promise.all([
          backfillBullflowLatest('NQ', 'QQQ', futMap, fallbackRatio),
          backfillEunhoonSnapshots(futMap, new Map()),
        ]);
        if (etfMap.size > 0) {
          for (const yr of QQQ_PARQUET_YEARS) {
            if (githubRawCooldownUntilMs > Date.now()) break;
            const added = await backfillAnahatsinghParquetYear('NQ', 'qqq', yr, etfMap, futMap, fallbackRatio);
            if (added > 0) await new Promise((r) => setTimeout(r, 450));
          }
        }
      } else if (sym === 'ES') {
        const [etfMap, futMap] = await Promise.all([
          fetchAnahatsinghUnderlyingCloseMap('spy'),
          fetchYahooDailyCloseMap('ES=F'),
        ]);
        const fallbackRatio = 10.05;
        await Promise.all([
          backfillDhawalcSpx2026(futMap, 1.005),
          backfillMariluxSpy2026(futMap, fallbackRatio),
          backfillBullflowLatest('ES', 'SPY', futMap, fallbackRatio),
          backfillEunhoonSnapshots(new Map(), futMap),
          backfillDoltHubVolatilityAndGreeks('ES', 'SPY', futMap, fallbackRatio, '2026-01-01'),
        ]);
        if (etfMap.size > 0) {
          for (const yr of SPY_PARQUET_YEARS) {
            if (githubRawCooldownUntilMs > Date.now()) break;
            const added = await backfillAnahatsinghParquetYear('ES', 'spy', yr, etfMap, futMap, fallbackRatio);
            if (added > 0) await new Promise((r) => setTimeout(r, 450));
          }
        }
      } else if (sym === 'GC') {
        const futMap = await fetchYahooDailyCloseMap('GC=F');
        await Promise.all([
          backfillBullflowLatest('GC', 'GLD', futMap, 10.82),
          backfillFredGvzSeries(),
        ]);
      } else if (sym === 'BTC') {
        await backfillDeribitDvolSeries();
        if (fetchDeribitFn) {
          await backfillDeribitBtcDays(fetchDeribitFn, 760);
        }
      }
    } finally {
      inFlightTasks.delete(key);
    }
  })();

  inFlightTasks.set(key, task);
  return task;
}

export function startBackgroundFreeGexWarmup(
  fetchDeribitFn: (currency: 'BTC' | 'ETH', tsMs: number) => Promise<any>,
) {
  if (warmupStarted) return;
  warmupStarted = true;
  setTimeout(async () => {
    try {
      // Pull lightweight forever-free IV upgrades immediately (<2s total)
      await Promise.all([
        backfillFredGvzSeries(),
        backfillDeribitDvolSeries(),
      ]);
      await ensureHistoricalGexBackfill('NQ');
      await ensureHistoricalGexBackfill('ES');
      await ensureHistoricalGexBackfill('GC');
      await ensureHistoricalGexBackfill('BTC', fetchDeribitFn);
    } catch (err) {
      console.warn('[FreeGexBackfill] Background warmup notice:', err instanceof Error ? err.message : err);
    }
  }, 2_000);
}
