import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import {
  ensureDataDirs,
  findLatestFileByPrefix,
  getCandleBarsDir,
  getCandleTicksDir,
  getConfigFilePath,
  replaceDatedFile,
  resolveTickerFromCoinKey,
  tsToIsoDate,
} from './dataPaths.ts';
import type {
  CmeFeedAdapterId,
  CmeFeedStatusResponse,
  DepthHistoryFrame,
  DomAnomalyAlert,
  OrderflowCandle,
  OrderflowCandleLevel,
  OrderflowTimeframe,
} from '../src/lib/quantMath.ts';
import {
  fetchBinanceDailyAggTradesZip,
  fetchBinanceMonthly1mZip,
  fetchBinanceRestKlines,
  fetchOkxCandles,
  listCachedBinanceAggDays,
  loadCachedBinanceAggTicksInRange,
} from './historicalArchive.ts';
import {
  listCachedDukascopyDays,
  loadDukascopy1mBarsInRange,
  loadDukascopyTicksInRange,
} from './dukascopyTicks.ts';
import {
  listCachedAlpacaOrderflowDays,
  loadAlpacaOrderflow1mBarsInRange,
  loadAlpacaOrderflowTicksInRange,
} from './alpacaOrderflow.ts';

export const SUPPORTED_TIMEFRAMES: OrderflowTimeframe[] = [
  '1s',
  '5s',
  '15s',
  '30s',
  '1m',
  '5m',
  '15m',
  '30m',
  '1h',
  '4h',
  '1d',
  '1w',
  '1M',
];

const TF_MS: Record<OrderflowTimeframe, number> = {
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

const REST_TF_SET = new Set<OrderflowTimeframe>(['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M']);
const MAX_PERSISTED_TICKS = 1_000_000;
const TICK_RETENTION_MS = 30 * 86_400_000;
const MAX_PERSISTED_BARS = 560_000;

interface RawTradeTick {
  px: number;
  sz: number;
  aggressor: 'ASK_BUY' | 'BID_SELL';
  time: number;
}

interface RawBar {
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

type UpdateListener = () => void;

function decodeYahooPricingProto(b64: string): { id?: string; price?: number; time?: number; dayVolume?: number } {
  const buf = Buffer.from(b64, 'base64');
  let pos = 0;
  const readVarint = (): bigint => {
    let res = 0n;
    let shift = 0n;
    while (pos < buf.length) {
      const byte = BigInt(buf[pos++]);
      res |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) break;
      shift += 7n;
    }
    return res;
  };
  const out: { id?: string; price?: number; time?: number; dayVolume?: number } = {};
  while (pos < buf.length) {
    const tag = Number(readVarint());
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const v = readVarint();
      const sint = (v >> 1n) ^ -(v & 1n);
      if (field === 3) out.time = Number(sint);
      else if (field === 9) out.dayVolume = Number(sint);
    } else if (wire === 5) {
      if (pos + 4 > buf.length) break;
      const f = buf.readFloatLE(pos);
      pos += 4;
      if (field === 2) out.price = f;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
    } else if (wire === 2) {
      const len = Number(readVarint());
      if (pos + len > buf.length) break;
      const str = buf.subarray(pos, pos + len).toString('utf8');
      pos += len;
      if (field === 1) out.id = str;
    } else {
      break;
    }
  }
  return out;
}

export class HyperliquidInstrumentFeed {
  public readonly coin: string;
  public bestBid = 0;
  public bestAsk = 0;
  public nqSpot = 0;
  public lastTradePx = 0;
  public nqSource = '';
  public cvd = 0;
  public domTopBids: { price: number; size: number }[] = [];
  public domTopAsks: { price: number; size: number }[] = [];
  public recentTrades: {
    price: number;
    size: number;
    aggressor: 'ASK_BUY' | 'BID_SELL';
    tick_delta: number;
    time: number;
  }[] = [];
  public imbalances: Array<{ type: string; price: number; ratio: number; time: number }> = [];
  public absorptions: Array<{ side: string; price: number; exec_vol: number; reloaded_size: number; time: number }> = [];
  public domAnomalies: DomAnomalyAlert[] = [];
  public wsConnected = false;
  public lastTickAtMs = 0;
  public lastAccessMs = Date.now();
  public lastError = '';

