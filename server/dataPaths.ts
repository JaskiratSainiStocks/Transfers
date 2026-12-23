import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

export const DATA_ROOT = path.join(process.cwd(), 'data');
export const GEX_DIR = path.join(DATA_ROOT, 'GEX');
export const CANDLES_DIR = path.join(DATA_ROOT, 'Candles');
export const SPOT_DAILY_DIR = path.join(DATA_ROOT, 'Spot_Daily');
export const BACKTESTS_DIR = path.join(DATA_ROOT, 'Backtests');
export const GREEKS_EXPORT_DIR = path.join(DATA_ROOT, 'Greeks_All');
export const DOM_DIR = path.join(DATA_ROOT, 'DOM');
export const CONFIG_DIR = path.join(DATA_ROOT, 'Config');
export const LEGACY_STATE_DIR = path.join(process.cwd(), '.state');

let dirsEnsured = false;
let didMigrate = false;

export function ensureDataDirs() {
  if (!dirsEnsured) {
    dirsEnsured = true;
    for (const d of [
      DATA_ROOT,
      GEX_DIR,
      GREEKS_EXPORT_DIR,
      DOM_DIR,
      CANDLES_DIR,
      SPOT_DAILY_DIR,
      BACKTESTS_DIR,
      CONFIG_DIR,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
  }
  if (!didMigrate) {
    migrateLegacyStateToData();
  }
}

export function sanitizeToken(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

export function tsToIsoDate(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return new Date().toISOString().slice(0, 10);
  return new Date(tsMs).toISOString().slice(0, 10);
}

/**
 * Maps internal feed coin keys (e.g. "xyz:XYZ100", "xyz_sp500", "BTC")
 * into clean human-readable market tickers ("NQ", "ES", "GC", "BTC", etc.).
 */
export function resolveTickerFromCoinKey(coinOrSym: string): string {
  const lower = String(coinOrSym || '').toLowerCase().trim();
  const stripped = lower.replace(/_v\d+$/g, '').replace(/^xyz[:_]/, '');
  if (stripped === 'xyz100' || stripped === 'nq' || stripped === 'ndx' || stripped === 'qqq') return 'NQ';
  if (stripped === 'sp500' || stripped === 'es' || stripped === 'spx' || stripped === 'spy') return 'ES';
  if (stripped === 'gold' || stripped === 'gc' || stripped === 'gld') return 'GC';
  if (stripped === 'silver' || stripped === 'si' || stripped === 'slv') return 'SI';
  if (stripped === 'cl' || stripped === 'uso' || stripped === 'crude') return 'CL';
  if (stripped === 'btc' || stripped === 'btcusdt') return 'BTC';
  if (stripped === 'eth' || stripped === 'ethusdt') return 'ETH';
  const cleaned = stripped.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned || 'UNKNOWN';
}

export function resolveTickerFromYahooSym(yahooSym: string): string {
  const upper = String(yahooSym || '').toUpperCase().trim();
  if (upper === 'NQ=F' || upper === '^NDX' || upper === 'NDX' || upper === 'QQQ') return 'NQ';
  if (upper === 'ES=F' || upper === '^GSPC' || upper === 'SPX' || upper === 'SPY') return 'ES';
  if (upper === 'GC=F' || upper === 'GLD') return 'GC';
  if (upper === 'SI=F' || upper === 'SLV') return 'SI';
  if (upper === 'CL=F' || upper === 'USO') return 'CL';
  if (upper === 'BTC-USD' || upper === 'BTC') return 'BTC';
  if (upper === 'ETH-USD' || upper === 'ETH') return 'ETH';
  return upper.replace(/[^A-Z0-9]/g, '') || 'SPOT';
}

export function resolveTickerFromBinancePair(pair: string): string {
  const upper = String(pair || '').toUpperCase().trim();
  if (upper.startsWith('BTC')) return 'BTC';
  if (upper.startsWith('ETH')) return 'ETH';
  if (upper.startsWith('PAXG') || upper.startsWith('XAU')) return 'GC';
  return upper.replace(/USDT$|USD$/, '') || upper;
}

/**
 * Classifies an archived GEX day into its underlying option ticker subfolder
 * (e.g. NQ -> QQQ or NDX, ES -> SPY or SPX, GC -> GLD, BTC -> BTC).
 */
export function resolveGexUnderlyingBucket(
  marketSym: string,
  sourceLabel?: string,
  sourceKind?: string,
): { dir: string; ticker: string; kind: string } {
  const market = sanitizeToken(marketSym) || 'OTHER';
  const lbl = String(sourceLabel || '').toUpperCase();

  if (market === 'NQ') {
    if (lbl.includes('NDX')) {
      return { dir: path.join(GEX_DIR, 'NQ', 'NDX'), ticker: 'NDX', kind: 'daily_gamma' };
    }
    if (lbl.includes('DOLTHUB')) {
      return { dir: path.join(GEX_DIR, 'NQ', 'QQQ'), ticker: 'QQQ', kind: 'daily_dolthub_no_oi' };
    }
    if (lbl.includes('BULLFLOW') || lbl.includes('EUNHOON') || lbl.includes('MARILUX')) {
      return { dir: path.join(GEX_DIR, 'NQ', 'QQQ'), ticker: 'QQQ', kind: 'daily_summary' };
    }
    return { dir: path.join(GEX_DIR, 'NQ', 'QQQ'), ticker: 'QQQ', kind: 'daily_eod' };
  }

  if (market === 'ES') {
    if (lbl.includes('SPX') || lbl.includes('DHAWALC') || lbl.includes('MARILUX')) {
      return { dir: path.join(GEX_DIR, 'ES', 'SPX'), ticker: 'SPX', kind: 'daily_gamma' };
    }
    if (lbl.includes('DOLTHUB')) {
      return { dir: path.join(GEX_DIR, 'ES', 'SPY'), ticker: 'SPY', kind: 'daily_dolthub_no_oi' };
    }
    if (lbl.includes('BULLFLOW') || lbl.includes('EUNHOON')) {
      return { dir: path.join(GEX_DIR, 'ES', 'SPY'), ticker: 'SPY', kind: 'daily_summary' };
    }
    return { dir: path.join(GEX_DIR, 'ES', 'SPY'), ticker: 'SPY', kind: 'daily_eod' };
  }

  if (market === 'GC') {
    if (lbl.includes('DOLTHUB')) {
      return { dir: path.join(GEX_DIR, 'GC', 'GLD'), ticker: 'GLD', kind: 'daily_dolthub_no_oi' };
    }
    return { dir: path.join(GEX_DIR, 'GC', 'GLD'), ticker: 'GLD', kind: 'daily_options' };
  }

  if (market === 'BTC') {
    return {
      dir: path.join(GEX_DIR, 'BTC'),
      ticker: 'BTC',
      kind: sourceKind === 'deribit' ? 'daily_deribit' : 'daily_options',
    };
  }

  return { dir: path.join(GEX_DIR, market), ticker: market, kind: 'daily_options' };
}

export function getGexMarketDir(marketSym: string): string {
  return path.join(GEX_DIR, sanitizeToken(marketSym) || 'OTHER');
}

export function getGexAlpacaUnderlyingDir(marketSym: string, underlying: string): string {
  const m = sanitizeToken(marketSym) || 'OTHER';
  const u = sanitizeToken(underlying) || m;
  if (m === u) return path.join(GEX_DIR, m);
  return path.join(GEX_DIR, m, u);
}

export function getCandleBarsDir(ticker: string): string {
  return path.join(CANDLES_DIR, sanitizeToken(ticker) || 'OTHER', 'bars');
}

export function getCandleTicksDir(ticker: string): string {
  return path.join(CANDLES_DIR, sanitizeToken(ticker) || 'OTHER', 'ticks');
}

export function getCandleBinanceDir(ticker: string): string {
  return path.join(CANDLES_DIR, sanitizeToken(ticker) || 'OTHER', 'binance_1m');
}

export function getCandleAggTradesDir(ticker: string): string {
  return path.join(CANDLES_DIR, sanitizeToken(ticker) || 'OTHER', 'agg_trades');
}

export function getCandleDukascopyDir(ticker: string): string {
  return path.join(CANDLES_DIR, sanitizeToken(ticker) || 'OTHER', 'dukascopy_ticks');
}

export function getCandleAlpacaOrderflowDir(ticker: string): string {
  return path.join(CANDLES_DIR, sanitizeToken(ticker) || 'OTHER', 'alpaca_iex');
}

export function getBacktestDir(ticker: string): string {
  return path.join(BACKTESTS_DIR, sanitizeToken(ticker) || 'OTHER');
}

export function getGreeksExportDir(ticker: string): string {
  return path.join(GREEKS_EXPORT_DIR, sanitizeToken(ticker) || 'OTHER');
}

export function getDomExportDir(ticker: string): string {
  return path.join(DOM_DIR, sanitizeToken(ticker) || 'OTHER');
}

export function getConfigFilePath(): string {
  return path.join(CONFIG_DIR, 'cme_feed_config.json');
}

export function findLatestFileByPrefix(
  dir: string,
  prefix: string,
  ext: string,
  excludeSubstr?: string,
): string | null {
  try {
    if (!fs.existsSync(dir)) return null;
    const matches = fs
      .readdirSync(dir)
      .filter(
        (f) =>
          f.startsWith(prefix) &&
          f.endsWith(ext) &&
          !f.endsWith('.tmp') &&
          (!excludeSubstr || !f.includes(excludeSubstr)),
      )
      .map((f) => {
        const full = path.join(dir, f);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return matches[0]?.full || null;
  } catch {
    return null;
  }
}

export function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && !ent.name.endsWith('.tmp')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/**
 * Atomically writes `${prefix}_${startDate}_to_${endDate}${ext}` inside `dir`
 * and removes stale older files sharing the same `prefix` + `ext` so each folder
 * stays clean with one self-describing date-range filename.
 */
export function replaceDatedFile(
  dir: string,
  prefix: string,
  startDate: string,
  endDate: string,
  ext: string,
  content: Buffer | string,
): string {
  fs.mkdirSync(dir, { recursive: true });
  const safeStart = startDate.replace(/[^0-9-]/g, '') || 'unknown';
  const safeEnd = endDate.replace(/[^0-9-]/g, '') || safeStart;
  const targetName =
    safeStart === safeEnd ? `${prefix}_${safeStart}${ext}` : `${prefix}_${safeStart}_to_${safeEnd}${ext}`;
  const targetPath = path.join(dir, targetName);
  const tmpPath = `${targetPath}.tmp`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, targetPath);

  try {
    const escPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escExt = ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const datedRe = new RegExp(`^${escPrefix}_\\d{4}-\\d{2}-\\d{2}(?:_to_\\d{4}-\\d{2}-\\d{2})?${escExt}$`);
    for (const f of fs.readdirSync(dir)) {
      if (f === targetName || f.endsWith('.tmp')) continue;
      if (datedRe.test(f)) {
        fs.unlinkSync(path.join(dir, f));
      }
    }
  } catch {
    // ignore cleanup issues
  }
  return targetPath;
}

function readJsonOrGz(filePath: string): unknown {
  const raw = fs.readFileSync(filePath);
  const text = filePath.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf-8') : raw.toString('utf-8');
  return JSON.parse(text);
}

function minMaxDatesFromArray(items: unknown[], getTs: (item: any) => number | string | null): [string, string] {
  let minD = '';
  let maxD = '';
  for (const it of items) {
    const v = getTs(it);
    let d = '';
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) {
      d = v.slice(0, 10);
    } else if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      d = tsToIsoDate(v);
    }
    if (!d) continue;
    if (!minD || d < minD) minD = d;
    if (!maxD || d > maxD) maxD = d;
  }
  const today = new Date().toISOString().slice(0, 10);
  return [minD || today, maxD || minD || today];
}

function writeReadme() {
  const readmePath = path.join(DATA_ROOT, 'README.md');
  const content = `# Sorted Market & Options Data Layout

All stored data is organized automatically into ticker subfolders with date-range filenames.

## Folders
- \`GEX/<MARKET>/<TICKER>/\` — Daily & 5m options/gamma archives:
  - \`GEX/NQ/QQQ/\` — QQQ daily EOD options (2011–2025), DoltHub (no OI), and optional Alpaca 5m bars
  - \`GEX/NQ/NDX/\` — NDX daily/5m options (when available via Alpaca)
  - \`GEX/ES/SPY/\` — SPY daily EOD options (2008–2025), DoltHub (no OI), and optional Alpaca 5m bars
  - \`GEX/ES/SPX/\` — SPX daily dealer gamma levels (dhawalc 2026) and optional Alpaca 5m bars
  - \`GEX/GC/GLD/\` — GLD daily options / DoltHub (no OI) and optional Alpaca 5m bars
  - \`GEX/BTC/\` — Deribit historical BTC options (2018–2026)
  - \`GEX/<MARKET>/<MARKET>_vault_<START>_to_<END>.json.gz\` — Live recorded GEX vault snapshots
  - \`GEX/<MARKET>/<MARKET>_live_frames_<START>_to_<END>.json.gz\` — Live recorded intraday frames
  - \`GEX/manifest.json\` — Backfill progress tracker
- \`Candles/<TICKER>/bars/\` — Footprint OHLCV bars per timeframe (\`1m\`, \`5m\`, \`15m\`, \`30m\`, \`1h\`, \`4h\`, \`1d\`)
- \`Candles/<TICKER>/ticks/\` — Live tick footprint buffers
- \`Candles/<TICKER>/binance_1m/\` — Cached Binance Vision monthly 1m archives
- \`Candles/<TICKER>/agg_trades/\` — Cached Binance Vision daily aggTrades (up to 120-day synced cache)
- \`Candles/<TICKER>/dukascopy_ticks/\` — Zero-key Dukascopy tick-rule footprints & 1m OHLCV (NQ 2013+, ES 2012+, GC 2003+)
- \`Candles/<TICKER>/alpaca_iex/\` — Free Alpaca IEX historical trades & quotes proxy (QQQ/SPY/GLD, 2016+)
- \`Greeks_All/<MARKET>/\` — Full Greeks exports (GEX, DEX, Vanna, Charm, Speed, Gamma, Delta, Vega, Theta, IV, OI, confidence) in \`.csv\` & \`.json.gz\`
- \`DOM/<MARKET>/\` — Recorded live L2 DOM depth ladders & frames (up to 200 levels/side) in \`.csv\` & \`.json.gz\`
- \`Spot_Daily/\` — Multi-decade daily spot series (\`NQ\`, \`ES\`, \`GC\`, \`BTC\`, \`ETH\`) and Cboe \`VIX\`/\`VXN\`/\`VVIX\`
- \`Backtests/<TICKER>/\` — Cached backtest session bundles and historical Greek timelines
- \`Config/\` — Feed adapter configuration

## Note on Parquet Files
Remote \`.parquet\` datasets (\`anahatsingh-ui/options-dataset-hist\`) are streamed via HTTP Range reads (\`hyparquet\`) and saved here as compact \`.json.gz\` archives under \`GEX/<MARKET>/<TICKER>/\` to avoid filling disk with 1+ GB of raw parquet files.
`;
  try {
    fs.writeFileSync(readmePath, content, 'utf-8');
  } catch {
    // ignore
  }
}

function removeEmptyDirs(dir: string) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      removeEmptyDirs(path.join(dir, ent.name));
    }
  }
  try {
    if (fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
    }
  } catch {
    // ignore
  }
}

