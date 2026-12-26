import {
  DUKASCOPY_MARKET_MAP,
  importDukascopyRange,
  listCachedDukascopyDays,
} from './dukascopyTicks.ts';
import {
  listCachedBinanceAggDays,
  syncBinanceAggTradesRange,
} from './historicalArchive.ts';
import { listCachedAlpacaOrderflowDays } from './alpacaOrderflow.ts';

export interface OrderflowBackfillTarget {
  symbol: 'NQ' | 'ES' | 'GC' | 'BTC';
  coin: string;
}

const DEFAULT_TARGETS: OrderflowBackfillTarget[] = [
  { symbol: 'NQ', coin: 'xyz:XYZ100' },
  { symbol: 'ES', coin: 'xyz:SP500' },
  { symbol: 'GC', coin: 'xyz:GOLD' },
  { symbol: 'BTC', coin: 'BTC' },
];

export interface MarketBackfillProgress {
  symbol: 'NQ' | 'ES' | 'GC' | 'BTC';
  candlesSynced: boolean;
  candlesTotal: number;
  candlesEarliestIso: string | null;
  dukascopyDays: number;
  dukascopyEarliest: string | null;
  dukascopyLatest: string | null;
  dukascopyDaysBehind: number | null;
  binanceAggDays: number;
  binanceAggEarliest: string | null;
  binanceAggLatest: string | null;
  binanceAggDaysBehind: number | null;
  alpacaDays: number;
  alpacaLatest: string | null;
  lastError: string | null;
}

export interface OrderflowBackfillStatus {
  running: boolean;
  phase: 'idle' | 'candles' | 'dukascopy' | 'binance_agg' | 'done';
  activeSymbol: string | null;
  activeDate: string | null;
  startedAt: string | null;
  updatedAt: string;
  dukascopyTargetDays: number;
  binanceAggTargetDays: number;
  candleMonths: number;
  newDukascopyDaysSaved: number;
  newBinanceAggDaysSaved: number;
  newCandleBarsAdded: number;
  markets: MarketBackfillProgress[];
}

export interface FeedLike {
  syncHistoricalArchive: (monthsBack?: number) => Promise<{
    bars_added: number;
    total_cached_all: number;
    earliest_iso: string | null;
  }>;
  getDataCoverage: () => {
    candles: {
      cached_bars_total: number;
      earliest_iso: string | null;
    };
  };
}

export type GetOrStartFeedFn = (coin: string) => Promise<FeedLike>;

let isWarmupStarted = false;
let activeRunPromise: Promise<void> | null = null;
let stopRequested = false;

function calcDaysBehind(latestDate: string | null): number | null {
  if (!latestDate || !/^\d{4}-\d{2}-\d{2}$/.test(latestDate)) return null;
  const todayUtc = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const dUtc = Date.parse(`${latestDate}T00:00:00Z`);
  if (!Number.isFinite(dUtc)) return null;
  return Math.max(0, Math.round((todayUtc - dUtc) / 86_400_000));
}

const status: OrderflowBackfillStatus = {
  running: false,
  phase: 'idle',
  activeSymbol: null,
  activeDate: null,
  startedAt: null,
  updatedAt: new Date().toISOString(),
  dukascopyTargetDays: 21,
  binanceAggTargetDays: 7,
  candleMonths: 12,
  newDukascopyDaysSaved: 0,
  newBinanceAggDaysSaved: 0,
  newCandleBarsAdded: 0,
  markets: DEFAULT_TARGETS.map((t) => ({
    symbol: t.symbol,
    candlesSynced: false,
    candlesTotal: 0,
    candlesEarliestIso: null,
    dukascopyDays: 0,
    dukascopyEarliest: null,
    dukascopyLatest: null,
    dukascopyDaysBehind: null,
    binanceAggDays: 0,
    binanceAggEarliest: null,
    binanceAggLatest: null,
    binanceAggDaysBehind: null,
    alpacaDays: 0,
    alpacaLatest: null,
    lastError: null,
  })),
};

function touch() {
  status.updatedAt = new Date().toISOString();
}

function getMarketProgress(symbol: 'NQ' | 'ES' | 'GC' | 'BTC'): MarketBackfillProgress {
  let row = status.markets.find((m) => m.symbol === symbol);
  if (!row) {
    row = {
      symbol,
      candlesSynced: false,
      candlesTotal: 0,
      candlesEarliestIso: null,
      dukascopyDays: 0,
      dukascopyEarliest: null,
      dukascopyLatest: null,
      dukascopyDaysBehind: null,
      binanceAggDays: 0,
      binanceAggEarliest: null,
      binanceAggLatest: null,
      binanceAggDaysBehind: null,
      alpacaDays: 0,
      alpacaLatest: null,
      lastError: null,
    };
    status.markets.push(row);
  }
  return row;
}