  private liveTicks: RawTradeTick[] = [];
  private fullDomBids: { price: number; size: number }[] = [];
  private fullDomAsks: { price: number; size: number }[] = [];
  private depthHistory: DepthHistoryFrame[] = [];
  private lastDepthSnapshotMs = 0;
  private icebergStreakByKey = new Map<string, { count: number; lastTs: number }>();
  private trackedRestingWalls = new Map<string, { price: number; side: 'BID' | 'ASK'; size: number; ts: number }>();
  private fineBook: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } = {
    bids: [],
    asks: [],
  };
  private midBook: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } = {
    bids: [],
    asks: [],
  };
  private deepBook: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } = {
    bids: [],
    asks: [],
  };
  private prevBookBidSizes = new Map<number, number>();
  private prevBookAskSizes = new Map<number, number>();
  private recentVolAtPrice = new Map<number, { buyVol: number; sellVol: number; ts: number }>();
  private candleCache = new Map<string, { fetchedAt: number; bars: RawBar[] }>();
  private globalVolCache = new Map<
    string,
    {
      fetchedAt: number;
      sourceSuffix: string;
      map: Map<number, { baseVol: number; quoteVol: number; takerBuyQuoteVol?: number }>;
    }
  >();
  private listeners = new Set<UpdateListener>();
  private ws: WebSocket | null = null;
  private hlBookWs: WebSocket | null = null;
  private hlBookReconnectTimer: NodeJS.Timeout | null = null;
  private hlBookPingTimer: NodeJS.Timeout | null = null;
  private binanceDepthTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private cmePollTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private notifyTimer: NodeJS.Timeout | null = null;
  private startPromise: Promise<void> | null = null;
  private stopped = false;
  private tickFilePath: string;
  private barsDir: string;
  private safeCoin: string;
  private dirtyTicks = false;
  private persistedBarsByTf = new Map<string, Map<number, RawBar>>();
  private histTickCache = new Map<string, RawTradeTick[]>();
  private lastYahooDayVol = 0;
  public authoritativeYahooSpot = 0;
  private lastYahooMetaTimeMs = 0;
  private cmeBasisOffset = 0;
  private lastCmeBasisUpdateMs = 0;
  private hlBridgeLastMsgMs = 0;
  private lastExternalIngestMs = 0;
  private hlBridge1mBars: RawBar[] = [];
  private lastHl1mPollMs = 0;
  private binanceDepthInFlight = false;
  private binanceDepthBackoffMs = 15_000;
  private binanceDepthNextAllowedMs = 0;
  private cmePollInFlight = false;
  private cmePollBackoffUntilMs = 0;

  constructor(coin: string) {
    this.coin = coin;
    this.safeCoin = coin.toLowerCase().replace(/[^a-z0-9]/g, '_');
    const src = this.resolveArchiveSource();
    this.nqSource = src.binancePair
      ? `binance_${src.binancePair.toLowerCase()}`
      : src.yahooSymbol
        ? `cme_${src.yahooSymbol.toLowerCase().replace(/[^a-z0-9]/g, '_')}`
        : `hyperliquid_${this.safeCoin}`;
    ensureDataDirs();
    const ticker = resolveTickerFromCoinKey(coin);
    this.barsDir = getCandleBarsDir(ticker);
    const ticksDir = getCandleTicksDir(ticker);
    this.tickFilePath =
      findLatestFileByPrefix(ticksDir, `${ticker}_ticks_`, '.json', '_legacy_') ||
      path.join(ticksDir, `${ticker}_ticks_${tsToIsoDate(Date.now())}.json`);
    this.loadPersistedTicks();
  }

  private get isBinancePrimary(): boolean {
    return Boolean(this.resolveArchiveSource().binancePair);
  }

  private get isCmePrimary(): boolean {
    const src = this.resolveArchiveSource();
    return !src.binancePair && (src.yahooSymbol === 'NQ=F' || src.yahooSymbol === 'ES=F' || src.yahooSymbol === 'GC=F');
  }

  private snapPrice(px: number): number {
    if (!Number.isFinite(px) || px <= 0) return 0;
    const { binancePair, yahooSymbol } = this.resolveArchiveSource();
    if (binancePair) return Number(px.toFixed(2));
    if (yahooSymbol === 'NQ=F' || yahooSymbol === 'ES=F') return Math.round(px * 4) / 4;
    if (yahooSymbol === 'GC=F') return Math.round(px * 10) / 10;
    return Number(px.toFixed(4));
  }

  public isMarketOpen(tsMs: number = Date.now()): boolean {
    if (!this.isCmePrimary) return true;
    return this.isCmeGlobexOpen(tsMs);
  }

  private isCmeGlobexOpen(tsMs: number = Date.now()): boolean {
    if (!this.isCmePrimary) return true;
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        month: 'numeric',
        day: 'numeric',
        weekday: 'short',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
      }).formatToParts(new Date(tsMs));
      const month = Number(parts.find((p) => p.type === 'month')?.value || 0);
      const day = Number(parts.find((p) => p.type === 'day')?.value || 0);
      const wd = parts.find((p) => p.type === 'weekday')?.value || '';
      const hr = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
      const mn = Number(parts.find((p) => p.type === 'minute')?.value || 0);
      const mins = hr * 60 + mn;
      if (wd === 'Sat') return false;
      if (wd === 'Fri' && mins >= 17 * 60) return false;
      if (wd === 'Sun' && mins < 18 * 60) return false;
      if (mins >= 17 * 60 && mins < 18 * 60) return false;

      // Major CME holiday full closures & 13:00 ET early closes (keeps final 13:00 ET / 18:00 UTC bar)
      if (month === 12 && day === 24 && mins > 13 * 60) return false; // Christmas Eve early close
      if (month === 12 && day === 25 && mins < 18 * 60) return false; // Christmas Day
      if (month === 1 && day === 1 && mins < 18 * 60) return false; // New Year's Day
      if (month === 7 && day === 3 && wd !== 'Sat' && wd !== 'Sun' && mins > 13 * 60) return false; // July 3 early close
      if (month === 7 && day === 4 && mins < 18 * 60) return false; // Independence Day
      // US Thanksgiving (4th Thursday of November) & Black Friday early close
      if (month === 11 && wd === 'Thu' && day >= 22 && day <= 28 && mins > 13 * 60) return false;
      if (month === 11 && wd === 'Fri' && day >= 23 && day <= 29 && mins > 13 * 60 + 15) return false;

      return true;
    } catch {
      return true;
    }
  }

  private isYahooSessionFresh(nowMs: number = Date.now()): boolean {
    if (!this.isCmePrimary) return true;
    if (this.lastYahooMetaTimeMs <= 0) return true;
    return nowMs - this.lastYahooMetaTimeMs <= 45 * 60_000;
  }

  private hasActiveExternalCmeBridge(nowMs: number = Date.now()): boolean {
    return nowMs - this.lastExternalIngestMs < 15_000;
  }

  private isCmeHlBridgeActive(nowMs: number = Date.now()): boolean {
    return (
      this.isCmePrimary &&
      !this.hasActiveExternalCmeBridge(nowMs) &&
      this.isCmeGlobexOpen(nowMs) &&
      this.isYahooSessionFresh(nowMs) &&
      Math.abs(this.cmeBasisOffset) > 0 &&
      nowMs - this.hlBridgeLastMsgMs < 20_000
    );
  }

  private updateCmeBasisFromBars(yBars: RawBar[], hlBars: RawBar[]) {
    if (!this.isCmePrimary || !yBars.length || !hlBars.length) return;
    const now = Date.now();
    if (this.cmeBasisOffset !== 0 && now - this.lastCmeBasisUpdateMs < 10_000) return;

    const hlByTs = new Map<number, RawBar>();
    for (const hb of hlBars) {
      if (hb.c > 0) hlByTs.set(hb.t, hb);
    }
    const diffs: number[] = [];
    for (let i = yBars.length - 1; i >= 0 && diffs.length < 14; i--) {
      const yb = yBars[i];
      if (!yb || yb.c <= 0) continue;
      if (yb.v <= 0 && Math.abs(yb.h - yb.l) <= 1e-6) continue;
      const hb = hlByTs.get(yb.t);
      if (hb && hb.c > 0) {
        const diff = yb.c - hb.c;
        if (Math.abs(diff) / yb.c < 0.08) {
          diffs.push(diff);
        }
      }
    }
    if (!diffs.length) return;
    diffs.sort((a, b) => a - b);
    const medDiff = diffs[Math.floor(diffs.length * 0.5)];
    if (this.cmeBasisOffset === 0) {
      this.cmeBasisOffset = medDiff;
    } else {
      const blended = this.cmeBasisOffset * 0.85 + medDiff * 0.15;
      const maxDrift = Math.max(Math.abs(medDiff) * 0.05, 2.5);
      const delta = blended - this.cmeBasisOffset;
      this.cmeBasisOffset += Math.max(-maxDrift, Math.min(maxDrift, delta));
    }
    this.lastCmeBasisUpdateMs = now;
  }

  private getRebasedHlBars(hlBars: RawBar[], afterTs: number): RawBar[] {
    if (!this.isCmePrimary || Math.abs(this.cmeBasisOffset) <= 0) return [];
    const offset = this.cmeBasisOffset;
    const out: RawBar[] = [];
    for (const hb of hlBars) {
      if (hb.t <= afterTs || hb.c <= 0) continue;
      const o = this.snapPrice(hb.o + offset);
      const h = this.snapPrice(hb.h + offset);
      const l = this.snapPrice(hb.l + offset);
      const c = this.snapPrice(hb.c + offset);
      if (o <= 0 || c <= 0) continue;
      out.push({
        t: hb.t,
        T: hb.T,
        o,
        h: Math.max(o, h, l, c),
        l: Math.min(o, h, l, c),
        c,
        v: Number.isFinite(hb.v) && hb.v > 0 ? hb.v : 0,
        n: hb.n || 0,
      });
    }
    return out;
  }

  private loadPersistedTicks() {
    try {
      if (fs.existsSync(this.tickFilePath)) {
        const raw = JSON.parse(fs.readFileSync(this.tickFilePath, 'utf-8'));
        if (Array.isArray(raw)) {
          const cutoff = Date.now() - TICK_RETENTION_MS;
          this.liveTicks = raw
            .filter((t: any) => t && Number(t.px) > 0 && Number(t.sz) > 0 && Number(t.time) >= cutoff)
            .slice(-MAX_PERSISTED_TICKS);
        }
      }
    } catch {
      // ignore corrupt tick cache
    }
  }

  private flushPersistedTicks() {
    if (this.dirtyTicks && this.liveTicks.length > 0) {
      try {
        const ticker = resolveTickerFromCoinKey(this.coin);
        const cutoff = Date.now() - TICK_RETENTION_MS;
        const toSave = this.liveTicks.filter((t) => t.time >= cutoff).slice(-MAX_PERSISTED_TICKS);
        if (toSave.length > 0) {
          const d1 = tsToIsoDate(toSave[0].time);
          const d2 = tsToIsoDate(toSave[toSave.length - 1].time);
          this.tickFilePath = replaceDatedFile(
            getCandleTicksDir(ticker),
            `${ticker}_ticks`,
            d1,
            d2,
            '.json',
            JSON.stringify(toSave),
          );
        }
        this.dirtyTicks = false;
      } catch {
        // ignore disk write issues
      }
    }
  }

  private snapBarTs(tf: string, rawT: number): { t: number; T: number } {
    const stepMs = TF_MS[tf as OrderflowTimeframe] || 60_000;
    if (tf === '1d') {
      const iso = new Date(rawT).toISOString().slice(0, 10);
      const t = Date.parse(`${iso}T00:00:00Z`);
      return { t, T: t + 86_399_999 };
    }
    if (tf === '1w') {
      const d = new Date(rawT);
      const shift = (d.getUTCDay() + 6) % 7;
      const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - shift);
      return { t, T: t + 7 * 86_400_000 - 1 };
    }
    if (tf === '1M') {
      const d = new Date(rawT);
      const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      const nextM = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      return { t, T: nextM - 1 };
    }
    const t = Math.floor(rawT / stepMs) * stepMs;
    return { t, T: t + stepMs - 1 };
  }

  /**
   * Sort and deduplicate bars by timestamp, enforce high/low bounds, and stitch
   * consecutive intraday candles (`1s`..`4h`) cleanly so each bar opens at prior close
   * while preserving genuine weekend/session-halt gaps (> 1.5 bars or > 0.4%).
   */
  private normalizeContinuousBars(bars: RawBar[], tf: OrderflowTimeframe): RawBar[] {
    if (bars.length === 0) return bars;
    const sorted = [...bars].sort((a, b) => a.t - b.t);
    const dedup = new Map<number, RawBar>();
    for (const b of sorted) {
      if (b.c > 0 && b.o > 0) {
        dedup.set(b.t, {
          ...b,
          h: Math.max(b.h, b.o, b.c),
          l: Math.min(b.l, b.o, b.c),
        });
      }
    }
    const out = [...dedup.values()];
    const tfMs = TF_MS[tf] || 60_000;
    if (tfMs <= 4 * 3_600_000) {
      for (let i = 1; i < out.length; i++) {
        const prev = out[i - 1];
        const cur = out[i];
        const gapMs = cur.t - prev.t;
        if (gapMs > 0 && gapMs <= tfMs * 1.5 && prev.c > 0) {
          const openDiffPct = Math.abs(cur.o - prev.c) / Math.max(prev.c, 1);
          if (openDiffPct <= 0.004) {
            cur.o = prev.c;
            cur.h = Math.max(cur.h, cur.o, cur.c);
            cur.l = Math.min(cur.l, cur.o, cur.c);
          }
        }
      }
    }
    return out;
  }

  private mergeRawBar(map: Map<number, RawBar>, tf: string, rawBar: RawBar, isAuthoritative = false) {
    if (!Number.isFinite(rawBar.t) || rawBar.c <= 0 || rawBar.o <= 0 || rawBar.h <= 0 || rawBar.l <= 0) return;
    const { t, T } = this.snapBarTs(tf, rawBar.t);
    const bar: RawBar = {
      ...rawBar,
      t,
      T,
      h: Math.max(rawBar.o, rawBar.h, rawBar.l, rawBar.c),
      l: Math.min(rawBar.o, rawBar.h, rawBar.l, rawBar.c),
      v: Number.isFinite(rawBar.v) && rawBar.v > 0 ? rawBar.v : 0,
    };
    const prev = map.get(t);
    if (!prev) {
      map.set(t, bar);
      return;
    }
    const { t: curOpenBucket } = this.snapBarTs(tf, Date.now());
    const isClosedBar = t < curOpenBucket;
    if (isAuthoritative) {
      // Authoritative exchange REST bar updates partial/mid-minute cached OHLC accurately while retaining richer taker/quote fields
      map.set(t, {
        t,
        T,
        o: bar.o,
        h: bar.h,
        l: bar.l,
        c: bar.c,
        v: bar.v > 0 ? bar.v : prev.v,
        n: Math.max(prev.n || 0, bar.n || 0),
        quoteVol:
          bar.quoteVol !== undefined && bar.quoteVol > 0
            ? Math.max(prev.quoteVol || 0, bar.quoteVol)
            : prev.quoteVol,
        takerBuyQuoteVol:
          bar.takerBuyQuoteVol !== undefined && bar.takerBuyQuoteVol > 0
            ? Math.max(prev.takerBuyQuoteVol || 0, bar.takerBuyQuoteVol)
            : prev.takerBuyQuoteVol,
      });
      return;
    }
    if (
      isClosedBar &&
      prev.o === bar.o &&
      prev.h === bar.h &&
      prev.l === bar.l &&
      prev.c === bar.c &&
      prev.v >= bar.v &&
      (!bar.takerBuyQuoteVol || prev.takerBuyQuoteVol)
    ) {
      return;
    }
    const useNewVol = bar.v > 0 && bar.v >= prev.v;
    map.set(t, {
      t,
      T,
      o: prev.o,
      h: Math.max(prev.h, bar.h),
      l: Math.min(prev.l, bar.l),
      c: bar.c,
      v: useNewVol ? bar.v : prev.v,
      n: Math.max(prev.n || 0, bar.n || 0),
      quoteVol:
        bar.quoteVol !== undefined && bar.quoteVol > 0
          ? Math.max(prev.quoteVol || 0, bar.quoteVol)
          : prev.quoteVol,
      takerBuyQuoteVol:
        bar.takerBuyQuoteVol !== undefined && bar.takerBuyQuoteVol > 0
          ? Math.max(prev.takerBuyQuoteVol || 0, bar.takerBuyQuoteVol)
          : prev.takerBuyQuoteVol,
    });
  }

  private getLocalBarsMap(tf: string): Map<number, RawBar> {
    let map = this.persistedBarsByTf.get(tf);
    if (!map) {
      map = new Map<number, RawBar>();
      const ticker = resolveTickerFromCoinKey(this.coin);
      const gzPath = findLatestFileByPrefix(this.barsDir, `${ticker}_${tf}_`, '.json.gz');
      const jsonPath = findLatestFileByPrefix(this.barsDir, `${ticker}_${tf}_`, '.json');
      try {
        let raw: any = null;
        if (gzPath && fs.existsSync(gzPath)) {
          raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf-8'));
        } else if (jsonPath && fs.existsSync(jsonPath)) {
          raw = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
        }
        if (Array.isArray(raw)) {
          for (const b of raw) {
            if (b && Number.isFinite(Number(b.t))) {
              const v = Number(b.v || 0);
              const h = Number(b.h);
              const l = Number(b.l);
              // Drop stale unaligned flat zero-volume dot artifacts left over from earlier intra-minute Yahoo polls
              if (v <= 0 && Math.abs(h - l) <= 1e-6) continue;
              const tNum = Number(b.t);
              const isIntradayTf = tf !== '1d' && tf !== '1w' && tf !== '1M';
              if (this.isCmePrimary && isIntradayTf && !this.isCmeGlobexOpen(tNum)) continue;
              // Never load fractional-volume crypto spot bars (PAXGUSDT/XAUT) into CME GC=F cache
              if (this.isCmePrimary && this.coin === 'xyz:GOLD' && !Number.isInteger(v)) continue;
              this.mergeRawBar(map, tf, {
                t: tNum,
                T: Number(b.T),
                o: Number(b.o),
                h,
                l,
                c: Number(b.c),
                v,
                n: Number(b.n || 0),
                ...(Number.isFinite(Number(b.quoteVol)) ? { quoteVol: Number(b.quoteVol) } : {}),
                ...(Number.isFinite(Number(b.takerBuyQuoteVol))
                  ? { takerBuyQuoteVol: Number(b.takerBuyQuoteVol) }
                  : {}),
              });
            }
          }
        }
      } catch {
        // ignore corrupt bar file
      }
      this.persistedBarsByTf.set(tf, map);
    }
    return map;
  }

  private saveLocalBars(tf: string, newBars: RawBar[], isAuthoritative = false) {
    if (!newBars.length) return;
    const map = this.getLocalBarsMap(tf);
    const beforeSize = map.size;
    let changed = false;
    const isIntradayTf = tf !== '1d' && tf !== '1w' && tf !== '1M';
    for (const b of newBars) {
      if (b.v <= 0 && Math.abs(b.h - b.l) <= 1e-6) continue;
      if (this.isCmePrimary && isIntradayTf && !this.isCmeGlobexOpen(b.t)) continue;
      if (this.isCmePrimary && this.coin === 'xyz:GOLD' && !Number.isInteger(b.v)) continue;
      const { t } = this.snapBarTs(tf, b.t);
      const prev = map.get(t);
      this.mergeRawBar(map, tf, b, isAuthoritative);
      const next = map.get(t);
      if (!prev || (next && (prev.o !== next.o || prev.c !== next.c || prev.v !== next.v || prev.h !== next.h || prev.l !== next.l))) {
        changed = true;
      }
    }
    if (!changed && map.size === beforeSize) return;
    try {
      fs.mkdirSync(this.barsDir, { recursive: true });
      const sorted = [...map.values()].sort((a, b) => a.t - b.t).slice(-MAX_PERSISTED_BARS);
      if (sorted.length < map.size) {
        map.clear();
        for (const b of sorted) map.set(b.t, b);
      }
      if (sorted.length > 0) {
        const ticker = resolveTickerFromCoinKey(this.coin);
        const d1 = tsToIsoDate(sorted[0].t);
        const d2 = tsToIsoDate(sorted[sorted.length - 1].t);
        replaceDatedFile(
          this.barsDir,
          `${ticker}_${tf}`,
          d1,
          d2,
          '.json.gz',
          zlib.gzipSync(JSON.stringify(sorted)),
        );
      }
    } catch {
      // ignore disk write issues
    }
  }

  public subscribeUpdates(listener: UpdateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore listener error
      }
    }
  }

  private scheduleNotify() {
    if (this.notifyTimer || this.stopped) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      if (!this.stopped) this.notify();
    }, 100);
  }

  public async start() {
    this.lastAccessMs = Date.now();
    if (this.startPromise) return this.startPromise;
    this.stopped = false;
    this.startPromise = (async () => {
      await this.seedInitialRest();
      if (!this.stopped) {
        this.connectWs();
        if (!this.flushTimer) {
          this.flushTimer = setInterval(() => this.flushPersistedTicks(), 5000);
        }
      }
    })();
    return this.startPromise;
  }

  public stop() {
    this.stopped = true;
    this.flushPersistedTicks();
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.cmePollTimer) {
      clearInterval(this.cmePollTimer);
      this.cmePollTimer = null;
    }
    if (this.hlBookReconnectTimer) {
      clearTimeout(this.hlBookReconnectTimer);
      this.hlBookReconnectTimer = null;
    }
    if (this.hlBookPingTimer) {
      clearInterval(this.hlBookPingTimer);
      this.hlBookPingTimer = null;
    }
    if (this.binanceDepthTimer) {
      clearInterval(this.binanceDepthTimer);
      this.binanceDepthTimer = null;
    }
    try {
      this.hlBookWs?.close();
    } catch {
      // ignore
    }
    this.hlBookWs = null;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    this.wsConnected = false;
  }

  private async seedInitialRest() {
    const { binancePair, yahooSymbol } = this.resolveArchiveSource();

    // 1. BTC: Official Binance Spot depth & aggTrades (matches TradingView BINANCE:BTCUSDT)
    if (binancePair) {
      try {
        const [depthRes, tradesRes] = await Promise.allSettled([
          fetch(`https://data-api.binance.vision/api/v3/depth?symbol=${binancePair}&limit=200`).then((r) => r.json()),
          fetch(`https://data-api.binance.vision/api/v3/aggTrades?symbol=${binancePair}&limit=100`).then((r) => r.json()),
        ]);
        if (depthRes.status === 'fulfilled' && Array.isArray(depthRes.value?.bids) && Array.isArray(depthRes.value?.asks)) {
          const bids = depthRes.value.bids.map((b: any) => ({ px: b[0], sz: b[1] }));
          const asks = depthRes.value.asks.map((a: any) => ({ px: a[0], sz: a[1] }));
          this.applyL2Book([bids, asks], 'deep');
          this.applyL2Book([bids.slice(0, 120), asks.slice(0, 120)], 'fine');
        }
        if (tradesRes.status === 'fulfilled' && Array.isArray(tradesRes.value)) {
          const sorted = [...tradesRes.value]
            .map((t: any) => ({
              px: Number(t.p),
              sz: Number(t.q),
              time: Number(t.T),
              side: t.m ? 'S' : 'B',
            }))
            .sort((a, b) => a.time - b.time);
          this.applyTrades(sorted, false);
        }
        this.nqSource = `binance_${binancePair.toLowerCase()}`;
        return;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : `Initial Binance seed error (${binancePair})`;
      }
    }

    // 2. NQ / ES / GC: Official CME Globex (NQ=F, ES=F, GC=F — matches TradingView NQ1!/ES1!/GC1!)
    // Plus live Hyperliquid xyz:* L2 orderbook + real-time trade stream smoothly rebased via matched CME carry basis
    if (this.isCmePrimary && yahooSymbol) {
      try {
        const now = Date.now();
        const [barsRes, hlBarsRes, bookFineRes, bookMidRes, bookDeepRes, tradesRes] = await Promise.allSettled([
          this.fetchYahooBars(yahooSymbol, '1m', now - 5 * 86_400_000, now + 60_000, false),
          this.fetchHyperliquidBars('1m', 90, now),
          fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'l2Book', coin: this.coin }),
          }).then((r) => r.json()),
          fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'l2Book', coin: this.coin, nSigFigs: 4 }),
          }).then((r) => r.json()),
          fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'l2Book', coin: this.coin, nSigFigs: 3 }),
          }).then((r) => r.json()),
          fetch('https://api.hyperliquid.xyz/info', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'recentTrades', coin: this.coin }),
          }).then((r) => r.json()),
        ]);

        const bars = barsRes.status === 'fulfilled' ? barsRes.value : [];
        const hlBars = hlBarsRes.status === 'fulfilled' ? hlBarsRes.value : [];
        if (hlBars.length > 0) {
          this.hlBridge1mBars = hlBars;
          this.lastHl1mPollMs = now;
        }
        if (bars.length > 0) {
          const settledBars = bars.filter((b) => b.v > 0);
          this.saveLocalBars('1m', settledBars.length ? settledBars : bars.slice(0, -1), true);
          this.updateCmeBasisFromBars(bars, hlBars);
          const lastBar = bars[bars.length - 1];
          const lastPx = this.authoritativeYahooSpot > 0 ? this.snapPrice(this.authoritativeYahooSpot) : lastBar.c;
          if (lastPx > 0 && this.nqSpot <= 0) {
            this.lastTradePx = lastPx;
            this.nqSpot = lastPx;
            this.bestBid = lastPx;
            this.bestAsk = lastPx;
            this.lastTickAtMs = Math.max(this.lastTickAtMs, lastBar.T);
          }
        }
        this.nqSource = `cme_${yahooSymbol.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;

        if (bookDeepRes.status === 'fulfilled' && Array.isArray(bookDeepRes.value?.levels)) {
          this.applyL2Book(bookDeepRes.value.levels, 'deep');
        }
        if (bookMidRes.status === 'fulfilled' && Array.isArray(bookMidRes.value?.levels)) {
          this.applyL2Book(bookMidRes.value.levels, 'mid');
        }
        if (bookFineRes.status === 'fulfilled' && Array.isArray(bookFineRes.value?.levels)) {
          this.applyL2Book(bookFineRes.value.levels, 'fine');
        }
        if (
          tradesRes.status === 'fulfilled' &&
          Array.isArray(tradesRes.value) &&
          this.isCmeGlobexOpen(now) &&
          Math.abs(this.cmeBasisOffset) > 0
        ) {
          const sorted = [...tradesRes.value]
            .sort((a: any, b: any) => Number(a.time || 0) - Number(b.time || 0))
            .map((t: any) => ({
              ...t,
              px: this.snapPrice(Number(t.px) + this.cmeBasisOffset),
            }))
            .filter((t: any) => t.px > 0);
          if (sorted.length > 0) {
            this.hlBridgeLastMsgMs = now;
            this.applyTrades(sorted, false);
            this.nqSource = `cme_${yahooSymbol.toLowerCase().replace(/[^a-z0-9]/g, '_')}_ws`;
          }
        }
        return;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : `Initial CME seed error (${yahooSymbol})`;
      }
    }

    // Fallback Hyperliquid seed (for non-Binance / non-CME custom symbols)
    try {
      const [bookFineRes, bookMidRes, bookDeepRes, tradesRes] = await Promise.allSettled([
        fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'l2Book', coin: this.coin }),
        }).then((r) => r.json()),
        fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'l2Book', coin: this.coin, nSigFigs: 4 }),
        }).then((r) => r.json()),
        fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'l2Book', coin: this.coin, nSigFigs: 3 }),
        }).then((r) => r.json()),
        fetch('https://api.hyperliquid.xyz/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'recentTrades', coin: this.coin }),
        }).then((r) => r.json()),
      ]);

      if (bookDeepRes.status === 'fulfilled' && Array.isArray(bookDeepRes.value?.levels)) {
        this.applyL2Book(bookDeepRes.value.levels, 'deep');
      }
      if (bookMidRes.status === 'fulfilled' && Array.isArray(bookMidRes.value?.levels)) {
        this.applyL2Book(bookMidRes.value.levels, 'mid');
      }
      if (bookFineRes.status === 'fulfilled' && Array.isArray(bookFineRes.value?.levels)) {
        this.applyL2Book(bookFineRes.value.levels, 'fine');
      }
      if (tradesRes.status === 'fulfilled' && Array.isArray(tradesRes.value)) {
        const sorted = [...tradesRes.value].sort((a: any, b: any) => Number(a.time || 0) - Number(b.time || 0));
        this.applyTrades(sorted, false);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : `Initial feed seed error (${this.coin})`;
    }
  }

  private async pollCmeLiveSnapshot() {
    const { yahooSymbol } = this.resolveArchiveSource();
    if (!yahooSymbol || this.stopped || this.cmePollInFlight) return;
    const nowStart = Date.now();
    if (nowStart < this.cmePollBackoffUntilMs) return;
    this.cmePollInFlight = true;
    try {
      const now = nowStart;
      // When CME Globex is closed and we already have cached bars + spot, do not hammer Yahoo/HL or mutate state
      if (!this.isCmeGlobexOpen(now) && this.nqSpot > 0 && this.getLocalBarsMap('1m').size > 0) {
        return;
      }
      const needHlPoll = now - this.lastHl1mPollMs >= 12_000;
      const [fresh, hlFresh] = await Promise.all([
        this.fetchYahooBars(yahooSymbol, '1m', now - 86_400_000, now + 60_000, false),
        needHlPoll ? this.fetchHyperliquidBars('1m', 90, now) : Promise.resolve(this.hlBridge1mBars),
      ]);
      if (needHlPoll && hlFresh.length > 0) {
        this.hlBridge1mBars = hlFresh;
        this.lastHl1mPollMs = now;
      }
      let changed = false;
      if (fresh.length > 0) {
        const settledBars = fresh.filter((b) => b.v > 0);
        const toSave = settledBars.length ? settledBars : fresh.slice(0, -1);
        const prevMap = this.getLocalBarsMap('1m');
        const prevTail = prevMap.size > 0 ? [...prevMap.values()].sort((a, b) => a.t - b.t).pop() : undefined;
        if (toSave.length > 0) {
          this.saveLocalBars('1m', toSave, true);
          const newTail = toSave[toSave.length - 1];
          if (
            !prevTail ||
            newTail.t !== prevTail.t ||
            newTail.c !== prevTail.c ||
            newTail.h !== prevTail.h ||
            newTail.l !== prevTail.l ||
            newTail.v !== prevTail.v
          ) {
            changed = true;
          }
        }
        this.updateCmeBasisFromBars(fresh, hlFresh);
      }
      // When live Hyperliquid WS bridge or external CME bridge is active, never overwrite real-time spot with delayed Yahoo spot
      if (!this.isCmeHlBridgeActive(now) && !this.hasActiveExternalCmeBridge(now)) {
        const tailT = fresh.length > 0 ? fresh[fresh.length - 1].T : 0;
        if (tailT > this.lastTickAtMs) {
          this.lastTickAtMs = tailT;
        }
        const nextSpot = this.authoritativeYahooSpot > 0
          ? this.snapPrice(this.authoritativeYahooSpot)
          : fresh.length > 0
            ? fresh[fresh.length - 1].c
            : 0;
        if (nextSpot > 0 && Math.abs(nextSpot - this.nqSpot) > 1e-6) {
          this.lastTradePx = nextSpot;
          this.nqSpot = nextSpot;
          this.bestBid = nextSpot;
          this.bestAsk = nextSpot;
          changed = true;
        }
      }
      if (changed) this.scheduleNotify();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('429') || msg.includes('418')) {
        this.cmePollBackoffUntilMs = Date.now() + 20_000;
      }
      // keep cached CME bars cleanly on transient fetch error
    } finally {
      this.cmePollInFlight = false;
    }
  }

  private connectWs() {
    if (this.stopped) return;
    const { binancePair, yahooSymbol } = this.resolveArchiveSource();

    // 1. BTC: Real-time Binance Spot WebSocket (aggTrade + depth20@100ms) + 5s wider 200-level depth refresh
    if (binancePair) {
      if (this.binanceDepthTimer) clearInterval(this.binanceDepthTimer);
      this.binanceDepthTimer = setInterval(async () => {
        if (this.stopped || this.binanceDepthInFlight) return;
        const now = Date.now();
        if (now < this.binanceDepthNextAllowedMs) return;
        this.binanceDepthInFlight = true;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3800);
        try {
          const resp = await fetch(`https://data-api.binance.vision/api/v3/depth?symbol=${binancePair}&limit=200`, {
            signal: controller.signal,
          });
          if (resp.status === 429 || resp.status === 418) {
            const ra = Number(resp.headers.get('retry-after') || 0);
            const waitMs = ra > 0 ? Math.min(120_000, ra * 1000) : this.binanceDepthBackoffMs;
            this.binanceDepthNextAllowedMs = Date.now() + waitMs;
            this.binanceDepthBackoffMs = Math.min(120_000, this.binanceDepthBackoffMs * 2);
            return;
          }
          if (!resp.ok) return;
          this.binanceDepthBackoffMs = 15_000;
          const dRes = await resp.json();
          if (Array.isArray(dRes?.bids) && Array.isArray(dRes?.asks)) {
            const bids = dRes.bids.map((b: any) => ({ px: b[0], sz: b[1] }));
            const asks = dRes.asks.map((a: any) => ({ px: a[0], sz: a[1] }));
            this.applyL2Book([bids, asks], 'deep');
            this.scheduleNotify();
          }
        } catch {
          // ignore transient depth refresh error
        } finally {
          clearTimeout(timeoutId);
          this.binanceDepthInFlight = false;
        }
      }, 5000);

      try {
        const streamPair = binancePair.toLowerCase();
        const ws = new WebSocket(
          `wss://data-stream.binance.vision/stream?streams=${streamPair}@aggTrade/${streamPair}@depth20@100ms`,
        );
        this.ws = ws;

        ws.onopen = () => {
          if (this.stopped) {
            ws.close();
            return;
          }
          this.wsConnected = true;
          this.lastError = '';
          this.nqSource = `binance_${streamPair}_ws`;
        };

        ws.onmessage = (evt) => {
          try {
            const msg = JSON.parse(String(evt.data));
            const stream = String(msg?.stream || '');
            const d = msg?.data;
            if (!d) return;
            if (stream.endsWith('@aggTrade')) {
              const px = Number(d.p);
              const sz = Number(d.q);
              const tm = Number(d.T || d.E || Date.now());
              if (px > 0 && sz > 0) {
                this.applyTrades([{ px, sz, time: tm, side: d.m ? 'S' : 'B' }], true);
                this.scheduleNotify();
              }
            } else if (stream.includes('@depth') && Array.isArray(d.bids) && Array.isArray(d.asks)) {
              const bids = d.bids.map((lv: any) => ({ px: lv[0], sz: lv[1] }));
              const asks = d.asks.map((lv: any) => ({ px: lv[0], sz: lv[1] }));
              this.applyL2Book([bids, asks], 'fine');
              this.scheduleNotify();
            }
          } catch {
            // ignore parse error
          }
        };

        ws.onerror = () => {
          this.wsConnected = false;
          this.lastError = `Binance WS error (${binancePair})`;
        };

        ws.onclose = () => {
          this.wsConnected = false;
          if (!this.stopped && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              this.connectWs();
            }, 1500);
          }
        };
      } catch (err) {
        this.wsConnected = false;
        this.lastError = err instanceof Error ? err.message : 'Binance WS init error';
      }
      return;
    }

    // 2. NQ / ES / GC: Real-time Yahoo CME Futures Streamer + 4s Live CME Bar Reconciler + Hyperliquid L2 Book Stream
    if (this.isCmePrimary && yahooSymbol) {
      this.connectCmeSecondaryBookWs();
      if (this.cmePollTimer) clearInterval(this.cmePollTimer);
      this.cmePollTimer = setInterval(() => {
        void this.pollCmeLiveSnapshot();
      }, 4000);

      try {
        const ws = new WebSocket('wss://streamer.finance.yahoo.com');
        this.ws = ws;

        ws.onopen = () => {
          if (this.stopped) {
            ws.close();
            return;
          }
          this.wsConnected = true;
          this.lastError = '';
          this.nqSource = `cme_${yahooSymbol.toLowerCase().replace(/[^a-z0-9]/g, '_')}_ws`;
          ws.send(JSON.stringify({ subscribe: [yahooSymbol] }));
          if (this.pingTimer) clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ subscribe: [yahooSymbol] }));
              } catch {
                // ignore
              }
            }
          }, 25_000);
        };

        ws.onmessage = (evt) => {
          try {
            const dec = decodeYahooPricingProto(String(evt.data));
            if (dec.id !== yahooSymbol || !dec.price || !Number.isFinite(dec.price) || dec.price <= 0) return;
            const px = this.snapPrice(dec.price);
            if (px <= 0) return;
            this.authoritativeYahooSpot = px;
            const nowMs = Date.now();
            // Do not overwrite live Hyperliquid rebased / external CME prices with delayed Yahoo WS ticks or mutate closed markets
            if (this.isCmeHlBridgeActive(nowMs) || this.hasActiveExternalCmeBridge(nowMs)) return;
            if (!this.isCmeGlobexOpen(nowMs) && this.nqSpot > 0) return;

            const prevPx = this.lastTradePx > 0 ? this.lastTradePx : this.nqSpot;
            const tm = dec.time && dec.time > 1_600_000_000_000 ? dec.time : 0;
            if (!tm || tm < nowMs - 120_000) {
              if (Math.abs(px - prevPx) > 1e-6) {
                this.lastTradePx = px;
                this.nqSpot = px;
                this.bestBid = px;
                this.bestAsk = px;
                this.scheduleNotify();
              }
              return;
            }
            let sz = 1;
            if (dec.dayVolume && dec.dayVolume > 0) {
              if (this.lastYahooDayVol > 0 && dec.dayVolume > this.lastYahooDayVol) {
                // Cap delayed Yahoo cumulative dayVolume burst deltas so single prints never inject extreme outliers
                sz = Math.max(1, Math.min(dec.dayVolume - this.lastYahooDayVol, 25));
              }
              this.lastYahooDayVol = dec.dayVolume;
            }
            const side = prevPx > 0 && px < prevPx ? 'S' : 'B';
            this.bestBid = px;
            this.bestAsk = px;
            this.applyTrades([{ px, sz, time: tm, side }], true);
            this.scheduleNotify();
          } catch {
            // ignore proto parse error
          }
        };

        ws.onerror = () => {
          this.wsConnected = false;
          this.lastError = `CME Stream WS error (${yahooSymbol})`;
        };

        ws.onclose = () => {
          this.wsConnected = false;
          if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
          }
          if (!this.stopped && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              this.connectWs();
            }, 2500);
          }
        };
      } catch (err) {
        this.wsConnected = false;
        this.lastError = err instanceof Error ? err.message : 'CME WS init error';
      }
      return;
    }

    try {
      const ws = new WebSocket('wss://api.hyperliquid.xyz/ws');
      this.ws = ws;

      ws.onopen = () => {
        if (this.stopped) {
          ws.close();
          return;
        }
        this.wsConnected = true;
        this.lastError = '';
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: this.coin } }));
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: this.coin, nSigFigs: 4 } }));
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: this.coin, nSigFigs: 3 } }));
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin: this.coin } }));
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ method: 'ping' }));
            } catch {
              // ignore
            }
          }
        }, 25_000);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(String(evt.data));
          if (msg?.channel === 'l2Book' && Array.isArray(msg?.data?.levels)) {
            this.applyL2Book(msg.data.levels);
            this.scheduleNotify();
          } else if (msg?.channel === 'trades' && Array.isArray(msg?.data)) {
            this.applyTrades(msg.data, true);
            this.scheduleNotify();
          }
        } catch {
          // ignore parse error
        }
      };

      ws.onerror = () => {
        this.wsConnected = false;
        this.lastError = `Hyperliquid WS error (${this.coin})`;
      };

      ws.onclose = () => {
        this.wsConnected = false;
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (!this.stopped && !this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connectWs();
          }, 1500);
        }
      };
    } catch (err) {
      this.wsConnected = false;
      this.lastError = err instanceof Error ? err.message : 'Hyperliquid WS init error';
    }
  }

  private connectCmeSecondaryBookWs() {
    if (this.stopped || !this.isCmePrimary) return;
    try {
      const ws = new WebSocket('wss://api.hyperliquid.xyz/ws');
      this.hlBookWs = ws;
      ws.onopen = () => {
        if (this.stopped) {
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: this.coin } }));
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: this.coin, nSigFigs: 4 } }));
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: this.coin, nSigFigs: 3 } }));
        ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin: this.coin } }));
        if (this.hlBookPingTimer) clearInterval(this.hlBookPingTimer);
        this.hlBookPingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ method: 'ping' }));
            } catch {
              // ignore
            }
          }
        }, 25_000);
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(String(evt.data));
          const nowMs = Date.now();
          if (msg?.channel === 'l2Book' && Array.isArray(msg?.data?.levels)) {
            this.hlBridgeLastMsgMs = nowMs;
            this.wsConnected = true;
            if (!this.isCmeGlobexOpen(nowMs) && this.domTopBids.length > 0 && this.domTopAsks.length > 0) {
              return;
            }
            this.applyL2Book(msg.data.levels);
            this.scheduleNotify();
          } else if (msg?.channel === 'trades' && Array.isArray(msg?.data)) {
            this.hlBridgeLastMsgMs = nowMs;
            this.wsConnected = true;
            if (!this.hasActiveExternalCmeBridge(nowMs) && this.isCmeGlobexOpen(nowMs) && Math.abs(this.cmeBasisOffset) > 0) {
              const offset = this.cmeBasisOffset;
              const rebased: any[] = [];
              for (const tr of msg.data) {
                const rawPx = Number(tr?.px || 0);
                const px = this.snapPrice(rawPx + offset);
                const sz = Number(tr?.sz || 0);
                if (px <= 0 || sz <= 0) continue;
                rebased.push({
                  px,
                  sz,
                  side: tr.side,
                  time: Number(tr.time || nowMs),
                });
              }
              if (rebased.length > 0) {
                const { yahooSymbol } = this.resolveArchiveSource();
                if (yahooSymbol) {
                  this.nqSource = `cme_${yahooSymbol.toLowerCase().replace(/[^a-z0-9]/g, '_')}_ws`;
                }
                this.applyTrades(rebased, true);
                this.scheduleNotify();
              }
            }
          }
        } catch {
          // ignore parse error
        }
      };
      ws.onclose = () => {
        if (this.hlBookPingTimer) {
          clearInterval(this.hlBookPingTimer);
          this.hlBookPingTimer = null;
        }
        if (!this.stopped && !this.hlBookReconnectTimer) {
          this.hlBookReconnectTimer = setTimeout(() => {
            this.hlBookReconnectTimer = null;
            this.connectCmeSecondaryBookWs();
          }, 2500);
        }
      };
      ws.onerror = () => {
        // handled on close
      };
    } catch {
      // ignore secondary book WS init errors
    }
  }

  private applyL2Book(levels: any[], explicitTier?: 'fine' | 'mid' | 'deep') {
    const [rawBids, rawAsks] = levels;
    let rawBidList = (rawBids || []).slice(0, 200).map((lv: any) => ({ price: Number(lv.px), size: Number(lv.sz) }));
    let rawAskList = (rawAsks || []).slice(0, 200).map((lv: any) => ({ price: Number(lv.px), size: Number(lv.sz) }));

    // For CME-primary futures (NQ/ES/GC), rebase Hyperliquid xyz:* L2 book using steady carry basis offset
    // so resting DOM depth and live trades stay aligned tick-for-tick without jumping on delayed Yahoo polls.
    if (this.isCmePrimary && !this.hasActiveExternalCmeBridge() && rawBidList.length > 0 && rawAskList.length > 0) {
      const hlMid = 0.5 * (rawBidList[0].price + rawAskList[0].price);
      const cmeRef = this.nqSpot > 0 ? this.nqSpot : this.lastTradePx;
      const offset =
        Math.abs(this.cmeBasisOffset) > 0
          ? this.cmeBasisOffset
          : cmeRef > 0 && hlMid > 0 && Math.abs(cmeRef - hlMid) / cmeRef < 0.08
            ? cmeRef - hlMid
            : 0;
      if (offset !== 0 || cmeRef > 0) {
        const bidMap = new Map<number, number>();
        for (const b of rawBidList) {
          const p = this.snapPrice(b.price + offset);
          if (p > 0 && b.size > 0) bidMap.set(p, (bidMap.get(p) || 0) + b.size);
        }
        const askMap = new Map<number, number>();
        for (const a of rawAskList) {
          const p = this.snapPrice(a.price + offset);
          if (p > 0 && a.size > 0) askMap.set(p, (askMap.get(p) || 0) + a.size);
        }
        rawBidList = [...bidMap.entries()]
          .map(([price, size]) => ({ price, size: Number(size.toFixed(3)) }))
          .sort((a, b) => b.price - a.price);
        rawAskList = [...askMap.entries()]
          .map(([price, size]) => ({ price, size: Number(size.toFixed(3)) }))
          .sort((a, b) => a.price - b.price);
      }
    }

    const bids = rawBidList;
    const asks = rawAskList;
    const now = Date.now();

    let tier: 'fine' | 'mid' | 'deep' = explicitTier || 'fine';
    if (!explicitTier) {
      const topBid = bids[0]?.price || 0;
      const botBid = bids[bids.length - 1]?.price || 0;
      const topAsk = asks[0]?.price || 0;
      const botAsk = asks[asks.length - 1]?.price || 0;
      const bidPct = topBid > 0 && botBid > 0 ? Math.abs(topBid - botBid) / topBid : 0;
      const askPct = topAsk > 0 && botAsk > 0 ? Math.abs(botAsk - topAsk) / topAsk : 0;
      const pctSpan = Math.max(bidPct, askPct);
      if (pctSpan > 0.016) tier = 'deep';
      else if (pctSpan > 0.0016) tier = 'mid';
      else tier = 'fine';
    }

    if (tier === 'deep') {
      this.deepBook = { bids, asks };
    } else if (tier === 'mid') {
      this.midBook = { bids, asks };
    } else {
      this.fineBook = { bids, asks };
      for (const b of bids.slice(0, 5)) {
        const prev = this.prevBookBidSizes.get(b.price) || 0;
        const rec = this.recentVolAtPrice.get(b.price);
        if (rec && now - rec.ts < 8000 && rec.sellVol >= Math.max(prev * 0.35, 0.08) && prev > 0 && b.size >= prev * 1.0) {
          this.recordAbsorption('BID_ABSORPTION', b.price, rec.sellVol, b.size, now);
        }
        this.prevBookBidSizes.set(b.price, b.size);
      }
      for (const a of asks.slice(0, 5)) {
        const prev = this.prevBookAskSizes.get(a.price) || 0;
        const rec = this.recentVolAtPrice.get(a.price);
        if (rec && now - rec.ts < 8000 && rec.buyVol >= Math.max(prev * 0.35, 0.08) && prev > 0 && a.size >= prev * 1.0) {
          this.recordAbsorption('ASK_ABSORPTION', a.price, rec.buyVol, a.size, now);
        }
        this.prevBookAskSizes.set(a.price, a.size);
      }

      if (this.prevBookBidSizes.size > 200) {
        this.prevBookBidSizes.clear();
        for (const b of bids) this.prevBookBidSizes.set(b.price, b.size);
      }
      if (this.prevBookAskSizes.size > 200) {
        this.prevBookAskSizes.clear();
        for (const a of asks) this.prevBookAskSizes.set(a.price, a.size);
      }
    }

    // Merge fine -> mid -> deep cleanly without overlapping prices or double-counting size
    const mergedBids: { price: number; size: number }[] = [...this.fineBook.bids];
    let minBidCursor = mergedBids.length > 0 ? mergedBids[mergedBids.length - 1].price : Number.POSITIVE_INFINITY;
    for (const b of this.midBook.bids) {
      if (b.price < minBidCursor - 1e-9) {
        mergedBids.push(b);
        minBidCursor = b.price;
      }
    }
    for (const b of this.deepBook.bids) {
      if (b.price < minBidCursor - 1e-9) {
        mergedBids.push(b);
        minBidCursor = b.price;
      }
    }

    const mergedAsks: { price: number; size: number }[] = [...this.fineBook.asks];
    let maxAskCursor = mergedAsks.length > 0 ? mergedAsks[mergedAsks.length - 1].price : 0;
    for (const a of this.midBook.asks) {
      if (a.price > maxAskCursor + 1e-9) {
        mergedAsks.push(a);
        maxAskCursor = a.price;
      }
    }
    for (const a of this.deepBook.asks) {
      if (a.price > maxAskCursor + 1e-9) {
        mergedAsks.push(a);
        maxAskCursor = a.price;
      }
    }

    this.fullDomBids = mergedBids;
    this.fullDomAsks = mergedAsks;
    this.domTopBids = mergedBids.slice(0, 200);
    this.domTopAsks = mergedAsks.slice(0, 200);

    // Update BBO / spot cleanly from rebased fine book for non-CME OR active zero-key CME HL bridge
    const canDriveSpotFromBook = !this.isCmePrimary || this.isCmeHlBridgeActive(now);
    if (canDriveSpotFromBook) {
      const refBids = this.fineBook.bids.length ? this.fineBook.bids : mergedBids;
      const refAsks = this.fineBook.asks.length ? this.fineBook.asks : mergedAsks;
      if (refBids.length) this.bestBid = refBids[0].price;
      if (refAsks.length) this.bestAsk = refAsks[0].price;
      if (this.bestBid > 0 && this.bestAsk > 0) {
        if (this.bestBid > this.bestAsk) {
          const tickStep = this.isBinancePrimary ? 0.01 : 0.25;
          this.bestAsk = this.snapPrice(this.bestBid + tickStep);
        }
        const mid = this.snapPrice(0.5 * (this.bestBid + this.bestAsk));
        if (this.lastTradePx > 0 && this.lastTradePx >= this.bestBid - 1e-6 && this.lastTradePx <= this.bestAsk + 1e-6) {
          this.nqSpot = this.lastTradePx;
        } else if (mid > 0) {
          this.nqSpot = mid;
        }
        this.lastTickAtMs = Math.max(this.lastTickAtMs, now);
      }
    }

    // Track large resting walls & detect DOM Spoofing (pulled right before touch without matching trade fills)
    if (tier === 'fine' || tier === 'mid') {
      const midPx = this.nqSpot > 0 ? this.nqSpot : bids[0]?.price || asks[0]?.price || 0;
      const allSizes = [...mergedBids.slice(0, 24).map((b) => b.size), ...mergedAsks.slice(0, 24).map((a) => a.size)].sort(
        (a, b) => a - b,
      );
      const medSz = allSizes.length ? allSizes[Math.floor(allSizes.length * 0.5)] : 10;
      const wallMinSz = Math.max(15, medSz * 2.4);

      const curBidMap = new Map(mergedBids.slice(0, 24).map((b) => [b.price, b.size]));
      const curAskMap = new Map(mergedAsks.slice(0, 24).map((a) => [a.price, a.size]));

      for (const [k, tracked] of this.trackedRestingWalls.entries()) {
        if (now - tracked.ts > 4500) {
          this.trackedRestingWalls.delete(k);
          continue;
        }
        const curSz = tracked.side === 'BID' ? curBidMap.get(tracked.price) || 0 : curAskMap.get(tracked.price) || 0;
        const distPct = midPx > 0 ? Math.abs(tracked.price - midPx) / midPx : 1;
        if (curSz < tracked.size * 0.25 && distPct < 0.0022 && now - tracked.ts <= 3500) {
          const rec = this.recentVolAtPrice.get(tracked.price);
          const tradedAtLvl = rec && now - rec.ts < 3500 ? rec.buyVol + rec.sellVol : 0;
          if (tradedAtLvl < tracked.size * 0.35) {
            this.recordDomAnomaly(
              'SPOOF',
              tracked.side,
              tracked.price,
              tracked.size,
              1,
              now,
              `Pulled ${tracked.size.toFixed(1)} ${tracked.side} near spot (${tradedAtLvl.toFixed(1)} filled)`,
            );
          }
          this.trackedRestingWalls.delete(k);
        }
      }

      for (const b of mergedBids.slice(0, 16)) {
        if (b.size >= wallMinSz) {
          this.trackedRestingWalls.set(`BID:${b.price}`, { price: b.price, side: 'BID', size: b.size, ts: now });
        }
      }
      for (const a of mergedAsks.slice(0, 16)) {
        if (a.size >= wallMinSz) {
          this.trackedRestingWalls.set(`ASK:${a.price}`, { price: a.price, side: 'ASK', size: a.size, ts: now });
        }
      }
    }

    // Record cumulative L2 depth snapshot every >= 2.5s for historical liquidity heatmap
    if (now - this.lastDepthSnapshotMs >= 2500 && (mergedBids.length > 0 || mergedAsks.length > 0)) {
      this.lastDepthSnapshotMs = now;
      this.depthHistory.push({
        t: now,
        bids: mergedBids.slice(0, 80).map((b) => [Number(b.price.toFixed(4)), Number(b.size.toFixed(3))]),
        asks: mergedAsks.slice(0, 80).map((a) => [Number(a.price.toFixed(4)), Number(a.size.toFixed(3))]),
      });
      if (this.depthHistory.length > 480) {
        this.depthHistory.splice(0, this.depthHistory.length - 480);
      }
    }
  }

  public getDepthHistory(fromTs?: number, toTs?: number): DepthHistoryFrame[] {
    if (!this.depthHistory.length) return [];
    const lo = fromTs && Number.isFinite(fromTs) ? fromTs : 0;
    const hi = toTs && Number.isFinite(toTs) ? toTs : Number.POSITIVE_INFINITY;
    return this.depthHistory.filter((f) => f.t >= lo && f.t <= hi);
  }

  public ingestExternalL2(
    bids: Array<{ price: number; size: number }>,
    asks: Array<{ price: number; size: number }>,
    sourceLabel?: string,
  ) {
    if (!Array.isArray(bids) || !Array.isArray(asks)) return;
    this.lastExternalIngestMs = Date.now();
    const normBids = bids
      .filter((b) => Number.isFinite(b.price) && b.price > 0 && Number.isFinite(b.size) && b.size > 0)
      .slice(0, 80)
      .map((b) => ({ px: this.snapPrice(b.price), sz: b.size }));
    const normAsks = asks
      .filter((a) => Number.isFinite(a.price) && a.price > 0 && Number.isFinite(a.size) && a.size > 0)
      .slice(0, 80)
      .map((a) => ({ px: this.snapPrice(a.price), sz: a.size }));
    if (normBids.length > 0 || normAsks.length > 0) {
      this.applyL2Book([normBids, normAsks], 'fine');
      if (sourceLabel) this.nqSource = sourceLabel;
      this.wsConnected = true;
      this.scheduleNotify();
    }
  }

  public ingestExternalTrades(
    trades: Array<{ price: number; size: number; side: 'B' | 'S'; time?: number }>,
    sourceLabel?: string,
  ) {
    if (!Array.isArray(trades) || trades.length === 0) return;
    const now = Date.now();
    this.lastExternalIngestMs = now;
    const mapped = trades
      .filter((t) => Number.isFinite(t.price) && t.price > 0 && Number.isFinite(t.size) && t.size > 0)
      .map((t) => ({
        px: this.snapPrice(t.price),
        sz: t.size,
        side: t.side,
        time: t.time && Number.isFinite(t.time) ? t.time : now,
      }));
    if (mapped.length > 0) {
      this.applyTrades(mapped, true);
      if (sourceLabel) this.nqSource = sourceLabel;
      this.wsConnected = true;
      this.scheduleNotify();
    }
  }

  private recordDomAnomaly(
    kind: 'ICEBERG' | 'SPOOF',
    side: 'BID' | 'ASK',
    price: number,
    size: number,
    count: number,
    time: number,
    detail: string,
  ) {
    const tol = Math.max(price * 0.00025, 0.02);
    const dup = this.domAnomalies.find(
      (a) => a.kind === kind && a.side === side && Math.abs(a.price - price) <= tol && time - a.time < 5000,
    );
    if (dup) {
      dup.count = Math.max(dup.count, count);
      dup.size = Math.max(dup.size, Number(size.toFixed(2)));
      dup.time = time;
      dup.detail = detail;
      return;
    }
    this.domAnomalies.unshift({
      id: `${kind}-${side}-${time}-${Math.round(price * 100)}`,
      kind,
      side,
      price: Number(price.toFixed(4)),
      size: Number(size.toFixed(2)),
      count,
      time,
      detail,
    });
    if (this.domAnomalies.length > 40) this.domAnomalies.length = 40;
  }

  private recordAbsorption(side: string, price: number, execVol: number, reloadedSize: number, time: number) {
    const tol = Math.max(price * 0.0002, 0.02);
    const streakKey = `${side}:${price.toFixed(2)}`;
    const prevStreak = this.icebergStreakByKey.get(streakKey);
    const nextCount = prevStreak && time - prevStreak.lastTs <= 25_000 ? prevStreak.count + 1 : 1;
    this.icebergStreakByKey.set(streakKey, { count: nextCount, lastTs: time });
    if (this.icebergStreakByKey.size > 150) {
      const cutoff = time - 45_000;
      for (const [k, v] of this.icebergStreakByKey.entries()) {
        if (v.lastTs < cutoff) this.icebergStreakByKey.delete(k);
      }
    }
    if (nextCount >= 2) {
      this.recordDomAnomaly(
        'ICEBERG',
        side === 'BID_ABSORPTION' ? 'BID' : 'ASK',
        price,
        reloadedSize,
        nextCount,
        time,
        `Reloaded ${nextCount}x (${reloadedSize.toFixed(1)} resting vs ${execVol.toFixed(1)} swept)`,
      );
    }

    const recentDup = this.absorptions.find(
      (x) => x.side === side && Math.abs(x.price - price) < tol && time - x.time < 4000,
    );
    if (recentDup) return;
    this.absorptions.unshift({
      side,
      price: Number(price.toFixed(4)),
      exec_vol: Number(execVol.toFixed(4)),
      reloaded_size: Number(reloadedSize.toFixed(4)),
      time,
    });
    if (this.absorptions.length > 60) this.absorptions.length = 60;
  }

  private applyTrades(trades: any[], isStream: boolean) {
    const now = Date.now();
    const existingKeys = new Set(
      this.liveTicks.slice(-600).map((k) => `${k.time}|${k.px}|${k.sz}|${k.aggressor}`),
    );
    let needsSort = false;

    for (const t of trades) {
      const px = Number(t.px || 0);
      const sz = Number(t.sz || 0);
      const tm = Number(t.time || now);
      if (px <= 0 || sz <= 0) continue;
      if (isStream && this.nqSpot > 0 && Math.abs(px - this.nqSpot) / this.nqSpot > 0.04 && Math.abs(now - tm) > 300_000) {
        continue;
      }

      const side = String(t.side || '').toUpperCase();
      const aggressor: 'ASK_BUY' | 'BID_SELL' = side === 'B' ? 'ASK_BUY' : 'BID_SELL';
      const dedupKey = `${tm}|${px}|${sz}|${aggressor}`;
      if (!isStream && existingKeys.has(dedupKey)) continue;
      existingKeys.add(dedupKey);

      const tickDelta = aggressor === 'ASK_BUY' ? sz : -sz;
      this.cvd += tickDelta;
      this.lastTradePx = px;
      this.nqSpot = px;
      if (isStream && this.bestBid > 0 && this.bestAsk > 0 && Math.abs(px - this.bestBid) / px < 0.005) {
        if (px < this.bestBid) this.bestBid = px;
        if (px > this.bestAsk) this.bestAsk = px;
      }
      this.lastTickAtMs = Math.max(this.lastTickAtMs, tm);

      const prevLastTm = this.liveTicks.length ? this.liveTicks[this.liveTicks.length - 1].time : 0;
      if (tm < prevLastTm) needsSort = true;
      this.liveTicks.push({ px, sz, aggressor, time: tm });
      this.dirtyTicks = true;
      if (this.liveTicks.length > MAX_PERSISTED_TICKS) {
        this.liveTicks.splice(0, this.liveTicks.length - MAX_PERSISTED_TICKS);
      }

      const prevVol = this.recentVolAtPrice.get(px) || { buyVol: 0, sellVol: 0, ts: tm };
      if (tm - prevVol.ts > 15_000) {
        prevVol.buyVol = 0;
        prevVol.sellVol = 0;
      }
      if (aggressor === 'ASK_BUY') prevVol.buyVol += sz;
      else prevVol.sellVol += sz;
      prevVol.ts = tm;
      this.recentVolAtPrice.set(px, prevVol);

      if (isStream) {
        const opp = aggressor === 'ASK_BUY' ? prevVol.sellVol : prevVol.buyVol;
        const dom = aggressor === 'ASK_BUY' ? prevVol.buyVol : prevVol.sellVol;
        if (dom > 0.02 && dom >= Math.max(opp, 0.005) * 3) {
          const type = aggressor === 'ASK_BUY' ? 'ASK_BUY_IMBALANCE' : 'BID_SELL_IMBALANCE';
          const ratio = Number((dom / Math.max(opp, 0.005)).toFixed(2));
          this.imbalances.unshift({ type, price: px, ratio, time: tm });
          if (this.imbalances.length > 40) this.imbalances.length = 40;
        }
      }

      this.recentTrades.unshift({
        price: px,
        size: sz,
        aggressor,
        tick_delta: Number(tickDelta.toFixed(4)),
        time: tm,
      });
    }

    if (this.recentVolAtPrice.size > 500) {
      const staleCutoff = now - 300_000;
      for (const [priceKey, entry] of this.recentVolAtPrice.entries()) {
        if (entry.ts < staleCutoff) this.recentVolAtPrice.delete(priceKey);
      }
    }
    if (this.recentTrades.length > 60) {
      this.recentTrades.length = 60;
    }
    if ((needsSort || !isStream) && this.liveTicks.length > 1) {
      this.liveTicks.sort((a, b) => a.time - b.time);
    }
  }

  private resolveArchiveSource(): {
    binancePair?: string;
    binanceProxyPair?: string;
    okxPair?: string;
    yahooSymbol: string;
    yahooVolProxy?: string;
  } {
    const c = this.coin;
    if (c === 'BTC') return { binancePair: 'BTCUSDT', okxPair: 'BTC-USDT', yahooSymbol: 'BTC-USD' };
    if (c === 'xyz:XYZ100') return { yahooSymbol: 'NQ=F', yahooVolProxy: 'QQQ' };
    if (c === 'xyz:SP500') return { yahooSymbol: 'ES=F', yahooVolProxy: 'SPY' };
    if (c === 'xyz:GOLD') {
      return { binanceProxyPair: 'PAXGUSDT', okxPair: 'XAUT-USDT', yahooSymbol: 'GC=F', yahooVolProxy: 'GLD' };
    }
    if (c.startsWith('xyz:')) {
      const ticker = c.slice(4);
      return { yahooSymbol: ticker };
    }
    return { yahooSymbol: c };
  }

  private async fetchYahooBars(
    yahooSym: string,
    interval: '1m' | '5m' | '15m' | '30m' | '1h' | '1d' | '1w' | '1M',
    startMs: number,
    endMs: number,
    useMaxDaily = false,
  ): Promise<RawBar[]> {
    const isLongHorizon = interval === '1d' || interval === '1w' || interval === '1M';
    const yahooInterval = interval === '1w' ? '1wk' : interval === '1M' ? '1mo' : interval;
    const p1 = isLongHorizon && useMaxDaily ? 631_152_000 : Math.max(0, Math.floor(startMs / 1000));
    const p2 = isLongHorizon && useMaxDaily ? Math.floor(Date.now() / 1000) + 86_400 : Math.floor(endMs / 1000);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?period1=${p1}&period2=${p2}&interval=${yahooInterval}&includePrePost=true`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return [];
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      const tsArr: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
      const q = result?.indicators?.quote?.[0];
      if (!tsArr.length || !q) return [];
      const stepMs = TF_MS[interval] || 86_400_000;
      const regPxRaw = Number(result?.meta?.regularMarketPrice || 0);
      const regPx = regPxRaw > 0 ? this.snapPrice(regPxRaw) : 0;
      if (regPx > 0) this.authoritativeYahooSpot = regPx;
      const regTimeRaw = Number(result?.meta?.regularMarketTime || 0);
      if (Number.isFinite(regTimeRaw) && regTimeRaw > 1_000_000_000) {
        const regMs = regTimeRaw * 1000;
        if (regMs > this.lastYahooMetaTimeMs) this.lastYahooMetaTimeMs = regMs;
      }
      const coalesced = new Map<number, RawBar>();
      for (let i = 0; i < tsArr.length; i++) {
        const oRaw = Number(q.open?.[i]);
        const hRaw = Number(q.high?.[i]);
        const lRaw = Number(q.low?.[i]);
        const cRaw = Number(q.close?.[i]);
        const v = Number(q.volume?.[i] ?? 0);
        if (!Number.isFinite(oRaw) || !Number.isFinite(hRaw) || !Number.isFinite(lRaw) || !Number.isFinite(cRaw) || cRaw <= 0) continue;
        const o = this.snapPrice(oRaw);
        const h = this.snapPrice(hRaw);
        const l = this.snapPrice(lRaw);
        const c = this.snapPrice(cRaw);
        if (o <= 0 || c <= 0) continue;
        const rawT = tsArr[i] * 1000;
        const cleanV = Number.isFinite(v) && v > 0 ? v : 0;
        // Drop dead zero-volume flat stubs so unclosed Yahoo quotes never render dot/stick candles
        if (cleanV <= 0 && Math.abs(h - l) <= 1e-6) continue;
        this.mergeRawBar(coalesced, interval, {
          t: rawT,
          T: rawT + stepMs - 1,
          o,
          h,
          l,
          c,
          v: cleanV,
          n: 0,
        });
      }
      const out = [...coalesced.values()].sort((a, b) => a.t - b.t);
      if (out.length > 0 && this.authoritativeYahooSpot <= 0) {
        this.authoritativeYahooSpot = out[out.length - 1].c;
      }
      return out;
    } catch {
      return [];
    }
  }

  private async fetchBinanceAggTradesWindow(binancePair: string, startMs: number, endMs: number): Promise<RawTradeTick[]> {
    const bucketKey = `${binancePair}:${Math.floor(startMs / 60_000)}:${Math.floor(endMs / 60_000)}`;
    const mem = this.histTickCache.get(bucketKey);
    if (mem) return mem;

    const ageDays = (Date.now() - startMs) / 86_400_000;

    // 1. Try fast REST aggTrades for recent 12 months
    if (ageDays <= 320) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        const url = `https://data-api.binance.vision/api/v3/aggTrades?symbol=${binancePair}&startTime=${Math.floor(startMs)}&endTime=${Math.floor(endMs)}&limit=1000`;
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);
        if (res.ok) {
          const raw = await res.json();
          if (Array.isArray(raw) && raw.length > 0) {
            const ticks: RawTradeTick[] = [];
            for (const tr of raw) {
              const px = Number(tr.p);
              const sz = Number(tr.q);
              const time = Number(tr.T);
              if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(sz) || sz <= 0 || !Number.isFinite(time)) continue;
              const aggressor: 'ASK_BUY' | 'BID_SELL' = tr.m ? 'BID_SELL' : 'ASK_BUY';
              ticks.push({ px, sz, aggressor, time });
            }
            if (ticks.length > 0) {
              if (this.histTickCache.size > 200) {
                const oldestKey = this.histTickCache.keys().next().value;
                if (oldestKey) this.histTickCache.delete(oldestKey);
              }
              this.histTickCache.set(bucketKey, ticks);
              return ticks;
            }
          }
        }
      } catch {
        // fall through to daily Vision ZIP archive
      }
    }

    // 2. Fallback / Historical Depth (>12mo back to 2017): Binance Vision Daily aggTrades S3 ZIP
    try {
      const dStart = new Date(startMs).toISOString().slice(0, 10);
      const dEnd = new Date(endMs).toISOString().slice(0, 10);
      const dates = dStart === dEnd ? [dStart] : [dStart, dEnd];
      const batches = await Promise.all(
        dates.map((ds) => fetchBinanceDailyAggTradesZip(binancePair, ds, startMs, endMs)),
      );
      const ticks = batches.flat().sort((a, b) => a.time - b.time);
      if (ticks.length > 0) {
        if (this.histTickCache.size > 200) {
          const oldestKey = this.histTickCache.keys().next().value;
          if (oldestKey) this.histTickCache.delete(oldestKey);
        }
        this.histTickCache.set(bucketKey, ticks);
      }
      return ticks;
    } catch {
      return [];
    }
  }

  private aggregate1mBars(bars1m: RawBar[], tf: OrderflowTimeframe): RawBar[] {
    const tfMs = TF_MS[tf];
    if (tf === '1m' || tfMs <= 60_000) return bars1m;
    const agg = new Map<number, RawBar>();
    for (const b of bars1m) {
      const { t: k, T: endT } = this.snapBarTs(tf, b.t);
      const cur = agg.get(k);
      if (!cur) {
        agg.set(k, {
          ...b,
          t: k,
          T: endT,
        });
      } else {
        cur.h = Math.max(cur.h, b.h);
        cur.l = Math.min(cur.l, b.l);
        cur.c = b.c;
        cur.v += b.v;
        cur.n += b.n;
        if (typeof cur.quoteVol === 'number' && typeof b.quoteVol === 'number') cur.quoteVol += b.quoteVol;
        if (typeof cur.takerBuyQuoteVol === 'number' && typeof b.takerBuyQuoteVol === 'number') {
          cur.takerBuyQuoteVol += b.takerBuyQuoteVol;
        }
      }
    }
    return [...agg.values()].sort((a, b) => a.t - b.t);
  }

  private async fetchHyperliquidBars(
    tf: OrderflowTimeframe,
    limit: number,
    targetEnd: number,
  ): Promise<RawBar[]> {
    const intervalMs = TF_MS[tf] || 60_000;
    const fetchCount = Math.min(4850, Math.max(limit + 120, 720));
    const startTime = Math.max(0, targetEnd - fetchCount * intervalMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'candleSnapshot',
          req: { coin: this.coin, interval: tf, startTime, endTime: targetEnd + intervalMs },
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return [];
      const raw = await res.json();
      if (!Array.isArray(raw)) return [];
      const bars: RawBar[] = raw
        .map((c: any) => ({
          t: Number(c.t),
          T: Number(c.T),
          o: Number(c.o),
          h: Number(c.h),
          l: Number(c.l),
          c: Number(c.c),
          v: Number(c.v),
          n: Number(c.n || 0),
        }))
        .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c) && b.c > 0 && Number.isFinite(b.o) && b.o > 0)
        .sort((a, b) => a.t - b.t);
      return bars;
    } catch {
      clearTimeout(timer);
      return [];
    }
  }

  private async fetchArchiveBars(
    tf: OrderflowTimeframe,
    limit: number,
    targetEnd: number,
  ): Promise<{ bars: RawBar[]; sourceLabel: string; unavailableReason?: string }> {
    const { binancePair, binanceProxyPair, okxPair, yahooSymbol } = this.resolveArchiveSource();
    if (!REST_TF_SET.has(tf)) {
      return {
        bars: [],
        sourceLabel: 'Live Tick Stream Only',
        unavailableReason: `Sub-minute (${tf}) candles require live captured trade ticks; no archive exists for past dates.`,
      };
    }

    const now = Date.now();
    const ageDays = (now - targetEnd) / 86_400_000;
    const maxDaysByTf: Record<string, number> = {
      '1m': 6.8,
      '5m': 58,
      '15m': 58,
      '30m': 58,
      '1h': 725,
      '4h': 725,
      '1d': 13_000,
      '1w': 13_000,
      '1M': 13_000,
    };
    const maxAllowed = maxDaysByTf[tf] ?? 0;
    const effectiveBinancePair = binancePair || binanceProxyPair;
    // Never substitute crypto spot gold (PAXGUSDT, ~$32-40 below GC=F futures) while within native Yahoo GC=F horizon
    const allowBinanceProxy = Boolean(binanceProxyPair) && (!yahooSymbol || ageDays > maxAllowed);

    // 1. Binance Vision (Monthly 1m ZIPs + REST Klines) for Crypto (2017+) & Gold PAXGUSDT deep history outside Yahoo horizon
    if (effectiveBinancePair && (binancePair || allowBinanceProxy)) {
      try {
        const tfMs = TF_MS[tf];
        const desiredStart = targetEnd - Math.max(limit + 80, 360) * tfMs;

        if (ageDays > 2 || (binancePair && tf === '1m' && limit > 900)) {
          const months = new Set<string>();
          const minDateMs = binancePair ? Date.parse('2017-08-01T00:00:00Z') : Date.parse('2020-09-01T00:00:00Z');
          const startYmDate = new Date(Math.max(minDateMs, desiredStart - 2 * 86_400_000));
          const endYmDate = new Date(Math.min(now, targetEnd));
          let curY = startYmDate.getUTCFullYear();
          let curM = startYmDate.getUTCMonth();
          const endY = endYmDate.getUTCFullYear();
          const endM = endYmDate.getUTCMonth();
          while (curY < endY || (curY === endY && curM <= endM)) {
            months.add(`${curY}-${String(curM + 1).padStart(2, '0')}`);
            curM += 1;
            if (curM >= 12) {
              curM = 0;
              curY += 1;
            }
            if (months.size >= 6) break;
          }

          if (months.size > 0) {
            const zipBatches = await Promise.all([...months].map((ym) => fetchBinanceMonthly1mZip(effectiveBinancePair, ym)));
            const all1m = zipBatches.flat().sort((a, b) => a.t - b.t);
            if (all1m.length > 0) {
              const outBars = tf === '1m' ? all1m : this.aggregate1mBars(all1m, tf);
              if (binancePair) {
                this.saveLocalBars('1m', all1m);
                this.saveLocalBars(tf, outBars);
              }
              return { bars: outBars, sourceLabel: `Binance Vision (${effectiveBinancePair} ${tf})` };
            }
          }
        }

        const restBars = await fetchBinanceRestKlines(effectiveBinancePair, tf, targetEnd, Math.min(3000, Math.max(limit + 120, 720)));
        if (restBars.length > 0) {
          if (binancePair) this.saveLocalBars(tf, restBars);
          return { bars: restBars, sourceLabel: `Binance Vision REST (${effectiveBinancePair} ${tf})` };
        }
      } catch {
        // fall through to OKX / Yahoo fallback
      }
    }

    // 1b. OKX Public Historical Candles backup (crypto spot/swap pairs only; never mix 24/7 XAUT into CME GC=F)
    if (okxPair && binancePair) {
      try {
        const okxBars = await fetchOkxCandles(okxPair, tf, targetEnd, Math.min(800, Math.max(limit + 60, 300)));
        if (okxBars.length > 0) {
          this.saveLocalBars(tf, okxBars);
          return { bars: okxBars, sourceLabel: `OKX Archive (${okxPair} ${tf})` };
        }
      } catch {
        // fall through to Yahoo
      }
    }

    // 1c. Check local free Dukascopy tick proxy & Alpaca IEX trades/quotes archives (multi-year intraday!)
    const tickerSym = resolveTickerFromCoinKey(this.coin);
    if (!binancePair && tickerSym && (tickerSym === 'NQ' || tickerSym === 'ES' || tickerSym === 'GC')) {
      const tfMsArch = TF_MS[tf] || 60_000;
      const archStart = Math.max(0, targetEnd - Math.max(limit + 60, 240) * tfMsArch);
      if (ageDays > maxAllowed || maxAllowed === 0) {
        const futuresPriceByDate = new Map<string, number>();
        const dailyLocal = this.getLocalBarsMap('1d');
        for (const bar of dailyLocal.values()) {
          if (bar.c > 0) {
            futuresPriceByDate.set(tsToIsoDate(bar.t), bar.c);
          }
        }
        const dukaBars1m = loadDukascopy1mBarsInRange(
          tickerSym,
          archStart,
          targetEnd,
          futuresPriceByDate.size > 0 ? futuresPriceByDate : undefined,
        );
        if (dukaBars1m.length > 0) {
          const resampled = tf === '1m' ? dukaBars1m : this.aggregate1mBars(dukaBars1m, tf);
          return { bars: resampled, sourceLabel: `Dukascopy Tick Proxy (${tickerSym} ${tf})` };
        }
        const alpacaBars1m = loadAlpacaOrderflow1mBarsInRange(tickerSym, archStart, targetEnd);
        if (alpacaBars1m.length > 0) {
          const resampled = tf === '1m' ? alpacaBars1m : this.aggregate1mBars(alpacaBars1m, tf);
          return { bars: resampled, sourceLabel: `Alpaca IEX Proxy (${tickerSym} ${tf})` };
        }
      }
    }

    // 2. Indices / Commodities verified native bars via Yahoo Finance (NQ=F back to 2000, ES=F, GC=F, SI=F, CL=F)
    if (maxAllowed === 0 || ageDays > maxAllowed) {
      const hint = `Verified native ${tf} archive for ${yahooSymbol} extends ~${Math.floor(maxAllowed)}d back. Download free Dukascopy tick proxies or Alpaca IEX trades/quotes in Stored Data, or switch to ${ageDays <= 725 ? '1h or 1d' : '1d / 1w / 1M'}.`;
      return {
        bars: [],
        sourceLabel: 'Outside Archive Horizon',
        unavailableReason: hint,
      };
    }

    const fetchInterval: '1m' | '5m' | '15m' | '30m' | '1h' | '1d' | '1w' | '1M' =
      tf === '4h' ? '1h' : (tf as '1m' | '5m' | '15m' | '30m' | '1h' | '1d' | '1w' | '1M');
    const stepMs = TF_MS[fetchInterval];
    const isLongCalTf = tf === '1d' || tf === '1w' || tf === '1M';
    const requestedDays = Math.max(
      ((limit * TF_MS[tf]) / 86_400_000) * 2.4,
      isLongCalTf ? 12_000 : tf === '4h' ? 365 : tf === '1h' ? 365 : tf === '1m' ? 5.5 : 30,
    );
    const maxSafeSpan = Math.max(0.5, maxAllowed - ageDays - 0.1);
    const spanDays = isLongCalTf ? 12_000 : Math.min(requestedDays, maxSafeSpan);
    const startMs = targetEnd - Math.max(spanDays, 1) * 86_400_000;

    let yBars = await this.fetchYahooBars(yahooSymbol, fetchInterval, startMs, targetEnd + stepMs, isLongCalTf);
    if (tf === '4h' && yBars.length > 0) {
      const aggMap = new Map<number, RawBar>();
      const fourH = 14_400_000;
      for (const b of yBars) {
        const k = Math.floor(b.t / fourH) * fourH;
        const cur = aggMap.get(k);
        if (!cur) {
          aggMap.set(k, { ...b, t: k, T: k + fourH - 1 });
        } else {
          cur.h = Math.max(cur.h, b.h);
          cur.l = Math.min(cur.l, b.l);
          cur.c = b.c;
          cur.v += b.v;
        }
      }
      yBars = [...aggMap.values()].sort((a, b) => a.t - b.t);
    }

    if (!yBars.length) {
      return {
        bars: [],
        sourceLabel: 'Unavailable',
        unavailableReason: `No verified ${tf} OHLCV bars returned by archive for ${yahooSymbol} around that timestamp.`,
      };
    }

    return {
      bars: yBars,
      sourceLabel: tf === '4h' ? `CME/Yahoo ${yahooSymbol} (1h->4h)` : `CME/Yahoo ${yahooSymbol} (${fetchInterval})`,
    };
  }

  public async syncHistoricalArchive(monthsBack = 12): Promise<{
    symbol: string;
    source: string;
    bars_added: number;
    total_cached_1m: number;
    total_cached_all: number;
    earliest_iso: string | null;
    latest_iso: string | null;
  }> {
    this.lastAccessMs = Date.now();
    const { binancePair, binanceProxyPair, yahooSymbol } = this.resolveArchiveSource();
    let barsAdded = 0;

    if (binancePair) {
      const clampedMonths = Math.min(Math.max(Math.round(monthsBack), 1), 24);
      const months: string[] = [];
      const nowD = new Date();
      let y = nowD.getUTCFullYear();
      let m = nowD.getUTCMonth();
      for (let i = 0; i < clampedMonths; i++) {
        months.push(`${y}-${String(m + 1).padStart(2, '0')}`);
        m -= 1;
        if (m < 0) {
          m = 11;
          y -= 1;
        }
      }

      const allBars: RawBar[] = [];
      for (let i = 0; i < months.length; i += 3) {
        const chunk = months.slice(i, i + 3);
        const res = await Promise.all(chunk.map((ym) => fetchBinanceMonthly1mZip(binancePair, ym)));
        for (const arr of res) allBars.push(...arr);
      }

      if (allBars.length > 0) {
        allBars.sort((a, b) => a.t - b.t);
        const before1m = this.getLocalBarsMap('1m').size;
        this.saveLocalBars('1m', allBars);
        barsAdded = Math.max(0, this.getLocalBarsMap('1m').size - before1m);
        for (const hTf of ['5m', '15m', '1h', '1d', '1w', '1M'] as OrderflowTimeframe[]) {
          this.saveLocalBars(hTf, this.aggregate1mBars(allBars, hTf));
        }
      }
      const cov = this.getDataCoverage();
      return {
        symbol: this.coin,
        source: `Binance Vision S3 ZIPs (${binancePair})`,
        bars_added: barsAdded,
        total_cached_1m: this.getLocalBarsMap('1m').size,
        total_cached_all: cov.candles.cached_bars_total,
        earliest_iso: cov.candles.earliest_iso,
        latest_iso: cov.candles.latest_iso,
      };
    }

    // Indices / Commodities: Sync official CME Globex histories across all timeframes
    const now = Date.now();
    const [y1m, y5m, y15m, y30m, y1h, y4hRes, y1d, y1w, y1M] = await Promise.all([
      this.fetchYahooBars(yahooSymbol, '1m', now - 6.5 * 86_400_000, now, false),
      this.fetchYahooBars(yahooSymbol, '5m', now - 57 * 86_400_000, now, false),
      this.fetchYahooBars(yahooSymbol, '15m', now - 57 * 86_400_000, now, false),
      this.fetchYahooBars(yahooSymbol, '30m', now - 57 * 86_400_000, now, false),
      this.fetchYahooBars(yahooSymbol, '1h', now - 720 * 86_400_000, now, false),
      this.fetchArchiveBars('4h', 4000, now),
      this.fetchYahooBars(yahooSymbol, '1d', Date.parse('1990-01-01T00:00:00Z'), now, true),
      this.fetchYahooBars(yahooSymbol, '1w', Date.parse('1990-01-01T00:00:00Z'), now, true),
      this.fetchYahooBars(yahooSymbol, '1M', Date.parse('1990-01-01T00:00:00Z'), now, true),
    ]);
    const beforeTotal = this.getDataCoverage().candles.cached_bars_total;
    if (y1m.length) this.saveLocalBars('1m', y1m, true);
    if (y5m.length) this.saveLocalBars('5m', y5m, true);
    if (y15m.length) this.saveLocalBars('15m', y15m, true);
    if (y30m.length) this.saveLocalBars('30m', y30m, true);
    if (y1h.length) this.saveLocalBars('1h', y1h, true);
    if (y4hRes.bars.length) this.saveLocalBars('4h', y4hRes.bars, true);
    if (y1d.length) this.saveLocalBars('1d', y1d, true);
    if (y1w.length) this.saveLocalBars('1w', y1w, true);
    if (y1M.length) this.saveLocalBars('1M', y1M, true);
    const cov = this.getDataCoverage();
    barsAdded = Math.max(0, cov.candles.cached_bars_total - beforeTotal);

    return {
      symbol: this.coin,
      source: `CME Globex ${yahooSymbol} (1m–1M)`,
      bars_added: barsAdded,
      total_cached_1m: this.getLocalBarsMap('1m').size,
      total_cached_all: cov.candles.cached_bars_total,
      earliest_iso: cov.candles.earliest_iso,
      latest_iso: cov.candles.latest_iso,
    };
  }

  private async fetchRestBarsWithMeta(
    tf: OrderflowTimeframe,
    limit: number,
    endTs?: number,
  ): Promise<{ bars: RawBar[]; sourceLabel: string; unavailableReason?: string }> {
    const restTf: OrderflowTimeframe = REST_TF_SET.has(tf) ? tf : '1m';
    const intervalMs = TF_MS[restTf];
    const now = Date.now();
    const isHistorical = Boolean(endTs && endTs > 0 && endTs < now - intervalMs * 2);
    const targetEnd = isHistorical ? endTs! : now;
    const cacheKey = `${restTf}:${tf}:${limit}:${isHistorical ? Math.floor(targetEnd / Math.max(intervalMs, 60_000)) : 'live'}`;
    const cached = this.candleCache.get(cacheKey);
    const liveCacheTtlMs = this.isCmePrimary ? (this.isCmeHlBridgeActive(now) ? 300 : 1_200) : 200;
    if (cached && now - cached.fetchedAt < (isHistorical ? 30_000 : liveCacheTtlMs)) {
      return {
        bars: cached.bars,
        sourceLabel: cached.bars.length
          ? this.isBinancePrimary
            ? `Binance BTCUSDT (${restTf})`
            : this.isCmePrimary
              ? this.isCmeHlBridgeActive(now)
                ? `CME Globex + Live Stream (${restTf})`
                : `CME Globex (${restTf})`
              : `Hyperliquid (${restTf})`
          : 'Archive',
      };
    }

    const localMap = this.getLocalBarsMap(restTf);
    const { binancePair, okxPair, yahooSymbol } = this.resolveArchiveSource();

    // 1. BTC: Authoritative Binance Spot Klines (1:1 with TradingView BINANCE:BTCUSDT)
    if (binancePair) {
      const fetchLimit = Math.min(3000, Math.max(limit + 120, 720));
      const desiredStart = targetEnd - Math.max(limit + 24, 60) * intervalMs;
      const needsDeepZip = isHistorical && (now - desiredStart) / 86_400_000 > 2;

      if (!needsDeepZip) {
        const bBars = await fetchBinanceRestKlines(binancePair, restTf, targetEnd, fetchLimit).catch(() => []);
        if (bBars.length > 0) {
          this.saveLocalBars(restTf, bBars, true);
          const merged = this.normalizeContinuousBars(
            [...localMap.values()].filter(
              (b) => b.t <= targetEnd + intervalMs && (!isHistorical ? b.t >= bBars[0].t - intervalMs * 500 : true),
            ),
            restTf,
          );
          this.candleCache.set(cacheKey, { fetchedAt: now, bars: merged });
          return { bars: merged, sourceLabel: `Binance Spot (${binancePair} ${restTf})` };
        }
      }

      const archive = await this.fetchArchiveBars(restTf, limit, targetEnd);
      if (archive.bars.length > 0) {
        this.saveLocalBars(restTf, archive.bars, true);
        const combined = this.normalizeContinuousBars(
          [...localMap.values()].filter((b) => b.t <= targetEnd + intervalMs),
          restTf,
        );
        this.candleCache.set(cacheKey, { fetchedAt: now, bars: combined });
        return { bars: combined, sourceLabel: archive.sourceLabel };
      }
      if (okxPair) {
        const okxBars = await fetchOkxCandles(okxPair, restTf, targetEnd, fetchLimit).catch(() => []);
        if (okxBars.length > 0) {
          this.candleCache.set(cacheKey, { fetchedAt: now, bars: okxBars });
          return { bars: okxBars, sourceLabel: `OKX (${okxPair} ${restTf})` };
        }
      }
      const cachedBars = this.normalizeContinuousBars(
        [...localMap.values()].filter((b) => b.t <= targetEnd + intervalMs),
        restTf,
      );
      return { bars: cachedBars, sourceLabel: `Binance Cached (${binancePair} ${restTf})` };
    }

    // 2. NQ / ES / GC: Official CME Globex Futures (NQ=F, ES=F, GC=F — 1:1 with TradingView NQ1!/ES1!/GC1!)
    // Seamlessly bridged over Yahoo's ~10m delay using rebased live Hyperliquid xyz:* 1m candles + WS ticks
    if (this.isCmePrimary && yahooSymbol) {
      const useFastTail = !isHistorical && restTf === '1m' && localMap.size >= 80 && limit <= 1200;
      let freshBars: RawBar[] = [];
      let sourceLabel = `CME Globex ${yahooSymbol} (${restTf})`;
      let unavailableReason: string | undefined;

      if (useFastTail) {
        freshBars = await this.fetchYahooBars(yahooSymbol, '1m', now - 86_400_000, now + 60_000, false);
      } else {
        const arch = await this.fetchArchiveBars(restTf, limit, targetEnd);
        freshBars = arch.bars;
        sourceLabel = arch.sourceLabel || sourceLabel;
        unavailableReason = arch.unavailableReason;
      }

      const isLongCalTf = restTf === '1d' || restTf === '1w' || restTf === '1M';
      const isProxySource = sourceLabel.includes('Binance') || sourceLabel.includes('OKX');
      if (freshBars.length > 0 && !isProxySource) {
        const settled = freshBars.filter((b) => b.v > 0 && (isLongCalTf || this.isCmeGlobexOpen(b.t)));
        const toSave = settled.length ? settled : freshBars.slice(0, -1).filter((b) => isLongCalTf || this.isCmeGlobexOpen(b.t));
        if (toSave.length > 0) this.saveLocalBars(restTf, toSave, true);
      }

      const rawLocal = [...localMap.values()].filter((b) => {
        if (b.t > targetEnd + intervalMs) return false;
        if (!isLongCalTf && !this.isCmeGlobexOpen(b.t)) return false;
        return true;
      });
      let combined = this.normalizeContinuousBars(rawLocal, restTf);

      // Reconcile stale Yahoo Finance 1d bar (e.g. Friday NQ=F/ES=F lag) from verified cached 1m bars on the same UTC date
      if (restTf === '1d' && combined.length > 0) {
        const y1mMap = this.getLocalBarsMap('1m');
        if (y1mMap.size > 0) {
          const tailDay = combined[combined.length - 1];
          const dayStart = tailDay.t;
          const dayEnd = tailDay.T;
          let hi = tailDay.h;
          let lo = tailDay.l;
          let cl = tailDay.c;
          let vol = tailDay.v;
          let last1mT = 0;
          let matched1m = 0;
          for (const mb of y1mMap.values()) {
            if (mb.t >= dayStart && mb.t <= dayEnd && this.isCmeGlobexOpen(mb.t) && mb.c > 0) {
              if (mb.h > hi) hi = mb.h;
              if (mb.l > 0 && mb.l < lo) lo = mb.l;
              if (mb.t >= last1mT) {
                last1mT = mb.t;
                cl = mb.c;
              }
              matched1m += 1;
            }
          }
          const refSpot = this.authoritativeYahooSpot > 0 ? this.authoritativeYahooSpot : 0;
          const closerToRef =
            refSpot <= 0 || Math.abs(cl - refSpot) < Math.abs(tailDay.c - refSpot);
          const reasonableMove =
            tailDay.c > 0 && Math.abs(cl - tailDay.c) / tailDay.c < 0.06;
          if (
            matched1m >= 5 &&
            closerToRef &&
            reasonableMove &&
            (Math.abs(cl - tailDay.c) > 0.25 || hi > tailDay.h || lo < tailDay.l)
          ) {
            combined[combined.length - 1] = {
              ...tailDay,
              h: Math.max(hi, tailDay.o, cl),
              l: Math.min(lo, tailDay.o, cl),
              c: cl,
              v: vol,
            };
          }
        }
      }

      if (!isHistorical && this.isCmeGlobexOpen(now) && this.isYahooSessionFresh(now) && !this.hasActiveExternalCmeBridge(now)) {
        const y1mMapPre = this.getLocalBarsMap('1m');
        let lastY1mPre = 0;
        for (const yb of y1mMapPre.values()) {
          if (yb.v > 0 && yb.t > lastY1mPre) lastY1mPre = yb.t;
        }
        const staleGapMin = lastY1mPre > 0 ? Math.max(90, Math.ceil((now - lastY1mPre) / 60_000) + 30) : 90;
        const neededHlLimit = Math.min(1440, staleGapMin);
        const hlOldestT = this.hlBridge1mBars.length > 0 ? this.hlBridge1mBars[0].t : Infinity;
        const hlMissingOverlap = lastY1mPre > 0 && now - lastY1mPre <= 24 * 3_600_000 && hlOldestT > lastY1mPre;

        // Ensure hlBridge1mBars and basis offset are fresh when bridging the delay window
        if (now - this.lastHl1mPollMs >= 10_000 || this.hlBridge1mBars.length === 0 || hlMissingOverlap) {
          const yLookbackMs = Math.max(3 * 3_600_000, Math.min(26 * 3_600_000, staleGapMin * 60_000));
          const [y1m, hl1m] = await Promise.all([
            restTf === '1m' && freshBars.length > 0
              ? Promise.resolve(freshBars)
              : this.fetchYahooBars(yahooSymbol, '1m', now - yLookbackMs, now + 60_000, false),
            this.fetchHyperliquidBars('1m', neededHlLimit, now),
          ]);
          if (hl1m.length > 0) {
            this.hlBridge1mBars = hl1m;
            this.lastHl1mPollMs = now;
          }
          if (y1m.length > 0) {
            const settledY1m = y1m.filter((b) => b.v > 0);
            if (settledY1m.length > 0) this.saveLocalBars('1m', settledY1m, true);
            this.updateCmeBasisFromBars(y1m, hl1m);
          }
        }

        if (Math.abs(this.cmeBasisOffset) > 0 && this.hlBridge1mBars.length > 0) {
          const y1mMap = this.getLocalBarsMap('1m');
          const y1mSettled = [...y1mMap.values()].filter((b) => b.v > 0).sort((a, b) => a.t - b.t);
          const lastSettled1mT =
            y1mSettled.length > 0
              ? y1mSettled[y1mSettled.length - 1].t
              : combined.length > 0
                ? combined[combined.length - 1].t
                : 0;

          if (lastSettled1mT > 0 && now - lastSettled1mT <= 24 * 3_600_000) {
            const bridge1m = this.getRebasedHlBars(this.hlBridge1mBars, lastSettled1mT).filter((b) =>
              this.isCmeGlobexOpen(b.t),
            );
            if (bridge1m.length > 0) {
              if (restTf === '1m') {
                const baseFiltered = combined.filter((b) => b.t <= lastSettled1mT);
                combined = this.normalizeContinuousBars([...baseFiltered, ...bridge1m], '1m');
              } else {
                const { t: boundaryTfT } = this.snapBarTs(restTf, lastSettled1mT);
                const partial1m = y1mSettled.filter((b) => b.t >= boundaryTfT && b.t <= lastSettled1mT);
                const aggBridge = this.aggregate1mBars([...partial1m, ...bridge1m], restTf);
                const mergedMap = new Map<number, RawBar>();
                for (const b of combined) {
                  if (b.t < boundaryTfT) mergedMap.set(b.t, b);
                }
                for (const ab of aggBridge) mergedMap.set(ab.t, ab);
                combined = this.normalizeContinuousBars([...mergedMap.values()], restTf);
              }
              sourceLabel = `CME ${yahooSymbol} + Live Orderflow (${restTf})`;
            }
          }
        }
      }

      if (combined.length > 0) {
        this.candleCache.set(cacheKey, { fetchedAt: now, bars: combined });
        return { bars: combined, sourceLabel, unavailableReason };
      }
      return { bars: freshBars, sourceLabel, unavailableReason };
    }

    // 3. Fallback Hyperliquid path (custom tokens only)
    const hlBars = await this.fetchHyperliquidBars(restTf, limit, targetEnd);
    const hlOldest = hlBars.length ? hlBars[0].t : Infinity;
    const hlCoversWindow =
      hlBars.length > 0 &&
      (!isHistorical || (targetEnd >= hlOldest && targetEnd - hlBars[hlBars.length - 1].t < Math.max(intervalMs * 48, 3 * 86_400_000)));
    const desiredStart = targetEnd - Math.max(limit + 24, 60) * intervalMs;
    const needsDeeperArchive = desiredStart < hlOldest - intervalMs * 4 || hlBars.length < 4;

    if (hlBars.length > 0) {
      this.saveLocalBars(restTf, hlBars, true);
    }

    if (!needsDeeperArchive && hlCoversWindow) {
      const merged = this.normalizeContinuousBars(
        [...localMap.values()].filter(
          (b) => b.t <= targetEnd + intervalMs && (!isHistorical ? b.t >= hlOldest - intervalMs * 500 : true),
        ),
        restTf,
      );
      this.candleCache.set(cacheKey, { fetchedAt: now, bars: merged });
      return { bars: merged, sourceLabel: `Hyperliquid (${restTf})` };
    }

    const archive = await this.fetchArchiveBars(restTf, limit, isHistorical && targetEnd < hlOldest ? targetEnd : now);
    const union = new Map<number, RawBar>();
    for (const ab of archive.bars) {
      if (ab.t <= targetEnd + intervalMs) union.set(ab.t, ab);
    }
    for (const lb of localMap.values()) {
      if (lb.t <= targetEnd + intervalMs) union.set(lb.t, lb);
    }
    for (const hb of hlBars) {
      if (hb.t <= targetEnd + intervalMs) union.set(hb.t, hb);
    }

    const combined = this.normalizeContinuousBars([...union.values()], restTf);
    if (combined.length > 0) {
      this.candleCache.set(cacheKey, { fetchedAt: now, bars: combined });
      return {
        bars: combined,
        sourceLabel: hlBars.length > 0 && isHistorical && targetEnd >= hlOldest ? `Hyperliquid (${restTf})` : archive.sourceLabel,
      };
    }

    return {
      ...archive,
      bars: this.normalizeContinuousBars(archive.bars, restTf),
    };
  }

  private async fetchGlobalVolumeMap(
    tf: OrderflowTimeframe,
    limit: number,
    targetEnd: number,
    oldestBarTs: number,
  ): Promise<{ map: Map<number, { baseVol: number; quoteVol: number; takerBuyQuoteVol?: number }>; sourceSuffix: string }> {
    const map = new Map<number, { baseVol: number; quoteVol: number; takerBuyQuoteVol?: number }>();
    if (!REST_TF_SET.has(tf)) return { map, sourceSuffix: '' };

    const now = Date.now();
    const isHistorical = targetEnd < now - (TF_MS[tf] || 60_000) * 3;
    const cacheKey = `gvol:${tf}:${limit}:${isHistorical ? Math.floor(targetEnd / Math.max(TF_MS[tf] || 60_000, 60_000)) : 'live'}`;
    const cached = this.globalVolCache.get(cacheKey);
    if (cached && now - cached.fetchedAt < (isHistorical ? 45_000 : 6_000)) {
      return { map: cached.map, sourceSuffix: cached.sourceSuffix };
    }

    const { binancePair, yahooSymbol } = this.resolveArchiveSource();
    const activeVenues: string[] = [];

    const fetchJsonShort = async (url: string, timeoutMs = 2600): Promise<any | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) return null;
        return await res.json();
      } catch {
        clearTimeout(timer);
        return null;
      }
    };

    if (binancePair && this.coin === 'BTC') {
      const coin = this.coin;
      const barLimit = Math.min(Math.max(limit + 24, 60), 500);
      const bybitIntervalMap: Partial<Record<OrderflowTimeframe, string>> = {
        '1m': '1',
        '5m': '5',
        '15m': '15',
        '30m': '30',
        '1h': '60',
        '4h': '240',
        '1d': 'D',
        '1w': 'W',
        '1M': 'M',
      };
      const okxIntervalMap: Partial<Record<OrderflowTimeframe, string>> = {
        '1m': '1m',
        '5m': '5m',
        '15m': '15m',
        '30m': '30m',
        '1h': '1H',
        '4h': '4H',
        '1d': '1D',
        '1w': '1W',
        '1M': '1M',
      };
      const cbGranMap: Partial<Record<OrderflowTimeframe, number>> = {
        '1m': 60,
        '5m': 300,
        '15m': 900,
        '1h': 3600,
        '1d': 86400,
      };
      const bybitInt = bybitIntervalMap[tf];
      const okxBar = okxIntervalMap[tf];
      const cbGran = cbGranMap[tf];

      type VenueBar = { t: number; baseVol: number; quoteVol: number; takerBuyQuoteVol?: number };
      const venueBuckets = new Map<number, Record<string, VenueBar>>();
      const recordVenue = (venueId: string, tRaw: number, baseVol: number, quoteVol: number, takerBuyQuoteVol?: number) => {
        if (!Number.isFinite(tRaw) || !Number.isFinite(baseVol) || baseVol <= 0) return;
        const { t: snapped } = this.snapBarTs(tf, tRaw);
        const slot = venueBuckets.get(snapped) || {};
        const prev = slot[venueId];
        if (!prev || baseVol > prev.baseVol) {
          slot[venueId] = {
            t: snapped,
            baseVol,
            quoteVol: Number.isFinite(quoteVol) && quoteVol > 0 ? quoteVol : 0,
            takerBuyQuoteVol:
              typeof takerBuyQuoteVol === 'number' && Number.isFinite(takerBuyQuoteVol) ? takerBuyQuoteVol : undefined,
          };
          venueBuckets.set(snapped, slot);
        }
      };

      const binanceFutUrl = `https://fapi.binance.com/fapi/v1/klines?symbol=${binancePair}&interval=${tf}&limit=${barLimit}&endTime=${Math.floor(targetEnd)}`;
      const bybitLinUrl = bybitInt
        ? `https://api.bybit.com/v5/market/kline?category=linear&symbol=${binancePair}&interval=${bybitInt}&limit=${Math.min(barLimit, 300)}&end=${Math.floor(targetEnd)}`
        : null;
      const bybitSpotUrl = bybitInt
        ? `https://api.bybit.com/v5/market/kline?category=spot&symbol=${binancePair}&interval=${bybitInt}&limit=${Math.min(barLimit, 300)}&end=${Math.floor(targetEnd)}`
        : null;
      const okxSwapUrl =
        okxBar && !isHistorical
          ? `https://www.okx.com/api/v5/market/candles?instId=${coin}-USDT-SWAP&bar=${okxBar}&limit=300`
          : null;
      const okxSpotUrl =
        okxBar && !isHistorical
          ? `https://www.okx.com/api/v5/market/candles?instId=${coin}-USDT&bar=${okxBar}&limit=300`
          : null;
      const cbUrl =
        cbGran && !isHistorical
          ? `https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=${cbGran}`
          : null;

      const [binSpotRes, binFutRes, bybitLinRes, bybitSpotRes, okxSwapRes, okxSpotRes, cbRes] = await Promise.allSettled([
        fetchBinanceRestKlines(binancePair, tf, targetEnd, barLimit),
        fetchJsonShort(binanceFutUrl),
        bybitLinUrl ? fetchJsonShort(bybitLinUrl) : Promise.resolve(null),
        bybitSpotUrl ? fetchJsonShort(bybitSpotUrl) : Promise.resolve(null),
        okxSwapUrl ? fetchJsonShort(okxSwapUrl) : Promise.resolve(null),
        okxSpotUrl ? fetchJsonShort(okxSpotUrl) : Promise.resolve(null),
        cbUrl ? fetchJsonShort(cbUrl) : Promise.resolve(null),
      ]);

      if (binSpotRes.status === 'fulfilled' && Array.isArray(binSpotRes.value) && binSpotRes.value.length > 0) {
        activeVenues.push('Binance Spot');
        for (const b of binSpotRes.value) {
          recordVenue('bin_spot', b.t, b.v, b.quoteVol ?? b.v * b.c, b.takerBuyQuoteVol);
        }
      }
      if (binFutRes.status === 'fulfilled' && Array.isArray(binFutRes.value) && binFutRes.value.length > 0) {
        activeVenues.push('Binance Perp');
        for (const row of binFutRes.value) {
          const ts = Number(row[0]);
          const closePx = Number(row[4]);
          const baseV = Number(row[5]);
          const quoteV = Number(row[7]) || baseV * closePx;
          const takerQ = Number(row[10]);
          recordVenue('bin_fut', ts, baseV, quoteV, takerQ);
        }
      }
      if (bybitLinRes.status === 'fulfilled' && Array.isArray(bybitLinRes.value?.result?.list)) {
        const list = bybitLinRes.value.result.list;
        if (list.length > 0) activeVenues.push('Bybit Perp');
        for (const row of list) {
          const ts = Number(row[0]);
          const closePx = Number(row[4]);
          const baseV = Number(row[5]);
          const quoteV = Number(row[6]) || baseV * closePx;
          recordVenue('bybit_lin', ts, baseV, quoteV);
        }
      }
      if (bybitSpotRes.status === 'fulfilled' && Array.isArray(bybitSpotRes.value?.result?.list)) {
        const list = bybitSpotRes.value.result.list;
        if (list.length > 0) activeVenues.push('Bybit Spot');
        for (const row of list) {
          const ts = Number(row[0]);
          const closePx = Number(row[4]);
          const baseV = Number(row[5]);
          const quoteV = Number(row[6]) || baseV * closePx;
          recordVenue('bybit_spot', ts, baseV, quoteV);
        }
      }
      if (okxSwapRes.status === 'fulfilled' && Array.isArray(okxSwapRes.value?.data)) {
        const list = okxSwapRes.value.data;
        if (list.length > 0) activeVenues.push('OKX Swap');
        for (const row of list) {
          const ts = Number(row[0]);
          const baseV = Number(row[6]); // volCcy = base BTC/ETH on SWAP
          const quoteV = Number(row[7]) || baseV * Number(row[4]);
          recordVenue('okx_swap', ts, baseV, quoteV);
        }
      }
      if (okxSpotRes.status === 'fulfilled' && Array.isArray(okxSpotRes.value?.data)) {
        const list = okxSpotRes.value.data;
        if (list.length > 0) activeVenues.push('OKX Spot');
        for (const row of list) {
          const ts = Number(row[0]);
          const baseV = Number(row[5]); // spot vol is base coin
          const quoteV = Number(row[7]) || baseV * Number(row[4]);
          recordVenue('okx_spot', ts, baseV, quoteV);
        }
      }
      if (cbRes.status === 'fulfilled' && Array.isArray(cbRes.value) && cbRes.value.length > 0) {
        activeVenues.push('Coinbase');
        for (const row of cbRes.value) {
          const ts = Number(row[0]) * 1000;
          const closePx = Number(row[4]);
          const baseV = Number(row[5]);
          recordVenue('coinbase', ts, baseV, baseV * closePx);
        }
      }

      for (const [snapped, venues] of venueBuckets.entries()) {
        let sumBase = 0;
        let sumQuote = 0;
        let takerWeightedSum = 0;
        let takerWeightDenom = 0;
        for (const vb of Object.values(venues)) {
          sumBase += vb.baseVol;
          sumQuote += vb.quoteVol;
          if (typeof vb.takerBuyQuoteVol === 'number' && vb.quoteVol > 0) {
            takerWeightedSum += vb.takerBuyQuoteVol;
            takerWeightDenom += vb.quoteVol;
          }
        }
        if (sumBase > 0) {
          const avgTakerShare = takerWeightDenom > 0 ? takerWeightedSum / takerWeightDenom : undefined;
          map.set(snapped, {
            baseVol: sumBase,
            quoteVol: sumQuote,
            takerBuyQuoteVol: avgTakerShare !== undefined && sumQuote > 0 ? sumQuote * avgTakerShare : undefined,
          });
        }
      }
    } else if (yahooSymbol) {
      // CME Globex official exchange contract volume (NQ=F, ES=F, GC=F, SI=F, CL=F)
      const fetchInt = tf === '4h' ? '1h' : tf;
      const ageDays = (now - oldestBarTs) / 86_400_000;
      const maxYahooDays: Record<string, number> = {
        '1m': 6.8,
        '5m': 58,
        '15m': 58,
        '30m': 58,
        '1h': 720,
        '1d': 13_000,
        '1w': 13_000,
        '1M': 13_000,
      };
      if (ageDays <= (maxYahooDays[fetchInt] ?? 0)) {
        const yRaw = await this.fetchYahooBars(
          yahooSymbol,
          fetchInt as '1m' | '5m' | '15m' | '30m' | '1h' | '1d' | '1w' | '1M',
          Math.max(0, oldestBarTs - (TF_MS[tf] || 60_000) * 4),
          targetEnd + (TF_MS[tf] || 60_000) * 2,
          tf === '1d' || tf === '1w' || tf === '1M',
        );
        const cmeBars = tf === '4h' ? this.aggregate1mBars(yRaw, '4h') : yRaw;
        if (cmeBars.length > 0) {
          activeVenues.push(`CME ${yahooSymbol}`);
          for (const cb of cmeBars) {
            if (cb.v <= 0) continue;
            const { t: snapped } = this.snapBarTs(tf, cb.t);
            const prev = map.get(snapped);
            const cmeQuote = cb.v * cb.c;
            if (!prev || cb.v > prev.baseVol) {
              map.set(snapped, { baseVol: cb.v, quoteVol: cmeQuote });
            }
          }
        }
      }
    }

    const sourceSuffix = activeVenues.length > 0 ? `Global (${activeVenues.join(' + ')})` : '';
    if (this.globalVolCache.size > 40) {
      const firstKey = this.globalVolCache.keys().next().value;
      if (firstKey) this.globalVolCache.delete(firstKey);
    }
    this.globalVolCache.set(cacheKey, { fetchedAt: now, sourceSuffix, map });
    return { map, sourceSuffix };
  }

  private async fetchRestBars(tf: OrderflowTimeframe, limit: number, endTs?: number): Promise<RawBar[]> {
    const res = await this.fetchRestBarsWithMeta(tf, limit, endTs);
    return res.bars;
  }

  public async getFootprintCandles(
    timeframe: OrderflowTimeframe,
    bucketParam: number,
    limit = 24,
    endTs?: number,
    focusCount = 24,
    opts?: {
      overrideBaseBars?: RawBar[];
      overrideSourceLabel?: string;
      overrideTicks?: RawTradeTick[];
      skipRemoteAggFetch?: boolean;
    },
  ): Promise<{
    timeframe: OrderflowTimeframe;
    bucket_size: number;
    candles: OrderflowCandle[];
    live_spot: number;
    history_bars_count: number;
    live_ticks_count: number;
    history_source: string;
    market_open?: boolean;
    unavailable_reason?: string;
  }> {
    this.lastAccessMs = Date.now();
    const tfMs = TF_MS[timeframe] || 60_000;
    const now = Date.now();
    const hasEndTs = Boolean(endTs && endTs > 0 && endTs < now - 1500);
    const targetEnd = hasEndTs ? endTs! : now;
    let baseBars: RawBar[] = [];
    let historySource = `Hyperliquid (${timeframe})`;
    let unavailableReason: string | undefined;

    if (opts?.overrideBaseBars && opts.overrideBaseBars.length > 0) {
      baseBars = [...opts.overrideBaseBars].sort((a, b) => a.t - b.t);
      historySource = opts.overrideSourceLabel || `Local Archive (${timeframe})`;
    } else if (REST_TF_SET.has(timeframe)) {
      const res = await this.fetchRestBarsWithMeta(timeframe, limit, hasEndTs ? targetEnd : undefined);
      baseBars = res.bars;
      historySource = res.sourceLabel;
      unavailableReason = res.unavailableReason;
    } else {
      // Sub-minute (1s..30s) strictly built from verified captured WebSocket trade ticks — zero synthetic interpolation
      const tickMap = new Map<number, RawBar>();
      for (const tk of this.liveTicks) {
        if (hasEndTs && tk.time > targetEnd) continue;
        const bStart = Math.floor(tk.time / tfMs) * tfMs;
        const existing = tickMap.get(bStart);
        if (!existing) {
          tickMap.set(bStart, {
            t: bStart,
            T: bStart + tfMs - 1,
            o: tk.px,
            h: tk.px,
            l: tk.px,
            c: tk.px,
            v: tk.sz,
            n: 1,
          });
        } else {
          existing.h = Math.max(existing.h, tk.px);
          existing.l = Math.min(existing.l, tk.px);
          existing.c = tk.px;
          existing.v += tk.sz;
          existing.n += 1;
        }
      }
      baseBars = [...tickMap.values()].filter((b) => b.t <= targetEnd).sort((a, b) => a.t - b.t);
      historySource = `Verified Live Ticks (${timeframe})`;
      if (baseBars.length === 0) {
        unavailableReason = `No recorded ${timeframe} trade ticks exist in this window (sub-minute bars only capture live streamed trades; switch to 1m+ for exchange OHLCV bars).`;
      }
    }

    const { binancePair } = this.resolveArchiveSource();

    // Use native Hyperliquid WS ticks directly in pure HL price coordinates (matches TradingView CFD/Perp spot in real time)
    const marketOpenNow = this.isMarketOpen(now);
    const lastRestClose = baseBars.length > 0 ? baseBars[baseBars.length - 1].c : 0;
    const maxSpotDrift = this.isCmePrimary ? 0.002 : 0.02;
    const ticksAlignedWithBars =
      marketOpenNow &&
      this.nqSpot > 0 &&
      (lastRestClose <= 0 || Math.abs(this.nqSpot - lastRestClose) / Math.max(lastRestClose, 1) < maxSpotDrift);
    const mappedTicks: RawTradeTick[] = ticksAlignedWithBars ? this.liveTicks : [];
    const { t: currentOpenBucketStart } = this.snapBarTs(timeframe, now);

    if (!hasEndTs && marketOpenNow && (mappedTicks.length > 0 || (ticksAlignedWithBars && this.nqSpot > 0)) && REST_TF_SET.has(timeframe)) {
      const barMap = new Map<number, RawBar>(baseBars.map((b) => [b.t, { ...b }]));

      // Strictly lock every closed bar (b.t < currentOpenBucketStart) so ONLY the active live trailing bar updates!
      const groupedNewTicks = new Map<number, RawTradeTick[]>();
      for (const tk of mappedTicks) {
        const { t: bStart } = this.snapBarTs(timeframe, tk.time);
        if (bStart < currentOpenBucketStart) continue;
        const arr = groupedNewTicks.get(bStart);
        if (arr) arr.push(tk);
        else groupedNewTicks.set(bStart, [tk]);
      }

      const lastRestT = baseBars.length > 0 ? baseBars[baseBars.length - 1].t : 0;
      const cmeClosedGap =
        this.isCmePrimary &&
        lastRestT > 0 &&
        currentOpenBucketStart - lastRestT > tfMs * 6;
      const sortedBucketStarts = [...groupedNewTicks.keys()].sort((a, b) => a - b);
      if (
        !cmeClosedGap &&
        ticksAlignedWithBars &&
        this.nqSpot > 0 &&
        now - this.lastTickAtMs < 15_000 &&
        !groupedNewTicks.has(currentOpenBucketStart)
      ) {
        sortedBucketStarts.push(currentOpenBucketStart);
        sortedBucketStarts.sort((a, b) => a - b);
      }

      for (const bStart of sortedBucketStarts) {
        const bEnd = bStart + tfMs - 1;
        const bucketTicks = (groupedNewTicks.get(bStart) || []).slice().sort((a, b) => a.time - b.time);
        const existing = barMap.get(bStart);

        // Only allow live BBO/spot override when no executed trade has superseded it or quote broke outside BBO spread
        const liveRefPx = this.lastTradePx > 0 ? this.lastTradePx : this.nqSpot;
        const quoteBrokeSpread =
          this.bestBid > 0 &&
          this.bestAsk > 0 &&
          liveRefPx > 0 &&
          (liveRefPx < this.bestBid - 1e-6 || liveRefPx > this.bestAsk + 1e-6);
        const useLiveSpot =
          bStart === currentOpenBucketStart &&
          ticksAlignedWithBars &&
          this.nqSpot > 0 &&
          now - this.lastTickAtMs < 15_000 &&
          (bucketTicks.length === 0 || quoteBrokeSpread);

        if (!existing) {
          const seedPx = bucketTicks[0]?.px ?? (liveRefPx > 0 ? liveRefPx : this.nqSpot);
          if (!seedPx || seedPx <= 0) continue;
          const prevBar = barMap.get(bStart - tfMs);
          const openPx =
            prevBar &&
            prevBar.c > 0 &&
            Math.abs(seedPx - prevBar.c) / Math.max(prevBar.c, 1) <= 0.004
              ? prevBar.c
              : seedPx;
          let hi = Math.max(openPx, seedPx);
          let lo = Math.min(openPx, seedPx);
          let cl = seedPx;
          let vol = 0;
          for (const tk of bucketTicks) {
            hi = Math.max(hi, tk.px);
            lo = Math.min(lo, tk.px);
            cl = tk.px;
            vol += tk.sz;
          }
          if (useLiveSpot && (quoteBrokeSpread || bucketTicks.length === 0)) {
            hi = Math.max(hi, this.nqSpot);
            lo = Math.min(lo, this.nqSpot);
            cl = this.nqSpot;
          }
          barMap.set(bStart, {
            t: bStart,
            T: bEnd,
            o: openPx,
            h: hi,
            l: lo,
            c: cl,
            v: vol,
            n: bucketTicks.length,
          });
        } else {
          // Preserve authoritative exchange open (`existing.o`) and update H/L/C from newer live ticks
          let hi = Math.max(existing.h, existing.o, existing.c);
          let lo = Math.min(existing.l, existing.o, existing.c);
          let cl = existing.c;
          let bucketTickVol = 0;
          for (const tk of bucketTicks) {
            hi = Math.max(hi, tk.px);
            lo = Math.min(lo, tk.px);
            cl = tk.px;
            bucketTickVol += tk.sz;
          }
          if (useLiveSpot && quoteBrokeSpread) {
            hi = Math.max(hi, this.nqSpot);
            lo = Math.min(lo, this.nqSpot);
            cl = this.nqSpot;
          }
          existing.h = Math.max(hi, cl);
          existing.l = Math.min(lo, cl);
          existing.c = cl;
          existing.v = Math.max(existing.v, bucketTickVol);
          existing.n = Math.max(existing.n, bucketTicks.length);
        }
      }
      baseBars = [...barMap.values()].sort((a, b) => a.t - b.t);
    }

    if (hasEndTs) {
      baseBars = baseBars.filter((b) => b.t <= targetEnd);
    }

    baseBars = this.normalizeContinuousBars(baseBars, timeframe);
    let sliced = baseBars.slice(-limit);

    // Enrich BTC with multi-exchange global volume; CME Globex futures (NQ=F/ES=F/GC=F) already carry official CME volume
    if (sliced.length > 0 && REST_TF_SET.has(timeframe) && !this.isCmePrimary) {
      const gRes = await this.fetchGlobalVolumeMap(timeframe, limit, targetEnd, sliced[0].t).catch(() => ({
        map: new Map(),
        sourceSuffix: '',
      }));
      if (gRes.map.size > 0) {
        if (gRes.sourceSuffix) historySource = `${gRes.sourceSuffix}`;
        sliced = sliced.map((b) => {
          const { t: snapped } = this.snapBarTs(timeframe, b.t);
          const gv = gRes.map.get(snapped);
          if (!gv || gv.baseVol <= 0) return b;
          const isAlreadyMultiVenueArchive =
            typeof b.quoteVol === 'number' && typeof b.takerBuyQuoteVol === 'number' && gv.baseVol <= b.v * 1.05;
          const totalBase = isAlreadyMultiVenueArchive ? b.v : b.v + gv.baseVol;
          const totalQuote =
            gv.quoteVol > 0
              ? isAlreadyMultiVenueArchive
                ? Math.max(b.quoteVol || 0, gv.quoteVol)
                : b.v * b.c + gv.quoteVol
              : totalBase * b.c;
          const takerRatio =
            typeof gv.takerBuyQuoteVol === 'number' && gv.quoteVol > 0
              ? gv.takerBuyQuoteVol / gv.quoteVol
              : typeof b.takerBuyQuoteVol === 'number' && (b.quoteVol || 0) > 0
                ? b.takerBuyQuoteVol / b.quoteVol!
                : undefined;
          return {
            ...b,
            v: Number(totalBase.toFixed(4)),
            quoteVol: Number(totalQuote.toFixed(2)),
            takerBuyQuoteVol: takerRatio !== undefined ? Number((totalQuote * takerRatio).toFixed(2)) : b.takerBuyQuoteVol,
          };
        });
      }
    }

    const effFocusCount = Math.min(Math.max(focusCount || 24, 14), 48);
    const focusSlice = sliced.slice(-effFocusCount);
    let visMin = Number.POSITIVE_INFINITY;
    let visMax = Number.NEGATIVE_INFINITY;
    for (const b of focusSlice) {
      visMin = Math.min(visMin, b.l);
      visMax = Math.max(visMax, b.h);
    }
    const visibleSpan =
      Number.isFinite(visMin) && visMax > visMin
        ? visMax - visMin
        : Math.max((focusSlice[0]?.c || sliced[0]?.c || 100) * 0.002, 0.5);

    const barSpans = focusSlice.map((b) => Math.max(b.h - b.l, 0)).filter((s) => s > 0).sort((a, b) => a - b);
    const p65BarSpan = barSpans.length ? barSpans[Math.floor(barSpans.length * 0.65)] : visibleSpan * 0.2;

    const PRICE_STEPS = [0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 250];
    const refPx = focusSlice[focusSlice.length - 1]?.c || sliced[sliced.length - 1]?.c || 100;
    const minTickFloor = refPx >= 10_000 ? 0.25 : refPx >= 1000 ? 0.05 : refPx >= 50 ? 0.02 : 0.01;
    let bucketSize = bucketParam > 0 ? bucketParam : 1;
    if (bucketParam <= 0) {
      const desiredRowsPerBar =
        timeframe === '1s' || timeframe === '5s'
          ? 4.5
          : timeframe === '15s' || timeframe === '30s'
            ? 5.5
            : timeframe === '1m'
              ? 6.5
              : 7.5;
      const barBasedStep = p65BarSpan > 0 ? p65BarSpan / desiredRowsPerBar : visibleSpan / 48;
      const spanFloor = visibleSpan / 110;
      const rawTarget = Math.max(minTickFloor, barBasedStep, spanFloor);
      bucketSize = PRICE_STEPS.find((s) => s >= rawTarget) ?? PRICE_STEPS[PRICE_STEPS.length - 1];
      if (p65BarSpan > minTickFloor * 2 && p65BarSpan / bucketSize < 3.5) {
        const finer = [...PRICE_STEPS]
          .reverse()
          .find((s) => s >= minTickFloor && p65BarSpan / s >= 3.5 && visibleSpan / s <= 160);
        if (finer) bucketSize = finer;
      }
    }

    // For higher timeframes (5m..1M), load real exchange sub-bars so multi-month and multi-year history retains volume distribution levels
    let subBars: RawBar[] = [];
    if (sliced.length > 0 && REST_TF_SET.has(timeframe) && timeframe !== '1m') {
      const spanAgeDays = (now - sliced[0].t) / 86_400_000;
      let subTf: OrderflowTimeframe =
        timeframe === '1M' || timeframe === '1w'
          ? '1d'
          : timeframe === '1d'
            ? '1h'
            : timeframe === '4h'
              ? '15m'
              : timeframe === '1h'
                ? '5m'
                : '1m';
      if (!binancePair) {
        if (subTf === '1m' && spanAgeDays > 6.2) subTf = '5m';
        if ((subTf === '5m' || subTf === '15m') && spanAgeDays > 57) subTf = '1h';
        if (subTf === '1h' && spanAgeDays > 710) subTf = '1d';
      }
      const subSpanBars = Math.min(
        15_000,
        Math.max(480, Math.ceil((sliced[sliced.length - 1].T - sliced[0].t) / TF_MS[subTf]) + 16),
      );
      try {
        subBars = await this.fetchRestBars(subTf, subSpanBars, sliced[sliced.length - 1].T);
      } catch {
        subBars = [];
      }
    }

    // For Crypto: first load ALL locally cached Binance Vision aggTrades across the visible window (zero cap/latency),
    // then fill any remaining recent 1m focus bars lacking ticks via REST/daily ZIP.
    // For NQ/ES/GC: load cached free Dukascopy tick-rule proxy first, then free Alpaca IEX trades+quotes,
    // and for GC fall back to cached Binance PAXGUSDT aggTrades (all basis-scaled to futures prices)!
    let historicalAggTicks: RawTradeTick[] = opts?.overrideTicks ? [...opts.overrideTicks] : [];
    if (historicalAggTicks.length === 0 && sliced.length > 0 && REST_TF_SET.has(timeframe)) {
      const winStart = sliced[0].t;
      const winEnd = sliced[sliced.length - 1].T;
      if (binancePair) {
        const tickerSym = resolveTickerFromCoinKey(this.coin) || 'BTC';
        const cachedAgg = loadCachedBinanceAggTicksInRange(tickerSym, winStart, winEnd);
        if (cachedAgg.length > 0) {
          historicalAggTicks = cachedAgg;
        }
        if (timeframe === '1m' && !opts?.skipRemoteAggFetch) {
          const aggFetchCount = Math.min(Math.max(effFocusCount, 16), 24);
          const focusBars = sliced
            .slice(-aggFetchCount)
            .filter(
              (b) =>
                !this.liveTicks.some((tk) => tk.time >= b.t && tk.time <= b.T) &&
                !historicalAggTicks.some((tk) => tk.time >= b.t && tk.time <= b.T),
            );
          if (focusBars.length > 0) {
            const batches = await Promise.all(
              focusBars.map((b) => this.fetchBinanceAggTradesWindow(binancePair, b.t, b.T)),
            );
            const fetched = batches.flat();
            if (fetched.length > 0) {
              historicalAggTicks = historicalAggTicks.concat(fetched);
            }
          }
        }
      } else {
        const tickerSym = resolveTickerFromCoinKey(this.coin);
        if (tickerSym === 'NQ' || tickerSym === 'ES' || tickerSym === 'GC') {
          const futCloseByDate = new Map<string, number>();
          for (const b of sliced) {
            if (b.c > 0) futCloseByDate.set(new Date(b.t).toISOString().slice(0, 10), b.c);
          }
          const dukaTicks = loadDukascopyTicksInRange(tickerSym, winStart, winEnd, futCloseByDate);
          if (dukaTicks.length > 0) {
            historicalAggTicks = dukaTicks;
          } else {
            const alpacaTicks = loadAlpacaOrderflowTicksInRange(tickerSym, winStart, winEnd, futCloseByDate);
            if (alpacaTicks.length > 0) {
              historicalAggTicks = alpacaTicks;
            } else if (tickerSym === 'GC') {
              const paxgTicks = loadCachedBinanceAggTicksInRange('GC', winStart, winEnd, futCloseByDate);
              if (paxgTicks.length > 0) historicalAggTicks = paxgTicks;
            }
          }
        }
      }
    }

    const clampToBar = (px: number, loB: number, hiB: number) => Math.min(Math.max(px, loB), hiB);
    const roundBucket = (px: number) => Math.round(px / bucketSize) * bucketSize;

    const distributeOhlcBar = (
      targetMap: Map<number, { bidVol: number; askVol: number }>,
      lo: number,
      hi: number,
      o: number,
      c: number,
      totalUsd: number,
      shareAsk: number,
      clampLo: number,
      clampHi: number,
    ) => {
      const clampedLo = clampToBar(lo, clampLo, clampHi);
      const clampedHi = clampToBar(hi, clampLo, clampHi);
      const span = Math.max(clampedHi - clampedLo, 0);
      const loB = Number(roundBucket(clampedLo).toFixed(4));
      const hiB = Number(roundBucket(clampedHi).toFixed(4));
      const lvlSet = new Set<number>();
      const minP = Math.min(loB, hiB);
      const maxP = Math.max(loB, hiB);
      const rawStepCount = Math.round((maxP - minP) / Math.max(bucketSize, 1e-6)) + 1;
      const stepCount = Math.max(1, Math.min(36, rawStepCount));
      const effStep = stepCount > 1 ? (maxP - minP) / (stepCount - 1) : bucketSize;
      for (let idx = 0; idx < stepCount; idx++) {
        const p = minP + idx * effStep;
        lvlSet.add(Number(clampToBar(Number(roundBucket(p).toFixed(4)), clampLo, clampHi).toFixed(4)));
      }
      // Ensure any candle with an actual high-low range (especially 1s/5s/15s/30s/1m) splits into >= 3 blocks instead of 1 block
      if (lvlSet.size < 3 && span > minTickFloor * 0.5) {
        const subCount = Math.min(6, Math.max(3, Math.round(span / Math.max(minTickFloor, span / 4)) + 1));
        for (let si = 0; si < subCount; si++) {
          const frac = subCount > 1 ? si / (subCount - 1) : 0.5;
          const rawSub = clampedLo + span * frac;
          const snappedSub = Number((Math.round(rawSub / minTickFloor) * minTickFloor).toFixed(4));
          lvlSet.add(Number(clampToBar(snappedSub, clampLo, clampHi).toFixed(4)));
        }
      }
      if (!lvlSet.size) lvlSet.add(Number(clampToBar(roundBucket(c), clampLo, clampHi).toFixed(4)));
      const lvlList = [...lvlSet].sort((a, b) => a - b);
      const midBody = 0.5 * (o + c);
      const halfRange = Math.max((hi - lo) * 0.5, bucketSize, 1e-6);
      const weights = lvlList.map((lv) => {
        const dBody = Math.abs(lv - midBody) / halfRange;
        const dClose = Math.abs(lv - c) / halfRange;
        return 0.4 + 0.65 * Math.exp(-0.9 * dBody * dBody) + 0.35 * Math.exp(-1.1 * dClose * dClose);
      });
      const wSum = weights.reduce((a, b) => a + b, 0) || 1;
      for (let i = 0; i < lvlList.length; i++) {
        const lv = lvlList[i];
        const sliceUsd = (totalUsd * weights[i]) / wSum;
        const cur = targetMap.get(lv) || { bidVol: 0, askVol: 0 };
        cur.askVol += sliceUsd * shareAsk;
        cur.bidVol += sliceUsd * (1 - shareAsk);
        targetMap.set(lv, cur);
      }
    };

    const candles: OrderflowCandle[] = sliced.map((bar) => {
      const liveBarTicks = ticksAlignedWithBars ? mappedTicks.filter((tk) => tk.time >= bar.t && tk.time <= bar.T) : [];
      const histBarTicks = liveBarTicks.length === 0 ? historicalAggTicks.filter((tk) => tk.time >= bar.t && tk.time <= bar.T) : [];
      const sortedTicks = [...(liveBarTicks.length > 0 ? liveBarTicks : histBarTicks)].sort((a, b) => a.time - b.time);
      const exactBins = new Map<number, { bidVol: number; askVol: number }>();
      const coveredMinutes = new Set<number>();
      let exactBaseTotal = 0;
      let exactUsdTotal = 0;
      let totalBidUsd = 0;
      let totalAskUsd = 0;
      let runningBarDelta = 0;
      let maxBarDelta = 0;
      let minBarDelta = 0;

      for (const tk of sortedTicks) {
        const rawBucket = roundBucket(tk.px);
        const lvl = Number(clampToBar(rawBucket, bar.l, bar.h).toFixed(4));
        const b = exactBins.get(lvl) || { bidVol: 0, askVol: 0 };
        const usdSize = tk.sz * tk.px;
        if (tk.aggressor === 'ASK_BUY') {
          b.askVol += usdSize;
          totalAskUsd += usdSize;
          runningBarDelta += usdSize;
        } else {
          b.bidVol += usdSize;
          totalBidUsd += usdSize;
          runningBarDelta -= usdSize;
        }
        if (runningBarDelta > maxBarDelta) maxBarDelta = runningBarDelta;
        if (runningBarDelta < minBarDelta) minBarDelta = runningBarDelta;
        exactBaseTotal += tk.sz;
        exactUsdTotal += usdSize;
        exactBins.set(lvl, b);
        coveredMinutes.add(Math.floor(tk.time / 60_000) * 60_000);
      }

      // Build sub-bar OHLC profile independently so exact live ticks can be normalized BEFORE blending,
      // preventing tiny Hyperliquid/partial-WS prints from mixing raw 0.01 quantities alongside 10,000-contract rows.
      const matchingSubs = subBars
        .filter((sb) => sb.t >= bar.t && sb.t <= bar.T)
        .sort((a, b) => a.t - b.t);
      const exactUsdByMinute = new Map<number, { usd: number; count: number }>();
      for (const tk of sortedTicks) {
        const minKey = Math.floor(tk.time / 60_000) * 60_000;
        const cur = exactUsdByMinute.get(minKey) || { usd: 0, count: 0 };
        cur.usd += tk.sz * tk.px;
        cur.count += 1;
        exactUsdByMinute.set(minKey, cur);
      }

      const subBins = new Map<number, { bidVol: number; askVol: number }>();
      let hasSubBarExchangeDelta = false;
      let subBarAskUsd = 0;
      let subBarBidUsd = 0;
      let subBarUpUsd = 0;
      let subBarDownUsd = 0;
      let subBarRunDelta = 0;
      let subBarMaxDelta = 0;
      let subBarMinDelta = 0;
      let hasSubBarProfile = false;
      let coveredSubUsd = 0;
      let uncoveredSubUsd = 0;

      if (matchingSubs.length > 0) {
        for (const sb of matchingSubs) {
          const minKey = Math.floor(sb.t / 60_000) * 60_000;
          const minRec = exactUsdByMinute.get(minKey);
          const sbHasTaker =
            typeof sb.quoteVol === 'number' &&
            sb.quoteVol > 0 &&
            typeof sb.takerBuyQuoteVol === 'number' &&
            Number.isFinite(sb.takerBuyQuoteVol);
          const sbTotalUsd = sbHasTaker ? sb.quoteVol! : Math.max(sb.v, 0) * sb.c;
          // Only treat a minute as fully covered by live ticks when BOTH tick density & notional match exchange scale
          const alreadyHasDenseTicks =
            Boolean(minRec) &&
            minRec!.count >= 4 &&
            (sbTotalUsd <= 0 || minRec!.usd >= sbTotalUsd * 0.35);

          let shareAsk = 0.5;
          if (sbHasTaker) {
            hasSubBarExchangeDelta = true;
            const ask = sb.takerBuyQuoteVol!;
            const bid = Math.max(0, sb.quoteVol! - ask);
            shareAsk = ask / Math.max(sb.quoteVol!, 1e-6);
            subBarAskUsd += ask;
            subBarBidUsd += bid;
            subBarRunDelta += ask - bid;
            if (subBarRunDelta > subBarMaxDelta) subBarMaxDelta = subBarRunDelta;
            if (subBarRunDelta < subBarMinDelta) subBarMinDelta = subBarRunDelta;
          } else if (sbTotalUsd > 0) {
            const sbRange = Math.max(sb.h - sb.l, 1e-6);
            const bodyRatio = Math.max(-1, Math.min(1, (sb.c - sb.o) / sbRange));
            shareAsk = Math.min(Math.max(0.5 + 0.36 * bodyRatio, 0.14), 0.86);
            const up = sbTotalUsd * shareAsk;
            const down = sbTotalUsd - up;
            subBarUpUsd += up;
            subBarDownUsd += down;
            subBarRunDelta += up - down;
            if (subBarRunDelta > subBarMaxDelta) subBarMaxDelta = subBarRunDelta;
            if (subBarRunDelta < subBarMinDelta) subBarMinDelta = subBarRunDelta;
          }
          if (sbTotalUsd <= 0) continue;
          if (alreadyHasDenseTicks) {
            coveredSubUsd += sbTotalUsd;
            continue;
          }
          uncoveredSubUsd += sbTotalUsd;
          hasSubBarProfile = true;
          distributeOhlcBar(subBins, sb.l, sb.h, sb.o, sb.c, sbTotalUsd, shareAsk, bar.l, bar.h);
        }
      }

      const barHasTakerInfo =
        typeof bar.quoteVol === 'number' &&
        bar.quoteVol > 0 &&
        typeof bar.takerBuyQuoteVol === 'number' &&
        Number.isFinite(bar.takerBuyQuoteVol);
      const barTotalUsd = barHasTakerInfo ? bar.quoteVol! : Math.max(bar.v, 0) * bar.c;
      const globalTargetUsd = Math.max(bar.v * bar.c, barTotalUsd, exactUsdTotal);
      const expectedGridSteps = Math.max(
        bar.h - bar.l > minTickFloor * 0.5 ? 3 : 1,
        Math.round((bar.h - bar.l) / Math.max(bucketSize, 1e-6)) + 1,
      );

      const mergedBins = new Map<number, { bidVol: number; askVol: number }>();
      for (const [lvl, val] of exactBins.entries()) {
        mergedBins.set(lvl, { ...val });
      }

      if (exactBaseTotal > 0 && globalTargetUsd > 0) {
        if (matchingSubs.length > 0 && subBins.size > 0) {
          // Scale exact live ticks to the covered fraction of the bar (never leave raw 0.01 HL ticks beside massive CME rows)
          const subSum = coveredSubUsd + uncoveredSubUsd;
          const targetExactBudget =
            coveredSubUsd > 0
              ? coveredSubUsd
              : Math.min(
                  globalTargetUsd * 0.45,
                  Math.max(
                    globalTargetUsd * 0.12,
                    (subSum > 0 ? subSum : globalTargetUsd) *
                      (coveredMinutes.size / Math.max(matchingSubs.length, 1)),
                  ),
                );
          if (targetExactBudget > 0 && exactUsdTotal > 0) {
            const normScale = targetExactBudget / exactUsdTotal;
            for (const [lvl, val] of mergedBins.entries()) {
              mergedBins.set(lvl, { bidVol: val.bidVol * normScale, askVol: val.askVol * normScale });
            }
            totalBidUsd *= normScale;
            totalAskUsd *= normScale;
            maxBarDelta *= normScale;
            minBarDelta *= normScale;
            exactUsdTotal = targetExactBudget;
          }
          // Merge subBins cleanly on top
          const remainingSubBudget = Math.max(0, globalTargetUsd - exactUsdTotal);
          let curSubSum = 0;
          for (const val of subBins.values()) curSubSum += val.bidVol + val.askVol;
          const subScale = curSubSum > 0 && remainingSubBudget > 0 ? remainingSubBudget / curSubSum : 1;
          for (const [lvl, val] of subBins.entries()) {
            const cur = mergedBins.get(lvl) || { bidVol: 0, askVol: 0 };
            cur.bidVol += val.bidVol * subScale;
            cur.askVol += val.askVol * subScale;
            mergedBins.set(lvl, cur);
          }
        } else {
          // No subBars (1s..1m or historical): scale exactBins uniformly to match bar's global volume scale BEFORE any OHLC fill
          if (exactUsdTotal < globalTargetUsd * 0.88 || exactUsdTotal > globalTargetUsd * 1.12) {
            const normScale = globalTargetUsd / Math.max(exactUsdTotal, 1e-6);
            for (const [lvl, val] of mergedBins.entries()) {
              mergedBins.set(lvl, {
                bidVol: val.bidVol * normScale,
                askVol: val.askVol * normScale,
              });
            }
            totalBidUsd *= normScale;
            totalAskUsd *= normScale;
            maxBarDelta *= normScale;
            minBarDelta *= normScale;
            exactUsdTotal = globalTargetUsd;
          }
          if (mergedBins.size < Math.max(3, Math.ceil(expectedGridSteps * 0.72))) {
            hasSubBarProfile = true;
            const barRange = Math.max(bar.h - bar.l, 1e-6);
            const bodyRatio = Math.max(-1, Math.min(1, (bar.c - bar.o) / barRange));
            const shareAsk = barHasTakerInfo
              ? bar.takerBuyQuoteVol! / Math.max(bar.quoteVol!, 1e-6)
              : exactUsdTotal > 0
                ? totalAskUsd / Math.max(exactUsdTotal, 1e-6)
                : Math.min(Math.max(0.5 + 0.36 * bodyRatio, 0.14), 0.86);
            for (const [lvl, val] of mergedBins.entries()) {
              mergedBins.set(lvl, { bidVol: val.bidVol * 0.72, askVol: val.askVol * 0.72 });
            }
            distributeOhlcBar(mergedBins, bar.l, bar.h, bar.o, bar.c, globalTargetUsd * 0.28, shareAsk, bar.l, bar.h);
          }
        }
      } else if (subBins.size > 0) {
        for (const [lvl, val] of subBins.entries()) {
          mergedBins.set(lvl, { ...val });
        }
        if (mergedBins.size < Math.max(3, Math.ceil(expectedGridSteps * 0.72)) && globalTargetUsd > 0) {
          hasSubBarProfile = true;
          const barRange = Math.max(bar.h - bar.l, 1e-6);
          const bodyRatio = Math.max(-1, Math.min(1, (bar.c - bar.o) / barRange));
          const shareAsk = barHasTakerInfo
            ? bar.takerBuyQuoteVol! / Math.max(bar.quoteVol!, 1e-6)
            : Math.min(Math.max(0.5 + 0.36 * bodyRatio, 0.14), 0.86);
          for (const [lvl, val] of mergedBins.entries()) {
            mergedBins.set(lvl, { bidVol: val.bidVol * 0.75, askVol: val.askVol * 0.75 });
          }
          distributeOhlcBar(mergedBins, bar.l, bar.h, bar.o, bar.c, globalTargetUsd * 0.25, shareAsk, bar.l, bar.h);
        }
      } else if (barTotalUsd > 0) {
        hasSubBarProfile = true;
        const barRange = Math.max(bar.h - bar.l, 1e-6);
        const bodyRatio = Math.max(-1, Math.min(1, (bar.c - bar.o) / barRange));
        const shareAsk = barHasTakerInfo
          ? bar.takerBuyQuoteVol! / Math.max(bar.quoteVol!, 1e-6)
          : Math.min(Math.max(0.5 + 0.36 * bodyRatio, 0.14), 0.86);
        distributeOhlcBar(mergedBins, bar.l, bar.h, bar.o, bar.c, globalTargetUsd, shareAsk, bar.l, bar.h);
      }

      // Final 100% scale invariance check so level sum strictly equals reported candle volume
      if (mergedBins.size > 0 && globalTargetUsd > 0) {
        let curBinUsd = 0;
        for (const val of mergedBins.values()) curBinUsd += val.bidVol + val.askVol;
        if (curBinUsd > 0 && (curBinUsd < globalTargetUsd * 0.9 || curBinUsd > globalTargetUsd * 1.1)) {
          const gScale = globalTargetUsd / curBinUsd;
          for (const [lvl, val] of mergedBins.entries()) {
            mergedBins.set(lvl, { bidVol: val.bidVol * gScale, askVol: val.askVol * gScale });
          }
          totalBidUsd *= gScale;
          totalAskUsd *= gScale;
          subBarBidUsd *= gScale;
          subBarAskUsd *= gScale;
          subBarUpUsd *= gScale;
          subBarDownUsd *= gScale;
          maxBarDelta *= gScale;
          minBarDelta *= gScale;
        }
      }

      const hasAnyFootprintTicks = exactBaseTotal > 0;
      const hasBinanceBarDelta = barHasTakerInfo;

      const sortedPrices = [...mergedBins.keys()].sort((a, b) => a - b);
      const levels: OrderflowCandleLevel[] = sortedPrices.map((p) => {
        const ex = mergedBins.get(p)!;
        const bidVol = Number(ex.bidVol.toFixed(2));
        const askVol = Number(ex.askVol.toFixed(2));
        return {
          price: p,
          bidVol,
          askVol,
          totalVol: Number((bidVol + askVol).toFixed(2)),
          delta: Number((askVol - bidVol).toFixed(2)),
          imbalance: null,
          absorption: null,
        };
      });

      let pocPrice = levels[0]?.price ?? bar.c;
      let pocVol = -1;
      let absorptionCount = 0;
      let maxLvlVol = 1e-6;
      let totalAllLvlVol = 0;
      for (const lv of levels) {
        if (lv.totalVol > maxLvlVol) maxLvlVol = lv.totalVol;
        totalAllLvlVol += lv.totalVol;
      }
      const avgLvlVol = levels.length > 0 ? totalAllLvlVol / levels.length : maxLvlVol;

      let bestAbsIdx = -1;
      let bestAbsVol = 0;
      let bestAbsSide: 'BID_ABSORPTION' | 'ASK_ABSORPTION' | null = null;
      let bestAbsConf = 0;

      const barRange = Math.max(bar.h - bar.l, 1e-6);
      const lowerWick = Math.min(bar.o, bar.c) - bar.l;
      const upperWick = bar.h - Math.max(bar.o, bar.c);

      for (let i = 0; i < levels.length; i++) {
        const lv = levels[i];
        if (lv.totalVol > pocVol) {
          pocVol = lv.totalVol;
          pocPrice = lv.price;
        }

        const isPureExact = hasAnyFootprintTicks && !hasSubBarProfile && sortedTicks.length >= 12 && levels.length >= 4;
        if (isPureExact) {
          const minImbUsd = Math.max(avgLvlVol * 1.2, maxLvlVol * 0.22);
          const dustFloor = Math.max(avgLvlVol * 0.08, 1e-6);
          const lowerBid = i > 0 ? levels[i - 1].bidVol : -1;
          const upperAsk = i < levels.length - 1 ? levels[i + 1].askVol : -1;
          if (
            i > 0 &&
            lv.askVol >= minImbUsd &&
            (lowerBid >= dustFloor ? lv.askVol >= lowerBid * 3.4 : lv.askVol >= Math.max(avgLvlVol * 2.4, maxLvlVol * 0.45))
          ) {
            lv.imbalance = 'BUY_IMB';
          } else if (
            i < levels.length - 1 &&
            lv.bidVol >= minImbUsd &&
            (upperAsk >= dustFloor ? lv.bidVol >= upperAsk * 3.4 : lv.bidVol >= Math.max(avgLvlVol * 2.4, maxLvlVol * 0.45))
          ) {
            lv.imbalance = 'SELL_IMB';
          }
        }

        // Ultra-Strict Heavy-Only Absorption Detection (>= 88% confidence + heavy volume concentration)
        const domMatch = this.absorptions.find(
          (ab) => ab.time >= bar.t && ab.time <= bar.T && Math.abs(ab.price - lv.price) <= bucketSize * 0.65,
        );
        if (domMatch && lv.totalVol >= Math.max(avgLvlVol * 2.4, maxLvlVol * 0.84)) {
          const reloadRatio = Math.min(domMatch.reloaded_size / Math.max(domMatch.exec_vol, 1e-6), 2.5);
          const isBid = domMatch.side === 'BID_ABSORPTION';
          const priceHeld = isBid
            ? bar.c >= lv.price || lowerWick >= barRange * 0.42
            : bar.c <= lv.price || upperWick >= barRange * 0.42;
          const domConf =
            (reloadRatio >= 1.25 ? 0.42 : reloadRatio * 0.28) +
            (priceHeld ? 0.34 : 0.04) +
            (lv.totalVol >= avgLvlVol * 3.0 ? 0.24 : 0.06);
          if (domConf >= 0.88) {
            const absVol = Number(Math.max(domMatch.exec_vol * lv.price, lv.totalVol).toFixed(2));
            if (absVol >= bestAbsVol) {
              bestAbsVol = absVol;
              bestAbsIdx = i;
              bestAbsSide = isBid ? 'BID_ABSORPTION' : 'ASK_ABSORPTION';
              bestAbsConf = Number(Math.min(0.99, domConf).toFixed(2));
            }
          }
        } else if (
          hasAnyFootprintTicks &&
          levels.length >= 4 &&
          lv.totalVol >= maxLvlVol * 0.9 &&
          lv.totalVol >= avgLvlVol * 2.8
        ) {
          const oppRatio = Math.min(lv.bidVol, lv.askVol) / Math.max(Math.max(lv.bidVol, lv.askVol), 1e-6);
          if (oppRatio >= 0.68) {
            const nearHigh = lv.price >= bar.h - barRange * 0.22;
            const nearLow = lv.price <= bar.l + barRange * 0.22;
            const volScore = Math.min(1, lv.totalVol / Math.max(avgLvlVol * 4.0, 1e-6));
            const clashScore = Math.min(1, (oppRatio - 0.54) / 0.42);

            if (nearHigh && (upperWick >= barRange * 0.46 || bar.c < lv.price - barRange * 0.28)) {
              const rejectRatio = Math.max(upperWick / barRange, (lv.price - bar.c) / barRange);
              const rejectScore = Math.min(1, rejectRatio / 0.60);
              const conf = 0.38 * volScore + 0.32 * clashScore + 0.3 * rejectScore;
              if (conf >= 0.88 && lv.totalVol >= bestAbsVol) {
                bestAbsVol = lv.totalVol;
                bestAbsIdx = i;
                bestAbsSide = 'ASK_ABSORPTION';
                bestAbsConf = Number(Math.min(0.99, conf).toFixed(2));
              }
            } else if (nearLow && (lowerWick >= barRange * 0.46 || bar.c > lv.price + barRange * 0.28)) {
              const rejectRatio = Math.max(lowerWick / barRange, (bar.c - lv.price) / barRange);
              const rejectScore = Math.min(1, rejectRatio / 0.60);
              const conf = 0.38 * volScore + 0.32 * clashScore + 0.3 * rejectScore;
              if (conf >= 0.88 && lv.totalVol >= bestAbsVol) {
                bestAbsVol = lv.totalVol;
                bestAbsIdx = i;
                bestAbsSide = 'BID_ABSORPTION';
                bestAbsConf = Number(Math.min(0.99, conf).toFixed(2));
              }
            }
          }
        }
      }

      if (bestAbsIdx >= 0 && bestAbsSide && bestAbsConf >= 0.88) {
        levels[bestAbsIdx].absorption = bestAbsSide;
        levels[bestAbsIdx].absorptionVol = bestAbsVol;
        levels[bestAbsIdx].absorptionConfidence = bestAbsConf;
        absorptionCount = 1;
      }

      if (!hasAnyFootprintTicks && !hasBinanceBarDelta && !hasSubBarExchangeDelta) {
        const reportedVol = Number((Math.max(bar.v, 0) * bar.c).toFixed(2));
        let ohlcvUpVol = subBarUpUsd;
        let ohlcvDownVol = subBarDownUsd;
        if (ohlcvUpVol === 0 && ohlcvDownVol === 0 && reportedVol > 0) {
          const barRange = Math.max(bar.h - bar.l, 1e-6);
          const bodyRatio = Math.max(-1, Math.min(1, (bar.c - bar.o) / barRange));
          const upShare = Math.min(Math.max(0.5 + 0.36 * bodyRatio, 0.14), 0.86);
          ohlcvUpVol = reportedVol * upShare;
          ohlcvDownVol = reportedVol - ohlcvUpVol;
        }
        const biasDelta = Number((ohlcvUpVol - ohlcvDownVol).toFixed(2));
        const maxBias = matchingSubs.length > 0 ? Number(Math.max(subBarMaxDelta, biasDelta).toFixed(2)) : Math.max(0, biasDelta);
        const minBias = matchingSubs.length > 0 ? Number(Math.min(subBarMinDelta, biasDelta).toFixed(2)) : Math.min(0, biasDelta);
        return {
          t: bar.t,
          T: bar.T,
          o: bar.o,
          h: bar.h,
          l: bar.l,
          c: bar.c,
          v: reportedVol,
          n: bar.n,
          delta: biasDelta,
          bidVol: Number(ohlcvDownVol.toFixed(2)),
          askVol: Number(ohlcvUpVol.toFixed(2)),
          maxDelta: maxBias,
          minDelta: minBias,
          pocPrice,
          absorptionCount,
          isExactFootprint: false,
          hasSubBarProfile: hasSubBarProfile && levels.length > 0,
          hasExchangeDelta: false,
          levels,
        };
      }

      // Compute verified Delta, Ask, Bid, Max Delta, Min Delta strictly from real ticks / Binance klines
      const askVolOut = hasBinanceBarDelta
        ? Number(bar.takerBuyQuoteVol!.toFixed(2))
        : hasSubBarExchangeDelta && !hasAnyFootprintTicks
          ? Number(subBarAskUsd.toFixed(2))
          : hasSubBarExchangeDelta && exactBaseTotal > 0
            ? Number((totalAskUsd + subBarAskUsd * 0.5).toFixed(2))
            : Number(totalAskUsd.toFixed(2));
      const bidVolOut = hasBinanceBarDelta
        ? Number(Math.max(0, bar.quoteVol! - bar.takerBuyQuoteVol!).toFixed(2))
        : hasSubBarExchangeDelta && !hasAnyFootprintTicks
          ? Number(subBarBidUsd.toFixed(2))
          : hasSubBarExchangeDelta && exactBaseTotal > 0
            ? Number((totalBidUsd + subBarBidUsd * 0.5).toFixed(2))
            : Number(totalBidUsd.toFixed(2));
      const deltaOut = Number((askVolOut - bidVolOut).toFixed(2));
      const maxDeltaOut = hasAnyFootprintTicks
        ? Number(Math.max(maxBarDelta, deltaOut).toFixed(2))
        : hasSubBarExchangeDelta
          ? Number(Math.max(subBarMaxDelta, deltaOut).toFixed(2))
          : Math.max(0, deltaOut);
      const minDeltaOut = hasAnyFootprintTicks
        ? Number(Math.min(minBarDelta, deltaOut).toFixed(2))
        : hasSubBarExchangeDelta
          ? Number(Math.min(subBarMinDelta, deltaOut).toFixed(2))
          : Math.min(0, deltaOut);

      const reportedUsdVol = hasBinanceBarDelta
        ? Number(bar.quoteVol!.toFixed(2))
        : bar.v > 0
          ? Number(Math.max(exactUsdTotal, bar.v * bar.c).toFixed(2))
          : Number(exactUsdTotal.toFixed(2));

      return {
        t: bar.t,
        T: bar.T,
        o: bar.o,
        h: bar.h,
        l: bar.l,
        c: bar.c,
        v: reportedUsdVol,
        n: bar.n,
        delta: deltaOut,
        bidVol: bidVolOut,
        askVol: askVolOut,
        maxDelta: maxDeltaOut,
        minDelta: minDeltaOut,
        pocPrice,
        absorptionCount,
        isExactFootprint: hasAnyFootprintTicks,
        hasSubBarProfile: hasSubBarProfile && levels.length > 0,
        hasExchangeDelta: Boolean(hasBinanceBarDelta || hasSubBarExchangeDelta),
        levels,
      };
    });

    const liveSpotOut =
      this.nqSpot > 0 ? this.nqSpot : sliced.length > 0 ? sliced[sliced.length - 1].c : 0;

    return {
      timeframe,
      bucket_size: bucketSize,
      candles,
      live_spot: Number(liveSpotOut.toFixed(4)),
      history_bars_count: baseBars.length,
      live_ticks_count: this.liveTicks.length,
      history_source: historySource,
      market_open: marketOpenNow,
      unavailable_reason: unavailableReason,
    };
  }

  public async getFootprintCandlesInRange(
    timeframe: OrderflowTimeframe,
    bucketParam: number,
    startMs: number,
    endMs: number,
    maxBars = 2500,
  ): Promise<{
    timeframe: OrderflowTimeframe;
    bucket_size: number;
    candles: OrderflowCandle[];
    history_source: string;
    unavailable_reason?: string;
    tick_sources: {
      has_dukascopy_ticks: boolean;
      has_alpaca_iex_ticks: boolean;
      has_binance_agg_trades: boolean;
    };
  }> {
    const tfMs = TF_MS[timeframe] || 60_000;
    const needed = Math.min(
      Math.max(Math.ceil((endMs - startMs) / Math.max(tfMs, 1000)) + 24, 60),
      maxBars,
    );
    const { binancePair } = this.resolveArchiveSource();
    const tickerSym = resolveTickerFromCoinKey(this.coin);
    const sourceTags: string[] = [];
    let hasDukaTicks = false;
    let hasAlpacaIexTicks = false;
    let hasBinanceAgg = false;
    let overrideBaseBars: RawBar[] | undefined;
    let overrideTicks: RawTradeTick[] | undefined;

    if (REST_TF_SET.has(timeframe)) {
      if (binancePair) {
        const aggSym = tickerSym || 'BTC';
        const cachedAgg = loadCachedBinanceAggTicksInRange(aggSym, startMs, endMs);
        if (cachedAgg.length > 0) {
          overrideTicks = cachedAgg;
          hasBinanceAgg = true;
          sourceTags.push(`Binance aggTrades (${cachedAgg.length.toLocaleString()} buckets)`);
        }
      } else if (tickerSym === 'NQ' || tickerSym === 'ES' || tickerSym === 'GC') {
        // Load full-range cached Dukascopy & Alpaca IEX 1m bars regardless of Yahoo age cutoff
        const duka1m = loadDukascopy1mBarsInRange(tickerSym, startMs, endMs);
        const alpaca1m = loadAlpacaOrderflow1mBarsInRange(tickerSym, startMs, endMs);
        const archive1mMap = new Map<number, RawBar>();
        for (const b of alpaca1m) archive1mMap.set(b.t, b);
        for (const b of duka1m) archive1mMap.set(b.t, b); // Dukascopy wins if both exist for the same minute

        if (archive1mMap.size > 0) {
          const mergedArch1m = [...archive1mMap.values()].sort((a, b) => a.t - b.t);
          const archResampled = timeframe === '1m' ? mergedArch1m : this.aggregate1mBars(mergedArch1m, timeframe);
          const baseBarMap = new Map<number, RawBar>();
          // Also fetch native exchange bars if within Yahoo's window so recent hours & CME volume seamlessly join
          const nativeRes = await this.fetchRestBarsWithMeta(timeframe, needed, endMs).catch(() => ({
            bars: [] as RawBar[],
            sourceLabel: '',
          }));
          for (const b of archResampled) baseBarMap.set(b.t, b);
          for (const b of nativeRes.bars) {
            if (b.T >= startMs && b.t <= endMs) baseBarMap.set(b.t, b);
          }
          overrideBaseBars = [...baseBarMap.values()].sort((a, b) => a.t - b.t);
          if (duka1m.length > 0) sourceTags.push(`Dukascopy Tick Proxy (${tickerSym})`);
          if (alpaca1m.length > 0) sourceTags.push(`Alpaca IEX Proxy (${tickerSym})`);
          if (nativeRes.bars.length > 0 && nativeRes.sourceLabel) sourceTags.push(nativeRes.sourceLabel);
        }

        const futCloseByDate = new Map<string, number>();
        if (overrideBaseBars) {
          for (const b of overrideBaseBars) {
            if (b.c > 0) futCloseByDate.set(new Date(b.t).toISOString().slice(0, 10), b.c);
          }
        }
        const dukaTicks = loadDukascopyTicksInRange(
          tickerSym,
          startMs,
          endMs,
          futCloseByDate.size > 0 ? futCloseByDate : undefined,
        );
        const alpacaTicks = loadAlpacaOrderflowTicksInRange(
          tickerSym,
          startMs,
          endMs,
          futCloseByDate.size > 0 ? futCloseByDate : undefined,
        );
        const paxgTicks =
          tickerSym === 'GC' && dukaTicks.length === 0 && alpacaTicks.length === 0
            ? loadCachedBinanceAggTicksInRange(
                'GC',
                startMs,
                endMs,
                futCloseByDate.size > 0 ? futCloseByDate : undefined,
              )
            : [];

        const combinedTicks: RawTradeTick[] = [];
        if (dukaTicks.length > 0) {
          hasDukaTicks = true;
          combinedTicks.push(...dukaTicks);
        }
        if (alpacaTicks.length > 0) {
          hasAlpacaIexTicks = true;
          // Avoid double-counting timestamps already covered by Dukascopy
          if (dukaTicks.length === 0) combinedTicks.push(...alpacaTicks);
        }
        if (paxgTicks.length > 0) {
          hasBinanceAgg = true;
          combinedTicks.push(...paxgTicks);
          sourceTags.push(`Binance PAXGUSDT aggTrades`);
        }
        if (combinedTicks.length > 0) {
          overrideTicks = combinedTicks.sort((a, b) => a.time - b.time);
        }
      }
    }

    const full = await this.getFootprintCandles(timeframe, bucketParam, needed, endMs, needed, {
      overrideBaseBars,
      overrideSourceLabel: sourceTags.length > 0 ? sourceTags.join(' + ') : undefined,
      overrideTicks,
      skipRemoteAggFetch: Boolean(hasBinanceAgg),
    });
    const filtered = full.candles.filter((c) => c.T >= startMs && c.t <= endMs);
    const outCandles = filtered.length > 0 ? filtered : full.candles.slice(-Math.min(needed, maxBars));
    return {
      timeframe,
      bucket_size: full.bucket_size,
      candles: outCandles,
      history_source:
        sourceTags.length > 0 && !full.history_source.includes(sourceTags[0])
          ? `${full.history_source} + ${sourceTags.join(' + ')}`
          : full.history_source,
      unavailable_reason: full.unavailable_reason,
      tick_sources: {
        has_dukascopy_ticks: hasDukaTicks,
        has_alpaca_iex_ticks: hasAlpacaIexTicks,
        has_binance_agg_trades: hasBinanceAgg,
      },
    };
  }

  public getPriceTrail(maxPoints = 64): number[] {
    if (this.liveTicks.length >= 4) {
      const refSpot = this.nqSpot > 0 ? this.nqSpot : this.liveTicks[this.liveTicks.length - 1].px;
      const nowMs = Date.now();
      const recentWindow = this.liveTicks.filter(
        (tk) => nowMs - tk.time <= 6 * 3_600_000 && refSpot > 0 && Math.abs(tk.px - refSpot) / refSpot <= 0.03,
      );
      const source = (recentWindow.length >= 4 ? recentWindow : this.liveTicks).slice(-Math.max(maxPoints * 2, 120));
      // Keep only contiguous tail after any large (>2%) discontinuity
      let startIdx = 0;
      for (let i = source.length - 1; i > 0; i--) {
        const prevPx = source[i - 1].px;
        if (prevPx > 0 && Math.abs(source[i].px - prevPx) / prevPx > 0.02) {
          startIdx = i;
          break;
        }
      }
      const contiguous = source.slice(startIdx);
      const stride = Math.max(1, Math.floor(contiguous.length / maxPoints));
      const out: number[] = [];
      for (let i = 0; i < contiguous.length; i += stride) {
        out.push(contiguous[i].px);
      }
      if (this.nqSpot > 0 && out[out.length - 1] !== this.nqSpot) {
        out.push(this.nqSpot);
      }
      if (out.length >= 2) return out.slice(-maxPoints);
    }
    const local1m = this.getLocalBarsMap('1m');
    if (local1m.size >= 4) {
      const recentBars = [...local1m.values()].sort((a, b) => a.t - b.t).slice(-maxPoints);
      const out = recentBars.map((b) => b.c).filter((c) => c > 0);
      if (this.nqSpot > 0 && out[out.length - 1] !== this.nqSpot) out.push(this.nqSpot);
      return out.slice(-maxPoints);
    }
    return this.nqSpot > 0 ? [this.nqSpot] : [];
  }

  /** Fast synchronous intraday 1m bars + live tick extremes for GEX level hit/absorption checks */
  public getSessionBarsSince(sinceMs: number): Array<{ t: number; h: number; l: number; c: number; v: number }> {
    const out: Array<{ t: number; h: number; l: number; c: number; v: number }> = [];
    const local1m = this.getLocalBarsMap('1m');
    for (const b of local1m.values()) {
      if (b.t >= sinceMs) {
        out.push({ t: b.t, h: b.h, l: b.l, c: b.c, v: b.v });
      }
    }
    const tickBuckets = new Map<number, { t: number; h: number; l: number; c: number; v: number }>();
    for (const tk of this.liveTicks) {
      if (tk.time < sinceMs) continue;
      const bT = Math.floor(tk.time / 60_000) * 60_000;
      const cur = tickBuckets.get(bT);
      if (!cur) {
        tickBuckets.set(bT, { t: bT, h: tk.px, l: tk.px, c: tk.px, v: tk.sz });
      } else {
        if (tk.px > cur.h) cur.h = tk.px;
        if (tk.px < cur.l) cur.l = tk.px;
        cur.c = tk.px;
        cur.v += tk.sz;
      }
    }
    if (tickBuckets.size > 0) {
      const byTs = new Map<number, { t: number; h: number; l: number; c: number; v: number }>();
      for (const b of out) byTs.set(b.t, b);
      for (const [bT, tb] of tickBuckets.entries()) {
        const prev = byTs.get(bT);
        if (!prev) {
          byTs.set(bT, tb);
        } else {
          byTs.set(bT, {
            t: bT,
            h: Math.max(prev.h, tb.h),
            l: Math.min(prev.l, tb.l),
            c: tb.c,
            v: Math.max(prev.v, tb.v),
          });
        }
      }
      return [...byTs.values()].sort((a, b) => a.t - b.t);
    }
    return out.sort((a, b) => a.t - b.t);
  }

  public getDataCoverage() {
    const { binancePair, yahooSymbol } = this.resolveArchiveSource();
    const tfs: OrderflowTimeframe[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
    const byTf: Record<string, { bars: number; earliest_iso: string | null; latest_iso: string | null }> = {};
    let totalBars = 0;
    let earliestBarTs = Number.POSITIVE_INFINITY;
    let latestBarTs = 0;

    for (const tf of tfs) {
      const map = this.getLocalBarsMap(tf);
      if (map.size > 0) {
        let minT = Number.POSITIVE_INFINITY;
        let maxT = 0;
        for (const t of map.keys()) {
          if (t < minT) minT = t;
          if (t > maxT) maxT = t;
        }
        totalBars += map.size;
        if (minT < earliestBarTs) earliestBarTs = minT;
        if (maxT > latestBarTs) latestBarTs = maxT;
        byTf[tf] = {
          bars: map.size,
          earliest_iso: Number.isFinite(minT) ? new Date(minT).toISOString() : null,
          latest_iso: maxT > 0 ? new Date(maxT).toISOString() : null,
        };
      }
    }

    const tickCount = this.liveTicks.length;
    const earliestTick = tickCount > 0 ? this.liveTicks[0].time : 0;
    const latestTick = tickCount > 0 ? this.liveTicks[tickCount - 1].time : 0;
    const spanHours =
      tickCount >= 2 ? Number(((latestTick - earliestTick) / 3_600_000).toFixed(2)) : 0;

    const tickerSym = resolveTickerFromCoinKey(this.coin);
    const dukaDays =
      tickerSym && (tickerSym === 'NQ' || tickerSym === 'ES' || tickerSym === 'GC')
        ? listCachedDukascopyDays(tickerSym)
        : [];
    const binanceAggDays =
      tickerSym && (tickerSym === 'BTC' || tickerSym === 'GC')
        ? listCachedBinanceAggDays(tickerSym)
        : [];
    const alpacaDays =
      tickerSym && (tickerSym === 'NQ' || tickerSym === 'ES' || tickerSym === 'GC')
        ? listCachedAlpacaOrderflowDays(tickerSym)
        : [];
    const archivedDaySet = new Set<string>([...dukaDays, ...binanceAggDays, ...alpacaDays]);
    const sortedArchivedDays = [...archivedDaySet].sort();
    const earliestArchiveTs = sortedArchivedDays.length > 0 ? Date.parse(`${sortedArchivedDays[0]}T00:00:00Z`) : 0;
    const latestArchiveTs =
      sortedArchivedDays.length > 0
        ? Date.parse(`${sortedArchivedDays[sortedArchivedDays.length - 1]}T23:59:59Z`)
        : 0;

    const mergedEarliestTs =
      earliestTick > 0 && earliestArchiveTs > 0
        ? Math.min(earliestTick, earliestArchiveTs)
        : earliestTick || earliestArchiveTs;
    const mergedLatestTs = Math.max(latestTick, latestArchiveTs);
    const mergedSpanHours =
      mergedEarliestTs > 0 && mergedLatestTs > mergedEarliestTs
        ? Number(((mergedLatestTs - mergedEarliestTs) / 3_600_000).toFixed(2))
        : spanHours;

    const archiveParts: string[] = [];
    if (dukaDays.length > 0) archiveParts.push(`Dukascopy ${dukaDays.length}d`);
    if (binanceAggDays.length > 0) archiveParts.push(`Binance aggTrades ${binanceAggDays.length}d`);
    if (alpacaDays.length > 0) archiveParts.push(`Alpaca IEX ${alpacaDays.length}d`);

    const archiveNote =
      archiveParts.length > 0
        ? `${archiveParts.join(' · ')} + live stream`
        : binancePair
          ? `Binance ${binancePair} live WS aggTrades + archive`
          : `CME ${yahooSymbol} live stream + 1m–1M archive`;

    return {
      orderflow_ticks: {
        count: tickCount,
        archived_tick_days: sortedArchivedDays.length,
        dukascopy_days: dukaDays.length,
        binance_agg_days: binanceAggDays.length,
        alpaca_days: alpacaDays.length,
        earliest_iso: mergedEarliestTs > 0 ? new Date(mergedEarliestTs).toISOString() : null,
        latest_iso: mergedLatestTs > 0 ? new Date(mergedLatestTs).toISOString() : null,
        span_hours: mergedSpanHours,
        archive_note: archiveNote,
      },
      candles: {
        source: binancePair ? `Binance ${binancePair}` : `CME Globex (${yahooSymbol})`,
        cached_bars_total: totalBars,
        earliest_iso: Number.isFinite(earliestBarTs) ? new Date(earliestBarTs).toISOString() : null,
        latest_iso: latestBarTs > 0 ? new Date(latestBarTs).toISOString() : null,
        horizon_note: binancePair
          ? 'Binance Vision 1m–1d + daily aggTrades ZIPs back to 2017 (zero API key)'
          : 'Yahoo: 1m 7d · 5m–30m 58d · 1h–4h 725d (2y) · 1d 26y+ + Dukascopy ticks back to 2003–2013',
        by_tf: byTf,
      },
    };
  }
}

