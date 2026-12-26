import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveActiveGexView,
  type ChartTimezone,
  type DataCoverageMetadata,
  type DomAnomalyAlert,
  type GexExpiryFilter,
  type GexFeedMode,
  type GexKeyLevel,
  type GexStrikeRow,
  type GexSurfacePoint,
  type OrderflowCandle,
  type OrderflowTimeframe,
  type PremarketStaticBaseline,
  type PublicSnapshot,
} from '../lib/quantMath';
import {
  detectCandleIntegrityIssues,
  loadOrderflowCandlesFromIdb,
  mergeCandleSeries,
  saveOrderflowCandlesToIdb,
} from '../lib/orderflowStorage';
import { OrderflowFootprintChart, type ChartDrawing, type DepthHistoryFrame, type FixedVpRange } from './OrderflowFootprintChart';
import { GexHeatmap3D } from './GexHeatmap3D';
import { formatClock } from './chart/chartTimeAndSession';
import { guardedFetch } from '../lib/fetchGuard';

function fmtDynamicPrice(px: number): string {
  if (!Number.isFinite(px) || px <= 0) return '—';
  const digits = Math.abs(px) >= 1000 ? 2 : Math.abs(px) >= 10 ? 2 : 4;
  return px.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

interface OrderflowViewProps {
  symbol: string;
  orderflowAvailable?: boolean;
  orderflow: PublicSnapshot['orderflow'];
  imbalances?: Array<{ type: string; price: number; ratio: number }>;
  absorptions?: Array<{ side: string; price: number; exec_vol: number; reloaded_size: number; time?: number }>;
  autoRefresh: boolean;
  gexLevels?: GexStrikeRow[];
  gexKeyLevels?: GexKeyLevel[];
  gexSurface?: GexSurfacePoint[];
  spotPrice?: number;
  callWallNq?: number | null;
  putWallNq?: number | null;
  gammaFlipNq?: number | null;
  overallConfidencePct?: number;
  priceTrail?: number[];
  netGex?: number | null;
  netDex?: number | null;
  domAnomalies?: DomAnomalyAlert[];
  premarketStatic?: PremarketStaticBaseline | null;
  vixSpot?: number;
  gexFeedMode?: GexFeedMode;
  onGexFeedModeChange?: (mode: GexFeedMode) => void;
  gexExpiry?: GexExpiryFilter;
  onGexExpiryChange?: (exp: GexExpiryFilter) => void;
  dataCoverage?: DataCoverageMetadata;
  compactMode?: boolean;
  timezone?: ChartTimezone;
  onTimezoneChange?: (tz: ChartTimezone) => void;
  pinnedGammaStrikes?: number[];
  intradayGexMigration?: PublicSnapshot['intraday_gex_migration'];
  cloudDrawings?: ChartDrawing[];
  cloudFixedVp?: FixedVpRange | null;
  onCloudChartStateChange?: (sym: string, drawings: ChartDrawing[], fixedVp: FixedVpRange | null) => void;
  cloudPrefs?: Record<string, unknown>;
  onCloudPrefsChange?: (prefs: Record<string, unknown>) => void;
}

export function OrderflowView({
  symbol,
  orderflowAvailable = true,
  orderflow,
  imbalances = [],
  absorptions = [],
  autoRefresh,
  gexLevels = [],
  gexKeyLevels = [],
  gexSurface = [],
  spotPrice = 0,
  callWallNq = null,
  putWallNq = null,
  gammaFlipNq = null,
  overallConfidencePct,
  priceTrail = [],
  netGex = null,
  netDex = null,
  premarketStatic = null,
  vixSpot = 0,
  gexFeedMode: gexFeedModeProp,
  onGexFeedModeChange,
  gexExpiry = 'all',
  onGexExpiryChange,
  dataCoverage,
  compactMode = false,
  timezone = 'ET',
  onTimezoneChange,
  pinnedGammaStrikes = [],
  intradayGexMigration,
  cloudDrawings,
  cloudFixedVp,
  onCloudChartStateChange,
  cloudPrefs,
  onCloudPrefsChange,
}: OrderflowViewProps) {
  const [internalGexFeedMode, setInternalGexFeedMode] = useState<GexFeedMode>('delayed');
  const activeFeedMode = gexFeedModeProp ?? internalGexFeedMode;
  const handleFeedModeChange = useCallback(
    (next: GexFeedMode) => {
      if (onGexFeedModeChange) onGexFeedModeChange(next);
      else setInternalGexFeedMode(next);
    },
    [onGexFeedModeChange],
  );

  const correlatedGex = resolveActiveGexView(
    {
      dealer_exposure: {
        call_wall_nq: callWallNq,
        put_wall_nq: putWallNq,
        gamma_flip_nq: gammaFlipNq,
        net_gex: netGex ?? 0,
        net_dex: netDex ?? 0,
      },
      gex_key_levels: gexKeyLevels,
      gex_levels_top: gexLevels,
      gex_surface: gexSurface,
      premarket_static: premarketStatic,
    },
    activeFeedMode,
  );

  const [splitView, setSplitView] = useState<boolean>(false);
  const [splitTimeframe, setSplitTimeframe] = useState<OrderflowTimeframe>('15m');
  const [splitCandles, setSplitCandles] = useState<OrderflowCandle[]>([]);
  const [splitCandleLimit, setSplitCandleLimit] = useState<number>(36);
  const [syncHoverTs, setSyncHoverTs] = useState<number | null>(null);
  const [syncHoverPrice, setSyncHoverPrice] = useState<number | null>(null);
  const [showFootprint, setShowFootprint] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem('deepgex_show_footprint_v1');
      return v === null ? true : v === 'true';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('deepgex_show_footprint_v1', String(showFootprint));
    } catch {
      // ignore storage errors
    }
  }, [showFootprint]);

  const [timeframe, setTimeframe] = useState<OrderflowTimeframe>('1m');
  const [bucketStep, setBucketStep] = useState<number>(0);
  const [candleLimit, setCandleLimit] = useState<number>(14);
  const [endTs, setEndTs] = useState<number | null>(null);
  const [candles, setCandles] = useState<OrderflowCandle[]>([]);
  const [historyBarsCount, setHistoryBarsCount] = useState<number>(0);
  const [liveTicksCount, setLiveTicksCount] = useState<number>(0);
  const [historySource, setHistorySource] = useState<string>('');
  const [unavailableReason, setUnavailableReason] = useState<string>('');
  const [localCachedCount, setLocalCachedCount] = useState<number>(0);
  const [lastUpdatedMs, setLastUpdatedMs] = useState<number>(0);
  const [candleCoverage, setCandleCoverage] = useState<Partial<DataCoverageMetadata> | null>(null);
  const [show3dGex, setShow3dGex] = useState<boolean>(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState<boolean>(false);
  const loadingOlderCountRef = useRef<number>(0);
  const [isSyncingArchive, setIsSyncingArchive] = useState<boolean>(false);
  const [archiveSyncNote, setArchiveSyncNote] = useState<string>('');
  const [depthFrames, setDepthFrames] = useState<DepthHistoryFrame[]>([]);
  const [serverMarketOpen, setServerMarketOpen] = useState<boolean | null>(null);

  const isClientMarketOpen = useCallback((sym: string) => {
    const u = String(sym || '').toUpperCase();
    if (u === 'BTC' || u === 'ETH' || u === 'SOL') return true;
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        weekday: 'short',
        hour: 'numeric',
        minute: 'numeric',
        hour12: false,
      }).formatToParts(new Date());
      const wd = parts.find((p) => p.type === 'weekday')?.value || '';
      const hr = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
      const mn = Number(parts.find((p) => p.type === 'minute')?.value || 0);
      const mins = hr * 60 + mn;
      if (wd === 'Sat') return false;
      if (wd === 'Fri' && mins >= 17 * 60) return false;
      if (wd === 'Sun' && mins < 18 * 60) return false;
      if (mins >= 17 * 60 && mins < 18 * 60) return false;
      return true;
    } catch {
      return true;
    }
  }, []);

  const marketOpen = serverMarketOpen !== null ? serverMarketOpen : isClientMarketOpen(symbol);
  const marketOpenRef = useRef<boolean>(marketOpen);
  marketOpenRef.current = marketOpen;

  const inFlightRef = useRef<boolean>(false);
  const olderInFlightRef = useRef<boolean>(false);
  const panUpgradeInFlightRef = useRef<boolean>(false);
  const lastIdbSaveRef = useRef<number>(0);
  const candleLimitRef = useRef<number>(candleLimit);
  candleLimitRef.current = candleLimit;
  const candlesRef = useRef<OrderflowCandle[]>(candles);
  candlesRef.current = candles;
  const activeKeyRef = useRef<string>(`${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`);
  activeKeyRef.current = `${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`;
  const liveSpotRef = useRef<number>(spotPrice);
  liveSpotRef.current = spotPrice;
  const recentTradesRef = useRef(orderflow.recent_trades);
  recentTradesRef.current = orderflow.recent_trades;
  const timeframeRef = useRef<OrderflowTimeframe>(timeframe);
  timeframeRef.current = timeframe;
  const seenLiveTradeKeysRef = useRef<Set<string>>(new Set());
  const effectiveBucketSizeRef = useRef<number>(1);
  const lastGapRepairMsRef = useRef<number>(0);

  useEffect(() => {
    setEndTs(null);
    setArchiveSyncNote('');
    setDepthFrames([]);
    setServerMarketOpen(null);
    seenLiveTradeKeysRef.current.clear();
  }, [symbol, timeframe]);

  // #3 Orderbook Heatmap: Fetch recent recorded L2 depth frames for live/historical rendering
  useEffect(() => {
    if (!orderflowAvailable) return;
    let cancelled = false;
    const loadDepth = async () => {
      try {
        const toTs = endTs ?? Date.now();
        const fromTs = toTs - 6 * 3600_000;
        const res = await guardedFetch(`/api/orderflow/depth-history?symbol=${encodeURIComponent(symbol)}&from=${fromTs}&to=${toTs}`);
        if (!res || !res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && data && Array.isArray(data.frames)) {
          setDepthFrames(data.frames as DepthHistoryFrame[]);
        }
      } catch {
        // fallback live capture ring inside OrderflowFootprintChart still works seamlessly
      }
    };
    void loadDepth();
    if (!autoRefresh || !marketOpen || endTs !== null) return;
    const tmr = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadDepth();
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(tmr);
    };
  }, [orderflowAvailable, symbol, endTs, autoRefresh, marketOpen]);

  // Split View secondary timeframe fetch
  useEffect(() => {
    if (!splitView || !orderflowAvailable) return;
    let cancelled = false;
    const loadSplit = async () => {
      try {
        const url = `/api/orderflow/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(splitTimeframe)}&bucket=${bucketStep}&limit=120${endTs !== null ? `&endTs=${endTs}` : ''}`;
        const res = await guardedFetch(url);
        if (!res || !res.ok || cancelled) return;
        const data = await res.json();
        if (!cancelled && Array.isArray(data.candles)) {
          setSplitCandles(data.candles);
        }
      } catch {
        // ignore split fetch transient error
      }
    };
    void loadSplit();
    if (!autoRefresh || !marketOpen || endTs !== null) return;
    const tmr = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadSplit();
    }, 10_000);
    return () => {
      cancelled = true;
      clearInterval(tmr);
    };
  }, [splitView, orderflowAvailable, symbol, splitTimeframe, bucketStep, endTs, autoRefresh, marketOpen]);

  // Pre-hydrate deep stored candles + Bid x Ask volume clusters immediately from IndexedDB
  useEffect(() => {
    let cancelled = false;
    const reqKey = `${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`;
    void loadOrderflowCandlesFromIdb(symbol, timeframe).then((stored) => {
      if (cancelled || activeKeyRef.current !== reqKey) return;
      setLocalCachedCount(stored.length);
      if (endTs === null) {
        setCandles(stored);
      } else {
        setCandles(stored.filter((c) => c.t <= endTs));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [symbol, timeframe, bucketStep, endTs]);

  // Deep initial fetch (240 bars) OR fast incremental live-edge sync (merged & reconciled into full buffer)
  const fetchCandles = useCallback(
    async (isDeepLoad: boolean, overrideLimit?: number) => {
      if (!orderflowAvailable) return;
      if (!isDeepLoad && inFlightRef.current) return;
      inFlightRef.current = true;
      const reqKey = `${symbol}|${timeframe}|${bucketStep}|${endTs ?? 'live'}`;
      try {
        const baseLimit = endTs !== null ? 360 : isDeepLoad ? 240 : Math.min(96, Math.max(candleLimitRef.current + 16, 48));
        const fetchLimit = overrideLimit ? Math.max(baseLimit, Math.min(480, overrideLimit)) : baseLimit;
        const focusArg = `&focus=${Math.min(Math.max(candleLimitRef.current, 16), 48)}`;
        const url = `/api/orderflow/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&bucket=${bucketStep}&limit=${fetchLimit}${focusArg}${endTs !== null ? `&endTs=${endTs}` : ''}`;
        const res = await guardedFetch(url);
        if (!res || !res.ok) return;
        const data = await res.json();
        if (activeKeyRef.current !== reqKey) return;

        if (Number.isFinite(Number(data.bucket_size)) && Number(data.bucket_size) > 0) {
          effectiveBucketSizeRef.current = Number(data.bucket_size);
        }
        if (typeof data.market_open === 'boolean') {
          setServerMarketOpen(data.market_open);
        }
        if (Array.isArray(data.candles)) {
          const incoming: OrderflowCandle[] = data.candles;
          setHistoryBarsCount(Number(data.history_bars_count || incoming.length));
          setLiveTicksCount(Number(data.live_ticks_count || 0));
          if (typeof data.history_source === 'string') setHistorySource(data.history_source);
          if (data.data_coverage && typeof data.data_coverage === 'object') {
            setCandleCoverage(data.data_coverage);
          }
          setUnavailableReason(typeof data.unavailable_reason === 'string' ? data.unavailable_reason : '');
          setLastUpdatedMs(Date.now());

          const isOpenNow = typeof data.market_open === 'boolean' ? data.market_open : marketOpenRef.current;

          if (endTs !== null) {
            if (incoming.length > 0) {
              setCandles(incoming);
              const merged = await saveOrderflowCandlesToIdb(symbol, timeframe, incoming);
              if (activeKeyRef.current === reqKey) setLocalCachedCount(merged.length);
            } else {
              const stored = await loadOrderflowCandlesFromIdb(symbol, timeframe);
              if (activeKeyRef.current === reqKey) {
                setCandles(stored.filter((c) => c.t <= endTs));
              }
            }
          } else if (incoming.length > 0) {
            const serverTailT = incoming[incoming.length - 1].t;
            const pruneClosedTail = data.market_open === false && Number.isFinite(serverTailT);
            const baseExisting = pruneClosedTail
              ? candlesRef.current.filter((c) => c.t <= serverTailT)
              : candlesRef.current;
            const prevTail = baseExisting[baseExisting.length - 1];
            const nextMerged = mergeCandleSeries(baseExisting, incoming, 6000, timeframe, isDeepLoad);
            // Re-apply latest live SSE spot ONLY while the market is open and spot is tightly aligned
            const curLiveSpot = liveSpotRef.current;
            if (isOpenNow && nextMerged.length > 0) {
              const tail = nextMerged[nextMerged.length - 1];
              const tfPadMs =
                timeframe === '1s' ? 2000 : timeframe === '5s' ? 3500 : timeframe === '15s' ? 5000 : 8000;
              const isTailActive = Date.now() <= tail.T + tfPadMs;
              const prevSameBar = prevTail && prevTail.t === tail.t ? prevTail : null;
              const prevAligned =
                Boolean(prevSameBar) &&
                Math.abs(prevSameBar!.c - tail.c) / Math.max(tail.c, 1) < 0.0012;
              const trustServerTail = tail.isExactFootprint && tail.v > 0;
              let nextHi = isTailActive && prevAligned && !trustServerTail ? Math.max(tail.h, prevSameBar!.h) : tail.h;
              let nextLo = isTailActive && prevAligned && !trustServerTail ? Math.min(tail.l, prevSameBar!.l) : tail.l;
              let nextClose = tail.c;
              if (
                curLiveSpot > 0 &&
                isTailActive &&
                Math.abs(curLiveSpot - tail.c) / Math.max(tail.c, 1) < 0.0025
              ) {
                nextHi = Math.max(nextHi, curLiveSpot);
                nextLo = Math.min(nextLo, curLiveSpot);
                nextClose = curLiveSpot;
              }
              nextMerged[nextMerged.length - 1] = {
                ...tail,
                h: nextHi,
                l: nextLo,
                c: nextClose,
                v: isTailActive && prevAligned && !trustServerTail ? Math.max(tail.v, prevSameBar!.v) : tail.v,
                n: isTailActive && prevAligned && !trustServerTail ? Math.max(tail.n || 0, prevSameBar!.n || 0) : tail.n,
              };
            }
            setCandles(nextMerged);
            const nowMs = Date.now();
            if (isDeepLoad || pruneClosedTail || nowMs - lastIdbSaveRef.current > 1800) {
              lastIdbSaveRef.current = nowMs;
              const stored = await saveOrderflowCandlesToIdb(
                symbol,
                timeframe,
                incoming,
                isDeepLoad,
                pruneClosedTail ? serverTailT : undefined,
              );
              if (activeKeyRef.current === reqKey) setLocalCachedCount(stored.length);
            }
          }
        }
      } catch {
        // retain buffered/IndexedDB candles on transient network errors
      } finally {
        inFlightRef.current = false;
      }
    },
    [symbol, orderflowAvailable, timeframe, bucketStep, endTs],
  );

  useEffect(() => {
    void fetchCandles(true);
  }, [fetchCandles]);

  // Authoritative REST exchange candle sync (5s while market is open; live ticks stream via SSE)
  useEffect(() => {
    if (!autoRefresh || !marketOpen || !orderflowAvailable || endTs !== null) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchCandles(false);
    }, 5_000);
    return () => clearInterval(timer);
  }, [autoRefresh, marketOpen, orderflowAvailable, endTs, fetchCandles]);

  // Continuous candle/footprint/volume integrity watchdog + immediate catch-up on tab focus or reconnect
  useEffect(() => {
    if (!autoRefresh || !orderflowAvailable || endTs !== null) return;
    const runIntegrityCheck = (forceTail = false) => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const nowMs = Date.now();
      if (nowMs - lastGapRepairMsRef.current < 3_500) return;
      const report = detectCandleIntegrityIssues(candlesRef.current, timeframe, symbol, marketOpenRef.current, nowMs, 120);
      if (forceTail || report.needsTailRefresh || report.needsRangeResync) {
        lastGapRepairMsRef.current = nowMs;
        if (report.needsRangeResync && report.earliestGapEndTs !== null && candlesRef.current.length > 0) {
          const tailT = candlesRef.current[candlesRef.current.length - 1].t;
          const stepMs = Math.max(timeframe === '1s' ? 1000 : timeframe === '5s' ? 5000 : timeframe === '15s' ? 15000 : timeframe === '30s' ? 30000 : timeframe === '1m' ? 60000 : timeframe === '5m' ? 300000 : timeframe === '15m' ? 900000 : timeframe === '30m' ? 1800000 : timeframe === '1h' ? 3600000 : timeframe === '4h' ? 14400000 : 86400000, 1000);
          const barsBack = Math.ceil((tailT - report.earliestGapEndTs) / stepMs) + 24;
          if (barsBack <= 240) {
            void fetchCandles(false, Math.max(64, barsBack));
          } else if (!panUpgradeInFlightRef.current && !inFlightRef.current) {
            // Repair older interior gap without hammering full history or polluting a switched symbol/timeframe
            const reqKey = `${symbol}|${timeframe}|${bucketStep}|live`;
            panUpgradeInFlightRef.current = true;
            const repairUrl = `/api/orderflow/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&bucket=${bucketStep}&limit=64&focus=36&endTs=${report.earliestGapEndTs + stepMs * 4}`;
            void guardedFetch(repairUrl)
              .then((res) => (res && res.ok ? res.json() : null))
              .then((data) => {
                if (activeKeyRef.current !== reqKey) return;
                if (data && Array.isArray(data.candles) && data.candles.length > 0) {
                  setCandles((prev) => mergeCandleSeries(prev, data.candles, 6000, timeframe));
                }
              })
              .catch(() => {})
              .finally(() => {
                panUpgradeInFlightRef.current = false;
              });
          }
        } else {
          void fetchCandles(false, 64);
        }
      }
    };
    const watchdog = window.setInterval(() => runIntegrityCheck(false), 4_000);
    const onVisible = () => {
      if (typeof document !== 'undefined' && !document.hidden) runIntegrityCheck(true);
    };
    const onOnline = () => runIntegrityCheck(true);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      window.clearInterval(watchdog);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [autoRefresh, orderflowAvailable, endTs, timeframe, symbol, bucketStep, fetchCandles]);

  // Event-driven real-time trade & bar-rollover reconciliation synchronized with live SSE ticks
  const reconcileLiveTradesAndBucket = useCallback(() => {
    if (!autoRefresh || !marketOpenRef.current || !orderflowAvailable || endTs !== null) return;
    const curCandles = candlesRef.current;
    if (!curCandles.length) return;
    const curSpot = liveSpotRef.current;
    if (!Number.isFinite(curSpot) || curSpot <= 0) return;

    const last = curCandles[curCandles.length - 1];
    if (!last || Math.abs(curSpot - last.c) / Math.max(last.c, 1) > 0.006) return;

    const tfDurationMap: Record<OrderflowTimeframe, number> = {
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
      '1w': 604_800_000,
      '1M': 2_592_000_000,
    };
    const snapBucket = (ts: number, tf: OrderflowTimeframe): { t: number; T: number } => {
      if (tf === '1d') {
        const d = new Date(ts);
        const st = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        return { t: st, T: st + 86_400_000 - 1 };
      }
      if (tf === '1w') {
        const d = new Date(ts);
        const shift = (d.getUTCDay() + 6) % 7;
        const st = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - shift);
        return { t: st, T: st + 7 * 86_400_000 - 1 };
      }
      if (tf === '1M') {
        const d = new Date(ts);
        const st = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
        const nextM = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
        return { t: st, T: nextM - 1 };
      }
      const stepMs = tfDurationMap[tf] || 60_000;
      const st = Math.floor(ts / stepMs) * stepMs;
      return { t: st, T: st + stepMs - 1 };
    };

    const now = Date.now();
    const tf = timeframeRef.current;
    const stepMs = tfDurationMap[tf] || 60_000;
    const { t: bucketStart, T: bucketEnd } = snapBucket(now, tf);

    const effStep = bucketStep > 0 ? bucketStep : effectiveBucketSizeRef.current > 0 ? effectiveBucketSizeRef.current : 1;
    const roundLvl = (px: number) => Math.round(px / effStep) * effStep;

    // Accumulate unseen live SSE trades in USD notional (matching server & footprint units)
    const trades = recentTradesRef.current || [];
    let newBuyUsd = 0;
    let newSellUsd = 0;
    let newTradeCount = 0;
    let firstTradePx = 0;
    let firstTradeTime = Infinity;
    let tickHi = curSpot;
    let tickLo = curSpot;
    let hasNewTrade = false;
    const levelAdds = new Map<number, { bidUsd: number; askUsd: number }>();

    for (let i = 0; i < trades.length; i++) {
      const tr = trades[i];
      if (!tr || tr.time < bucketStart || tr.price <= 0 || tr.size <= 0) continue;
      const tKey = `${tr.time}|${tr.price}|${tr.size}|${tr.aggressor}`;
      if (seenLiveTradeKeysRef.current.has(tKey)) continue;
      seenLiveTradeKeysRef.current.add(tKey);
      hasNewTrade = true;
      newTradeCount += 1;
      if (tr.time <= firstTradeTime) {
        firstTradeTime = tr.time;
        firstTradePx = tr.price;
      }
      tickHi = Math.max(tickHi, tr.price);
      tickLo = Math.min(tickLo, tr.price);
      const usdVal = tr.size * tr.price;
      const lvlPx = roundLvl(tr.price);
      const curLvl = levelAdds.get(lvlPx) || { bidUsd: 0, askUsd: 0 };
      if (tr.aggressor === 'ASK_BUY') {
        newBuyUsd += usdVal;
        curLvl.askUsd += usdVal;
      } else {
        newSellUsd += usdVal;
        curLvl.bidUsd += usdVal;
      }
      levelAdds.set(lvlPx, curLvl);
    }
    if (seenLiveTradeKeysRef.current.size > 4000) {
      const cutoffTs = bucketStart - 60_000;
      for (const k of Array.from(seenLiveTradeKeysRef.current)) {
        const tsPrefix = Number(k.slice(0, k.indexOf('|')));
        if (!Number.isFinite(tsPrefix) || tsPrefix < cutoffTs) {
          seenLiveTradeKeysRef.current.delete(k);
        }
      }
    }

    const isLongCalTf = tf === '1d' || tf === '1w' || tf === '1M';
    // If 1+ candles were skipped (e.g. tab sleep or brief disconnect), trigger immediate catch-up fetch instead of silently freezing!
    if (!isLongCalTf && bucketStart - last.t > stepMs * 1.5 && now - lastGapRepairMsRef.current >= 2_500) {
      lastGapRepairMsRef.current = now;
      const missedBars = Math.min(240, Math.max(48, Math.ceil((bucketStart - last.t) / stepMs) + 16));
      void fetchCandles(false, missedBars);
    }
    const needsBucketRollover = !isLongCalTf && bucketStart > last.t && bucketStart - last.t <= stepMs * 1.5;
    const needsPricePatch =
      Math.abs(last.c - curSpot) > 1e-8 ||
      curSpot > last.h ||
      curSpot < last.l ||
      tickHi > last.h ||
      tickLo < last.l;

    if (!needsBucketRollover && !needsPricePatch && !hasNewTrade) return;

    const mergeTailLevels = (existingLevels: OrderflowCandle['levels']) => {
      if (levelAdds.size === 0) return existingLevels;
      const byPrice = new Map<number, OrderflowCandle['levels'][number]>();
      for (const lv of existingLevels) {
        byPrice.set(lv.price, { ...lv });
      }
      for (const [px, add] of levelAdds.entries()) {
        const cur = byPrice.get(px);
        if (cur) {
          const bidVol = Number((cur.bidVol + add.bidUsd).toFixed(2));
          const askVol = Number((cur.askVol + add.askUsd).toFixed(2));
          byPrice.set(px, {
            ...cur,
            bidVol,
            askVol,
            totalVol: Number((bidVol + askVol).toFixed(2)),
            delta: Number((askVol - bidVol).toFixed(2)),
          });
        } else {
          const bidVol = Number(add.bidUsd.toFixed(2));
          const askVol = Number(add.askUsd.toFixed(2));
          byPrice.set(px, {
            price: px,
            bidVol,
            askVol,
            totalVol: Number((bidVol + askVol).toFixed(2)),
            delta: Number((askVol - bidVol).toFixed(2)),
            imbalance: null,
            absorption: null,
          });
        }
      }
      return Array.from(byPrice.values()).sort((a, b) => a.price - b.price);
    };

    const pickPocPrice = (lvls: OrderflowCandle['levels'], fallback: number) => {
      let bestPx = fallback;
      let bestVol = -1;
      for (const lv of lvls) {
        if (lv.totalVol > bestVol) {
          bestVol = lv.totalVol;
          bestPx = lv.price;
        }
      }
      return bestPx;
    };

    setCandles((prev) => {
      if (!prev.length) return prev;
      const tail = prev[prev.length - 1];
      const isLongCal = tf === '1d' || tf === '1w' || tf === '1M';
      if (!isLongCal && bucketStart > tail.t && bucketStart - tail.t <= stepMs * 1.5) {
        const rawOpen = firstTradePx > 0 ? firstTradePx : curSpot;
        const newOpen =
          tail.c > 0 && Math.abs(rawOpen - tail.c) / Math.max(tail.c, 1) <= 0.004
            ? tail.c
            : rawOpen;
        const addedUsd = newBuyUsd + newSellUsd;
        const nextLevels = mergeTailLevels([]);
        const newBar: OrderflowCandle = {
          t: bucketStart,
          T: bucketEnd,
          o: newOpen,
          h: Math.max(newOpen, tickHi, curSpot),
          l: Math.min(newOpen, tickLo, curSpot),
          c: curSpot,
          v: Number(addedUsd.toFixed(2)),
          n: newTradeCount,
          delta: Number((newBuyUsd - newSellUsd).toFixed(2)),
          bidVol: Number(newSellUsd.toFixed(2)),
          askVol: Number(newBuyUsd.toFixed(2)),
          pocPrice: pickPocPrice(nextLevels, curSpot),
          absorptionCount: 0,
          isExactFootprint: nextLevels.length > 0,
          levels: nextLevels,
        };
        return [...prev, newBar].slice(-6000);
      }

      if (tail.t > bucketStart) return prev;
      if (tail.c > 0 && Math.abs(curSpot - tail.c) / Math.max(tail.c, 1) > 0.003) return prev;
      const isFirstRealTradeInBar = tail.v === 0 && (tail.n || 0) === 0 && firstTradePx > 0;
      const nextOpen = tail.o;
      const nextHi = isFirstRealTradeInBar
        ? Math.max(nextOpen, tickHi, curSpot)
        : Math.max(tail.h, tickHi, curSpot);
      const nextLo = isFirstRealTradeInBar
        ? Math.min(nextOpen, tickLo, curSpot)
        : Math.min(tail.l, tickLo, curSpot);
      const addedUsd = newBuyUsd + newSellUsd;
      if (
        !isFirstRealTradeInBar &&
        Math.abs(tail.c - curSpot) <= 1e-8 &&
        nextHi === tail.h &&
        nextLo === tail.l &&
        addedUsd <= 0
      ) {
        return prev;
      }
      const nextLevels = mergeTailLevels(tail.levels);
      const updatedTail: OrderflowCandle = {
        ...tail,
        o: nextOpen,
        h: nextHi,
        l: nextLo,
        c: curSpot,
        v: Number((tail.v + addedUsd).toFixed(2)),
        n: (tail.n || 0) + newTradeCount,
        delta: Number((tail.delta + (newBuyUsd - newSellUsd)).toFixed(2)),
        bidVol: Number(((tail.bidVol ?? 0) + newSellUsd).toFixed(2)),
        askVol: Number(((tail.askVol ?? 0) + newBuyUsd).toFixed(2)),
        pocPrice: nextLevels.length > 0 ? pickPocPrice(nextLevels, curSpot) : tail.pocPrice,
        isExactFootprint: tail.isExactFootprint || nextLevels.length > 0,
        levels: nextLevels,
      };
      const copy = prev.slice();
      copy[copy.length - 1] = updatedTail;
      return copy;
    });
  }, [autoRefresh, orderflowAvailable, endTs, bucketStep, fetchCandles]);

  useEffect(() => {
    if (!marketOpen) return;
    reconcileLiveTradesAndBucket();
  }, [marketOpen, spotPrice, orderflow.recent_trades, reconcileLiveTradesAndBucket]);

  useEffect(() => {
    if (!autoRefresh || !marketOpen || !orderflowAvailable || endTs !== null) return;
    const rolloverTimer = window.setInterval(() => {
      reconcileLiveTradesAndBucket();
    }, 1000);
    return () => window.clearInterval(rolloverTimer);
  }, [autoRefresh, marketOpen, orderflowAvailable, endTs, reconcileLiveTradesAndBucket]);

  // Lock live SSE spot cleanly onto the trailing active candle strictly while the market is open and aligned
  const displayCandles = useMemo(() => {
    if (!autoRefresh || !marketOpen || endTs !== null || candles.length === 0 || !Number.isFinite(spotPrice) || spotPrice <= 0) {
      return candles;
    }
    const tail = candles[candles.length - 1];
    if (Math.abs(spotPrice - tail.c) / Math.max(tail.c, 1) > 0.0025) return candles;
    const tfPadMs = timeframe === '1s' ? 2500 : timeframe === '5s' ? 5000 : timeframe === '15s' ? 10000 : 120000;
    if (Date.now() > tail.T + tfPadMs) return candles;
    const nextHi = Math.max(tail.h, spotPrice);
    const nextLo = Math.min(tail.l, spotPrice);
    if (Math.abs(tail.c - spotPrice) <= 1e-8 && nextHi === tail.h && nextLo === tail.l) {
      return candles;
    }
    const copy = candles.slice();
    copy[copy.length - 1] = {
      ...tail,
      h: nextHi,
      l: nextLo,
      c: spotPrice,
    };
    return copy;
  }, [candles, spotPrice, autoRefresh, marketOpen, endTs, timeframe]);

  // Auto-backfill older verified history smoothly as the user grabs & drags left on the chart
  const handleNeedOlderHistory = useCallback(
    async (oldestTs: number) => {
      if (!orderflowAvailable || olderInFlightRef.current || endTs !== null) return;
      olderInFlightRef.current = true;
      loadingOlderCountRef.current += 1;
      setIsLoadingOlder(true);
      const reqKey = `${symbol}|${timeframe}|${bucketStep}|live`;
      try {
        const focusArg = `&focus=${Math.min(Math.max(candleLimitRef.current, 12), 48)}`;
        const url = `/api/orderflow/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&bucket=${bucketStep}&limit=600${focusArg}&endTs=${oldestTs - 1}`;
        const res = await fetch(url);
        if (!res.ok) return;
        const data = await res.json();
        if (activeKeyRef.current !== reqKey) return;
        if (Array.isArray(data.candles) && data.candles.length > 0) {
          const nextMerged = mergeCandleSeries(candlesRef.current, data.candles, 6000, timeframe);
          setCandles(nextMerged);
          const stored = await saveOrderflowCandlesToIdb(symbol, timeframe, data.candles);
          if (activeKeyRef.current === reqKey) setLocalCachedCount(stored.length);
        }
      } catch {
        // ignore older backfill error
      } finally {
        olderInFlightRef.current = false;
        loadingOlderCountRef.current = Math.max(0, loadingOlderCountRef.current - 1);
        setIsLoadingOlder(loadingOlderCountRef.current > 0);
      }
    },
    [symbol, orderflowAvailable, timeframe, bucketStep, endTs],
  );

  // Upgrade visible panned 1m Crypto bars with exact Binance aggTrades footprints on scroll-back
  const handleNeedWindowFootprint = useCallback(
    async (windowEndTs: number) => {
      if (!orderflowAvailable || panUpgradeInFlightRef.current || endTs !== null) return;
      panUpgradeInFlightRef.current = true;
      loadingOlderCountRef.current += 1;
      setIsLoadingOlder(true);
      const reqKey = `${symbol}|${timeframe}|${bucketStep}|live`;
      try {
        const focusCnt = Math.min(Math.max(candleLimit, 16), 24);
        const url = `/api/orderflow/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&bucket=${bucketStep}&limit=${focusCnt}&focus=${focusCnt}&endTs=${windowEndTs}`;
        const res = await fetch(url);
        if (!res.ok) return;
        const data = await res.json();
        if (activeKeyRef.current !== reqKey) return;
        if (Array.isArray(data.candles) && data.candles.length > 0) {
          const nextMerged = mergeCandleSeries(candlesRef.current, data.candles, 6000, timeframe);
          setCandles(nextMerged);
          const stored = await saveOrderflowCandlesToIdb(symbol, timeframe, data.candles);
          if (activeKeyRef.current === reqKey) setLocalCachedCount(stored.length);
        }
      } catch {
        // ignore pan upgrade error
      } finally {
        panUpgradeInFlightRef.current = false;
        loadingOlderCountRef.current = Math.max(0, loadingOlderCountRef.current - 1);
        setIsLoadingOlder(loadingOlderCountRef.current > 0);
      }
    },
    [symbol, orderflowAvailable, timeframe, bucketStep, endTs, candleLimit],
  );

  const mergedCoverage = dataCoverage
    ? {
        ...dataCoverage,
        orderflow_ticks: candleCoverage?.orderflow_ticks || dataCoverage.orderflow_ticks,
        candles: candleCoverage?.candles || dataCoverage.candles,
      }
    : (candleCoverage as DataCoverageMetadata | undefined);

  const handleSyncArchive = useCallback(async () => {
    if (!orderflowAvailable || isSyncingArchive) return;
    setIsSyncingArchive(true);
    setArchiveSyncNote('Pulling free historical archives…');
    try {
      const res = await fetch(
        `/api/orderflow/sync-archive?symbol=${encodeURIComponent(symbol)}&months=12`,
        { method: 'POST' },
      );
      if (!res.ok) {
        setArchiveSyncNote('Archive sync failed');
        return;
      }
      const payload = await res.json();
      if (payload?.data_coverage && typeof payload.data_coverage === 'object') {
        setCandleCoverage(payload.data_coverage);
      }
      const syncedBars = Number(payload?.synced_bars || 0);
      setArchiveSyncNote(
        syncedBars > 0
          ? `Synced ${syncedBars.toLocaleString()} historical bars`
          : 'Archive already up to date',
      );
      await fetchCandles(true);
    } catch {
      setArchiveSyncNote('Archive sync unavailable');
    } finally {
      setIsSyncingArchive(false);
    }
  }, [orderflowAvailable, isSyncingArchive, symbol, fetchCandles]);

  return (
    <div className="space-y-5">
      {!orderflowAvailable && (
        <div className="border border-amber-500/30 bg-amber-500/10 rounded-lg px-4 py-3 text-xs text-amber-200">
          {symbol} has full Cboe options GEX, DEX, 3D surface, VIX correlation, and Greeks in web mode, while Hyperliquid does not list a {symbol} perp. Connect your Windows NinjaTrader 8 bridge (Local FastAPI mode) to stream live CME {symbol} L1/L2 footprint candles.
        </div>
      )}

      {/* Streamlined Real-Time Workspace Header + Key Levels Strip */}
      <div className="dc-panel px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => setShowFootprint((v) => !v)}
            title="Toggle Footprint clusters inside candles (off shows OHLC candlesticks only)"
            className={`px-3 py-1 rounded text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              showFootprint
                ? 'bg-sky-600 text-white hover:bg-sky-500'
                : 'border border-[var(--dc-border)] dc-subpanel text-slate-500 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`}
          >
            {showFootprint ? 'Footprint: On' : 'Footprint: Off (OHLC)'}
          </button>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setSplitView((v) => !v)}
              className={`px-2.5 py-1 rounded border text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                splitView
                  ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300'
                  : 'border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {splitView ? '2-Chart Sync: On' : '2-Chart Sync'}
            </button>
            {splitView && (
              <select
                value={splitTimeframe}
                onChange={(e) => setSplitTimeframe(e.target.value as OrderflowTimeframe)}
                aria-label="Split view reference timeframe"
                className="px-2 py-1 rounded border border-[var(--dc-border)] bg-white dark:bg-[#0d1118] text-[11px] font-mono text-cyan-300"
              >
                {(['5m', '15m', '30m', '1h', '4h', '1d'] as OrderflowTimeframe[]).map((tf) => (
                  <option key={tf} value={tf}>
                    HTF {tf}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* At-a-Glance Market & Correlated GEX/DEX/VIX Levels Strip */}
        {(() => {
          const effCw = correlatedGex.callWallNq;
          const effFlip = correlatedGex.gammaFlipNq;
          const effPw = correlatedGex.putWallNq;
          const effNetGex = correlatedGex.netGex;
          const effNetDex = correlatedGex.netDex;
          const effKeys = correlatedGex.gexKeyLevels;
          const cwKey = effKeys.find((k) => k.kind === 'CALL_WALL');
          const flipKey = effKeys.find((k) => k.kind === 'GAMMA_FLIP');
          const pwKey = effKeys.find((k) => k.kind === 'PUT_WALL');
          return (
            <div className="flex flex-wrap items-center gap-3.5 text-[11px] font-mono tabular-nums">
              <div className="flex items-center gap-1.5">
                <span className="text-slate-500">Spot</span>
                <span className="font-semibold text-sky-400">{fmtDynamicPrice(spotPrice)}</span>
              </div>
              {effCw !== null && (
                <div
                  className={`flex items-center gap-1.5 px-1.5 py-0.5 rounded ${
                    spotPrice > 0 && Math.abs(spotPrice - effCw) <= Math.max(spotPrice * 0.0012, 1.5)
                      ? 'bg-emerald-500/20 ring-1 ring-emerald-400/70'
                      : ''
                  }`}
                  title="Call Wall"
                >
                  <span className="text-slate-500">CW</span>
                  <span className="font-semibold text-emerald-400">{fmtDynamicPrice(effCw)}</span>
                  {cwKey && <span className="text-emerald-300/80">{Math.round(cwKey.confidence_pct)}%</span>}
                </div>
              )}
              {effFlip !== null && (
                <div
                  className={`flex items-center gap-1.5 px-1.5 py-0.5 rounded ${
                    spotPrice > 0 && Math.abs(spotPrice - effFlip) <= Math.max(spotPrice * 0.0012, 1.5)
                      ? 'bg-amber-500/20 ring-1 ring-amber-400/70'
                      : ''
                  }`}
                  title="Gamma Flip"
                >
                  <span className="text-slate-500">Flip</span>
                  <span className="font-semibold text-amber-400">{fmtDynamicPrice(effFlip)}</span>
                  {flipKey && <span className="text-amber-300/80">{Math.round(flipKey.confidence_pct)}%</span>}
                </div>
              )}
              {effPw !== null && (
                <div
                  className={`flex items-center gap-1.5 px-1.5 py-0.5 rounded ${
                    spotPrice > 0 && Math.abs(spotPrice - effPw) <= Math.max(spotPrice * 0.0012, 1.5)
                      ? 'bg-rose-500/20 ring-1 ring-rose-400/70'
                      : ''
                  }`}
                  title="Put Wall"
                >
                  <span className="text-slate-500">PW</span>
                  <span className="font-semibold text-rose-400">{fmtDynamicPrice(effPw)}</span>
                  {pwKey && <span className="text-rose-300/80">{Math.round(pwKey.confidence_pct)}%</span>}
                </div>
              )}
              {effNetGex !== null && (
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">GEX</span>
                  <span className={`font-semibold ${effNetGex >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {effNetGex >= 0 ? '+' : ''}
                    {(effNetGex / 1_000_000).toFixed(1)}M
                  </span>
                  {overallConfidencePct ? <span className="text-slate-400">({overallConfidencePct.toFixed(0)}%)</span> : null}
                </div>
              )}
              {effNetDex !== null && (
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">DEX</span>
                  <span className={`font-semibold ${effNetDex >= 0 ? 'text-cyan-400' : 'text-orange-400'}`}>
                    {effNetDex >= 0 ? '+' : ''}
                    {(effNetDex / 1_000_000).toFixed(1)}M
                  </span>
                </div>
              )}
              {vixSpot > 0 && (
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-500">VIX</span>
                  <span className="font-semibold text-amber-300">{vixSpot.toFixed(2)}</span>
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {/* Primary Hero Workspace (Full-Width Chart with In-Chart Resting DOM) */}
      <div className="block">
        <div className="min-w-0">
          <div className={splitView ? 'grid grid-cols-1 xl:grid-cols-2 gap-3' : 'block'}>
            {splitView && (
              <OrderflowFootprintChart
                symbol={`${symbol} SPLIT`}
                candles={splitCandles}
                timeframe={splitTimeframe}
                bucketStep={bucketStep}
                candleLimit={splitCandleLimit}
                endTs={endTs}
                lastUpdatedMs={lastUpdatedMs}
                autoRefresh={autoRefresh}
                marketOpen={marketOpen}
                historyBarsCount={splitCandles.length}
                liveTicksCount={liveTicksCount}
                localCachedCount={localCachedCount}
                historySource={historySource}
                gexLevels={gexLevels}
                gexKeyLevels={gexKeyLevels}
                liveSpot={spotPrice}
                callWallNq={callWallNq}
                putWallNq={putWallNq}
                gammaFlipNq={gammaFlipNq}
                netGex={netGex}
                netDex={netDex}
                premarketStatic={premarketStatic}
                vixSpot={vixSpot}
                gexFeedMode={activeFeedMode}
                onGexFeedModeChange={handleFeedModeChange}
                gexExpiry={gexExpiry}
                onGexExpiryChange={onGexExpiryChange}
                timezone={timezone}
                onTimezoneChange={onTimezoneChange}
                syncHoverTs={syncHoverTs}
                syncHoverPrice={syncHoverPrice}
                onHoverCandleTsChange={setSyncHoverTs}
                onHoverPriceChange={setSyncHoverPrice}
                pinnedGammaStrikes={pinnedGammaStrikes}
                intradayGexMigration={intradayGexMigration}
                showFootprint={showFootprint}
                onShowFootprintChange={setShowFootprint}
                onTimeframeChange={(tf) => setSplitTimeframe(tf)}
                onBucketStepChange={(step) => setBucketStep(step)}
                onCandleLimitChange={(cnt) => setSplitCandleLimit(cnt)}
                onEndTsChange={(nextEndTs) => setEndTs(nextEndTs)}
              />
            )}
            <OrderflowFootprintChart
              symbol={symbol}
              candles={displayCandles}
              timeframe={timeframe}
              bucketStep={bucketStep}
              candleLimit={candleLimit}
              endTs={endTs}
              lastUpdatedMs={lastUpdatedMs}
              autoRefresh={autoRefresh}
              marketOpen={marketOpen}
              showFootprint={showFootprint}
              onShowFootprintChange={setShowFootprint}
              historyBarsCount={historyBarsCount}
              liveTicksCount={liveTicksCount}
              localCachedCount={localCachedCount}
              historySource={historySource}
              unavailableReason={unavailableReason}
              gexLevels={gexLevels}
              gexKeyLevels={gexKeyLevels}
              liveSpot={spotPrice}
              callWallNq={callWallNq}
              putWallNq={putWallNq}
              gammaFlipNq={gammaFlipNq}
              netGex={netGex}
              netDex={netDex}
              premarketStatic={premarketStatic}
              vixSpot={vixSpot}
              gexFeedMode={activeFeedMode}
              onGexFeedModeChange={handleFeedModeChange}
              gexExpiry={gexExpiry}
              onGexExpiryChange={onGexExpiryChange}
              dataCoverage={mergedCoverage}
              isLoadingOlder={isLoadingOlder}
              domBids={orderflow.dom_top_bids}
              domAsks={orderflow.dom_top_asks}
              depthFrames={depthFrames}
              timezone={timezone}
              onTimezoneChange={onTimezoneChange}
              syncHoverTs={splitView ? syncHoverTs : null}
              syncHoverPrice={splitView ? syncHoverPrice : null}
              onHoverCandleTsChange={splitView ? setSyncHoverTs : undefined}
              onHoverPriceChange={splitView ? setSyncHoverPrice : undefined}
              pinnedGammaStrikes={pinnedGammaStrikes}
              intradayGexMigration={intradayGexMigration}
              onTimeframeChange={(tf) => setTimeframe(tf)}
              onBucketStepChange={(step) => setBucketStep(step)}
              onCandleLimitChange={(cnt) => setCandleLimit(cnt)}
              onEndTsChange={(nextEndTs) => setEndTs(nextEndTs)}
              onNeedOlderHistory={handleNeedOlderHistory}
              onNeedWindowFootprint={handleNeedWindowFootprint}
              onSyncArchive={handleSyncArchive}
              isSyncingArchive={isSyncingArchive}
              archiveSyncNote={archiveSyncNote}
              cloudDrawings={cloudDrawings}
              cloudFixedVp={cloudFixedVp}
              onCloudChartStateChange={onCloudChartStateChange}
              cloudPrefs={cloudPrefs}
              onCloudPrefsChange={onCloudPrefsChange}
            />
          </div>
        </div>
      </div>

      {!compactMode && (
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-center">
          <div className="dc-panel p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Active Feed Mode</div>
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-1 font-mono truncate">
              {orderflow.mode || 'hyperliquid'}
            </div>
          </div>
          <div className="dc-panel p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Best Bid / Best Ask</div>
            <div className="text-base font-semibold text-slate-900 dark:text-slate-100 mt-1 font-mono tabular-nums">
              {fmtDynamicPrice(orderflow.best_bid)} / {fmtDynamicPrice(orderflow.best_ask)}
            </div>
          </div>
          <div className="dc-panel p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Cumulative Volume Delta</div>
            <div
              className={`text-base font-semibold mt-1 font-mono tabular-nums ${
                orderflow.cvd >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {orderflow.cvd >= 0 ? '+' : ''}
              {orderflow.cvd.toFixed(3)}
            </div>
          </div>
          <div className="dc-panel p-4 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Spread (Points)</div>
              <div className="text-base font-semibold text-slate-900 dark:text-slate-100 mt-1 font-mono tabular-nums">
                {orderflow.best_ask > 0 && orderflow.best_bid > 0
                  ? (orderflow.best_ask - orderflow.best_bid).toFixed(Math.abs(orderflow.best_bid) >= 10 ? 2 : 4)
                  : '—'}
              </div>
            </div>
            {gexSurface.length > 0 && (
              <button
                type="button"
                onClick={() => setShow3dGex((v) => !v)}
                className={`px-2.5 py-1.5 text-xs font-mono rounded border transition-colors whitespace-nowrap shrink-0 ${
                  show3dGex
                    ? 'border-sky-500 bg-sky-600 text-white font-semibold'
                    : 'border-[var(--dc-border)] dc-subpanel text-slate-600 dark:text-slate-300 hover:text-white'
                }`}
              >
                {show3dGex ? 'Hide 3D GEX' : '3D GEX Map'}
              </button>
            )}
          </div>
        </div>
      )}

      {!compactMode && show3dGex && correlatedGex.gexSurface.length > 0 && (
        <GexHeatmap3D
          surface={correlatedGex.gexSurface}
          nqSpot={spotPrice}
          callWallNq={correlatedGex.callWallNq}
          putWallNq={correlatedGex.putWallNq}
          gammaFlipNq={correlatedGex.gammaFlipNq}
          symbolLabel={symbol}
          priceTrail={priceTrail}
          netGex={correlatedGex.netGex}
          netDex={correlatedGex.netDex}
          vixSpot={vixSpot}
          feedModeBadge={correlatedGex.feedBadge}
          feedReason={correlatedGex.reasonSummary}
        />
      )}

      {/* Supporting Flow Telemetry: shown only when not in compactMode (Real-Time already has DOM & Order Book subtab) */}
      {!compactMode && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="dc-panel overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--dc-border)] flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">L1 Time &amp; Sales (Lee-Ready)</h3>
            <span className="text-xs text-slate-500 dark:text-slate-400">Aggressor Classified</span>
          </div>
          <div className="overflow-x-auto max-h-80 overflow-y-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead className="bg-slate-100/80 dark:bg-[#151b26] text-slate-500 dark:text-slate-400 border-b border-[var(--dc-border)] sticky top-0">
                <tr>
                  <th className="py-2 px-3 font-medium">Time ({timezone})</th>
                  <th className="py-2 px-3 font-medium">Aggressor</th>
                  <th className="py-2 px-3 font-medium text-right">Price</th>
                  <th className="py-2 px-3 font-medium text-right">Size</th>
                  <th className="py-2 px-3 font-medium text-right">Tick Delta</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70 font-mono tabular-nums">
                {orderflow.recent_trades.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center font-sans text-slate-400">
                      No recent trades received.
                    </td>
                  </tr>
                ) : (
                  orderflow.recent_trades.map((t, idx) => (
                    <tr key={`${t.time}-${idx}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-1.5 px-3 text-slate-500 dark:text-slate-400">
                        {t.time ? formatClock(t.time, timezone) : '—'}
                      </td>
                      <td
                        className={`py-1.5 px-3 font-medium ${
                          t.aggressor === 'ASK_BUY'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {t.aggressor}
                      </td>
                      <td className="py-1.5 px-3 text-right text-slate-900 dark:text-slate-100">{fmtDynamicPrice(t.price)}</td>
                      <td className="py-1.5 px-3 text-right text-slate-700 dark:text-slate-300">{t.size.toFixed(3)}</td>
                      <td
                        className={`py-1.5 px-3 text-right ${
                          t.tick_delta >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {t.tick_delta >= 0 ? '+' : ''}
                        {t.tick_delta.toFixed(3)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="dc-panel overflow-hidden flex flex-col divide-y divide-[var(--dc-border)]">
          <div className="p-4 flex-1">
            <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-2.5">
              Diagonal Footprint Imbalances (3x Threshold)
            </h4>
            {imbalances.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Monitoring real-time Bid/Ask diagonal ratios across active price levels...
              </p>
            ) : (
              <div className="space-y-1 text-xs font-mono tabular-nums max-h-32 overflow-y-auto">
                {imbalances.slice(0, 8).map((imb, i) => (
                  <div key={i} className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-[#1e2636]">
                    <span className={imb.type.includes('BUY') ? 'text-emerald-500' : 'text-rose-500'}>{imb.type}</span>
                    <span>@ {fmtDynamicPrice(imb.price)}</span>
                    <span className="text-slate-400">{imb.ratio}x</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="p-4 flex-1">
            <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-2.5">
              DOM Liquidity Absorption Alerts
            </h4>
            {absorptions.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Monitoring L2 orderbook reloads against incoming market sweeps...
              </p>
            ) : (
              <div className="space-y-1 text-xs font-mono tabular-nums max-h-32 overflow-y-auto">
                {absorptions.slice(0, 8).map((ab, i) => (
                  <div key={i} className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-slate-800/60">
                    <span className={ab.side === 'BID_ABSORPTION' ? 'text-sky-500' : 'text-amber-500'}>{ab.side}</span>
                    <span>@ {fmtDynamicPrice(ab.price)}</span>
                    <span className="text-slate-400">
                      Exec {ab.exec_vol} · Reload {ab.reloaded_size}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      )}
    </div>
  );
}