function refreshDiskCounts() {
  for (const t of DEFAULT_TARGETS) {
    const row = getMarketProgress(t.symbol);
    const dkDays = DUKASCOPY_MARKET_MAP[t.symbol] ? listCachedDukascopyDays(t.symbol) : [];
    row.dukascopyDays = dkDays.length;
    row.dukascopyEarliest = dkDays[0] || null;
    row.dukascopyLatest = dkDays.length > 0 ? dkDays[dkDays.length - 1] : null;
    row.dukascopyDaysBehind = calcDaysBehind(row.dukascopyLatest);

    const bnDays = t.symbol === 'BTC' || t.symbol === 'GC' ? listCachedBinanceAggDays(t.symbol) : [];
    row.binanceAggDays = bnDays.length;
    row.binanceAggEarliest = bnDays[0] || null;
    row.binanceAggLatest = bnDays.length > 0 ? bnDays[bnDays.length - 1] : null;
    row.binanceAggDaysBehind = calcDaysBehind(row.binanceAggLatest);

    const alpDays = t.symbol === 'BTC' ? [] : listCachedAlpacaOrderflowDays(t.symbol);
    row.alpacaDays = alpDays.length;
    row.alpacaLatest = alpDays.length > 0 ? alpDays[alpDays.length - 1] : null;
  }
  touch();
}