class HyperliquidFeedManager {
  private feeds = new Map<string, HyperliquidInstrumentFeed>();
  private globalListeners = new Set<(coin: string) => void>();

  public subscribeCoinUpdates(listener: (coin: string) => void): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  public getExisting(coin: string): HyperliquidInstrumentFeed | undefined {
    return this.feeds.get(coin);
  }

  public async getOrStart(coin: string): Promise<HyperliquidInstrumentFeed> {
    let feed = this.feeds.get(coin);
    if (!feed) {
      // Keep up to 8 concurrent WebSocket feeds so major markets collect 24/7 footprint tick volume continuously
      if (this.feeds.size >= 8) {
        let oldestCoin: string | null = null;
        let oldestAccess = Number.POSITIVE_INFINITY;
        for (const [k, f] of this.feeds.entries()) {
          if (k === 'xyz:XYZ100' || k === 'BTC' || k === 'xyz:SP500') continue;
          if (f.lastAccessMs < oldestAccess) {
            oldestAccess = f.lastAccessMs;
            oldestCoin = k;
          }
        }
        if (oldestCoin) {
          this.feeds.get(oldestCoin)?.stop();
          this.feeds.delete(oldestCoin);
        }
      }
      feed = new HyperliquidInstrumentFeed(coin);
      feed.subscribeUpdates(() => {
        for (const cb of this.globalListeners) {
          try {
            cb(coin);
          } catch {
            // ignore
          }
        }
      });
      this.feeds.set(coin, feed);
    }
    await feed.start();
    return feed;
  }
}