/**
 * Safely migrates all legacy flat files from `.state/` into the sorted `data/`
 * folder hierarchy with accurate date-range + ticker filenames. Idempotent.
 */
export function migrateLegacyStateToData(): { migratedCount: number } {
  if (didMigrate) return { migratedCount: 0 };
  didMigrate = true;
  for (const d of [DATA_ROOT, GEX_DIR, CANDLES_DIR, SPOT_DAILY_DIR, BACKTESTS_DIR, CONFIG_DIR]) {
    fs.mkdirSync(d, { recursive: true });
  }
  writeReadme();
  if (!fs.existsSync(LEGACY_STATE_DIR)) return { migratedCount: 0 };

  let migratedCount = 0;
  const moveAndDelete = (src: string, dest: string) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest)) {
      fs.unlinkSync(src);
      return;
    }
    try {
      fs.renameSync(src, dest);
    } catch {
      fs.copyFileSync(src, dest);
      fs.unlinkSync(src);
    }
    migratedCount++;
  };

  try {
    // 1. Root `.state/bars_*` and `.state/ticks_*` and `cme_feed_config.json`
    for (const ent of fs.readdirSync(LEGACY_STATE_DIR, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const f = ent.name;
      const full = path.join(LEGACY_STATE_DIR, f);

      if (f === 'cme_feed_config.json') {
        moveAndDelete(full, getConfigFilePath());
        continue;
      }

      const barMatch = /^bars_(.+?)_v3_([^.]+)\.(json\.gz|json)$/.exec(f);
      if (barMatch) {
        const ticker = resolveTickerFromCoinKey(barMatch[1]);
        const tf = barMatch[2];
        const ext = `.${barMatch[3]}`;
        try {
          const parsed = readJsonOrGz(full);
          const arr = Array.isArray(parsed) ? parsed : [];
          const [d1, d2] = minMaxDatesFromArray(arr, (b) => Number(b?.t || 0));
          const buf = fs.readFileSync(full);
          replaceDatedFile(getCandleBarsDir(ticker), `${ticker}_${tf}`, d1, d2, ext, buf);
          fs.unlinkSync(full);
          migratedCount++;
        } catch {
          // keep file untouched on parse failure
        }
        continue;
      }

      const tickMatch = /^ticks_(.+?)(_v\d+)?\.json$/.exec(f);
      if (tickMatch) {
        const ticker = resolveTickerFromCoinKey(tickMatch[1]);
        const isLegacy = !tickMatch[2];
        try {
          const parsed = readJsonOrGz(full);
          const arr = Array.isArray(parsed) ? parsed : [];
          const [d1, d2] = minMaxDatesFromArray(arr, (t) => Number(t?.time || 0));
          const buf = fs.readFileSync(full);
          const prefix = isLegacy ? `${ticker}_ticks_legacy` : `${ticker}_ticks`;
          replaceDatedFile(getCandleTicksDir(ticker), prefix, d1, d2, '.json', buf);
          fs.unlinkSync(full);
          migratedCount++;
        } catch {
          // skip corrupt
        }
      }
    }

    // 2. `.state/gex_archive/*` (split by source ticker subfolder!)
    const legacyGexArch = path.join(LEGACY_STATE_DIR, 'gex_archive');
    if (fs.existsSync(legacyGexArch)) {
      for (const f of fs.readdirSync(legacyGexArch)) {
        const full = path.join(legacyGexArch, f);
        if (f === 'manifest.json' && fs.statSync(full).isFile()) {
          moveAndDelete(full, path.join(GEX_DIR, 'manifest.json'));
          continue;
        }
        const dayMatch = /^days_([A-Z0-9]+)\.json\.gz$/.exec(f);
        if (dayMatch) {
          const market = dayMatch[1];
          try {
            const parsed = readJsonOrGz(full);
            if (Array.isArray(parsed) && parsed.length > 0) {
              const buckets = new Map<string, { dir: string; ticker: string; kind: string; items: any[] }>();
              for (const item of parsed) {
                const b = resolveGexUnderlyingBucket(market, item?.sourceLabel, item?.sourceKind);
                const key = `${b.dir}|${b.ticker}|${b.kind}`;
                if (!buckets.has(key)) buckets.set(key, { ...b, items: [] });
                buckets.get(key)!.items.push(item);
              }
              for (const bucket of buckets.values()) {
                bucket.items.sort((a, b) => String(a.date).localeCompare(String(b.date)));
                const [d1, d2] = minMaxDatesFromArray(bucket.items, (it) => String(it?.date || ''));
                replaceDatedFile(
                  bucket.dir,
                  `${bucket.ticker}_${bucket.kind}`,
                  d1,
                  d2,
                  '.json.gz',
                  zlib.gzipSync(JSON.stringify(bucket.items)),
                );
              }
              fs.unlinkSync(full);
              migratedCount++;
            } else {
              fs.unlinkSync(full);
            }
          } catch {
            // keep untouched on error
          }
        }
      }

      const legacyAlpaca = path.join(legacyGexArch, 'alpaca_5m');
      if (fs.existsSync(legacyAlpaca)) {
        for (const f of fs.readdirSync(legacyAlpaca)) {
          const m = /^([A-Z0-9]+)_([A-Z0-9]+)_(\d{4}-\d{2}-\d{2})\.json\.gz$/.exec(f);
          if (m) {
            const dest = path.join(getGexAlpacaUnderlyingDir(m[1], m[2]), `${m[2]}_5m_alpaca_${m[3]}.json.gz`);
            moveAndDelete(path.join(legacyAlpaca, f), dest);
          }
        }
      }
    }

    // 3. `.state/gex_vault/*`
    const legacyVault = path.join(LEGACY_STATE_DIR, 'gex_vault');
    if (fs.existsSync(legacyVault)) {
      for (const f of fs.readdirSync(legacyVault)) {
        const m = /^vault_([A-Z0-9_-]+)\.json\.gz$/.exec(f);
        if (!m) continue;
        const full = path.join(legacyVault, f);
        try {
          const parsed = readJsonOrGz(full);
          const arr = Array.isArray(parsed) ? parsed : [];
          const [d1, d2] = minMaxDatesFromArray(arr, (v) => Number(v?.ts || 0));
          replaceDatedFile(getGexMarketDir(m[1]), `${m[1]}_vault`, d1, d2, '.json.gz', fs.readFileSync(full));
          fs.unlinkSync(full);
          migratedCount++;
        } catch {
          // keep untouched
        }
      }
    }

    // 4. `.state/gex_frames/*`
    const legacyFrames = path.join(LEGACY_STATE_DIR, 'gex_frames');
    if (fs.existsSync(legacyFrames)) {
      for (const f of fs.readdirSync(legacyFrames)) {
        const m = /^frames_([A-Z0-9_-]+)\.json\.gz$/.exec(f);
        if (!m) continue;
        const full = path.join(legacyFrames, f);
        try {
          const parsed = readJsonOrGz(full);
          const arr = Array.isArray(parsed) ? parsed : [];
          const [d1, d2] = minMaxDatesFromArray(arr, (fr) => Number(fr?.t || 0));
          replaceDatedFile(getGexMarketDir(m[1]), `${m[1]}_live_frames`, d1, d2, '.json.gz', fs.readFileSync(full));
          fs.unlinkSync(full);
          migratedCount++;
        } catch {
          // keep untouched
        }
      }
    }

    // 5. `.state/archives/*` (Binance 1m, aggTrades, Cboe vol, Yahoo spot daily)
    const legacyArch = path.join(LEGACY_STATE_DIR, 'archives');
    if (fs.existsSync(legacyArch)) {
      for (const f of fs.readdirSync(legacyArch)) {
        const full = path.join(legacyArch, f);
        const bm = /^binance_1m_([A-Z0-9]+)_(\d{4}-\d{2})\.json\.gz$/.exec(f);
        if (bm) {
          const ticker = resolveTickerFromBinancePair(bm[1]);
          moveAndDelete(full, path.join(getCandleBinanceDir(ticker), `${bm[1]}_1m_${bm[2]}.json.gz`));
          continue;
        }
        const am = /^binance_agg_([A-Z0-9]+)_(\d{4}-\d{2}-\d{2})\.json\.gz$/.exec(f);
        if (am) {
          const ticker = resolveTickerFromBinancePair(am[1]);
          moveAndDelete(full, path.join(getCandleAggTradesDir(ticker), `${am[1]}_aggTrades_${am[2]}.json.gz`));
          continue;
        }
        if (f === 'cboe_vol_cache.json.gz') {
          try {
            const parsed = readJsonOrGz(full) as { vixByDate?: Record<string, number> };
            const dates = Object.keys(parsed?.vixByDate || {}).sort();
            const d1 = dates[0] || '1990-01-02';
            const d2 = dates[dates.length - 1] || new Date().toISOString().slice(0, 10);
            replaceDatedFile(SPOT_DAILY_DIR, 'CBOE_VIX_VXN_VVIX_daily', d1, d2, '.json.gz', fs.readFileSync(full));
            fs.unlinkSync(full);
            migratedCount++;
          } catch {
            // keep untouched
          }
          continue;
        }
        const sm = /^spot_daily_(.+)\.json\.gz$/.exec(f);
        if (sm) {
          const ticker = resolveTickerFromYahooSym(sm[1]);
          try {
            const parsed = readJsonOrGz(full) as { bars?: Array<{ date?: string }> };
            const bars = Array.isArray(parsed?.bars) ? parsed.bars : [];
            const [d1, d2] = minMaxDatesFromArray(bars, (b) => String(b?.date || ''));
            replaceDatedFile(SPOT_DAILY_DIR, `${ticker}_spot_daily`, d1, d2, '.json.gz', fs.readFileSync(full));
            fs.unlinkSync(full);
            migratedCount++;
          } catch {
            // keep untouched
          }
        }
      }
    }

    // 6. `.state/backtest_store/*`
    const legacyBt = path.join(LEGACY_STATE_DIR, 'backtest_store');
    if (fs.existsSync(legacyBt)) {
      for (const f of fs.readdirSync(legacyBt)) {
        const full = path.join(legacyBt, f);
        const gm = /^greeks_(?:v\d+_)?([A-Z0-9]+)_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.json\.gz$/.exec(f);
        if (gm) {
          moveAndDelete(
            full,
            path.join(getBacktestDir(gm[1]), `${gm[1]}_greeks_${gm[2]}_to_${gm[3]}.json.gz`),
          );
          continue;
        }
        const sm =
          /^session_([A-Z0-9]+)_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})_([^_]+)_([^.]+)\.json\.gz$/.exec(f);
        if (sm) {
          moveAndDelete(
            full,
            path.join(getBacktestDir(sm[1]), `${sm[1]}_session_${sm[4]}_${sm[2]}_to_${sm[3]}_b${sm[5]}.json.gz`),
          );
        }
      }
    }

    removeEmptyDirs(LEGACY_STATE_DIR);
  } catch (err) {
    console.warn('[DataPaths] Migration warning:', err instanceof Error ? err.message : err);
  }

  if (migratedCount > 0) {
    console.log(`[DataPaths] Organized ${migratedCount} data file(s) into sorted data/ folders.`);
  }
  return { migratedCount };
}