function buildBackwardDates(daysBack: number, skipSaturday: boolean): string[] {
  const out: string[] = [];
  const todayUtc = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  let offset = 1;
  while (out.length < daysBack && offset < daysBack * 2 + 30) {
    const ts = todayUtc - offset * 86_400_000;
    offset += 1;
    const dt = new Date(ts);
    if (skipSaturday && dt.getUTCDay() === 6) continue;
    out.push(dt.toISOString().slice(0, 10));
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runBackfillPipeline(
  getOrStartFeed: GetOrStartFeedFn,
  opts: {
    dukascopyDays: number;
    binanceAggDays: number;
    candleMonths: number;
    symbols?: Array<'NQ' | 'ES' | 'GC' | 'BTC'>;
  },
): Promise<void> {
  const targetSet = opts.symbols?.length ? new Set(opts.symbols) : null;
  const targets = DEFAULT_TARGETS.filter((t) => !targetSet || targetSet.has(t.symbol));

  stopRequested = false;
  status.running = true;
  status.startedAt = new Date().toISOString();
  status.dukascopyTargetDays = opts.dukascopyDays;
  status.binanceAggTargetDays = opts.binanceAggDays;
  status.candleMonths = opts.candleMonths;
  refreshDiskCounts();

  try {
    // Stage 1: Free zero-key Dukascopy tick-by-tick Bid/Ask proxy backfill (NQ, ES, GC, BTC)
    // Walks newest-first so footprint counts expand immediately without waiting behind multi-TF candle syncs.
    if (opts.dukascopyDays > 0 && !stopRequested) {
      status.phase = 'dukascopy';
      const dukTargets = targets.filter((t) => Boolean(DUKASCOPY_MARKET_MAP[t.symbol]));

      for (const t of dukTargets) {
        if (stopRequested) break;
        const row = getMarketProgress(t.symbol);
        const spec = DUKASCOPY_MARKET_MAP[t.symbol];
        if (!spec) continue;
        const dates = buildBackwardDates(opts.dukascopyDays, t.symbol !== 'BTC');
        const cachedSet = new Set(listCachedDukascopyDays(t.symbol));
        let consecutiveEmptyOrFail = 0;

        for (const d of dates) {
          if (stopRequested) break;
          if (cachedSet.has(d)) {
            consecutiveEmptyOrFail = 0;
            continue;
          }
          if (d < spec.earliestDate) break;
          status.activeSymbol = t.symbol;
          status.activeDate = d;
          touch();
          try {
            const res = await importDukascopyRange(t.symbol, d, d);
            if (res.daysSaved > 0) {
              status.newDukascopyDaysSaved += res.daysSaved;
              cachedSet.add(d);
              consecutiveEmptyOrFail = 0;
              refreshDiskCounts();
              await sleep(550);
            } else {
              consecutiveEmptyOrFail += 1;
              await sleep(250);
            }
          } catch (err) {
            row.lastError = err instanceof Error ? err.message : `Dukascopy ${d} failed`;
            consecutiveEmptyOrFail += 1;
            await sleep(1100);
          }
          if (consecutiveEmptyOrFail >= 8) {
            row.lastError = `Paused Dukascopy backfill for ${t.symbol} after ${consecutiveEmptyOrFail} empty/failed days`;
            touch();
            break;
          }
        }
      }
    }

    // Stage 2: Free zero-key Binance Vision daily aggTrades ZIPs (exact taker-buy/sell ticks for BTC & GC/PAXGUSDT)
    if (opts.binanceAggDays > 0 && !stopRequested) {
      status.phase = 'binance_agg';
      const bnTargets = targets.filter((t) => t.symbol === 'BTC' || t.symbol === 'GC');
      const dates = buildBackwardDates(opts.binanceAggDays, false);

      for (const t of bnTargets) {
        if (stopRequested) break;
        const row = getMarketProgress(t.symbol);
        const minDate = t.symbol === 'BTC' ? '2017-08-17' : '2020-09-01';
        const cachedSet = new Set(listCachedBinanceAggDays(t.symbol));
        let consecutiveFail = 0;

        for (const d of dates) {
          if (stopRequested) break;
          if (d < minDate) break;
          if (cachedSet.has(d)) {
            consecutiveFail = 0;
            continue;
          }
          status.activeSymbol = t.symbol;
          status.activeDate = d;
          touch();
          try {
            const res = await syncBinanceAggTradesRange(t.symbol, d, d, 'spot');
            if (res.daysSynced > 0) {
              status.newBinanceAggDaysSaved += res.daysSynced;
              cachedSet.add(d);
              consecutiveFail = 0;
              refreshDiskCounts();
              await sleep(380);
            } else {
              consecutiveFail += 1;
              await sleep(250);
            }
          } catch (err) {
            row.lastError = err instanceof Error ? err.message : `Binance aggTrades ${d} failed`;
            consecutiveFail += 1;
            await sleep(1100);
          }
          if (consecutiveFail >= 6) {
            row.lastError = `Paused Binance aggTrades backfill for ${t.symbol} after ${consecutiveFail} failures`;
            touch();
            break;
          }
        }
      }
    }

    // Stage 3: Sync free multi-timeframe candle history (1m..1M) across selected markets
    if (!stopRequested) {
      status.phase = 'candles';
      touch();
      for (const t of targets) {
        if (stopRequested) break;
        const row = getMarketProgress(t.symbol);
        status.activeSymbol = t.symbol;
        status.activeDate = '1m–1M';
        touch();
        try {
          const feed = await getOrStartFeed(t.coin);
          const res = await feed.syncHistoricalArchive(opts.candleMonths);
          row.candlesSynced = true;
          row.candlesTotal = res.total_cached_all;
          row.candlesEarliestIso = res.earliest_iso;
          row.lastError = null;
          status.newCandleBarsAdded += Math.max(0, res.bars_added || 0);
        } catch (err) {
          row.lastError = err instanceof Error ? err.message : 'Candle sync failed';
        }
        touch();
        await sleep(250);
      }
    }

    refreshDiskCounts();
    status.phase = 'done';
    status.activeSymbol = null;
    status.activeDate = null;
  } finally {
    status.running = false;
    activeRunPromise = null;
    touch();
  }
}

export function getOrderflowBackfillStatus(): OrderflowBackfillStatus {
  refreshDiskCounts();
  return {
    ...status,
    markets: status.markets.map((m) => ({ ...m })),
  };
}

export function stopOrderflowBackfill(): OrderflowBackfillStatus {
  stopRequested = true;
  return getOrderflowBackfillStatus();
}

export function triggerDeeperOrderflowBackfill(
  getOrStartFeed: GetOrStartFeedFn,
  opts?: {
    dukascopyDays?: number;
    binanceAggDays?: number;
    candleMonths?: number;
    symbols?: Array<'NQ' | 'ES' | 'GC' | 'BTC'>;
  },
): { started: boolean; status: OrderflowBackfillStatus } {
  if (activeRunPromise) {
    return { started: false, status: getOrderflowBackfillStatus() };
  }
  const dukascopyDays = Math.max(0, Math.min(2500, Math.round(opts?.dukascopyDays ?? 30)));
  const binanceAggDays = Math.max(0, Math.min(2500, Math.round(opts?.binanceAggDays ?? 14)));
  const candleMonths = Math.max(1, Math.min(120, Math.round(opts?.candleMonths ?? 24)));
  activeRunPromise = runBackfillPipeline(getOrStartFeed, {
    dukascopyDays,
    binanceAggDays,
    candleMonths,
    symbols: opts?.symbols,
  });
  return { started: true, status: getOrderflowBackfillStatus() };
}

export function startBackgroundFreeOrderflowWarmup(getOrStartFeed: GetOrStartFeedFn): void {
  if (isWarmupStarted) return;
  isWarmupStarted = true;
  refreshDiskCounts();
  setTimeout(() => {
    if (activeRunPromise) return;
    console.log('[FreeOrderflowBackfill] Starting automatic zero-key multi-TF + tick expansion (NQ/ES/GC/BTC)...');
    activeRunPromise = runBackfillPipeline(getOrStartFeed, {
      dukascopyDays: 21,
      binanceAggDays: 7,
      candleMonths: 12,
    });
  }, 6_000);
}