export const feedManager = new HyperliquidFeedManager();
export const hyperliquidFeed = new HyperliquidInstrumentFeed('xyz:XYZ100');

interface PersistedCmeConfig {
  activeAdapter: CmeFeedAdapterId;
  ninjatraderHost: string;
  ninjatraderPort: number;
}

class CmeFeedAdapterRegistry {
  private configFile: string;
  private config: PersistedCmeConfig;
  private ninjatraderConnected = false;
  private ninjatraderLastBeatMs = 0;
  private ninjatraderDetail = 'Waiting for NQBridge.cs TCP/HTTP heartbeat';
  private updatedAt = Date.now();

  constructor() {
    ensureDataDirs();
    this.configFile = getConfigFilePath();

    const envMode = String(process.env.ORDERFLOW_MODE || 'auto').toLowerCase();
    const initialAdapter: CmeFeedAdapterId =
      envMode === 'ninjatrader' || envMode === 'hyperliquid' ? envMode : 'auto';

    this.config = {
      activeAdapter: initialAdapter,
      ninjatraderHost: (process.env.NT_BRIDGE_HOST || '127.0.0.1').trim(),
      ninjatraderPort: Number(process.env.NT_BRIDGE_PORT || 9999) || 9999,
    };

    try {
      if (fs.existsSync(this.configFile)) {
        const saved = JSON.parse(fs.readFileSync(this.configFile, 'utf-8'));
        if (saved && typeof saved === 'object') {
          if (['auto', 'hyperliquid', 'ninjatrader'].includes(saved.activeAdapter)) {
            this.config.activeAdapter = saved.activeAdapter;
          }
          if (typeof saved.ninjatraderHost === 'string' && saved.ninjatraderHost.trim()) {
            this.config.ninjatraderHost = saved.ninjatraderHost.trim().slice(0, 64);
          }
          if (Number.isFinite(Number(saved.ninjatraderPort)) && Number(saved.ninjatraderPort) > 0) {
            this.config.ninjatraderPort = Math.min(65535, Math.max(1, Math.round(Number(saved.ninjatraderPort))));
          }
        }
      }
    } catch {
      // ignore corrupt config
    }
  }

  private saveConfig() {
    try {
      const tmp = `${this.configFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2));
      fs.renameSync(tmp, this.configFile);
    } catch {
      // ignore write failure
    }
  }

  private resolveCoinForSymbol(symRaw: string): string | null {
    const s = String(symRaw || 'NQ').toUpperCase();
    if (s.startsWith('NQ')) return 'xyz:XYZ100';
    if (s.startsWith('ES')) return 'xyz:SP500';
    if (s.startsWith('GC') || s.startsWith('GOLD')) return 'xyz:GOLD';
    if (s.startsWith('BTC')) return 'BTC';
    return null;
  }

  public ingestBridgeFrame(
    source: 'ninjatrader',
    frame: {
      symbol?: string;
      bids?: Array<{ price: number; size: number }>;
      asks?: Array<{ price: number; size: number }>;
      trades?: Array<{ price: number; size: number; side: 'B' | 'S'; time?: number }>;
      price?: number;
      size?: number;
      side?: string;
      time?: number;
    },
  ): boolean {
    const coin = this.resolveCoinForSymbol(frame.symbol || 'NQ');
    if (!coin) return false;
    const feed = feedManager.getExisting(coin);
    if (!feed) return false;

    const now = Date.now();
    this.ninjatraderConnected = true;
    this.ninjatraderLastBeatMs = now;
    this.ninjatraderDetail = `Live NT8 stream (${frame.symbol || 'NQ'})`;
    this.updatedAt = now;

    if (Array.isArray(frame.bids) || Array.isArray(frame.asks)) {
      feed.ingestExternalL2(frame.bids || [], frame.asks || [], `${source}_cme_l2`);
    }
    if (Array.isArray(frame.trades) && frame.trades.length > 0) {
      feed.ingestExternalTrades(frame.trades, `${source}_cme_ticks`);
    } else if (Number.isFinite(Number(frame.price)) && Number(frame.price) > 0) {
      const sz = Number(frame.size || 1);
      const side: 'B' | 'S' = String(frame.side || 'B').toUpperCase().startsWith('S') ? 'S' : 'B';
      feed.ingestExternalTrades(
        [{ price: Number(frame.price), size: sz > 0 ? sz : 1, side, time: frame.time || now }],
        `${source}_cme_ticks`,
      );
    }
    return true;
  }

  public updateConfig(patch: Partial<PersistedCmeConfig>): CmeFeedStatusResponse {
    if (
      patch.activeAdapter &&
      ['auto', 'hyperliquid', 'ninjatrader'].includes(patch.activeAdapter)
    ) {
      this.config.activeAdapter = patch.activeAdapter;
    }
    if (typeof patch.ninjatraderHost === 'string' && patch.ninjatraderHost.trim()) {
      this.config.ninjatraderHost = patch.ninjatraderHost.trim().slice(0, 64);
    }
    if (patch.ninjatraderPort !== undefined && Number.isFinite(Number(patch.ninjatraderPort))) {
      const p = Math.round(Number(patch.ninjatraderPort));
      if (p >= 1 && p <= 65535) this.config.ninjatraderPort = p;
    }
    this.updatedAt = Date.now();
    this.saveConfig();
    return this.getStatus();
  }

  public getStatus(): CmeFeedStatusResponse {
    if (this.ninjatraderConnected && Date.now() - this.ninjatraderLastBeatMs > 30_000) {
      this.ninjatraderConnected = false;
      this.ninjatraderDetail = 'No NinjaTrader 8 frames in last 30s';
    }
    let effectiveSource = 'CME Globex + Hyperliquid L2 Proxy';
    if (this.ninjatraderConnected && (this.config.activeAdapter === 'ninjatrader' || this.config.activeAdapter === 'auto')) {
      effectiveSource = 'NinjaTrader 8 Local Bridge';
    }
    return {
      activeAdapter: this.config.activeAdapter,
      effectiveSource,
      ninjatrader: {
        host: this.config.ninjatraderHost,
        port: this.config.ninjatraderPort,
        connected: this.ninjatraderConnected,
        detail: this.ninjatraderDetail,
      },
      fallback: {
        detail: 'Zero-key live CME Globex prices + Hyperliquid L2 depth + Binance BTCUSDT',
      },
      updatedAt: this.updatedAt,
    };
  }
}

export const cmeAdapterManager = new CmeFeedAdapterRegistry();
